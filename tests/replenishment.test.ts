import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { publishedTotes } from "./tote-fixture.js";
import { buildPutawayModel, compatible } from "../shared/putaway.js";
import {
  defaultAsrsSettings as settings,
  buildAsrsModel,
  type SimulationOrder,
  type AsrsModel,
} from "../shared/asrs.js";
import { AsrsEngine } from "../server/asrs-engine.js";
import type { Row } from "../shared/model.js";
import type { TaskCommand } from "../shared/asrs-workflow.js";
import { TotePool } from "../server/tote-pool.js";

const U = 1_000_000,
  date = "2026-01-05";
function fixture(manual = false, three = false) {
  const path = mkdtempSync(join(tmpdir(), "replenishment-"));
  try {
    return publishedTotes(path, manual, three).release;
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}
function drive(
  model: AsrsModel,
  orders: [string, number][],
  stock: Record<string, number>,
  recover = false,
) {
  const lines: SimulationOrder[] = orders.map(([sku, q], i) => ({
    sku,
    date,
    store: "store",
    source_row: i + 1,
    quantity_micro: q * U,
    order_reference: "order" + i,
    source_time: "",
    uom: "EA",
  }));
  const events: Row[] = [];
  const init = (saved?: Row) =>
    new AsrsEngine(
      model,
      [date],
      settings,
      () => lines,
      {
        event(e) {
          events.push(e);
        },
        cycle() {},
        line() {},
      },
      saved,
      { run_id: "test", execution_mode: "external", supply_stock: stock },
    );
  let e = init();
  const run = () => {
    for (let i = 0; i < 1000 && !e.finished; i++) {
      e.refreshActions();
      const action = e.actions()[0];
      if (action) {
        if (recover) e = init(JSON.parse(JSON.stringify(e.checkpoint())));
        const body = action.body as TaskCommand;
        assert.throws(
          () =>
            e.command(action.task_id, { ...body, slot_id: "WRONG" }, "test"),
          /does not match/,
        );
        assert.throws(
          () =>
            e.command(action.task_id, { ...body, tote_id: "WRONG" }, "test"),
          /does not match/,
        );
        if (body.command === "confirm-replacement") {
          assert.notEqual(body.tote_id, body.previous_tote_id);
          assert.equal(
            e.stock().find((l: Row) => l.tote_id === body.tote_id)!
              .available_micro,
            0,
          );
          const before = JSON.stringify(e.checkpoint());
          for (const invalid of [
            { lot: "wrong" },
            { previous_tote_id: body.tote_id },
            { added_quantity: "1" },
            { gross_weight_kg: -1 },
            { sku: "OTHER" },
            ...(e.tasks[action.task_id].mode === "asrs"
              ? [{ gross_weight_kg: 999 }]
              : []),
          ]) {
            const attempt = init(JSON.parse(before));
            assert.throws(() =>
              attempt.command(action.task_id, { ...body, ...invalid }, "test"),
            );
          }
        }
        e.command(action.task_id, body, "test");
      } else if (Number.isFinite(e.nextTime)) e.step();
      else break;
      const inventory =
        e.stock().reduce((s, l) => s + l.quantity_micro, 0) +
        e.supply().reduce((s, l) => s + l.quantity_micro, 0);
      assert.equal(inventory, e.snapshot().onhand_micro);
      if (!model.putaway) continue;
      const all = Object.values(e.pool!.state.allocations);
      const ids = [
        ...e.pool!.state.empty,
        ...all.map((h) => h.barcode).filter(Boolean),
      ];
      assert.equal(ids.length, model.loads.length + model.cranes.length);
      assert.equal(ids.length, new Set(ids).size);
      const slots = all.map((h) => h.slot).filter((i) => i !== null);
      assert.equal(slots.length, new Set(slots).size);
    }
    return e;
  };
  return { events, run };
}
for (const manual of [false, true])
  test(
    "Published " +
      (manual ? "AMR shelves" : "ASRS grid") +
      " supports tracked dynamic and fixed exchanges with checkpoint recovery",
    () => {
      const release = fixture(manual);
      for (const rule of ["dynamic", "fixed"] as const)
        for (const reverse of manual ? [false] : [false, true]) {
          const model = buildPutawayModel(
            release,
            settings,
            rule,
            manual
              ? {}
              : reverse
                ? { Z1: "manual", Z2: "asrs" }
                : { Z1: "asrs", Z2: "manual" },
          );
          const a = model.loads[0],
            b = model.loads[1];
          const { run, events } = drive(
            model,
            [
              ["A", 23],
              ["B", 10],
            ],
            { A: 20 * U, B: 10 * U },
            true,
          );
          const e = run();
          assert.ok(e.finished);
          assert.equal(e.totals.completed, 2);
          assert.equal(e.totals.outbound, 33 * U);
          assert.equal(e.totals.replenishments, 3);
          assert.equal(e.storage.A, 7 * U);
          assert.equal(e.storage.B, 10 * U);
          assert.equal(
            e.supply().reduce((n, r) => n + r.quantity_micro, 0),
            0,
          );
          const removed = events.filter((r) => r.kind === "EMPTY_REMOVED");
          assert.equal(removed.length, 3);
          assert.equal(
            events.filter(
              (r) => r.kind === "TOTE_RETURN" && r.load_balance_micro === 0,
            ).length,
            0,
          );
          const placed = events.filter((r) => r.kind === "PUTAWAY_CONFIRMED");
          assert.equal(placed.length, 3);
          assert.ok(
            placed.every((r) =>
              removed.some(
                (old) =>
                  old.tote_id === r.previous_tote_id &&
                  old.sku === r.sku &&
                  old.sequence < r.sequence &&
                  r.tote_id !== old.tote_id,
              ),
            ),
          );
          assert.ok(placed.every((r) => r.location_rule === rule));
          assert.ok(
            placed.every(
              (r) => r.mode === model.putaway!.zones[r.zone_id].mode,
            ),
          );
          if (rule === "fixed")
            assert.ok(
              placed.every(
                (r) =>
                  r.to_location === (r.sku === "A" ? a.address : b.address),
              ),
            );
          assert.ok(
            placed
              .filter((r) => r.sku === "A")
              .every((r) => r.zone_id === "Z1"),
          );
          if (!manual && rule === "dynamic")
            assert.notEqual(
              placed.find((r) => r.sku === "A")!.to_location,
              a.address,
            );
          assert.ok(
            placed.some((r) =>
              removed.some((old) => old.tote_id === r.tote_id),
            ),
          );
          assert.equal(
            events.filter((r) => r.kind === "REFILL_CONFIRMED").length,
            0,
          );
        }
    },
  );
test("Three 10-unit totes serve 23 units and exactly two replacements restore 27 units", () => {
  for (const mode of ["manual", "asrs"] as const)
    for (const rule of ["dynamic", "fixed"] as const) {
      const model = buildPutawayModel(fixture(false, true), settings, rule, {
        Z1: mode,
      });
      const { run, events } = drive(model, [["A", 23]], { A: 100 * U }, true);
      const e = run();
      assert.ok(e.finished);
      assert.equal(e.totals.replenishments, 2);
      assert.deepEqual(
        e
          .stock()
          .filter((l) => l.sku === "A")
          .map((l) => l.available_micro / U)
          .sort((a, b) => a - b),
        [7, 10, 10],
      );
      assert.equal(e.receiving.A, 80 * U);
      assert.deepEqual(
        events
          .filter((r) => r.kind === "ORDER_OUT")
          .map((r) => r.load_balance_micro / U),
        [0, 0, 7],
      );
      assert.equal(
        new Set(
          events.filter((r) => r.kind === "ORDER_OUT").map((r) => r.tote_id),
        ).size,
        3,
      );
      assert.ok(
        events.findIndex((r) => r.kind === "SUPPLY_RESERVED") <
          events.findIndex((r) => r.kind === "EMPTY_REMOVED"),
      );
    }
});
test("Partial picks keep the same tote. Finite supply waits after removal, leaves the station free and reopens on receipt", () => {
  const model = buildPutawayModel(fixture(), settings);
  const { run, events } = drive(
    model,
    [
      ["A", 10],
      ["B", 9],
    ],
    { A: 0, B: 20 * U },
  );
  const e = run();
  assert.equal(e.finished, false);
  assert.equal(e.snapshot().waiting_for_supply, 1);
  assert.equal(e.totals.completed, 2);
  assert.equal(
    e.cranes.every((c) => !c.cycle),
    true,
  );
  assert.equal(
    e.pool!.get(model.loads[1]).barcode,
    model.loads[1].spec!.barcode,
  );
  assert.equal(e.pool!.get(model.loads[0]).slot, null);
  assert.equal(events.filter((r) => r.kind === "EMPTY_REMOVED").length, 1);
  e.receipt(
    {
      request_id: "r",
      reason: "inbound",
      sku: "A",
      quantity: "10",
      source_reference: "manifest",
      expected_source_revision: 1,
    },
    "receiving",
  );
  assert.ok(run().finished);
  assert.equal(e.storage.A, 10 * U);
  assert.equal(e.totals.inbound, 10 * U);
  assert.equal(e.totals.replenishments, 1);
});
test("Fixed waits with unrelated vacancies and dynamic enforces zone, dimensions and profile", () => {
  const model = buildPutawayModel(fixture(), settings);
  const [a, b] = model.loads,
    pool = new TotePool(model),
    plan = pool.plan;
  const dynamic = { ...plan, strategy: "dynamic" as const };
  const sa = plan.slots[a.spec!.original],
    sb = plan.slots[b.spec!.original];
  assert.equal(compatible(dynamic, sb, a.spec!, "A", 10), false);
  assert.equal(
    compatible(
      dynamic,
      { ...sa, attrs: { ...sa.attrs, chilled: true } },
      a.spec!,
      "A",
      10,
    ),
    false,
  );
  assert.equal(
    compatible(
      dynamic,
      { ...sa, attrs: { ...sa.attrs, max_item_height: 0.01 } },
      a.spec!,
      "A",
      10,
    ),
    false,
  );
  pool.remove(b);
  sb.assigned = "OTHER";
  assert.equal(pool.reserve(b, b.initial), false);
  assert.equal(pool.get(b).slot, null);
  assert.throws(
    () =>
      buildPutawayModel(fixture(true), settings, "dynamic", {
        Z1: "asrs",
      }),
    /Mini-load/,
  );
});
test("Manual and ASRS picks and exchanges treat unset slot flags as No, never as Yes", () => {
  for (const manual of [true, false]) {
    const release = fixture(manual);
    const project = release.warehouse.project;
    project.attribute_hierarchy = [["chilled"], ["tablet", "flammable"]];
    for (const a of release.slotting.assignments) {
      a.sku_requirements.tablet = a.sku === "B";
      a.sku_requirements.flammable = false;
    }
    for (const rule of ["dynamic", "fixed"] as const) {
      const model = buildPutawayModel(release, settings, rule);
      assert.deepEqual(
        model.loads.map((l) => l.sku),
        ["A"],
      );
      assert.match(model.reviewReasons!.B, /tablet=true/);
      const { run, events } = drive(
        model,
        [
          ["A", 10],
          ["B", 1],
        ],
        { A: 10 * U },
      );
      const e = run();
      assert.ok(e.finished);
      assert.equal(e.totals.replenishments, 1);
      assert.equal(e.totals.outbound, 10 * U);
      assert.equal(e.totals.unfulfilled, 1);
      assert.deepEqual(
        events
          .filter((x) => x.kind === "MANUAL_REVIEW_REQUIRED")
          .map((x) => x.sku),
        ["B"],
      );
    }
    project.location_attributes.Z2.tablet = true;
    assert.equal(buildPutawayModel(release, settings).loads.length, 2);
  }
});
test("Unverified legacy totes cannot be used by a crane or receive dynamic putaway", () => {
  const release = fixture();
  const bad = release.slotting.assignments.find((a: Row) => a.sku === "A");
  bad.compatibility_status = "UNVERIFIED";
  bad.physical_data_status = "MISSING";
  bad.physical_missing_fields = ["max_item_length", "max_item_weight"];
  for (const model of [
    buildAsrsModel(release, settings),
    buildPutawayModel(release, settings),
  ]) {
    assert.equal(
      model.loads.some((l) => l.sku === "A"),
      false,
    );
    assert.match(model.reviewReasons!.A, /length, weight/);
    if (model.putaway)
      assert.ok(
        model.putaway.slots.find(
          (s) => s.address === bad.storage_location_address,
        )!.blocked,
      );
    const { run, events } = drive(
      model,
      [
        ["A", 4],
        ["A", 2],
        ["UNKNOWN", 7],
        ["A", 0],
      ],
      { A: 100 * U },
    );
    const e = run();
    assert.ok(e.finished);
    assert.equal(e.totals.unfulfilled, 3);
    assert.equal(e.totals.zero, 1);
    assert.equal(e.totals.cycles, 0);
    assert.equal(e.totals.outbound, 0);
    assert.equal(e.receiving.A, 100 * U);
    const reviews = events.filter((r) => r.kind === "MANUAL_REVIEW_REQUIRED");
    assert.deepEqual(
      reviews.map((r) => r.source_row),
      [1, 2, 3],
    );
    assert.ok(
      reviews.every(
        (r) => !r.crane && !r.load_id && !r.cycle_id && !r.delta_micro,
      ),
    );
  }
});
test("Partly slotted SKUs use only verified loads, including after a bin is excluded on a manual shelf", () => {
  for (const manual of [true, false]) {
    const release = fixture(manual, true);
    const bad = release.slotting.assignments.find((a: Row) => a.sku === "A");
    bad.compatibility_status = "UNVERIFIED";
    const model = buildPutawayModel(release, settings);
    assert.equal(model.loads.filter((l) => l.sku === "A").length, 2);
    assert.equal(model.reviewReasons!.A, undefined);
    assert.equal(
      model.loads.some((l) => l.id === bad.inventory_load_id),
      false,
    );
    const { run, events } = drive(model, [["A", 12]], { A: 20 * U });
    const e = run();
    assert.ok(e.finished);
    assert.equal(e.totals.completed, 1);
    assert.equal(e.totals.unfulfilled, 0);
    assert.equal(e.totals.outbound, 12 * U);
    assert.ok(events.every((r) => r.load_id !== bad.inventory_load_id));
    assert.ok(events.every((r) => r.kind !== "MANUAL_REVIEW_REQUIRED"));
  }
});
test("No-capacity rejections work in a manual zone and an ASRS zone even with no eligible totes", () => {
  for (const manual of [false, true]) {
    const release = fixture(manual);
    for (const a of release.slotting.assignments) {
      a.assignment_status = "UNASSIGNED_NO_CAPACITY";
      a.compatibility_issues = ["No free compatible slots"];
      a.occupied_slot_count = 0;
      a.occupied_handling_units = [];
    }
    const model = buildPutawayModel(release, settings);
    assert.equal(model.loads.length, 0);
    const { run, events } = drive(
      model,
      [
        ["A", 2],
        ["B", 8],
      ],
      {},
    );
    const e = run();
    assert.ok(e.finished);
    assert.equal(e.totals.unfulfilled, 2);
    assert.equal(e.totals.cycles, 0);
    assert.equal(e.actions().length, 0);
    assert.deepEqual(
      events.map((r) => r.reason),
      ["No free compatible slots", "No free compatible slots"],
    );
  }
});

async function httpFixture(
  t: import("node:test").TestContext,
  rejected = false,
) {
  const folder = mkdtempSync(join(tmpdir(), "tote-http-"));
  const { key, id, dataset } = publishedTotes(folder, false, false, rejected);
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as { port: number }).port;
  socket.close();
  await once(socket, "close");
  const base = "http://127.0.0.1:" + port;
  const launch = async () => {
    const child = spawn(process.execPath, ["dist-server/server/index.js"], {
      env: { ...process.env, PORT: String(port), DATA_DIR: folder },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.on("data", (b) => {
      if (!/ExperimentalWarning|trace-warnings/.test(b.toString()))
        t.diagnostic(b.toString());
    });
    await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => {
        throw new Error("server stopped");
      }),
    ]);
    return child;
  };
  let child = await launch();
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill();
      await once(child, "exit");
    }
    rmSync(folder, { recursive: true, force: true });
  });
  const request = async (path: string, value?: Row, status?: number) => {
    const res = await fetch(base + path, {
      method: value ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + key.token,
        "Content-Type": "application/json",
      },
      body: value ? JSON.stringify(value) : undefined,
    });
    const data = (await res.json()) as Row;
    assert.ok(
      status ? res.status === status : res.ok,
      res.status + " " + JSON.stringify(data).slice(0, 300),
    );
    return data;
  };
  const options = {
    base_url: base,
    warehouse_id: id,
    dataset_id: dataset,
    selection: { mode: "full" },
    settings: {
      axes: Array(3).fill({ speed: 200, acceleration: 500 }),
      picking_seconds: 0.03,
      replenishment_lead_seconds: 0.2,
    },
  };
  const restart = async () => {
    child.kill("SIGKILL");
    await once(child, "exit");
    child = await launch();
  };
  return { base, options, request, restart };
}

