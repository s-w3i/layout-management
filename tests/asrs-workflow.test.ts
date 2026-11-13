import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AsrsEngine, type SimulationSink } from "../server/asrs-engine.js";
import { AsrsDatabase } from "../server/asrs-database.js";
import { AsrsService } from "../server/asrs-worker.js";
import {
  asrsSettings,
  asrsEngineVersion,
  type AsrsModel,
  type SimulationOrder,
} from "../shared/asrs.js";
import type {
  TaskCommand,
  ReceiptCommand,
  DeviceAction,
} from "../shared/asrs-workflow.js";
import type { Row } from "../shared/model.js";

const U = 1_000_000;
const model: AsrsModel = {
  loads: [
    {
      id: "TOTE-1",
      sku: "A",
      address: "R1/L1/S1",
      rack: "R1",
      crane: "C1",
      position: [0, 0, 0],
      initial: 10 * U,
    },
  ],
  cranes: [{ id: "C1", workstation: "WS1", home: [0, 0, 0], rows: [0] }],
  buffers: { A: 3 * U },
  warnings: [],
};
const order = (
  source_row: number,
  quantity: number,
  date = "2023-01-03",
): SimulationOrder => ({
  source_row,
  quantity_micro: quantity * U,
  date,
  sku: "A",
  store: "STORE",
  source_time: "08:15:00",
  uom: "EA",
  order_reference: `ORDER-${source_row}`,
});
const settings = asrsSettings({
  picking_seconds: 0,
  replenishment_lead_seconds: 0,
});
function fixture(
  orders = [order(2, 12)],
  supply = 12 * U,
  warehouseModel = model,
) {
  const events: Row[] = [],
    tasks: Row[] = [],
    lines = new Map<number, Row>();
  const sink: SimulationSink = {
    event: (r) => events.push(structuredClone(r)),
    task: (r) => tasks.push(structuredClone(r)),
    cycle: () => {},
    line: (row, quantity, status) =>
      lines.set(row, {
        quantity: (lines.get(row)?.quantity ?? 0) + quantity,
        status,
      }),
  };
  const dates = [...new Set(orders.map((l) => l.date))].sort();
  const engine = new AsrsEngine(
    warehouseModel,
    dates,
    settings,
    (d) => orders.filter((l) => l.date === d),
    sink,
    undefined,
    { run_id: "RUN", execution_mode: "external", supply_stock: { A: supply } },
  );
  return { engine, events, tasks, lines, sink, orders, dates };
}
function next(engine: AsrsEngine): DeviceAction | undefined {
  for (let i = 0; i < 1000; i++) {
    engine.refreshActions();
    if (engine.actions().length) return engine.actions()[0];
    if (!Number.isFinite(engine.nextTime)) return;
    engine.step();
    engine.snapshot();
  }
  throw new Error("Scheduler did not reach a command boundary");
}
function apply(engine: AsrsEngine, action: DeviceAction) {
  const result =
    action.route === "receipts"
      ? engine.receipt(action.body as ReceiptCommand, "test-device")
      : engine.command(
          action.task_id,
          action.body as TaskCommand,
          "test-device",
        );
  engine.refreshActions();
  engine.snapshot();
  return result;
}
function finish(engine: AsrsEngine) {
  for (let i = 0; i < 10000 && !engine.finished; i++) {
    const action = next(engine);
    assert.ok(action || engine.finished, "Unexpected blocked work");
    if (action) apply(engine, action);
  }
  assert.equal(engine.finished, true);
}

