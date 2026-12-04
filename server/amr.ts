import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { AmrProfile, AmrStatus, AmrTelemetry } from "../shared/amr.js";

type Run = {
  status: AmrStatus;
  output: string;
  child: ChildProcess;
  done: Promise<void>;
};

async function json(path: string) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError)
      return undefined;
    throw error;
  }
}

async function tail(path: string) {
  const file = await open(path, "r").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!file) return "";
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 128 * 1024));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

export class AmrSimulation {
  private readonly runtime: string;
  private readonly outputRoot: string;
  private readonly profilePath: string;
  readonly profile: AmrProfile;
  private run?: Run;

  constructor(root: string, data: string) {
    this.runtime = resolve(root, "amr-simulation");
    this.outputRoot = resolve(data, "amr");
    this.profilePath = resolve(this.runtime, "warehouse/config/custom/warehouse53-station-bays.json");
    const { layout, cell_pitch, starts } = JSON.parse(readFileSync(this.profilePath, "utf8"));
    this.profile = { layout, cell_pitch, starts };
  }

  start(seconds: unknown, agents: unknown) {
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 10 || seconds > 3600)
      throw new Error("Enter a duration from 10 to 3600 seconds.");
    if (typeof agents !== "number" || !Number.isInteger(agents) || agents < 1 || agents > this.profile.starts.length)
      throw new Error(`Enter a fleet size from 1 to ${this.profile.starts.length}.`);
    if (this.run && ["starting", "running", "stopping"].includes(this.run.status.state))
      throw Object.assign(new Error("An AMR simulation is already active."), { status: 409 });

    const python = resolve(this.runtime, ".venv/bin/python");
    try {
      for (const binary of [python, resolve(this.runtime, "server/build/ExecutionManager"),
        resolve(this.runtime, ".deps/argos/usr/bin/argos3")])
        accessSync(binary, constants.X_OK);
    } catch {
      throw Object.assign(new Error("Build the workspace simulator with npm run setup:amr first."), { status: 503 });
    }

    const id = randomUUID();
    const directory = resolve(this.outputRoot, id);
    mkdirSync(directory, { recursive: true });
    const output = resolve(directory, "results");
    const log = openSync(resolve(directory, "runner.log"), "w");
    let child: ChildProcess;
    try {
      child = spawn(python, ["-E", "-s", "-m", "warehouse.run",
        "--profile", this.profilePath, "--agents", String(agents), "--seconds", String(seconds),
        "--timeout", String(Math.max(45, seconds * 3)), "--output", output,
      ], { cwd: this.runtime, stdio: ["ignore", log, log] });
    } finally {
      closeSync(log);
    }
    const status: AmrStatus = { id, seconds, agents, state: "starting" };
    child.once("error", (error) => { status.error = error.message; });
    const done = new Promise<void>((finished) => {
      child.once("close", (code) => {
        status.state = status.state === "stopping" ? "stopped" : code === 0 ? "completed" : "failed";
        finished();
      });
    });
    this.run = { child, status, output, done };
    return { ...status };
  }

  stop() {
    const run = this.run;
    if (run && ["starting", "running"].includes(run.status.state) && run.child.kill("SIGTERM"))
      run.status.state = "stopping";
    return { state: run?.status.state ?? "idle" };
  }

  async close() {
    this.stop();
    await this.run?.done;
  }

  async status(): Promise<AmrStatus> {
    const run = this.run;
    if (!run) return { state: "idle" };
    const [raw, progress, result] = await Promise.all([
      tail(resolve(run.output, "telemetry.jsonl")),
      json(resolve(run.output, "progress.json")),
      json(resolve(run.output, "result.json")),
    ]);
    let telemetry: AmrTelemetry | undefined;
    // The writer may still be appending the final line.
    const lastNewline = raw.lastIndexOf("\n");
    if (lastNewline > 0) {
      const start = raw.lastIndexOf("\n", lastNewline - 1) + 1;
      try { telemetry = JSON.parse(raw.slice(start, lastNewline)); } catch {}
    }
    if (telemetry && run.status.state === "starting") run.status.state = "running";
    const status = { ...run.status, telemetry, simTime: result?.sim_time_observed ?? telemetry?.sim_time,
      completedJobs: result?.completed_jobs ?? progress?.completed_jobs,
      plannerCalls: result?.planner_calls ?? progress?.planner_calls };
    if (status.state === "failed")
      status.error ??= result?.error ?? "The simulator failed to start. See this run's runner.log in the AMR data directory.";
    return status;
  }
}