test("Legacy layouts cannot override a run and old per-zone requests cannot create mixed strategies", async (t) => {
  const release = fixture();
  assert.equal(release.warehouse.project.replenishment_zones, undefined);
  release.warehouse.project.replenishment_zones = {
    Z1: { mode: "manual", rule: "dynamic" },
    Z2: { mode: "asrs", rule: "fixed" },
  };
  const original = structuredClone(release);
  const fixed = buildPutawayModel(release, settings);
  const dynamic = buildPutawayModel(release, settings, "dynamic");
  assert.equal(fixed.putaway!.strategy, "fixed");
  assert.equal(dynamic.putaway!.strategy, "dynamic");
  assert.deepEqual(fixed.putaway!.zones, {
    Z1: { mode: "asrs" },
    Z2: { mode: "asrs" },
  });
  assert.deepEqual(fixed.loads, dynamic.loads);
  assert.deepEqual(fixed.putaway!.slots, dynamic.putaway!.slots);
  assert.deepEqual(release, original);
  const { options, request } = await httpFixture(t);
  for (const invalid of [
    { replenishment_zones: original.warehouse.project.replenishment_zones },
    { replenishment_strategy: "mixed" },
    { replenishment_strategy: null },
    { zone_modes: { Z1: { mode: "asrs", rule: "fixed" } } },
  ])
    await request("/api/asrs/runs", { ...options, ...invalid }, 400);
  assert.deepEqual(await request("/api/asrs/runs"), []);
});