test("confirmed picks and finite-source refills reconcile, including split source lines and all dates queued at Start", () => {
  const f = fixture(
    [order(2, 8), order(3, 4, "2023-03-02"), order(4, -2), order(5, 0)],
    12 * U,
  );
  finish(f.engine);
  assert.equal(f.engine.totals.outbound, 12 * U);
  assert.equal(f.engine.totals.inbound, 0, "A refill must not invent supply");
  assert.equal(f.engine.totals.return_quantity, 2 * U);
  assert.equal(f.engine.snapshot().onhand_micro, 12 * U);
  assert.equal(f.lines.get(2)?.quantity, 8 * U);
  assert.equal(f.lines.get(3)?.quantity, 4 * U);
  assert.equal(f.lines.get(3)?.status, "completed");
  assert.ok(
    f.engine.now < 1,
    "Historical calendar gaps must not delay the queue",
  );
  assert.ok(f.events.some((e) => e.kind === "REFILL_CONFIRMED"));
  const refill = f.tasks.find(
    (t) => t.kind === "refill" && t.state === "completed",
  );
  assert.ok(refill?.lines.length);
  assert.equal(
    refill.supply_before_micro - refill.supply_after_micro,
    refill.confirmed_micro,
  );
  assert.ok(
    f.events
      .filter((e) => e.kind === "ORDER_OUT")
      .every(
        (e) =>
          e.actor === "test-device" &&
          e.request_id &&
          e.source_time === "08:15:00",
      ),
  );
  assert.equal(
    f.events.reduce((n, e) => n + e.delta_micro, 0),
    f.engine.snapshot().onhand_micro,
  );
  assert.equal(
    f.events.reduce((n, e) => n + e.reserved_delta_micro, 0),
    0,
  );
});

test("reservation, movement and verification keep quantity unchanged; only pick confirmation deducts it", () => {
  const f = fixture([order(2, 4)]);
  let action = next(f.engine)!;
  assert.equal(f.engine.loads["TOTE-1"].reserved, 4 * U);
  while (!action.route.endsWith("confirm-pick")) {
    assert.equal(f.engine.loads["TOTE-1"].quantity, 10 * U);
    apply(f.engine, action);
    action = next(f.engine)!;
  }
  assert.equal(f.engine.loads["TOTE-1"].quantity, 10 * U);
  const result = apply(f.engine, action);
  assert.ok("tote_quantity" in result);
  assert.equal(result.tote_quantity, "6");
  assert.equal(f.engine.loads["TOTE-1"].reserved, 0);
  assert.equal(f.lines.get(2)?.status, "completed");
  assert.equal(
    f.engine.totals.cycles,
    0,
    "Order fulfillment precedes transport completion",
  );
  finish(f.engine);
  assert.equal(f.engine.loads["TOTE-1"].location, "R1/L1/S1");
});

test("count discrepancy is blocked, adjusted separately, reverified and partially picked without fabricating fulfillment", () => {
  const f = fixture([order(2, 8)]);
  let action = next(f.engine)!;
  while (!action.route.endsWith("verify-stock")) {
    apply(f.engine, action);
    action = next(f.engine)!;
  }
  apply(f.engine, {
    ...action,
    body: { ...action.body, observed_quantity: "5" } as TaskCommand,
  });
  const task = f.engine.tasks[action.task_id];
  assert.equal(task.state, "blocked");
  assert.equal(f.engine.actions().length, 0);
  assert.equal(f.engine.loads[task.tote_id].quantity, 10 * U);
  f.engine.command(
    task.id,
    {
      command: "resolve-exception",
      request_id: "count-1",
      reason: "Verified count correction",
      station_id: task.station_id,
      tote_id: task.tote_id,
      sku: task.sku,
      expected_task_revision: task.revision,
      expected_tote_revision: f.engine.loads[task.tote_id].revision,
      resolution: "adjust_count",
      observed_quantity: "5",
    },
    "supervisor",
  );
  assert.equal(f.engine.totals.adjustments, -5 * U);
  assert.equal(task.requested_micro, 5 * U);
  action = next(f.engine)!;
  assert.ok(action.route.endsWith("verify-stock"));
  apply(f.engine, action);
  action = next(f.engine)!;
  apply(f.engine, {
    ...action,
    body: {
      ...action.body,
      lines: [{ source_row: 2, picked_quantity: "3" }],
      remaining_quantity: "2",
    } as TaskCommand,
  });
  assert.equal(f.lines.get(2)?.quantity, 3 * U);
  assert.equal(f.lines.get(2)?.status, "pending");
  finish(f.engine);
  assert.equal(f.lines.get(2)?.quantity, 8 * U);
});

