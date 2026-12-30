import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import {
  comparePerformance,
  nextDate,
  type Metrics,
  type System,
} from "../shared/reslotting.js";
import {
  applySwaps,
  assignments,
  baseline,
  csvRange,
  fingerprint,
  initial,
  orders,
} from "../server/reslotting/data.js";
import { allocate } from "../server/reslotting/planner.js";
import { Reslotting } from "../server/reslotting/service.js";
import { AsrsEngine } from "../server/asrs-engine.js";
import { asrsSettings, type AsrsModel } from "../shared/asrs.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "reslot-test-"));
  const dir = join(root, "baseline");
  mkdirSync(dir);
  const hashes: Record<string, string> = {};
  const write = (name: string, data: string) => {
    writeFileSync(join(dir, name), data);
    hashes[name] = fingerprint(data);
  };
  const cells = ["A", "A", "B"].map((sku, i) => ({
    sku,
    inventory_load_id: "id" + i,
    handling_unit_id: "unit" + i,
    rack_id: "G" + i + "_0",
    storage_location_address: "P" + i,
    occupied_handling_units: [{ handling_unit_id: "unit" + i }],
    assignment_status: "ASSIGNED",
    quantity_ea: 10,
    total_quantity_ea: 20,
  }));
  for (const system of ["amr", "asrs"])
    write(
      system + ".json",
      JSON.stringify({
        name: system,
        layout: { assignments: cells },
        geometry: {},
        request: { project: {} },
      }),
    );
  const header =
    "date,source_row,sku,store,quantity_ea,conversion,source_time,uom,order_reference,source\r\n";
  const line = (day: string, id: number) =>
    day + "," + id + ",A,Store,12,1,08:30:00,EA,,source\r\n";
  write("seen_initial.csv", header + line("2023-07-31", 1));
  write(
    "unseen_august.csv",
    header + line("2023-08-01", 1) + line("2023-08-18", 2),
  );
  write("unseen_september.csv", header + line("2023-09-01", 1));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ hashes, rows: 1, eligible: 2, skus: 2 }),
  );
  return {
    root,
    dir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("Calendar boundaries are exclusive and stop before October", () => {
  assert.equal(nextDate("2023-08-01", "monthly"), "2023-09-01");
  assert.equal(nextDate("2023-08-29", "weekly"), "2023-09-05");
  assert.equal(nextDate("2023-08-01", "quarterly"), "2023-10-01");
  assert.equal(nextDate("2023-09-26", "weekly"), "2023-10-01");
});

test("CSV slices use one header and never require a future file", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const text = (end: string) =>
    Buffer.concat([...csvRange(f.root, "2023-01-03", end)]).toString();
  assert.equal(
    text("2023-08-01"),
    readFileSync(join(f.dir, "seen_initial.csv"), "utf8"),
  );
  assert.equal(text("2023-08-02").trim().split("\n").length, 3);
  const rows = orders(f.root, "2023-08-01", "2023-10-01");
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((o) => o.source_row)).size, 3);
  writeFileSync(join(f.dir, "unseen_september.csv"), "invalid");
  assert.equal(orders(f.root, "2023-08-01", "2023-09-01").length, 2);
  assert.throws(
    () => orders(f.root, "2023-09-01", "2023-10-01"),
    /Baseline changed/,
  );
});

