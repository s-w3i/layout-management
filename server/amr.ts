import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { finishedRunStates } from "../shared/simulation.js";
import { setTimeout as sleep } from "node:timers/promises";
import { methodLayout } from "./amr-layout.js";
import type { Row } from "../shared/model.js";
import { resolve } from "node:path";
import { accumulate, type Utilization } from "../shared/utilization.js";
import { amrTiming } from "../shared/amr.js";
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

  prepare(workspace: Row, geometry: Row, sample: boolean) {
    return methodLayout(
      workspace,
      geometry,
      JSON.parse(readFileSync(this.profilePath, "utf8")),
      sample,
    );
  }

  start(
    seconds: unknown,
    agents: unknown,
    selected?: { workspaceId: string } & ReturnType<typeof methodLayout>,
    options: Row = {},
  ) {
    const timing = amrTiming(options);
    if (!selected && timing.workerMode === "simulated")
      throw new Error("Choose an AMR-326 workspace for simulated workers.");
    const profile = selected?.profile ?? this.profile;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 10 || seconds > 3600)
      throw new Error("Enter a duration from 10 to 3600 seconds.");
    if (
      typeof agents !== "number" ||
      !Number.isInteger(agents) ||
      agents < 1 ||
      agents > profile.starts.length
    )
      throw new Error(`Enter a fleet size from 1 to ${profile.starts.length}.`);
    if (this.run && ["starting", "running", "stopping"].includes(this.run.status.state))
      throw Object.assign(new Error("An AMR simulation is already active."), { status: 409 });

    const python = resolve(this.runtime, ".venv/bin/python");
    try {
      for (const binary of [
        python,
        resolve(this.runtime, "server/build/ExecutionManager"),
        resolve(this.runtime, ".deps/argos/usr/bin/argos3"),
      ])
        accessSync(binary, constants.X_OK);
    } catch {
      throw Object.assign(new Error("Build the workspace simulator with npm run setup:amr first."), {
        status: 503,
      });
    }

    const id = randomUUID();
    const directory = resolve(this.outputRoot, id);
    mkdirSync(directory, { recursive: true });
    const output = resolve(directory, "results");
    const meta = { id, workspaceId: selected?.workspaceId, name: selected?.model.name ?? "Reference map",
      created: new Date().toISOString() };
    let profilePath = this.profilePath;
    const extra: string[] = [];
    if (selected) {
      profilePath = resolve(directory, "profile.json");
      const input = resolve(directory, "requirements.json");
      const nativeProfile: Row = selected.nativeProfile;
      writeFileSync(
        profilePath,
        JSON.stringify({
          ...nativeProfile,
          simulation: { ...nativeProfile.simulation, real_time_factor: timing.speed },
        }),
      );
      writeFileSync(input, JSON.stringify({ ...selected.model, timing }));
      extra.push("--method1a", input);
    }
    const log = openSync(resolve(directory, "runner.log"), "w");
    let child: ChildProcess;
    try {
      child = spawn(
        python,
        [
          "-E",
          "-s",
          "-m",
          "warehouse.run",
          ...extra,
          "--profile",
          profilePath,
          "--agents",
          String(agents),
          "--seconds",
          String(seconds),
          "--timeout",
          String(Math.max(45, seconds * 3)),
          "--output",
          output,
        ],
        { cwd: this.runtime, stdio: ["ignore", log, log] },
      );
    } finally {
      closeSync(log);
    }
    const status: AmrStatus = {
      id,
      seconds,
      agents,
      state: "starting",
      profile,
      workspaceId: selected?.workspaceId,
      timing: selected ? timing : undefined,
    };
    child.once("error", (error) => {
      status.error = error.message;
    });
    const done = new Promise<void>((finished) => {
      child.once("close", async (code) => {
        const final = status.state === "stopping" ? "stopped" : code === 0 ? "completed" : "failed";
        try {
          const data = await this.utilization(id);
          if (data?.summary) {
            const file = resolve(directory, "summary.json");
            await writeFile(file + ".tmp", JSON.stringify({ ...meta, state: final, summary: data.summary }));
            await rename(file + ".tmp", file);
          }
          status.state = final;
        } catch (error) {
          status.state = "failed";
          status.error = "Unable to save utilization results. " + (error as Error).message;
        }
        finished();
      });
    });
    this.run = { child, status, output, done };
    return { ...status };
  }

  async utilization(id: string, after = 0): Promise<Utilization | null> {
    if (!Number.isFinite(after) || after < 0) throw new Error("Invalid utilization cursor");
    const directory = resolve(this.outputRoot, id);
    const data: Utilization = await json(resolve(directory, "results/utilization.json"));
    if (!data) return null;
    const saved = await json(resolve(directory, "summary.json"));
    // The AMR runner caps runs at 3,600 s (60 samples). During live reads
    // use the exact same reducer as the ASRS worker and both CSV exports.
    if (saved?.summary.count === data.samples.length) data.summary = saved.summary;
    else for (const sample of data.samples)
      data.summary = accumulate(data.resources, sample, data.summary);
    data.samples = data.samples.filter(s => s.at > after);
    return data;
  }

  async utilizationRuns(workspaceId: string) {
    const dirs = await readdir(this.outputRoot).catch((error) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const runs = [];
    for (const id of dirs) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue;
      const saved = await json(resolve(this.outputRoot, id, "summary.json"));
      if (saved && (saved.workspaceId ?? "") === workspaceId)
        runs.push({ id, created: saved.created, duration: saved.summary.at, state: saved.state });
    }
    return runs.sort((a,b) => b.created.localeCompare(a.created));
  }

  async deleteRun(id: string) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
      throw new Error("Invalid AMR run ID.");
    const directory = resolve(this.outputRoot, id);
    const current = this.run?.status.id === id ? this.run.status : undefined;
    // A just-finished run can have no summary if it stopped before the first sample.
    const run = current ?? await json(resolve(directory, "summary.json"));
    if (run?.id !== id)
      throw Object.assign(new Error("Simulation run not found"), { status: 404 });
    if (!finishedRunStates.has(run.state))
      throw Object.assign(new Error("Only finished simulations can be deleted."), { status: 409 });
    await rm(directory, { recursive: true });
    if (this.run?.status.id === id) this.run = undefined;
    return { id, deleted: true };
  }

  async command(request: Row) {
    const run = this.run;
    if (
      !run ||
      !run.status.workspaceId ||
      run.status.state !== "running" ||
      request.runId !== run.status.id
    )
      throw Object.assign(new Error("This simulation is no longer active."), { status: 409 });
    if (request.action === "confirm" && run.status.timing?.workerMode === "simulated")
      throw Object.assign(new Error("Simulated workers complete visits automatically."), {
        status: 409,
      });
    const name = randomUUID() + ".json";
    const file = resolve(run.output, "inbox", name);
    const ack = resolve(run.output, name);
    await writeFile(file + ".tmp", JSON.stringify(request));
    await rename(file + ".tmp", file);
    for (let i = 0; i < 125; i++) {
      await sleep(40);
      const response = await json(ack);
      if (response) {
        await unlink(ack);
        if (response.error) throw Object.assign(new Error(response.error), { status: 409 });
        return response;
      }
      if (run.status.state !== "running") break;
    }
    await unlink(file).catch(() => {});
    throw Object.assign(new Error("No acknowledgement. Check the current run before retrying."), {
      status: 409,
    });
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
    const [raw, progress, result, work] = await Promise.all([
      tail(resolve(run.output, "telemetry.jsonl")),
      json(resolve(run.output, "progress.json")),
      json(resolve(run.output, "result.json")),
      run.status.workspaceId ? json(resolve(run.output, "work.json")) : undefined,
    ]);
    let telemetry: AmrTelemetry | undefined;
    // The writer may still be appending the final line.
    const lastNewline = raw.lastIndexOf("\n");
    if (lastNewline > 0) {
      const start = raw.lastIndexOf("\n", lastNewline - 1) + 1;
      try {
        telemetry = JSON.parse(raw.slice(start, lastNewline));
      } catch {}
    }
    if (telemetry && (!run.status.workspaceId || work) && run.status.state === "starting")
      run.status.state = "running";
    const status = {
      ...run.status,
      work,
      telemetry,
      simTime: result?.sim_time_observed ?? telemetry?.sim_time,
      achievedSpeed: result?.simulation_speedup,
      completedJobs: result?.completed_jobs ?? progress?.completed_jobs,
      plannerCalls: result?.planner_calls ?? progress?.planner_calls,
    };
    if (status.state === "failed")
      status.error ??=
        result?.error ??
        "The simulator failed to start. See this run's runner.log in the AMR data directory.";
    return status;
  }
}