test("empty supply waits without failing and a receipt allows work to resume", () => {
  const f = fixture([order(2, 12)], 0);
  for (let i = 0; i < 100; i++) {
    const action = next(f.engine);
    if (!action) break;
    apply(f.engine, action);
  }
  assert.equal(f.engine.finished, false);
  assert.ok(f.engine.snapshot().waiting_for_supply > 0);
  assert.equal(f.engine.totals.outbound, 10 * U);
  f.engine.receipt(
    {
      request_id: "receipt-1",
      reason: "Incoming stock",
      sku: "A",
      quantity: "12",
      source_reference: "GR-1",
      expected_source_revision: f.engine.supplyRevisions.A,
    },
    "receiving",
  );
  finish(f.engine);
  assert.equal(f.engine.totals.outbound, 12 * U);
  assert.equal(f.engine.totals.inbound, 12 * U);
});

test("waiting checkpoints retain exact command IDs, revisions and stock reservations", () => {
  const f = fixture();
  const action = next(f.engine)!;
  const saved = JSON.parse(JSON.stringify(f.engine.checkpoint()));
  const recovered = new AsrsEngine(
    model,
    f.dates,
    settings,
    (d) => f.orders.filter((l) => l.date === d),
    f.sink,
    saved,
  );
  assert.deepEqual(recovered.actions(), [action]);
  assert.deepEqual(recovered.stock(), f.engine.stock());
  finish(recovered);
  assert.equal(recovered.totals.outbound, 12 * U);
});

test("a partial refill retains its unfilled work even when the partial quantity exceeds the buffer", () => {
  const f = fixture();
  let action = next(f.engine)!;
  while (!action.route.endsWith("confirm-refill")) {
    apply(f.engine, action);
    action = next(f.engine)!;
  }
  assert.equal(f.engine.tasks[action.task_id].requested_micro, 10 * U);
  apply(f.engine, {
    ...action,
    body: {
      ...action.body,
      added_quantity: "4",
      resulting_quantity: "4",
    } as TaskCommand,
  });
  const firstRefill = action.task_id;
  for (let i = 0; i < 100; i++) {
    action = next(f.engine)!;
    assert.ok(action);
    const task = f.engine.tasks[action.task_id];
    if (task.kind === "refill" && task.id !== firstRefill) {
      assert.equal(task.requested_micro, 6 * U);
      break;
    }
    apply(f.engine, action);
  }
  finish(f.engine);
  assert.equal(f.engine.totals.outbound, 12 * U);
  assert.equal(f.engine.totals.inbound, 0);
});

test("independent cranes reconcile shared supply reservations and revised refill instructions", () => {
  const parallel = structuredClone(model);
  parallel.loads.push({
    ...parallel.loads[0],
    id: "TOTE-2",
    crane: "C2",
    address: "R2/L1/S1",
  });
  parallel.cranes.push({ ...parallel.cranes[0], id: "C2", workstation: "WS2" });
  const f = fixture(
    [order(2, 12), { ...order(3, 12), store: "STORE-2" }],
    24 * U,
    parallel,
  );
  finish(f.engine);
  assert.equal(f.engine.totals.outbound, 24 * U);
  assert.equal(f.engine.totals.inbound, 0);
  assert.ok(f.engine.cranes.every((c) => c.cycles > 0));
  assert.equal(f.engine.supplyReserved.A, 0);
  assert.equal(f.engine.snapshot().onhand_micro, 20 * U);
});

test("blocked travel freezes its position and retains its remaining travel time after recovery", () => {
  const moving = structuredClone(model);
  moving.loads[0].position = [10, 0, 0];
  const f = fixture([order(2, 4)], 4 * U, moving);
  f.engine.step();
  f.engine.advanceClock(1);
  const task = Object.values(f.engine.tasks)[0];
  const identity = () => ({
    station_id: task.station_id,
    tote_id: task.tote_id,
    sku: task.sku,
    expected_task_revision: task.revision,
    expected_tote_revision: f.engine.loads[task.tote_id].revision,
  });
  const remaining = f.engine.nextTime - f.engine.now;
  f.engine.command(
    task.id,
    {
      ...identity(),
      command: "report-exception",
      request_id: "motor-failure",
      reason: "Motor stopped",
      code: "MOTOR_STOP",
    },
    "equipment",
  );
  const stoppedPosition = f.engine.snapshot().cranes[0].position;
  f.engine.advanceClock(31);
  assert.deepEqual(f.engine.snapshot().cranes[0].position, stoppedPosition);
  assert.equal(f.engine.snapshot().cranes[0].phase, undefined);
  f.engine.command(
    task.id,
    {
      ...identity(),
      command: "resolve-exception",
      request_id: "motor-recovered",
      reason: "Motor recovered",
      resolution: "retry",
    },
    "equipment",
  );
  assert.ok(Math.abs(f.engine.nextTime - f.engine.now - remaining) < 1e-9);
  assert.deepEqual(f.engine.snapshot().cranes[0].position, stoppedPosition);
  finish(f.engine);
  assert.equal(f.engine.totals.outbound, 4 * U);
});