for (const sys of ["amr", "asrs"] as System[]) {
  test(
    sys +
      " conserves partial balances and swaps only the approved occupied cells",
    (t) => {
      const f = fixture();
      t.after(f.cleanup);
      const b = baseline(f.root, sys),
        stock = initial(b);
      stock.units.id0 = 4;
      stock.units.id2 = 7;
      const pair = { first: "id0", second: "id2" };
      const after = applySwaps(stock, [pair]);
      assert.deepEqual(after.units, { id0: 4, id1: 10, id2: 7 });
      assert.equal(stock.positions.id0, "id0");
      assert.deepEqual(
        assignments(b, after).map((a) => a.storage_location_address),
        ["P2", "P1", "P0"],
      );
      assert.equal(
        assignments(b, after)[0].handling_unit_id,
        sys === "asrs" ? "unit0" : "unit2",
      );
      assert.deepEqual(applySwaps(after, [pair]), stock);
      assert.throws(() => applySwaps(stock, [pair, pair]), /Conflicting/);
      assert.throws(
        () =>
          assignments(b, {
            ...stock,
            positions: { ...stock.positions, id0: "id2" },
          }),
        /Invalid position/,
      );
      const visits = allocate(b, orders(f.root, "2023-07-01", "2023-08-01"));
      assert.equal(visits.id0.units, 10);
      assert.equal(visits.id1.units, 2);
      assert.equal(visits.id2.units, 0);
    },
  );
}
test("Review holds across restart, guards retries, prevents stale approvals and resets cleanly", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  let service = new Reslotting(f.root);
  try {
    const s = service.report("amr");
    const request = {
      request: randomUUID(),
      attempt: s.attempt,
      revision: s.revision,
      frequency: "monthly",
      action: "start",
    };
    const waiting = service.submit("amr", request);
    assert.equal(service.submit("amr", request).revision, waiting.revision);
    assert.equal(service.report("asrs").stage, "ready");
    service.close();
    service = new Reslotting(f.root);
    assert.deepEqual(service.report("amr"), waiting);
    assert.throws(
      () =>
        service.submit("amr", {
          ...request,
          request: randomUUID(),
          action: "approve",
        }),
      /State changed/,
    );
    const reset = service.submit("amr", {
      ...request,
      revision: waiting.revision,
      request: randomUUID(),
      action: "reset",
    });
    assert.equal(reset.history, s.history);
    assert.equal(reset.version, 0);
    assert.notEqual(reset.attempt, s.attempt);
    assert.equal(reset.stage, "ready");
  } finally {
    service.close();
  }
});

test("Fixed crane uses actual opening, refills from finite reserve and returns to the new address", () => {
  const model: AsrsModel = {
    warnings: [],
    buffers: { A: 3 },
    loads: [
      {
        id: "A1",
        sku: "A",
        rack: "R",
        address: "Q",
        crane: "C",
        position: [0, 1, 1],
        initial: 10,
      },
    ],
    cranes: [{ id: "C", workstation: "W", home: [4, 0, 0], rows: [1] }],
  };
  const day = "2023-08-01";
  const engine = new AsrsEngine(
    model,
    [day],
    asrsSettings(),
    () => [
      {
        source_row: 1,
        sku: "A",
        store: "S",
        quantity_micro: 5,
        date: day,
        source_time: "",
        uom: "EA",
        order_reference: "",
      },
    ],
    { event() {}, line() {}, cycle() {} },
    undefined,
    undefined,
    { balances: { A1: 2 }, supply: { A: 4 } },
  );
  while (!engine.finished) engine.step();
  assert.equal(engine.totals.completed, 1);
  assert.equal(engine.totals.outbound, 5);
  assert.equal(engine.receiving.A, 0);
  assert.equal(engine.loads.A1.quantity, 1);
  assert.equal(engine.loads.A1.location, "Q");
  assert.equal(engine.totals.inbound, 0);
});

test("Service and finish time gate success. The optional allowance only changes net savings", () => {
  const before: Metrics = {
    lines: 10,
    fulfilled: 10,
    ordered: 100,
    picked: 100,
    visits: 6,
    refills: 1,
    busy: 500,
    elapsed: 100,
    perMachine: {},
    inbound: 10,
  };
  const after = { ...before, busy: 400 };
  const result = comparePerformance(before, after, 60);
  assert.equal(result.success, true);
  assert.equal(result.elapsed, 0);
  assert.equal(result.net, 40);
  assert.equal(comparePerformance(before, after, null).net, null);
  assert.equal(comparePerformance(before, after, 100).netBenefit, false);
  for (const change of [
    { elapsed: 101 },
    { fulfilled: 9 },
    { picked: 99 },
    { busy: 500 },
  ])
    assert.equal(
      comparePerformance(before, { ...after, ...change }, 0).success,
      false,
    );
  assert.throws(
    () => comparePerformance(before, { ...after, lines: 9 }, 0),
    /demand differs/,
  );
});
