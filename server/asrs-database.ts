import { finishedRunStates } from "../shared/simulation.js";
import {
  WorkflowConflict,
  type DeviceAction,
} from "../shared/asrs-workflow.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Row } from "../shared/model.js";
import type { AsrsModel, SimulationOrder } from "../shared/asrs.js";
import type { SimulationSink } from "./asrs-engine.js";
import type { MeterState } from "./asrs-utilization.js";
import { accumulate, type Utilization } from "../shared/utilization.js";
import { createTaskId } from "../shared/tasks.js";

export const reviewId = (run: string, row: number) => `MR-${run}-${row}`;
const identityFields = [
  "lot",
  "tote_id",
  "previous_tote_id",
  "slot_id",
  "zone_id",
  "mode",
  "location_rule",
];
const eventFields = [
  ...identityFields,
  "sequence",
  "sim_seconds",
  "simulation_time_local",
  "kind",
  "sku",
  "load_id",
  "quantity_micro",
  "delta_micro",
  "load_delta_micro",
  "receiving_delta_micro",
  "load_balance_micro",
  "load_location",
  "sku_balance_micro",
  "storage_balance_micro",
  "source_row",
  "order_date",
  "source_time",
  "order_reference",
  "store",
  "from_location",
  "to_location",
  "crane",
  "cycle_id",
  "reason",
  "actor",
  "request_id",
  "wall_time_utc",
  "task_revision",
  "tote_revision",
  "reserved_delta_micro",
  "instruction_json",
];
const eventDefaults: Record<string, string | number> = {
  ...Object.fromEntries(identityFields.map((k) => [k, ""])),
  actor: "",
  request_id: "",
  wall_time_utc: "",
  instruction_json: "",
  task_revision: 0,
  tote_revision: 0,
  reserved_delta_micro: 0,
};
const skuMovementKinds: Record<string, string[]> = {
  consume: ["ORDER_OUT"],
  replenish: [
    "REPLENISH_IN",
    "RETURN_PUTAWAY",
    "REFILL_CONFIRMED",
    "REPLACEMENT_PACKED",
  ],
  return: ["RETURN_IN"],
};

