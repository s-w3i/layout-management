import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  comparePerformance,
  exchangeBudget,
  relocationAllowance,
  nextDate,
  lookback,
  type Metrics,
  type System,
} from "../shared/reslotting.js";
import {
  applySwaps,
  assignments,
  baseline,
  csvRange,
  fingerprint,
  manifest,
  file,
  initial,
  orders,
} from "../server/reslotting/data.js";
import {
  importCsv,
  filePeriod,
  uploadedOrders,
} from "../server/reslotting/imports.js";
import { setTimeout as wait } from "node:timers/promises";
import { allocate, history } from "../server/reslotting/planner.js";
import { openReslotting, Reslotting } from "../server/reslotting/service.js";
import { AsrsEngine } from "../server/asrs-engine.js";
import { asrsSettings, type AsrsModel } from "../shared/asrs.js";

test("Zero in either time field uses the pair limit and skips relocation costs", () => {
  for (const [seconds, minutes] of [
    [60, 0],
    [0, 30],
    [0, 0],
  ]) {
    const policy = { seconds, minutes, limit: 7 };
    assert.deepEqual(exchangeBudget(policy), { seconds: 0, limit: 7 });
    assert.equal(relocationAllowance(policy, 7), null);
    assert.equal(relocationAllowance(policy, 0), 0);
  }
});

test("Positive time settings use only whole pairs that fit the budget", () => {
  const policy = { seconds: 45, minutes: 2, limit: 7 };
  assert.deepEqual(exchangeBudget(policy), { seconds: 45, limit: 2 });
  assert.equal(relocationAllowance(policy, 2), 90);
  assert.equal(exchangeBudget({ ...policy, seconds: 121 }).limit, 0);
});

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
        request: {
          project: {},
          settings: { start_date: "2023-01-03", end_date: "2023-07-31" },
        },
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