test("service retries are idempotent and failed commits restore database and engine memory", async () => {
  const folder = mkdtempSync(join(tmpdir(), "confirmed-service-")),
    path = join(folder, "asrs.sqlite");
  const db = new AsrsDatabase(path),
    dates = ["2023-01-03"];
  const id = db.create({}).id;
  const config = {
    dates,
    settings,
    workflow: {
      run_id: id,
      execution_mode: "external",
      supply_stock: { A: 4 * U },
    },
    execution_mode: "external",
    engine_version: asrsEngineVersion,
    input_line_count: 1,
    time_zone: "UTC",
  };
  db.appendOrders(id, [order(2, 4)]);
  db.transaction(() => {
    db.init(id, {}, model);
    db.config(id, config);
    const engine = new AsrsEngine(
      model,
      dates,
      settings,
      (d) => db.orders(id, d),
      db.sink(id),
      undefined,
      config.workflow as any,
    );
    db.save(id, engine.checkpoint(), engine.snapshot());
    db.status(id, "ready", "fixture");
  });
  db.db.close();
  const service = new AsrsService(path),
    inspect = new AsrsDatabase(path);
  try {
    service.control(id, { action: "resume" });
    let action: DeviceAction | undefined;
    for (let i = 0; i < 500; i++) {
      action = service.snapshot(id).state.pending_actions[0];
      if (action?.route.endsWith("confirm-pick")) break;
      if (action)
        service.command(
          id,
          action.task_id,
          action.route.split("/").at(-1)!,
          action.body,
          "client",
        );
      await delay(5);
    }
    assert.ok(action?.route.endsWith("confirm-pick"));
    const before = service.snapshot(id);
    for (const [index, invalid] of [
      { station_id: "WRONG" },
      { expected_tote_revision: -1 },
      {
        lines: [{ source_row: 2, picked_quantity: "5" }],
        remaining_quantity: "5",
      },
      {
        lines: [{ source_row: 2, picked_quantity: "-1" }],
        remaining_quantity: "11",
      },
    ].entries()) {
      assert.throws(() =>
        service.command(
          id,
          action!.task_id,
          "confirm-pick",
          { ...action!.body, ...invalid, request_id: `invalid-${index}` },
          "client",
        ),
      );
      assert.equal(service.snapshot(id).stock[0].quantity_micro, 10 * U);
      assert.equal(service.run(id).state.totals.outbound, 0);
    }
    inspect.db.exec(
      "CREATE TRIGGER fail_confirmation BEFORE INSERT ON confirmations BEGIN SELECT RAISE(ABORT,'injected commit failure'); END;",
    );
    assert.throws(
      () =>
        service.command(
          id,
          action!.task_id,
          "confirm-pick",
          action!.body,
          "client",
        ),
      /injected/,
    );
    assert.equal(
      service.snapshot(id).stock[0].quantity_micro,
      before.stock[0].quantity_micro,
    );
    assert.equal(service.run(id).state.totals.outbound, 0);
    inspect.db.exec("DROP TRIGGER fail_confirmation");
    const result = service.command(
      id,
      action!.task_id,
      "confirm-pick",
      action!.body,
      "client",
    );
    assert.ok("tote_quantity" in result);
    assert.equal(result.tote_quantity, "6");
    assert.deepEqual(
      service.command(
        id,
        action!.task_id,
        "confirm-pick",
        action!.body,
        "client",
      ),
      result,
    );
    assert.throws(
      () =>
        service.command(
          id,
          action!.task_id,
          "confirm-pick",
          { ...action!.body, reason: "different" },
          "client",
        ),
      /different body/,
    );
    assert.equal(service.snapshot(id).state.totals.outbound, 4 * U);
    service.control(id, { action: "pause" });
    const paused = service.snapshot(id).state.now;
    await delay(30);
    assert.equal(service.snapshot(id).state.now, paused);
  } finally {
    inspect.db.close();
    service.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
