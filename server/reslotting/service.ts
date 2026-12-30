import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Row } from "../../shared/model.js";
import {
  comparePerformance,
  relocationAllowance,
  defaultPolicy,
  dayAfter,
  lookback,
  type Upload,
  type Slice,
  nextDate,
  type Inventory,
  type Period,
  type Proposal,
  type Report,
  type Replay,
  type System,
  type Decision,
  type Policy,
} from "../../shared/reslotting.js";
import {
  applySwaps,
  baseline,
  baselineDirectory,
  cells,
  file as baselineFile,
  fingerprint,
  initial,
  manifest,
  type Baseline,
} from "./data.js";
import { filePeriod, importedBody, seenCsv } from "./imports.js";
import type { Workload } from "./planner.js";
import type { Work } from "./worker.js";

interface Boundary {
  stock: Inventory;
  before: number;
  decision: Decision;
  proposal?: Proposal;
}
interface State extends Omit<Report, "periods" | "job"> {
  stock: Inventory;
  baseline: string;
  activity?: Workload;
  pending?: Boundary;
  manualReturn?: Report["stage"];
  manualChange?: Boundary;
  upload?: Upload;
}
interface Saved {
  period: Period;
  baseline: string;
  old: Inventory;
  opening: Inventory;
  proposal?: Proposal;
  result: Replay;
}
const conflict = (message: string): never => {
  throw Object.assign(new Error(message), { status: 409 });
};
function policy(value: Policy) {
  if (
    !value ||
    ![value.seconds, value.minutes, value.limit].every(Number.isSafeInteger) ||
    value.seconds < 0 ||
    value.seconds > 3600 ||
    value.minutes < 0 ||
    value.minutes > 1440 ||
    value.limit < 1 ||
    value.limit > 500
  )
    throw new Error("Invalid planning budget");
  return { seconds: value.seconds, minutes: value.minutes, limit: value.limit };
}
export class Reslotting {
  private db: DatabaseSync;
  private active = new Map<System, { label: string; child: ChildProcess }>();
  private inputs = new Map<System, Baseline>();
  private identity: string;
  constructor(readonly root: string) {
    this.identity = fingerprint(JSON.stringify(manifest(root)));
    this.db = new DatabaseSync(join(root, "test.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS state(system TEXT PRIMARY KEY, revision INTEGER, data TEXT);
      CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY, system TEXT, attempt TEXT,
        created TEXT DEFAULT CURRENT_TIMESTAMP, record TEXT);
      CREATE TABLE IF NOT EXISTS periods(id TEXT PRIMARY KEY, system TEXT, summary TEXT, data TEXT);
    `);
  }
  private input(system: System) {
    if (!this.inputs.has(system))
      this.inputs.set(system, baseline(this.root, system));
    return this.inputs.get(system)!;
  }
  private fresh(system: System, revision = 0): State {
    const m = manifest(this.root),
      b = this.input(system);
    const firstDate = dayAfter(b.request.settings.end_date);
    return {
      baseEnd: firstDate,
      completed: [],
      system,
      attempt: randomUUID(),
      revision,
      frequency: "monthly",
      start: firstDate,
      end: nextDate(firstDate, "monthly"),
      history: m.rows,
      version: 0,
      policy: defaultPolicy,
      stage: "ready",
      stock: initial(b),
      skus: m.skus,
      eligible: m.eligible,
      name: b.name,
      baseline: this.identity,
    };
  }
  private get(system: System): State {
    const row = this.db
      .prepare("SELECT data FROM state WHERE system=?")
      .get(system);
    if (!row) {
      const state = this.fresh(system);
      this.db
        .prepare("INSERT OR IGNORE INTO state VALUES(?,?,?)")
        .run(system, 0, JSON.stringify(state));
      return this.get(system);
    }
    const s: State = JSON.parse(String(row.data));
    if (
      s.baseline !== this.identity ||
      this.identity !== fingerprint(JSON.stringify(manifest(this.root)))
    )
      throw new Error("Baseline changed. Use a separate DATA_DIR.");
    // Older attempts may include finished bundled runs. Preserve those rows and archives,
    // but never schedule an unselected bundled file on a subsequent review.
    if (!s.baseEnd) {
      s.baseEnd = dayAfter(this.input(system).request.settings.end_date);
      if (s.start > s.baseEnd) s.legacyEnd = s.start;
      s.completed = [];
      if (s.stage === "complete" || s.stage === "running") {
        s.stage = "ready";
        s.pending = undefined;
      }
      if (s.stage === "waiting" || s.stage === "review") s.afterMock = true;
    }
    return s;
  }
  private save(s: State, record?: Row, period?: Saved, grouped = false) {
    if (!grouped) this.db.exec("BEGIN IMMEDIATE");
    try {
      const rev = s.revision++;
      if (
        !this.db
          .prepare(
            "UPDATE state SET revision=?,data=? WHERE system=? AND revision=?",
          )
          .run(s.revision, JSON.stringify(s), s.system, rev).changes
      )
        conflict("Review changed. Refresh and try again.");
      if (record)
        this.db
          .prepare(
            "INSERT INTO decisions(id,system,attempt,record) VALUES(?,?,?,?)",
          )
          .run(record.request, s.system, s.attempt, JSON.stringify(record));
      if (period)
        this.db
          .prepare("INSERT INTO periods VALUES(?,?,?,?)")
          .run(
            period.period.id,
            s.system,
            JSON.stringify(period.period),
            JSON.stringify(period),
          );
      if (!grouped) this.db.exec("COMMIT");
    } catch (e) {
      if (!grouped) this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private saved(system: System, id: string): Saved {
    const row = this.db
      .prepare("SELECT data,summary FROM periods WHERE system=? AND id=?")
      .get(system, id);
    if (!row) throw new Error("Unknown period");
    const saved: Saved = JSON.parse(String(row.data));
    if (saved.baseline !== this.identity) throw new Error("Different baseline");
    saved.period = JSON.parse(String(row.summary));
    return saved;
  }
  report(system: System): Report {
    const {
      stock,
      baseline,
      activity,
      pending,
      manualReturn,
      manualChange,
      upload,
      ...s
    } = this.get(system);
    const periods = this.db
      .prepare("SELECT summary FROM periods WHERE system=? ORDER BY rowid DESC")
      .all(system)
      .map((row) => JSON.parse(String(row.summary)));
    const preview = this.previews.get(system);
    return {
      ...s,
      batch: upload ? filePeriod(upload, s.frequency) : undefined,
      remaining: upload?.days.reduce((sum, d) => sum + d.rows, 0),
      periods,
      proposal: s.proposal ?? preview?.proposal,
      error: s.error ?? preview?.error,
      job: this.active.get(system)?.label,
      queued: this.queue.get(system)?.join(",") || undefined,
    };
  }
  map(system: System, period?: string) {
    const archived = period ? this.saved(system, period) : undefined;
    const s = this.get(system),
      b = this.input(system);
    const { nodes, lanes, racks, summary } = b.geometry;
    const { grid, one_way_lanes } = b.request.project;
    return {
      revision: s.revision,
      cells: cells(b, archived?.old ?? s.stock),
      proposal: archived?.period.changes ? archived.proposal : undefined,
      geometry: { nodes, lanes, racks, summary },
      project: { grid, one_way_lanes },
    };
  }
  export(system: System) {
    const state = this.get(system);
    return seenCsv(this.root, state, "0001-01-01", state.start);
  }
  example(month: string) {
    if (month !== "august" && month !== "september")
      throw new Error("Unknown sample");
    return baselineFile(this.root, "unseen_" + month + ".csv");
  }
  archive(system: System, id: string) {
    return this.saved(system, id);
  }
  deleteArchive(system: System, id: string) {
    if (this.active.has(system) || this.queue.get(system)?.includes(id))
      conflict(
        "Wait for the current job to finish before deleting this archive.",
      );
    // History and other simulations can still reference the same imported CSV.
    const result = this.db
      .prepare("DELETE FROM periods WHERE system=? AND id=?")
      .run(system, id);
    if (!result.changes)
      throw Object.assign(new Error("Archive not found"), { status: 404 });
    return { deleted: id };
  }
  private launch(
    s: State,
    work: Work,
    label: string,
    done: (result: any, current: State) => void,
  ) {
    const system = s.system;
    const child = fork(new URL("./worker.js", import.meta.url), [], {
      execArgv: [],
      detached: true,
    });
    this.active.set(system, { label, child });
    const finish = (message: Row) => {
      if (this.active.get(system)?.child !== child) return;
      this.active.delete(system);
      let current: State;
      try {
        current = this.get(system);
      } catch (e) {
        console.error("Cannot read reslotting state", e);
        return;
      }
      if (current.attempt !== s.attempt) return;
      try {
        if (message.error) throw new Error(message.error);
        if (work.kind !== "compare" && current.revision !== s.revision) return;
        done(message.result, current);
      } catch (e) {
        const state = this.get(system);
        state.error = (e as Error).message;
        this.save(state);
      }
      if (!this.active.has(system)) this.drain(system);
    };
    child.once("message", finish);
    child.once("error", (e) => finish({ error: e.message }));
    child.once("exit", () =>
      finish({
        error: "Worker stopped before completing. Retry from the saved state.",
      }),
    );
    child.send(work);
  }
  private work(s: State) {
    return {
      system: s.system,
      root: this.root,
      stock: s.stock,
      start: s.start,
      end: s.end,
    };
  }
  private workload(s: State) {
    // Reuse observed slot visits only for the matching window. Imported mocks have no events.
    return {
      seen: {
        baseEnd: s.baseEnd,
        legacyEnd: s.legacyEnd,
        completed: s.completed,
      },
      activity:
        s.activity?.from === lookback(s.start, s.frequency) &&
        s.activity.cutoff === s.start
          ? s.activity
          : undefined,
    };
  }
  private plan(s: State, manual: boolean) {
    this.launch(
      s,
      {
        ...this.work(s),
        kind: "plan",
        frequency: s.frequency,
        manual,
        policy: s.policy,
        ...this.workload(s),
      },
      "Checking compatible positions",
      (proposal: Proposal, current) => {
        current.proposal = proposal;
        if (manual && current.stage !== "review")
          current.manualReturn = current.stage;
        current.policy = proposal.policy;
        current.stage = "review";
        current.error = undefined;
        this.save(current);
      },
    );
  }
  private append(s: State, part: Slice) {
    if (!s.upload || s.upload.id !== part.id || part.start < s.start)
      conflict("The CSV period changed.");
    s.history += part.rows;
    s.start = part.end;
    s.completed.push(part);
    const file = s.upload!;
    file.days = file.days.filter((d) => d.date >= part.end);
    if (!file.days.length) s.upload = undefined;
    s.end = s.upload
      ? filePeriod(s.upload, s.frequency).end
      : nextDate(s.start, s.frequency);
  }
  private run(s: State) {
    if (!s.pending || s.stage !== "running")
      throw new Error("Missing period opening");
    const part = s.upload ? filePeriod(s.upload, s.frequency) : undefined;
    if (!part) throw new Error("Import a test CSV first.");
    this.launch(
      s,
      {
        ...this.work(s),
        kind: "replay",
        file: part,
        start: part.start,
        end: part.end,
      },
      "Running " +
        part.name +
        " · " +
        part.start +
        " to " +
        part.end +
        " (exclusive)",
      (result: Replay, state) => {
        const { attempt, version, pending, stock } = state;
        const { start, end } = part;
        if (result.metrics.lines !== part.rows)
          throw new Error("Replay did not process every CSV line");
        if (!pending || state.stage !== "running")
          conflict("Period no longer active");
        const { before, proposal, decision } = pending!;
        const period: Period = {
          file: part,
          id: randomUUID(),
          attempt,
          start,
          end,
          before,
          version,
          decision,
          changes: decision === "approve" ? proposal!.swaps.length : 0,
          metrics: result.metrics,
        };
        const snapshot: Saved = {
          period,
          baseline: this.identity,
          old: pending!.stock,
          opening: stock,
          proposal,
          result,
        };
        state.activity = {
          from: start,
          cutoff: end,
          observed: true,
          visits: result.visits,
        };
        this.append(state, part);
        state.stock = result.stock;
        state.pending = undefined;
        state.error = undefined;
        state.stage = state.upload ? "waiting" : "ready";
        this.save(state, undefined, snapshot);
      },
    );
  }
  private compare(s: State, id: string) {
    const saved = this.saved(s.system, id);
    const { period: p, old, opening, proposal } = saved;
    if (p.comparison) {
      this.drain(s.system);
      return;
    }
    if (
      JSON.stringify(old.units) !== JSON.stringify(opening.units) ||
      JSON.stringify(old.reserve) !== JSON.stringify(opening.reserve)
    )
      throw new Error("Opening stock differs");
    this.launch(
      s,
      {
        ...this.work(s),
        kind: "compare",
        file: p.file,
        stock: old,
        start: p.start,
        end: p.end,
      },
      "Replaying previous layout for " + p.start,
      (run: Replay) => {
        const allowance = relocationAllowance(proposal?.policy, p.changes);
        p.comparison = comparePerformance(run.metrics, p.metrics, allowance);
        this.db
          .prepare("UPDATE periods SET summary=? WHERE id=?")
          .run(JSON.stringify(p), p.id);
      },
    );
  }
  private previews = new Map<
    System,
    { child: ChildProcess; proposal?: Proposal; error?: string }
  >();
  // Read the last committed history even during an active replay. This version can never
  // be approved. Rebuild against the actual closing balances when the simulator drains.
  private previewDuringRun(s: State, settings: Policy) {
    if (this.previews.has(s.system)) return;
    const child = fork(new URL("./worker.js", import.meta.url), [], {
      execArgv: [],
      detached: true,
    });
    const draft: { child: ChildProcess; proposal?: Proposal; error?: string } =
      { child };
    this.previews.set(s.system, draft);
    child.once("message", (data: Row) => {
      draft.proposal = data.result;
      draft.error = data.error;
    });
    child.once("error", (e) => {
      draft.error = e.message;
    });
    const work: Work = {
      ...this.work(s),
      kind: "plan",
      manual: true,
      policy: settings,
      ...this.workload(s),
      frequency: s.frequency,
    };
    child.send(work);
  }
  private clearPreview(system: System) {
    const draft = this.previews.get(system);
    if (draft && draft.child.exitCode === null) draft.child.kill();
    this.previews.delete(system);
  }
  private queue = new Map<System, string[]>();
  private drain(system: System) {
    const next = this.queue.get(system)?.shift();
    if (!next) return;
    const s = this.get(system);
    if (next === "review") {
      const proposed = this.previews.get(system)?.proposal;
      this.clearPreview(system);
      if (s.stage === "running") return;
      if (proposed) s.policy = proposed.policy;
      this.plan(s, s.stage !== "waiting");
    } else this.compare(s, next);
  }
  private stop(system: System) {
    const job = this.active.get(system);
    this.clearPreview(system);
    this.queue.delete(system);
    if (!job) return;
    this.active.delete(system);
    if (job.child.pid)
      try {
        process.kill(-job.child.pid, "SIGTERM");
      } catch {
        job.child.kill();
      }
  }
  close() {
    for (const system of this.active.keys()) this.stop(system);
    this.db.close();
  }
  submit(system: System, body: Row): Report {
    const s = this.get(system),
      { action, request } = body;
    if (typeof request !== "string" || !request.length || request.length > 100)
      throw new Error("Missing request ID");
    if (
      this.db
        .prepare("SELECT 1 FROM decisions WHERE id=? AND system=?")
        .get(request, system)
    )
      return this.report(system);
    if (s.attempt !== body.attempt || s.revision !== body.revision)
      conflict("State changed. Review the latest version.");
    if (action === "resetAll") {
      const other = this.get(system === "amr" ? "asrs" : "amr");
      if (body.other !== other.attempt || body.otherRevision !== other.revision)
        conflict("Other test changed. Review the reset again.");
      const states = [s, other].map((prev) => ({
        previous: prev.attempt,
        next: this.fresh(prev.system, prev.revision),
      }));
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const { previous, next } of states)
          this.save(
            next,
            {
              action,
              request: next.system === system ? request : randomUUID(),
              previous,
            },
            undefined,
            true,
          );
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      this.stop(system);
      this.stop(other.system);
      return this.report(system);
    }
    if (action === "reset") {
      const fresh = this.fresh(system, s.revision);
      this.save(fresh, { action, request, previous: s.attempt });
      this.stop(system);
      return this.report(system);
    }
    if (action === "cancel") {
      this.stop(system);
      s.error =
        "Cancelled. The last committed layout and history are preserved.";
      this.save(s);
      return this.report(system);
    }
    if (this.active.has(system)) {
      if (
        action === "compare" ||
        (action === "review" && s.stage === "running")
      ) {
        if (action === "compare") this.saved(system, body.period);
        else this.previewDuringRun(s, policy(body.policy ?? s.policy));
        const queue = this.queue.get(system) ?? [],
          key = action === "review" ? "review" : body.period;
        if (!queue.includes(key)) queue.push(key);
        this.queue.set(system, queue);
        return this.report(system);
      }
      conflict("A job is still running");
    }
    s.error = undefined;
    const record = {
      action,
      request,
      start: s.start,
      version: s.version,
      revision: s.revision,
      actor: "local user",
    };
    if (action === "import" && s.stage === "ready") {
      if (s.upload)
        conflict("Remove unprocessed orders before importing another CSV.");
      // Bundled examples use the same validation and staging as a manual upload.
      const { name, csv } =
        body.example === undefined
          ? body
          : {
              csv: this.example(body.example).toString("utf8"),
              name: "unseen_" + body.example + ".csv",
            };
      if (
        typeof name !== "string" ||
        !name.toLowerCase().endsWith(".csv") ||
        name.length > 255 ||
        typeof csv !== "string" ||
        !csv.trim() ||
        Buffer.byteLength(csv) > 64 * 1024 * 1024
      )
        throw new Error("Choose a non-empty CSV up to 64 MB.");
      this.launch(
        s,
        { ...this.work(s), kind: "import", name, csv },
        "Checking CSV orders",
        (upload: Upload, current) => {
          current.upload = upload;
          current.end = filePeriod(upload, current.frequency).end;
          current.error = undefined;
          this.save(current, { ...record, file: upload.id, name: upload.name });
        },
      );
    } else if (action === "discard" && s.stage === "ready") {
      s.upload = undefined;
      s.end = nextDate(s.start, s.frequency);
      this.save(s, record);
    } else if (action === "mock" && s.stage === "ready") {
      if (!s.upload) throw new Error("Import a test CSV first.");
      const part = { ...filePeriod(s.upload, s.frequency), mock: true };
      importedBody(this.root, part);
      this.append(s, part);
      s.activity = undefined;
      s.manualChange = undefined;
      s.afterMock =
        !!s.upload || part.end === nextDate(part.start, s.frequency);
      s.stage = s.afterMock ? "waiting" : "ready";
      this.save(s, { ...record, part });
    } else if (action === "compare") {
      this.compare(s, body.period);
    } else if (
      (action === "schedule" || action === "start") &&
      s.stage === "ready"
    ) {
      if (!["monthly", "weekly", "quarterly"].includes(body.frequency))
        throw new Error("Unknown schedule");
      if (action === "start" && !s.upload)
        throw new Error("Import a test CSV before starting a simulation.");
      s.frequency = body.frequency;
      s.end = s.upload
        ? filePeriod(s.upload, s.frequency).end
        : nextDate(s.start, s.frequency);
      if (action === "start") s.stage = "waiting";
      this.save(s, record);
    } else if (action === "resume" && s.stage === "running") {
      this.run(s);
    } else if (action === "review" && s.stage !== "running") {
      const nextPolicy = policy(body.policy ?? s.policy);
      this.save(s, record);
      s.policy = nextPolicy;
      this.plan(
        s,
        !!s.afterMock ||
          (s.stage !== "waiting" && (s.stage !== "review" || !!s.manualReturn)),
      );
    } else if (
      (action === "skip" && s.stage === "waiting") ||
      ((action === "approve" || action === "reject") &&
        s.stage === "review" &&
        s.proposal)
    ) {
      if (action !== "skip" && body.proposal !== s.proposal?.id)
        conflict("Proposal changed. Refresh the preview.");
      const decide = (current: State, stock: Inventory) => {
        const proposal = current.proposal,
          manual = current.afterMock ? "ready" : current.manualReturn;
        if (!manual && !current.upload) conflict("No CSV selected for replay.");
        current.afterMock = undefined;
        const boundary = {
          stock: current.stock,
          before: current.version,
          decision: action as Decision,
          proposal,
        };
        if (manual && action === "approve") current.manualChange = boundary;
        if (!manual) {
          // A manual approval followed by a scheduled skip still has a prior layout to compare.
          current.pending =
            action === "approve"
              ? boundary
              : (current.manualChange ?? boundary);
          current.manualChange = undefined;
        }
        if (action === "approve") current.version++;
        current.stock = stock;
        current.stage = manual ?? "running";
        current.manualReturn = undefined;
        current.proposal = undefined;
        current.error = undefined;
        this.save(current, { ...record, proposal });
        if (!manual) this.run(current);
      };
      if (action === "approve") {
        if (!s.proposal?.swaps.length) throw new Error("No changes to approve");
        const stock = applySwaps(s.stock, s.proposal.swaps);
        this.launch(
          s,
          { ...this.work(s), kind: "validate", stock },
          "Validating reviewed layout",
          (_, current) => decide(current, stock),
        );
      } else decide(s, s.stock);
    } else conflict("This action is unavailable at the current review window");
    return this.report(system);
  }
}

export function openReslotting(data: string) {
  const root = join(data, "reslotting");
  if (!existsSync(join(baselineDirectory(root), "manifest.json")))
    return undefined;
  mkdirSync(root, { recursive: true });
  return new Reslotting(root);
}