export class AsrsDatabase {
  readonly db: DatabaseSync;
  private runtimeToken = "";
  private batchedTasks?: Map<string, () => void>;
  // The sole simulation worker serves frequent status polls. Avoid scanning
  // the whole review queue again while only equipment state is changing.
  private readonly reviewCounts = new Map<
    string,
    { total: number; open: number }
  >();
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; PRAGMA cache_size=-65536;",
    );
    const version = (this.db.prepare("PRAGMA user_version").get() as Row)
      .user_version;
    if (version > 6)
      throw new Error("Simulation database is newer than this application");
    if (!version)
      this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE runs(pk INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,status TEXT NOT NULL,progress TEXT NOT NULL,config_json TEXT NOT NULL,release_json TEXT,model_json TEXT,checkpoint_json TEXT,summary_json TEXT);
      CREATE TABLE orders(run_id INTEGER NOT NULL REFERENCES runs(pk),source_row INTEGER NOT NULL,date TEXT NOT NULL,sku TEXT NOT NULL,store TEXT NOT NULL,quantity_micro INTEGER NOT NULL,source_time TEXT NOT NULL,uom TEXT NOT NULL,order_reference TEXT NOT NULL,fulfilled_micro INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending',shortage_micro INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(run_id,source_row));
      CREATE INDEX order_day ON orders(run_id,date,store,sku,source_row);
      CREATE TABLE loads(run_id INTEGER NOT NULL REFERENCES runs(pk),id TEXT NOT NULL,sku TEXT NOT NULL,address TEXT NOT NULL,rack TEXT NOT NULL,crane TEXT NOT NULL,initial_micro INTEGER NOT NULL,quantity_micro INTEGER NOT NULL DEFAULT 0,location TEXT NOT NULL,PRIMARY KEY(run_id,id));
      CREATE INDEX load_sku ON loads(run_id,sku);
      CREATE TABLE receiving(run_id INTEGER NOT NULL REFERENCES runs(pk),sku TEXT NOT NULL,quantity_micro INTEGER NOT NULL,PRIMARY KEY(run_id,sku));
      CREATE TABLE events(run_id INTEGER NOT NULL REFERENCES runs(pk),sequence INTEGER NOT NULL,sim_seconds REAL NOT NULL,simulation_time_local TEXT NOT NULL,kind TEXT NOT NULL,sku TEXT NOT NULL,load_id TEXT NOT NULL,quantity_micro INTEGER NOT NULL,delta_micro INTEGER NOT NULL,load_delta_micro INTEGER NOT NULL,receiving_delta_micro INTEGER NOT NULL,load_balance_micro INTEGER NOT NULL,load_location TEXT NOT NULL,sku_balance_micro INTEGER NOT NULL,storage_balance_micro INTEGER NOT NULL,source_row INTEGER,order_date TEXT NOT NULL,source_time TEXT NOT NULL,order_reference TEXT NOT NULL,store TEXT NOT NULL,from_location TEXT NOT NULL,to_location TEXT NOT NULL,crane TEXT NOT NULL,cycle_id TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(run_id,sequence));
      CREATE INDEX event_sku ON events(run_id,sku,sequence);
      CREATE INDEX event_source ON events(run_id,source_row,sequence);
      CREATE INDEX event_kind ON events(run_id,kind,sequence);
      CREATE TRIGGER immutable_event_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'Simulation stock events are immutable'); END;
      CREATE TRIGGER immutable_event_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'Simulation stock events are immutable'); END;
      CREATE TABLE cycles(run_id INTEGER NOT NULL REFERENCES runs(pk),id TEXT NOT NULL,crane TEXT NOT NULL,start REAL NOT NULL,end REAL NOT NULL,payload_json TEXT NOT NULL,PRIMARY KEY(run_id,id));
      PRAGMA user_version=1;
      COMMIT;
    `);
    if (version < 2)
      this.transaction(() => {
        this.db.exec(`
        ALTER TABLE loads ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE loads ADD COLUMN reserved_micro INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE receiving ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE receiving ADD COLUMN reserved_micro INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE events ADD COLUMN instruction_json TEXT NOT NULL DEFAULT '';
        ALTER TABLE events ADD COLUMN actor TEXT NOT NULL DEFAULT '';
        ALTER TABLE events ADD COLUMN request_id TEXT NOT NULL DEFAULT '';
        ALTER TABLE events ADD COLUMN wall_time_utc TEXT NOT NULL DEFAULT '';
        ALTER TABLE events ADD COLUMN task_revision INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE events ADD COLUMN tote_revision INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE events ADD COLUMN reserved_delta_micro INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE station_tasks(sequence INTEGER PRIMARY KEY,run_id INTEGER NOT NULL REFERENCES runs(pk),id TEXT NOT NULL,state TEXT NOT NULL,station_id TEXT NOT NULL,payload_json TEXT NOT NULL,UNIQUE(run_id,id));
        CREATE INDEX station_task_lookup ON station_tasks(run_id,station_id,state);
        CREATE TABLE confirmations(run_id INTEGER NOT NULL REFERENCES runs(pk),request_id TEXT NOT NULL,request_hash TEXT NOT NULL,result_json TEXT NOT NULL,actor TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(run_id,request_id));
        CREATE TRIGGER immutable_confirmation_update BEFORE UPDATE ON confirmations BEGIN SELECT RAISE(ABORT,'Confirmations are immutable'); END;
        CREATE TRIGGER immutable_confirmation_delete BEFORE DELETE ON confirmations BEGIN SELECT RAISE(ABORT,'Confirmations are immutable'); END;
        CREATE TABLE device_actions(run_id INTEGER NOT NULL REFERENCES runs(pk),request_id TEXT NOT NULL,payload_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,error TEXT NOT NULL DEFAULT '',PRIMARY KEY(run_id,request_id));
        PRAGMA user_version=2;
      `);
      });
    if (version < 3)
      this.transaction(() => {
        for (const table of ["events", "loads"])
          for (const column of identityFields)
            if (
              !this.db
                .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?")
                .get(table, column)
            )
              this.db.exec(
                `ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`,
              );
        this.db.exec(
          "CREATE INDEX pending_actions ON device_actions(run_id,status); PRAGMA user_version=3;",
        );
      });
    if (version < 4)
      this.transaction(() =>
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS manual_reviews(
        run_id INTEGER NOT NULL, source_row INTEGER NOT NULL, event_sequence INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','handed_off')),
        handed_off_by TEXT, handed_off_at TEXT, note TEXT,
        PRIMARY KEY(run_id,source_row),
        FOREIGN KEY(run_id,source_row) REFERENCES orders(run_id,source_row),
        FOREIGN KEY(run_id,event_sequence) REFERENCES events(run_id,sequence)
      );
      CREATE INDEX IF NOT EXISTS review_by_status ON manual_reviews(run_id,status,source_row);
      PRAGMA user_version=4;
    `),
      );
    if (version < 5)
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS utilization_state(
          run_id INTEGER PRIMARY KEY REFERENCES runs(pk), state_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS utilization_samples(
          run_id INTEGER NOT NULL REFERENCES runs(pk), at REAL NOT NULL, used_json TEXT NOT NULL,
          PRIMARY KEY(run_id,at));
        PRAGMA user_version=5;
      `));
    // A run owns its entire ledger. Keep individual entries immutable while
    // the parent exists and remove all dependents in the same DELETE statement.
    if (version < 6)
      this.transaction(() => this.db.exec(`
        DROP TRIGGER immutable_event_delete;
        CREATE TRIGGER immutable_event_delete BEFORE DELETE ON events
          WHEN EXISTS (SELECT 1 FROM runs WHERE pk=OLD.run_id)
          BEGIN SELECT RAISE(ABORT,'Simulation stock events are immutable'); END;
        DROP TRIGGER immutable_confirmation_delete;
        CREATE TRIGGER immutable_confirmation_delete BEFORE DELETE ON confirmations
          WHEN EXISTS (SELECT 1 FROM runs WHERE pk=OLD.run_id)
          BEGIN SELECT RAISE(ABORT,'Confirmations are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS delete_run_history AFTER DELETE ON runs BEGIN
          DELETE FROM manual_reviews WHERE run_id=OLD.pk;
          DELETE FROM confirmations WHERE run_id=OLD.pk;
          DELETE FROM device_actions WHERE run_id=OLD.pk;
          DELETE FROM station_tasks WHERE run_id=OLD.pk;
          DELETE FROM cycles WHERE run_id=OLD.pk;
          DELETE FROM events WHERE run_id=OLD.pk;
          DELETE FROM receiving WHERE run_id=OLD.pk;
          DELETE FROM loads WHERE run_id=OLD.pk;
          DELETE FROM orders WHERE run_id=OLD.pk;
          DELETE FROM utilization_samples WHERE run_id=OLD.pk;
          DELETE FROM utilization_state WHERE run_id=OLD.pk;
        END;
        PRAGMA user_version=6;
      `));
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS runtime_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),pid INTEGER NOT NULL,identity TEXT NOT NULL,token TEXT NOT NULL)",
    );
  }
  claimRuntime() {
    const identity = (pid: number) => {
      if (!Number.isSafeInteger(pid) || pid < 1) return "";
      try {
        const fields = readFileSync(`/proc/${pid}/stat`, "utf8")
          .split(") ")
          .at(-1)!
          .split(" ");
        return fields[0] === "Z" ? "" : fields[19];
      } catch {
        try {
          process.kill(pid, 0);
          return "unknown";
        } catch (e) {
          return (e as NodeJS.ErrnoException).code === "ESRCH" ? "" : "unknown";
        }
      }
    };
    this.transaction(() => {
      const previous = this.db
        .prepare("SELECT * FROM runtime_owner WHERE singleton=1")
        .get() as Row | undefined;
      if (previous) {
        const current = identity(previous.pid);
        if (
          current &&
          (current === "unknown" ||
            previous.identity === "unknown" ||
            current === previous.identity)
        )
          throw new Error(
            "Another application owns this simulation database. Stop that server or use a separate DATA_DIR",
          );
      }
      this.runtimeToken = randomUUID();
      this.db
        .prepare("INSERT OR REPLACE INTO runtime_owner VALUES(1,?,?,?)")
        .run(process.pid, identity(process.pid), this.runtimeToken);
    });
  }
  releaseRuntime() {
    if (this.runtimeToken)
      this.db
        .prepare("DELETE FROM runtime_owner WHERE token=?")
        .run(this.runtimeToken);
    this.runtimeToken = "";
  }
  transaction<T>(operation: () => T, batchTasks = false): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // The tasks table stores the latest state. During fast replay only
      // write its final version per batch, retaining every event and command.
      if (batchTasks) this.batchedTasks = new Map();
      const value = operation();
      this.batchedTasks?.forEach((save) => save());
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.reviewCounts.clear();
      throw error;
    } finally {
      this.batchedTasks = undefined;
    }
  }
  recover() {
    this.db
      .prepare(
        "UPDATE runs SET status='paused',progress='Server restarted; resume from the last committed event' WHERE status='running'",
      )
      .run();
    this.db
      .prepare(
        "UPDATE runs SET status='failed',progress='Preparation was interrupted; prepare a new run' WHERE status='preparing'",
      )
      .run();
  }
  create(config: Row) {
    if (
      this.db
        .prepare("SELECT 1 FROM runs WHERE status IN ('preparing','running')")
        .get()
    )
      throw new Error(
        "Pause the current simulation or finish preparing it before creating another run",
      );
    const id = randomUUID(),
      now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO runs(id,created_at,updated_at,status,progress,config_json) VALUES(?,?,?,'preparing','Connecting to the published warehouse API',?)",
      )
      .run(id, now, now, JSON.stringify(config));
    return { id };
  }
  required(id: string, full = false): Row {
    const row = this.db
      .prepare(
        `SELECT ${full ? "*" : "id,created_at,updated_at,status,progress,config_json,summary_json"} FROM runs WHERE id=?`,
      )
      .get(id) as Row | undefined;
    if (!row)
      throw Object.assign(new Error("Simulation run not found"), {
        status: 404,
      });
    return row;
  }
  private key(id: string): number {
    const row = this.db.prepare("SELECT pk FROM runs WHERE id=?").get(id) as
      | Row
      | undefined;
    if (!row)
      throw Object.assign(new Error("Simulation run not found"), {
        status: 404,
      });
    return row.pk;
  }
  run(id: string): Row {
    const r = this.required(id);
    if (!this.reviewCounts.has(id)) {
      const counts = this.db
        .prepare(
          "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status='open') AS open FROM manual_reviews WHERE run_id=?",
        )
        .get(this.key(id)) as { total: number; open: number };
      this.reviewCounts.set(id, counts);
    }
    const config = JSON.parse(r.config_json);
    const state = r.summary_json ? JSON.parse(r.summary_json) : null;
    if (state && config.settings) state.requested_speed = config.settings.speed;
    return {
      id,
      created_at: r.created_at,
      updated_at: r.updated_at,
      status: r.status,
      progress: r.progress,
      manual_review: { ...this.reviewCounts.get(id) },
      config,
      state,
    };
  }
  list() {
    return (
      this.db
        .prepare("SELECT id FROM runs ORDER BY created_at DESC LIMIT 100")
        .all() as Row[]
    ).map((r) => {
      const run = this.run(r.id);
      return {
        ...run,
        state: run.state
          ? { totals: run.state.totals, now: run.state.now }
          : null,
      };
    });
  }
  deleteRun(id: string) {
    this.transaction(() => {
      if (!finishedRunStates.has(this.required(id).status))
        throw Object.assign(new Error("Only finished simulations can be deleted."), { status: 409 });
      this.db.prepare("DELETE FROM runs WHERE id=?").run(id);
    });
    this.reviewCounts.delete(id);
    return { id, deleted: true };
  }
  private meter(key: number): MeterState | undefined {
    const row = this.db.prepare("SELECT state_json FROM utilization_state WHERE run_id=?").get(key);
    if (row) return JSON.parse(String(row.state_json));
  }
  private saveMeter(key: number, state: MeterState) {
    this.db.prepare("INSERT OR REPLACE INTO utilization_state VALUES(?,?)").run(key, JSON.stringify(state));
  }
  utilization(id: string, after = 0): Utilization | null {
    if (!Number.isFinite(after) || after < 0) throw new Error("Invalid utilization cursor");
    const key = this.key(id);
    const state = this.meter(key);
    if (!state) return null;
    const samples = this.db.prepare(
      "SELECT at,used_json FROM utilization_samples WHERE run_id=? AND at>? ORDER BY at LIMIT 2048"
    ).all(key, after).map(row => ({ at: Number(row.at), used: JSON.parse(String(row.used_json)) }));
    return { resources: state.resources, summary: state.summary, samples };
  }
  status(id: string, status: string, progress: string): void {
    if (finishedRunStates.has(status)) {
      if (!this.db.isTransaction)
        return this.transaction(() => this.status(id, status, progress));
      const key = this.key(id);
      const state = this.meter(key);
      if (state && state.pending.at > (state.summary?.at ?? state.resources.start)) {
        state.summary = accumulate(state.resources, state.pending, state.summary);
        this.db.prepare("INSERT INTO utilization_samples VALUES(?,?,?)")
          .run(key, state.pending.at, JSON.stringify(state.pending.used));
        this.saveMeter(key, state);
      }
    }
    this.db
      .prepare("UPDATE runs SET status=?,progress=?,updated_at=? WHERE id=?")
      .run(status, progress, new Date().toISOString(), id);
  }
  config(id: string, config: Row) {
    this.db
      .prepare("UPDATE runs SET config_json=? WHERE id=?")
      .run(JSON.stringify(config), id);
  }
  appendOrders(id: string, rows: SimulationOrder[]) {
    this.transaction(() => this.insertOrders(id, rows));
  }
  lastRow(id: string): number {
    return (
      this.db
        .prepare(
          "SELECT COALESCE(MAX(source_row),0) AS n FROM orders WHERE run_id=?",
        )
        .get(this.key(id)) as Row
    ).n;
  }
  insertOrders(id: string, rows: SimulationOrder[]) {
    const key = this.key(id);
    const insert = this.db.prepare(
      "INSERT INTO orders(run_id,source_row,date,sku,store,quantity_micro,source_time,uom,order_reference) VALUES(?,?,?,?,?,?,?,?,?)",
    );
    for (const r of rows)
      insert.run(
        key,
        r.source_row,
        r.date,
        r.sku,
        r.store,
        r.quantity_micro,
        r.source_time,
        r.uom,
        r.order_reference,
      );
  }
  orders(
    id: string,
    date: string,
    first = 0,
    last = Number.MAX_SAFE_INTEGER,
  ): SimulationOrder[] {
    return this.db
      .prepare(
        "SELECT source_row,date,sku,store,quantity_micro,source_time,uom,order_reference FROM orders WHERE run_id=? AND date=? AND source_row BETWEEN ? AND ? ORDER BY store,sku,source_row",
      )
      .all(this.key(id), date, first, last) as unknown as SimulationOrder[];
  }
  init(id: string, release: Row, model: AsrsModel) {
    const key = this.key(id);
    this.db
      .prepare("UPDATE runs SET release_json=?,model_json=? WHERE id=?")
      .run(JSON.stringify(release), JSON.stringify(model), id);
    const insert = this.db.prepare(
      "INSERT INTO loads(run_id,id,sku,address,rack,crane,initial_micro,location) VALUES(?,?,?,?,?,?,?,?)",
    );
    for (const l of model.loads)
      insert.run(
        key,
        l.id,
        l.sku,
        l.address,
        l.rack,
        l.crane,
        l.initial,
        l.address,
      );
  }
  save(id: string, checkpoint: Row, summary: Row, config?: Row) {
    if (checkpoint.utilization) this.saveMeter(this.key(id), checkpoint.utilization);
    if (checkpoint.version === 3) {
      const key = this.key(id);
      if (!checkpoint.pool) {
        const update = this.db.prepare(
          "UPDATE loads SET revision=?,reserved_micro=? WHERE run_id=? AND id=?",
        );
        const model = JSON.parse(this.required(id, true).model_json);
        model.loads.forEach((l: Row, i: number) =>
          update.run(
            checkpoint.load_revisions[i],
            checkpoint.load_reserved[i],
            key,
            l.id,
          ),
        );
      }
      const supply = this.db.prepare(
        "INSERT INTO receiving(run_id,sku,quantity_micro,revision,reserved_micro) VALUES(?,?,?,?,?) ON CONFLICT(run_id,sku) DO UPDATE SET quantity_micro=excluded.quantity_micro,revision=excluded.revision,reserved_micro=excluded.reserved_micro WHERE revision<>excluded.revision OR reserved_micro<>excluded.reserved_micro OR quantity_micro<>excluded.quantity_micro",
      );
      for (const sku of Object.keys(checkpoint.receiving))
        supply.run(
          key,
          sku,
          checkpoint.receiving[sku],
          checkpoint.supply_revisions[sku] ?? 1,
          checkpoint.supply_reserved[sku] ?? 0,
        );
      this.db
        .prepare(
          "UPDATE device_actions SET status='obsolete' WHERE run_id=? AND status IN ('pending','retrying')",
        )
        .run(key);
      const action = this.db.prepare(
        "INSERT INTO device_actions(run_id,request_id,payload_json) VALUES(?,?,?) ON CONFLICT(run_id,request_id) DO UPDATE SET status=CASE WHEN device_actions.error='' THEN 'pending' ELSE 'retrying' END",
      );
      for (const value of summary.pending_actions ?? [])
        action.run(key, value.request_id, JSON.stringify(value));
    }
    this.db
      .prepare(
        "UPDATE runs SET checkpoint_json=?,summary_json=?,updated_at=?,config_json=COALESCE(?,config_json) WHERE id=?",
      )
      .run(
        JSON.stringify(checkpoint),
        JSON.stringify(summary),
        new Date().toISOString(),
        config ? JSON.stringify(config) : null,
        id,
      );
  }
  // Accelerated device work is committed with the batch checkpoint. An
  // instruction can be issued and completed within the same transaction.
  simulatedRecorder(id: string) {
    const key = this.key(id);
    const action = this.db.prepare(
      "INSERT INTO device_actions(run_id,request_id,payload_json,status,attempts) VALUES(?,?,?,'completed',1) ON CONFLICT(run_id,request_id) DO UPDATE SET attempts=attempts+1,status='completed',error=''",
    );
    const confirmation = this.db.prepare(
      "INSERT INTO confirmations VALUES(?,?,?,?,?,?)",
    );
    return (work: DeviceAction, hash: string, result: Row, actor: string) => {
      action.run(key, work.request_id, JSON.stringify(work));
      confirmation.run(
        key,
        work.request_id,
        hash,
        JSON.stringify(result),
        actor,
        new Date().toISOString(),
      );
    };
  }
  sink(id: string): SimulationSink {
    const key = this.key(id);
    const sample = this.db.prepare("INSERT INTO utilization_samples VALUES(?,?,?)");
    const event = this.db.prepare(
        `INSERT INTO events(run_id,${eventFields.join(",")}) VALUES(${Array(
          eventFields.length + 1,
        )
          .fill("?")
          .join(",")})`,
      ),
      review = this.db.prepare(
        "INSERT INTO manual_reviews(run_id,source_row,event_sequence) VALUES(?,?,?)",
      ),
      updateLoad = this.db.prepare(
        "UPDATE loads SET quantity_micro=?,location=? WHERE run_id=? AND id=?",
      ),
      trackedLoad = this.db.prepare(
        "UPDATE loads SET quantity_micro=?,location=?,revision=?,reserved_micro=?,lot=?,tote_id=?,previous_tote_id=?,slot_id=?,zone_id=?,mode=?,location_rule=?,address=?,rack=?,crane=? WHERE run_id=? AND id=?",
      ),
      receiving = this.db.prepare(
        "INSERT INTO receiving(run_id,sku,quantity_micro) VALUES(?,?,?) ON CONFLICT(run_id,sku) DO UPDATE SET quantity_micro=quantity_micro+excluded.quantity_micro",
      ),
      line = this.db.prepare(
        "UPDATE orders SET fulfilled_micro=fulfilled_micro+?,status=?,shortage_micro=? WHERE run_id=? AND source_row=?",
      ),
      cycle = this.db.prepare("INSERT INTO cycles VALUES(?,?,?,?,?,?)"),
      saveTask = this.db.prepare(
        "INSERT INTO station_tasks(run_id,id,state,station_id,payload_json) VALUES(?,?,?,?,?) ON CONFLICT(run_id,id) DO UPDATE SET state=excluded.state,payload_json=excluded.payload_json",
      );
    return {
      sample: ({ at, used }) => { sample.run(key, at, JSON.stringify(used)); },
      task: (task) => {
        const save = () =>
          saveTask.run(
            key,
            task.id,
            task.state,
            task.station_id,
            JSON.stringify(task),
          );
        if (this.batchedTasks) this.batchedTasks.set(task.id, save);
        else save();
      },
      event: (r) => {
        event.run(
          key,
          ...eventFields.map((field) =>
            Object.hasOwn(eventDefaults, field)
              ? (r[field] ?? eventDefaults[field])
              : r[field],
          ),
        );
        if (r.kind === "MANUAL_REVIEW_REQUIRED") {
          review.run(key, r.source_row, r.sequence);
          this.reviewCounts.delete(id);
        }
        if (r.load_id && r.zone_id) {
          const empty = r.kind === "EMPTY_REMOVED" || !r.slot_id;
          trackedLoad.run(
            r.load_balance_micro,
            r.load_location,
            r.tote_revision,
            r.load_reserved_micro,
            empty ? "" : r.tote_lot,
            empty ? "" : r.tote_id,
            r.kind === "EMPTY_REMOVED" ? r.tote_id : r.previous_tote_id,
            empty ? "" : r.slot_id,
            r.zone_id,
            r.mode,
            r.location_rule,
            empty ? "" : r.address,
            empty ? "" : r.rack,
            r.assigned_crane,
            key,
            r.load_id,
          );
        } else if (r.load_id)
          updateLoad.run(r.load_balance_micro, r.load_location, key, r.load_id);
        if (r.receiving_delta_micro)
          receiving.run(key, r.sku, r.receiving_delta_micro);
      },
      line: (sourceRow, quantity, status, shortage = 0) => {
        line.run(quantity, status, shortage, key, sourceRow);
      },
      cycle: (r) => {
        const { phases, ...record } = r;
        cycle.run(
          key,
          r.id,
          r.crane,
          r.start,
          r.end,
          JSON.stringify({ ...record, origin: phases[0].origin }),
        );
      },
    };
  }
  page(id: string, kind: string, query: Row): Row {
    const key = this.key(id);
    const limit = Math.min(
        5000,
        Math.max(1, Math.trunc(Number(query.limit) || 100)),
      ),
      after = Math.max(0, Math.trunc(Number(query.after) || 0));
    if (!Number.isSafeInteger(after)) throw new Error("Invalid cursor");
    const args: (string | number)[] = [key, after];
    if (kind === "events" || kind === "sku-movements") {
      const skuMovements = kind === "sku-movements";
      let where = "run_id=? AND sequence>?";
      if (skuMovements) {
        if (
          query.movement &&
          !Object.hasOwn(skuMovementKinds, String(query.movement))
        )
          throw new Error(
            "Choose consume, replenish or return for the SKU movement filter",
          );
        const kinds = query.movement
          ? skuMovementKinds[String(query.movement)]
          : Object.values(skuMovementKinds).flat();
        where += ` AND kind IN (${kinds.map(() => "?").join(",")})`;
        args.push(...kinds);
      }
      for (const key of ["sku", "source_row", "kind"])
        if (query[key]) {
          where += ` AND ${key}=?`;
          args.push(String(query[key]));
        }
      const latest = query.latest === "1";
      let rows = this.db
        .prepare(
          `SELECT ${eventFields.join(",")},(SELECT json_extract(payload_json,'$.kind') FROM cycles WHERE cycles.run_id=events.run_id AND cycles.id=events.cycle_id) AS _cycle_kind${skuMovements ? ",(SELECT COALESCE(SUM(initial_micro),0) FROM loads WHERE loads.run_id=events.run_id AND loads.sku=events.sku) AS initial_sku_micro" : ""} FROM events WHERE ${where} ORDER BY sequence ${latest ? "DESC" : "ASC"} LIMIT ?`,
        )
        .all(...args, limit) as Row[];
      if (latest) rows.reverse();
      let activeKinds: Map<string, string> | undefined;
      rows = rows.map((row) => {
        const { _cycle_kind, ...event } = row;
        let cycleKind =
          _cycle_kind ||
          (row.kind === "ORDER_OUT"
            ? "pick"
            : [
                  "REPLENISH_IN",
                  "RETURN_PUTAWAY",
                  "REFILL_CONFIRMED",
                  "REPLACEMENT_PACKED",
                ].includes(row.kind)
              ? "refill"
              : "");
        if (!cycleKind && row.cycle_id) {
          if (!activeKinds) {
            const saved = this.db
              .prepare("SELECT checkpoint_json FROM runs WHERE pk=?")
              .get(key) as Row;
            const checkpoint = saved.checkpoint_json
              ? JSON.parse(saved.checkpoint_json)
              : {};
            activeKinds = new Map(
              (checkpoint.cranes ?? [])
                .filter((c: Row) => c.cycle)
                .map((c: Row) => [c.cycle.id, c.cycle.kind]),
            );
          }
          cycleKind = activeKinds.get(row.cycle_id);
        }
        const type =
          cycleKind === "pick"
            ? "delivery"
            : cycleKind === "refill"
              ? "replenishment"
              : "";
        return {
          ...event,
          task_type: type,
          task_id: type ? createTaskId(type, `${id}-${row.cycle_id}`) : "",
        };
      });
      if (skuMovements)
        rows = rows.map((row) => ({
          ...row,
          movement_type:
            row.kind === "ORDER_OUT"
              ? "consume"
              : row.kind === "RETURN_IN"
                ? "return"
                : "replenish",
          sku_before_micro: row.sku_balance_micro - row.delta_micro,
          sku_after_micro: row.sku_balance_micro,
          consumed_micro: row.kind === "ORDER_OUT" ? row.quantity_micro : 0,
          replenished_micro: [
            "REPLENISH_IN",
            "RETURN_PUTAWAY",
            "REFILL_CONFIRMED",
            "REPLACEMENT_PACKED",
          ].includes(row.kind)
            ? row.quantity_micro
            : 0,
          returned_micro: row.kind === "RETURN_IN" ? row.quantity_micro : 0,
          tote_before_micro: row.load_id
            ? row.load_balance_micro - row.load_delta_micro
            : null,
          tote_after_micro: row.load_id ? row.load_balance_micro : null,
        }));
      return {
        rows,
        next_after: rows.at(-1)?.sequence ?? after,
        done: rows.length < limit,
      };
    }
    if (kind === "manual-review") {
      let where = "m.run_id=? AND m.source_row>?";
      if (query.sku) {
        where += " AND o.sku=?";
        args.push(String(query.sku));
      }
      if (query.status) {
        if (!["open", "handed_off"].includes(query.status))
          throw new Error("Unknown manual review status");
        where += " AND m.status=?";
        args.push(String(query.status));
      }
      const rows: Row[] = (
        this.db
          .prepare(
            `SELECT m.source_row,m.event_sequence,m.status,m.handed_off_by,m.handed_off_at,m.note,
          o.date,o.source_time,o.order_reference,o.store,o.sku,o.quantity_micro,o.uom,e.reason,e.simulation_time_local
          FROM manual_reviews m JOIN orders o ON m.run_id=o.run_id AND m.source_row=o.source_row
          JOIN events e ON m.run_id=e.run_id AND m.event_sequence=e.sequence
          WHERE ${where} ORDER BY m.source_row LIMIT ?`,
          )
          .all(...args, limit) as Row[]
      ).map((r) => ({ ...r, review_id: reviewId(id, r.source_row) }));
      return {
        rows,
        next_after: rows.at(-1)?.source_row ?? after,
        done: rows.length < limit,
      };
    }
    if (kind === "orders") {
      let where = "run_id=? AND source_row>?";
      for (const key of ["sku", "status", "date"])
        if (query[key]) {
          where += ` AND ${key}=?`;
          args.push(String(query[key]));
        }
      const rows: Row[] = (
        this.db
          .prepare(
            `SELECT * FROM orders WHERE ${where} ORDER BY source_row LIMIT ?`,
          )
          .all(...args, limit) as Row[]
      ).map((row) => ({
        ...row,
        remaining_micro:
          Math.max(0, row.quantity_micro) -
          (row.quantity_micro > 0 ? row.fulfilled_micro : 0),
        run_id: id,
      }));
      return {
        rows,
        next_after: rows.at(-1)?.source_row ?? after,
        done: rows.length < limit,
      };
    }
    throw new Error("Unknown simulation data view");
  }
  handoff(id: string, sourceRow: number, note: string, actor: string) {
    if (!Number.isSafeInteger(sourceRow) || sourceRow < 1)
      throw new Error("A positive source_row is required");
    const handed_off_at = new Date().toISOString();
    const update = this.db
      .prepare(
        `UPDATE manual_reviews SET status='handed_off',handed_off_at=?,handed_off_by=?,note=?
      WHERE run_id=? AND source_row=? AND status='open'`,
      )
      .run(handed_off_at, actor, note, this.key(id), sourceRow);
    if (!update.changes)
      throw new WorkflowConflict("Review is missing or already handed off");
    this.reviewCounts.delete(id);
    return {
      review_id: reviewId(id, sourceRow),
      source_row: sourceRow,
      status: "handed_off",
      handed_off_at,
      handed_off_by: actor,
      note,
    };
  }
  confirmation(id: string, request: string): Row | undefined {
    return this.db
      .prepare("SELECT * FROM confirmations WHERE run_id=? AND request_id=?")
      .get(this.key(id), request) as Row | undefined;
  }
  eventCursor(id: string): number {
    return (
      this.db
        .prepare(
          "SELECT COALESCE(MAX(sequence),0) AS cursor FROM events WHERE run_id=?",
        )
        .get(this.key(id)) as Row
    ).cursor;
  }
  confirmed(
    id: string,
    request: string,
    hash: string,
    result: Row,
    actor: string,
  ) {
    this.db
      .prepare("INSERT INTO confirmations VALUES(?,?,?,?,?,?)")
      .run(
        this.key(id),
        request,
        hash,
        JSON.stringify(result),
        actor,
        new Date().toISOString(),
      );
    this.db
      .prepare(
        "UPDATE device_actions SET status='completed',error='' WHERE run_id=? AND request_id=?",
      )
      .run(this.key(id), request);
  }
  tasks(id: string, query: Row = {}) {
    const limit = Math.min(
      500,
      Math.max(1, Math.trunc(Number(query.limit) || 100)),
    );
    const after = Number(query.after || 0);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new Error("Invalid task cursor");
    const rows = (
      this.db
        .prepare(
          "SELECT * FROM station_tasks WHERE run_id=? AND sequence>? AND (?='' OR station_id=?) AND (?='' OR state=?) ORDER BY sequence LIMIT ?",
        )
        .all(
          this.key(id),
          after,
          query.station_id || "",
          query.station_id || "",
          query.state || "",
          query.state || "",
          limit,
        ) as Row[]
    ).map((r) => ({ ...JSON.parse(r.payload_json), sequence: r.sequence }));
    return {
      rows,
      next_after: rows.at(-1)?.sequence ?? after,
      done: rows.length < limit,
    };
  }
  station(id: string, station: string) {
    const r = this.db
      .prepare(
        "SELECT payload_json FROM station_tasks WHERE run_id=? AND station_id=? AND state<>'completed' ORDER BY sequence DESC LIMIT 1",
      )
      .get(this.key(id), station) as Row | undefined;
    return { task: r ? JSON.parse(r.payload_json) : null };
  }
  supply(id: string, query: Row = {}) {
    return (
      this.db
        .prepare(
          "SELECT sku,quantity_micro,reserved_micro,quantity_micro-reserved_micro AS available_micro,revision FROM receiving WHERE run_id=? AND (?='' OR sku=?) ORDER BY sku",
        )
        .all(this.key(id), query.sku || "", query.sku || "") as Row[]
    ).map((r) => ({ ...r, id: `RECEIVING:${r.sku}` }));
  }
  actions(id: string) {
    return (
      this.db
        .prepare(
          "SELECT * FROM device_actions WHERE run_id=? ORDER BY rowid DESC LIMIT 100",
        )
        .all(this.key(id)) as Row[]
    ).map((r) => ({
      ...JSON.parse(r.payload_json),
      status: r.status,
      attempts: r.attempts,
      error: r.error,
    }));
  }
  actionAttempt(id: string, request: string, error: string) {
    this.db
      .prepare(
        "UPDATE device_actions SET attempts=attempts+1,error=?,status=? WHERE run_id=? AND request_id=? AND status IN ('pending','retrying')",
      )
      .run(error, error ? "retrying" : "pending", this.key(id), request);
  }
  stock(id: string, query: Row): Row[] {
    return (
      this.db
        .prepare(
          "SELECT l.*,COALESCE(r.quantity_micro,0) AS receiving_micro FROM loads l LEFT JOIN receiving r ON r.run_id=l.run_id AND r.sku=l.sku WHERE l.run_id=? AND (?='' OR l.sku=?) ORDER BY l.sku,l.id",
        )
        .all(this.key(id), query.sku || "", query.sku || "") as Row[]
    ).map((row) => ({
      ...row,
      available_micro:
        row.zone_id && row.location !== row.address
          ? 0
          : row.quantity_micro - row.reserved_micro,
      run_id: id,
    }));
  }
}