test("Mixed order queues one human handoff per rejected line, across repeat, restart, live input and retry", async (t) => {
  const { base, options, request, restart } = await httpFixture(t, true);
  const run = await request("/api/asrs/runs", {
    ...options,
    run_mode: "repeat",
    replenishment_strategy: "fixed",
  });
  const path = "/api/asrs/runs/" + run.id,
    api = "/api/v1/asrs/runs/" + run.id;
  async function poll(fn: (r: Row) => boolean) {
    for (let i = 0; i < 120; i++) {
      const r = await request(path);
      if (r.status === "failed") assert.fail(r.progress);
      if (fn(r)) return r;
      await wait(100);
    }
    assert.fail("Timeout waiting for manual review");
  }
  const ready = await poll((r) => r.status === "ready");
  assert.equal(ready.config.initial_review_lines, 1);
  assert.deepEqual(ready.manual_review, { total: 0, open: 0 });
  assert.equal(ready.config.workflow.supply_stock["NO-DIMS"], undefined);
  await request(path + "/control", { action: "resume" });
  await poll((r) => r.manual_review.open === 1);
  const order = {
    request_id: "live-missing",
    reason: "Customer order",
    sku: "NO-DIMS",
    quantity: "4.5",
    store: "SHOP",
    order_reference: "LIVE",
  };
  const placed = await request(api + "/orders", order);
  assert.equal(placed.routing, "manual_review");
  assert.deepEqual(await request(api + "/orders", order), placed);
  const first = (await request(api + "/manual-review?status=open")).rows;
  assert.equal(first.length, 2);
  assert.equal(first[0].order_reference, "PO-0");
  assert.equal(first[1].quantity_micro, 4.5 * U);
  assert.match(first[0].reason, /length, width and height/);
  assert.equal(first[1].review_id, placed.review_id);
  await restart();
  assert.deepEqual((await request(api + "/manual-review")).rows, first);
  await request(path + "/control", { action: "resume" });
  await poll((r) => r.config.wave === 2 && r.manual_review.total === 3);
  const paused = await request(path + "/control", { action: "pause" });
  assert.ok(paused.state.totals.completed >= 2);
  assert.equal(paused.state.totals.unfulfilled, 3);
  const bad = (await request(api + "/events?sku=NO-DIMS")).rows;
  assert.equal(bad.length, 3);
  assert.ok(
    bad.every(
      (r: Row) =>
        r.kind === "MANUAL_REVIEW_REQUIRED" &&
        !r.task_id &&
        !r.crane &&
        !r.load_id &&
        r.delta_micro === 0,
    ),
  );
  assert.equal((await request(api + "/stock?sku=NO-DIMS")).totes.length, 0);
  const orders = (await request(api + "/orders?sku=NO-DIMS")).rows;
  assert.ok(
    orders.every(
      (r: Row) =>
        r.fulfilled_micro === 0 && r.shortage_micro === r.quantity_micro,
    ),
  );
  const handoff = {
    request_id: "staff-1",
    reason: "Manual desk H-42",
    source_row: first[0].source_row,
  };
  const done = await request(api + "/manual-review", handoff);
  assert.equal(done.status, "handed_off");
  assert.deepEqual(await request(api + "/manual-review", handoff), done);
  await request(
    api + "/manual-review",
    { ...handoff, request_id: "competing" },
    409,
  );
  assert.deepEqual((await request(path)).manual_review, { total: 3, open: 2 });
  assert.equal(
    (await request(path)).state.onhand_micro,
    paused.state.onhand_micro,
  );
  assert.equal(
    (await request(api + "/manual-review?status=handed_off&sku=NO-DIMS"))
      .rows[0].note,
    handoff.reason,
  );
  const csv = await (
    await fetch(base + path + "/manual-review.csv?status=open")
  ).text();
  assert.match(csv, /quantity_ea/);
  assert.match(csv, /LIVE/);
  assert.doesNotMatch(csv, /Manual desk H-42/);
  await request(path + "/control", { action: "stop" });
});
test("Real 1× server runs repeated waves, accepts live demand, survives restart and preserves tote history", async (t) => {
  const { options, request, restart } = await httpFixture(t);
  const zones = await request("/api/asrs/zones", options);
  assert.deepEqual(zones.zone_modes, { Z1: "asrs", Z2: "asrs" });
  assert.equal(zones.replenishment_zones, undefined);
  assert.equal(zones.replenishment_strategy, undefined);
  const run = await request("/api/asrs/runs", {
    ...options,
    run_mode: "repeat",
    replenishment_strategy: "dynamic",
  });
  let path = "/api/asrs/runs/" + run.id,
    api = "/api/v1/asrs/runs/" + run.id;
  async function poll(fn: (r: Row) => boolean) {
    let r: Row = {};
    for (let n = 0; n < 180; n++) {
      r = await request(path);
      if (r.status === "failed") assert.fail(r.progress);
      if (fn(r)) return r;
      await wait(100);
    }
    throw new Error("Timeout " + JSON.stringify(r).slice(-1600));
  }
  await poll((r) => r.status === "ready");
  await request(path + "/control", { action: "resume" });
  const order = {
    request_id: "in-01",
    reason: "New order",
    store: "shop",
    sku: "A",
    quantity: "1",
    order_reference: "live1",
  };
  const first = await request(api + "/orders", order);
  assert.deepEqual(await request(api + "/orders", order), first);
  await request(api + "/orders", { ...order, quantity: "3" }, 409);
  await poll((r) => r.state.totals.replenishments >= 1);
  await restart();
  assert.equal((await request(path)).status, "paused");
  await request(path + "/control", { action: "resume" });
  const repeated = await poll(
    (r) => r.config.wave >= 2 && r.state.totals.replenishments >= 4,
  );
  assert.equal(repeated.status, "running");
  assert.equal(repeated.config.replenishment_strategy, "dynamic");
  assert.equal(repeated.config.replenishment_zones, undefined);
  assert.equal(repeated.state.totals.lines, 5);
  assert.equal(repeated.state.requested_speed, 1);
  assert.ok(Math.abs(repeated.state.now - repeated.state.wall_seconds) < 1);
  const paused = await request(path + "/control", { action: "pause" });
  const snapshot = await request(api + "/snapshot");
  assert.equal(snapshot.state.now, paused.state.now);
  assert.equal(snapshot.state.totals.inbound, 20 * U);
  assert.equal(
    snapshot.stock.reduce((sum: number, l: Row) => sum + l.quantity_micro, 0) +
      snapshot.supply.reduce(
        (sum: number, l: Row) => sum + l.quantity_micro,
        0,
      ),
    snapshot.state.onhand_micro,
  );
  assert.ok(
    snapshot.stock.every(
      (l: Row) => l.tote_id && l.tote_id !== l.previous_tote_id && l.slot_id,
    ),
  );
  const ledger = await request(api + "/events?kind=PUTAWAY_CONFIRMED");
  assert.equal(ledger.rows.length, 4);
  assert.ok(
    ledger.rows.every(
      (l: Row) =>
        l.location_rule === "dynamic" &&
        l.tote_id &&
        l.previous_tote_id &&
        l.slot_id,
    ),
  );
  await request(path + "/control", { action: "stop" });

  const live = await request("/api/asrs/runs", {
    ...options,
    run_mode: "live",
    execution_mode: "external",
    supply_stock: {},
    replenishment_strategy: "fixed",
  });
  path = "/api/asrs/runs/" + live.id;
  api = "/api/v1/asrs/runs/" + live.id;
  await poll((r) => r.status === "ready");
  await request(path + "/control", { action: "resume" });
  let interrupted = false,
    replayed = false,
    wrongLot = false;
  for (let i = 0; i < 150; i++) {
    const r = await request(path);
    if (
      r.state.waiting_for_supply === 2 ||
      r.state.totals.replenishments === 2
    ) {
      if (r.state.totals.replenishments === 2) break;
      assert.equal(r.state.tasks.length, 0);
      const supply = (await request(api + "/stock")).supply;
      for (const [sku, quantity, lot] of [
        ["A", "10", "batch-1"],
        ["B", "10", "batch-2"],
      ]) {
        await request(api + "/receipts", {
          sku,
          quantity,
          lot,
          request_id: "in-" + sku,
          source_reference: "receipt-" + sku,
          expected_source_revision: supply.find((s: Row) => s.sku === sku)
            .revision,
          reason: "New lot",
        });
      }
      continue;
    }
    const a = r.state.pending_actions[0];
    if (!a) {
      await wait(50);
      continue;
    }
    const b = a.body,
      url = api + "/" + a.route;
    if (b.command === "confirm-replacement" && !wrongLot) {
      const before = await request(api + "/snapshot");
      await request(url, { ...b, lot: "unreserved" }, 409);
      const after = await request(api + "/snapshot");
      assert.deepEqual(after.stock, before.stock);
      assert.deepEqual(after.supply, before.supply);
      wrongLot = true;
    }
    if (b.command === "confirm-empty")
      await request(url, { ...b, observed_quantity: "1" }, 409);
    if (
      b.command === "confirm-movement" &&
      b.step === "return" &&
      !interrupted
    ) {
      const blocked = await request(
        api + "/tasks/" + a.task_id + "/report-exception",
        { ...b, request_id: "blocked", code: "Uncertain deposit" },
      );
      assert.equal(blocked.state, "blocked");
      assert.equal(
        (await request(api + "/stock?sku=" + b.sku)).totes[0].available_micro,
        0,
      );
      await request(path + "/control", { action: "pause" });
      await restart();
      const restored = await request(path + "/control", { action: "resume" });
      const task = restored.state.tasks.find((t: Row) => t.id === a.task_id);
      assert.equal(task.state, "blocked");
      assert.equal(task.tote_id, b.tote_id);
      await request(url, b, 409);
      await request(api + "/tasks/" + a.task_id + "/resolve-exception", {
        ...b,
        request_id: "verified",
        expected_task_revision: task.revision,
        expected_tote_revision: task.tote_revision,
        reason: "Physical location checked",
        resolution: "retry",
      });
      interrupted = true;
      continue;
    }
    const result = await request(url, b);
    if (b.command === "confirm-replacement") {
      assert.deepEqual(await request(url, b), result);
      replayed = true;
    }
  }
  assert.ok(wrongLot && replayed && interrupted);
  const idle = await poll((r) => r.state.totals.replenishments === 2);
  assert.equal(idle.status, "running");
  assert.equal(idle.state.onhand_micro, 20 * U);
  assert.equal(idle.state.tasks.length, 0);
  assert.deepEqual(
    (await request(api + "/stock")).totes.map((r: Row) => r.lot),
    ["batch-1", "batch-2"],
  );
  await request(api + "/orders", order);
  const next = await poll((r) => r.state.tasks.length > 0);
  assert.equal(next.state.totals.lines, 3);
  assert.ok(next.state.now >= idle.state.now);
  await request(path + "/control", { action: "stop" });
});

