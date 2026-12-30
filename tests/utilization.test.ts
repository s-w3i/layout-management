import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsrsDatabase } from "../server/asrs-database.js";
import { AsrsEngine } from "../server/asrs-engine.js";
import { AsrsUtilization } from "../server/asrs-utilization.js";
import { defaultAsrsSettings } from "../shared/asrs.js";
import { buildPutawayModel } from "../shared/putaway.js";
import { publishedTotes } from "./tote-fixture.js";
import { accumulate, elapsed, type Sample } from "../shared/utilization.js";

const resources = {
  start: 0,
  stations: ["A", "B"],
  machines: ["C"],
  zones: ["Z1", "Z2"],
  capacities: [1, 9],
};

test("warehouse totals weight slot capacity, short final readings weight time and ties retain their first timestamp", () => {
  const first = accumulate(resources, { at: 60, used: [20, 40, 45, 1, 2] });
  const next = accumulate(
    resources,
    { at: 120, used: [60, 0, 60, 0, 3] },
    first,
  );
  const final = accumulate(resources, { at: 135, used: [0, 0, 0, 0, 0] }, next);
  assert.equal(first.groups[2][0].current, 30);
  assert.equal(next.groups[2][0].maxAt, 60);
  assert.equal(final.groups[0][0].minAt, 135);
  assert.equal(final.groups[0][0].maxAt, 60);
  assert.equal(final.groups[0][1].maxAt, 120);
  assert.equal(final.groups[0][2].minAt, 120);
  assert.equal(final.groups[1][0].maxAt, 120);
  assert.ok(Math.abs(final.groups[1][0].avg - (105 * 100) / 135) < 1e-9);
  assert.ok(Math.abs(final.groups[2][0].avg - (30 * 120) / 135) < 1e-9);
  assert.equal(elapsed(31 * 86400 + 0.375), "744:00:00.375");
});

function warehouse() {
  const dir = mkdtempSync(join(tmpdir(), "utilization-"));
  try {
    return buildPutawayModel(publishedTotes(dir).release, defaultAsrsSettings);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ASRS splits service at simulated minutes, excludes travel from station time and counts end-of-minute occupancy", () => {
  const model = warehouse(),
    samples: Sample[] = [];
  assert.equal(model.cranes.length, 2);
  model.putaway!.slots[0].blocked = true;
  let stock = 1;
  const meter = new AsrsUtilization(
    model,
    0,
    () => stock,
    (s) => samples.push(s),
  );
  const travel = { cycle: { index: 0, phases: [{ stage: "to_workstation" }] } };
  const service = { cycle: { index: 0, phases: [{ stage: "picking" }] } };
  const refill = { cycle: { index: 0, phases: [{ stage: "replenishing" }] } };
  const idle = { cycle: null };
  meter.advance(45, [travel, idle]);
  meter.advance(60, [service, refill]);
  stock = 0;
  meter.advance(65, [service, refill]);
  stock = 1;
  meter.advance(185, [idle, idle]);
  assert.deepEqual(samples, [
    { at: 60, used: [15, 15, 60, 15, 0, 0] },
    { at: 120, used: [5, 5, 5, 5, 1, 1] },
    { at: 180, used: [0, 0, 0, 0, 1, 1] },
  ]);
  assert.equal(
    meter.state.resources.capacities.reduce((a, b) => a + b),
    model.putaway!.slots.length - 1,
  );
});

test("ASRS checkpoint, rollback, resume and stop retain each interval exactly once, including a partial minute", () => {
  const db = new AsrsDatabase(":memory:");
  try {
    const model = warehouse(),
      id = db.create({ name: "idle" }).id;
    db.init(id, {}, model);
    const engine = (saved?: string) =>
      new AsrsEngine(
        model,
        ["2026-01-05"],
        defaultAsrsSettings,
        () => [],
        db.sink(id),
        saved ? JSON.parse(saved) : undefined,
        { run_id: id, execution_mode: "external", supply_stock: {} },
      );
    const e = engine();
    e.step();
    e.advanceClock(37);
    db.save(id, e.checkpoint(), e.snapshot());
    db.status(id, "paused", "pause");
    assert.equal(db.utilization(id)?.samples.length, 0);
    const checkpoint = db.required(id, true).checkpoint_json;
    assert.throws(
      () =>
        db.transaction(() => {
          engine(checkpoint).advanceClock(100);
          throw Error("abort");
        }),
      /abort/,
    );
    assert.equal(db.utilization(id)?.samples.length, 0);
    const restored = engine(checkpoint);
    db.transaction(() => {
      restored.advanceClock(125.5);
      db.save(id, restored.checkpoint(), restored.snapshot());
    });
    db.status(id, "paused", "pause");
    assert.deepEqual(
      db.utilization(id)?.samples.map((s) => s.at),
      [60, 120],
    );
    db.status(id, "stopped", "stop");
    db.status(id, "stopped", "stop");
    const result = db.utilization(id, 60)!;
    assert.deepEqual(
      result.samples.map((s) => s.at),
      [120, 125.5],
    );
    assert.equal(result.summary?.count, 3);
    assert.equal(result.summary?.groups[0][0].total, 11);
    assert.equal(result.summary?.groups[1][0].avg, 0);
    assert.equal(result.summary?.groups[2][0].used, 2);
    assert.throws(() => db.utilization(id, NaN), /cursor/);
  } finally {
    db.db.close();
  }
});