test("A fresh checkout opens both systems with the packaged history and no user database", (t) => {
  const data = mkdtempSync(join(tmpdir(), "reslot-bundle-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const root = join(data, "reslotting");
  const service = openReslotting(data)!;
  try {
    const m = manifest(root);
    for (const system of ["amr", "asrs"] as const) {
      const s = service.report(system);
      assert.equal(s.history, 982992);
      assert.equal(s.start, "2023-08-01");
      assert.equal(s.version, 0);
      assert.equal(s.stage, "ready");
      assert.deepEqual(s.completed, []);
      assert.equal(s.batch, undefined);
      assert.equal(s.periods.length, 0);
      const map = service.map(system);
      assert.equal(new Set(map.cells.map((c) => c.sku)).size, 1516);
      assert.equal(map.cells.length, system === "amr" ? 3883 : 3317);
    }
    assert.equal(
      fingerprint(Buffer.concat([...service.export("amr")])),
      m.hashes["seen_initial.csv"],
    );
    for (const month of ["august", "september"]) {
      const name = "unseen_" + month + ".csv";
      assert.deepEqual(
        service.example(month),
        readFileSync(join("resources", "data", name)),
      );
    }
    assert.throws(() => service.example("../data"), /Unknown sample/);
    assert.equal(existsSync(join(data, "app.sqlite")), false);
    assert.equal(existsSync(join(root, "baseline")), false);
    assert.equal(existsSync(join(root, "imports")), false);
  } finally {
    service.close();
  }
});

test("A local baseline takes precedence and never mixes in bundled files", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const service = new Reslotting(f.root);
  try {
    assert.equal(service.report("amr").history, 1);
    assert.equal(service.report("asrs").history, 1);
    assert.deepEqual(
      service.example("august"),
      readFileSync(join(f.dir, "unseen_august.csv")),
    );
    rmSync(join(f.dir, "unseen_september.csv"));
    assert.throws(() => service.example("september"), /ENOENT/);
    writeFileSync(join(f.dir, "amr.json"), "corrupt");
    assert.throws(() => file(f.root, "amr.json"), /Baseline changed/);
  } finally {
    service.close();
  }
});

test("Calendar boundaries and lookbacks continue past example dates", () => {
  assert.equal(nextDate("2023-08-01", "monthly"), "2023-09-01");
  assert.equal(nextDate("2023-08-29", "weekly"), "2023-09-05");
  assert.equal(nextDate("2023-08-01", "quarterly"), "2023-10-01");
  assert.equal(nextDate("2023-09-26", "weekly"), "2023-10-03");
  assert.equal(nextDate("2025-11-20", "quarterly"), "2026-01-01");
  assert.equal(lookback("2024-03-31", "monthly"), "2024-02-29");
  assert.equal(lookback("2025-01-01", "quarterly"), "2024-10-01");
  assert.equal(lookback("2025-03-04", "weekly"), "2025-02-25");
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
test("CSV tests validate all rows and retain quoted values and stable row IDs", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const b = baseline(f.root, "amr");
  const read = (csv: string) =>
    importCsv(f.root, b, "orders.csv", csv, "2023-08-01");
  const header = "date,sku,quantity_ea\n";
  assert.throws(() => read("sku,quantity\nA,1"), /headers/);
  assert.throws(() => read(header), /no orders/);
  for (const [line, message] of [
    ["2023-07-31,A,1", /already includes/],
    ["2025-01-01,X,5", /no assigned/],
    ["2025-02-29,A,1", /valid YYYY/],
    ["2024-02-29,A,-1", /positive whole/],
    ["2024-02-29,A,1.5", /positive whole/],
    ["2024-02-29,B,0", /positive whole/],
  ] as const)
    assert.throws(() => read(header + "2024-01-01,B,1\n" + line), message);
  const upload = read(
    '﻿Date,SKU,quantity,Store,Time\n2025-02-05,B,2,S,09:30\n2025-02-03,A,3,"S, 2",10:15',
  );
  const part = filePeriod(upload, "weekly");
  assert.equal(part.start, "2025-02-03");
  assert.equal(part.units, 5);
  const lines = uploadedOrders(f.root, part);
  assert.deepEqual(
    lines.map((l) => l.source_row),
    [2, 1],
  );
  assert.equal(lines[0].store, "S, 2");
  assert.equal(lines[0].source_time, "10:15:00");
});

async function stageCsv(service: Reslotting, system: System, csv: string) {
  const { attempt, revision } = service.report(system);
  service.submit(system, {
    action: "import",
    name: "orders.csv",
    csv,
    request: randomUUID(),
    attempt,
    revision,
  });
  for (let n = 0; n < 500; n++) {
    const state = service.report(system);
    if (!state.job) {
      assert.equal(state.error, undefined);
      return state;
    }
    await wait(20);
  }
  throw new Error("CSV validation timed out");
}
for (const system of ["amr", "asrs"] as const) {
  test(
    system +
      " mock uses only completed CSV dates, keeps later rows pending and resets history",
    async (t) => {
      const f = fixture();
      t.after(f.cleanup);
      const service = new Reslotting(f.root);
      try {
        const state = () => service.report(system);
        const csv = () => Buffer.concat([...service.export(system)]).toString();
        function command(action: string, options = {}) {
          const { attempt, revision } = state();
          return {
            request: randomUUID(),
            action,
            revision,
            attempt,
            ...options,
          };
        }
        const run = (action: string, extra = {}) =>
          service.submit(system, command(action, extra));
        const initial = csv();
        const b = baseline(f.root, system);
        const usage = () =>
          history(f.root, b, state().start, state().frequency, state()).visits;
        const old = usage();
        assert.throws(
          () => run("start", { frequency: "monthly" }),
          /Import a test CSV/,
        );
        const staged = await stageCsv(
          service,
          system,
          "date,sku,quantity_ea\n2025-02-02,A,3\n2025-01-06,B,5\n2025-01-31,B,2",
        );
        assert.equal(csv(), initial);
        assert.deepEqual(usage(), old);
        assert.equal(staged.batch?.rows, 2);
        assert.equal(run("schedule", { frequency: "weekly" }).batch?.rows, 1);
        run("schedule", { frequency: "monthly" });
        const request = command("mock");
        const first = service.submit(system, request);
        assert.equal(first.stage, "waiting");
        assert.ok(first.afterMock);
        assert.equal(first.history, 3);
        assert.equal(first.remaining, 1);
        assert.equal(first.version, 0);
        assert.equal(first.periods.length, 0);
        assert.equal(service.submit(system, request).history, 3);
        assert.equal(first.start, "2025-02-01");
        assert.equal(usage().id2.units, 7);
        assert.equal(usage().id0.units, 0);
        assert.doesNotMatch(csv(), /2025-02-02|2023-08-01/);
        assert.equal(run("skip").stage, "ready");
        assert.equal(state().remaining, 1);
        const second = run("mock");
        assert.equal(second.stage, "ready");
        assert.equal(second.history, 4);
        assert.equal(second.batch, undefined);
        assert.match(csv(), /2025-02-02/);
        assert.equal(usage().id0.units, 3);
        assert.equal(csv().trim().split("\n").length, 5);
        assert.equal(
          service.report(system === "amr" ? "asrs" : "amr").history,
          1,
        );
        run("reset");
        assert.equal(csv(), initial);
        assert.equal(state().completed.length, 0);
        await stageCsv(service, system, "date,sku,quantity_ea\n2026-01-02,A,2");
        assert.equal(run("discard").batch, undefined);
        assert.equal(csv(), initial);
      } finally {
        service.close();
      }
    },
  );
}
test("Deleting one archive keeps the active test, other results and CSV history across restart", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  let service = new Reslotting(f.root);
  try {
    const staged = await stageCsv(
      service,
      "amr",
      "date,sku,quantity_ea\n2025-02-02,A,3",
    );
    service.submit("amr", {
      action: "mock",
      request: randomUUID(),
      attempt: staged.attempt,
      revision: staged.revision,
    });
    const csv = () => Buffer.concat([...service.export("amr")]);
    const history = csv();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const db = new DatabaseSync(join(f.root, "test.sqlite"));
    try {
      const insert = db.prepare("INSERT INTO periods VALUES (?,?,?,?)");
      const baseline = fingerprint(readFileSync(join(f.dir, "manifest.json")));
      for (const [i, id] of ids.entries()) {
        const period = { id, start: "2025-02-02", comparison: { gross: 60 } };
        insert.run(
          id,
          i === 2 ? "asrs" : "amr",
          JSON.stringify(period),
          JSON.stringify({ baseline, period }),
        );
      }
    } finally {
      db.close();
    }
    const amr = service.report("amr");
    const asrs = service.report("asrs");
    assert.throws(
      () => service.deleteArchive("asrs", ids[0]),
      /Archive not found/,
    );
    assert.deepEqual(service.report("amr"), amr);
    assert.equal(service.archive("amr", ids[0]).period.comparison?.gross, 60);
    assert.deepEqual(service.deleteArchive("amr", ids[0]), { deleted: ids[0] });
    assert.throws(
      () => service.deleteArchive("amr", ids[0]),
      /Archive not found/,
    );
    service.close();
    service = new Reslotting(f.root);
    assert.deepEqual(service.report("amr"), {
      ...amr,
      periods: amr.periods.filter((p) => p.id !== ids[0]),
    });
    assert.deepEqual(service.report("asrs"), asrs);
    assert.deepEqual(csv(), history);
    assert.throws(() => service.archive("amr", ids[0]), /Unknown period/);
    assert.throws(() => service.map("amr", ids[0]), /Unknown period/);
    assert.equal(service.archive("amr", ids[1]).period.id, ids[1]);
  } finally {
    service.close();
  }
});

test("Review holds across restart, guards retries, prevents stale approvals and resets cleanly", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  let service = new Reslotting(f.root);
  try {
    const s = await stageCsv(
      service,
      "amr",
      "date,sku,quantity_ea\n2024-11-01,A,4\n",
    );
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