test("Playback controls persist and MAX completes exchanges without losing the confirmation trail", async (t) => {
  const { base, options, request, restart } = await httpFixture(t, true);
  const create = async (extra: Row = {}) => {
    const r = await request("/api/asrs/runs", {
      ...options,
      settings: { replenishment_lead_seconds: 90 },
      run_mode: "once",
      replenishment_strategy: "fixed",
      ...extra,
    });
    const path = "/api/asrs/runs/" + r.id;
    const poll = async (until: (s: Row) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const s = await request(path);
        if (s.status === "failed") assert.fail(s.progress);
        if (until(s)) return s;
        await wait(50);
      }
      assert.fail("Simulation did not reach the expected state");
    };
    const ready = await poll((s) => s.status === "ready");
    const control = (action: string, speed?: number | string) =>
      request(path + "/control", { action, speed });
    return { path, poll, ready, control };
  };
  const { path, poll, ready, control } = await create();
  assert.equal(ready.config.settings.speed, 1);
  assert.equal((await control("speed", 5)).state.requested_speed, 5);
  await control("resume");
  await wait(180);
  const faster = await control("speed", 10);
  assert.ok(faster.state.now >= 0.5);
  await wait(120);
  const paused = await control("pause");
  assert.ok(paused.state.now > faster.state.now + 0.5);
  assert.equal(paused.config.settings.speed, 10);
  await restart();
  assert.equal((await request(path)).config.settings.speed, 10);
  const changed = await control("speed", "max");
  assert.equal(changed.status, "paused");
  assert.equal(changed.state.now, paused.state.now);
  await control("resume");
  const done = await poll((s) => s.status === "completed_with_shortages");
  assert.equal(done.config.settings.speed, "max");
  assert.ok(done.state.now >= 90);
  assert.equal(done.state.totals.replenishments, 2);
  assert.equal(done.state.totals.completed, 2);
  assert.equal(done.state.totals.unfulfilled, 1);
  assert.equal(done.state.totals.outbound, 20 * U);
  assert.equal(done.state.onhand_micro, 20 * U);
  assert.equal(done.manual_review.open, 1);
  const report = await request(path + "/utilization");
  assert.equal(report.summary.at, done.state.now);
  assert.equal(report.summary.count, Math.ceil(done.state.now / 60));
  assert.equal(report.summary.groups[2][0].used, 2);
  assert.equal(report.samples[0].at, 60);
  assert.equal(report.samples.at(-1).at, done.state.now);
  assert.deepEqual((await request(path + "/utilization?after=60")).samples, report.samples.slice(1));
  for (const [i, crane] of done.state.cranes.entries()) {
    const seconds = report.samples.reduce((sum: number, sample: Row) =>
      sum + sample.used[report.resources.stations.length + i], 0);
    assert.ok(Math.abs(crane.busy_seconds - seconds) < 1e-7);
  }
  const csv = await (await fetch(base + path + "/utilization.csv")).text();
  assert.match(csv, /current_pct,min_pct,min_time,max_pct,max_time,avg_pct/);
  assert.match(csv, /Inventory,Warehouse,All,2,/);
  const snapshot = await request(path + "/snapshot");
  assert.equal(snapshot.tasks.length, 4);
  assert.ok(
    snapshot.tasks.every(
      (x: Row) => x.state === "completed" && x.sku !== "NO-DIMS",
    ),
  );
  assert.ok(
    snapshot.stock.every(
      (x: Row) =>
        x.tote_id !== x.previous_tote_id && x.quantity_micro === 10 * U,
    ),
  );
  assert.ok(
    snapshot.device_actions.every((x: Row) => x.status === "completed"),
  );
  const pick = snapshot.device_actions.find(
    (x: Row) => x.body.command === "confirm-pick",
  );
  const result = await request(path + "/" + pick.route, pick.body);
  assert.equal(result.confirmed_quantity, "10");
  assert.equal(
    (await request(path)).state.event_sequence,
    done.state.event_sequence,
  );
  await request(path + "/control", { action: "speed", speed: 2 }, 400);

  const external = await create({
    execution_mode: "external",
    settings: { speed: "max" },
  });
  await external.control("resume");
  const blocked = await external.poll(
    (s) => s.state.pending_actions.length === 2,
  );
  await wait(70);
  const stopped = await external.control("pause");
  assert.equal(stopped.state.now, blocked.state.now);
  assert.equal(stopped.state.totals.outbound, 0);
  assert.equal(stopped.state.pending_actions.length, 2);
  await external.control("stop");
});
