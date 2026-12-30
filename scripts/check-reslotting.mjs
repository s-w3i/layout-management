// Run headless acceptance in a fresh disposable database. Keep outputs for inspection.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  baseline,
  initial,
  manifest,
} from "../dist-server/server/reslotting/data.js";
import { replay } from "../dist-server/server/reslotting/replay.js";
import { Reslotting } from "../dist-server/server/reslotting/service.js";

const base = join(process.env.DATA_DIR || ".data", "reslotting");
const root = join(base, "validation-" + Date.now());
mkdirSync(root);
cpSync(join(base, "baseline"), join(root, "baseline"), { recursive: true });
console.log("Isolated trial", root);
let service = new Reslotting(root);
const systems = ["amr", "asrs"];
const get = (sys) => service.report(sys);
function post(sys, action, extra = {}) {
  const { attempt, revision, proposal } = get(sys);
  return service.submit(sys, {
    attempt,
    revision,
    request: randomUUID(),
    action,
    proposal: proposal?.id,
    ...extra,
  });
}
async function idle(sys) {
  for (let i = 0; i < 3600; i++) {
    const state = get(sys);
    if (!state.job) {
      if (state.error) throw new Error(state.error);
      return state;
    }
    await wait(500);
  }
  throw new Error("Period timed out");
}
// A split order must retain its ID. Its refill and final return must settle before the next run.
for (const sys of systems) {
  const b = baseline(root, sys),
    stock = initial(b),
    load = b.assigned[0],
    sku = load.sku;
  const qty = load.total_slotted_ea + 1;
  const lines = [
    {
      sku,
      quantity_micro: qty * 1e6,
      source_row: 1,
      date: "2023-08-01",
      source_time: "08:00:00",
      uom: "EA",
      store: "A",
      order_reference: "split",
    },
  ];
  const first = replay(b, stock, "2023-08-01", lines);
  assert.equal(first.metrics.fulfilled, 1);
  assert.equal(first.metrics.picked, qty);
  assert.ok(first.metrics.refills > 0);
  const second = replay(b, first.stock, "2023-08-02", [
    { ...lines[0], date: "2023-08-02", source_row: 2, quantity_micro: 1e6 },
  ]);
  assert.equal(second.metrics.picked, 1);
  console.log(sys, "split order, refill and next period passed");
}
for (const sys of systems) {
  post(sys, "start", { frequency: "weekly" });
  const pending = get(sys);
  post(sys, "skip");
  assert.equal(get(sys).stage, "running");
  post(sys, "cancel");
  assert.equal(get(sys).history, pending.history);
  post(sys, "reset");
  assert.equal(get(sys).stage, "ready");
}
const asrs = get("asrs");
post("amr", "resetAll", { other: asrs.attempt, otherRevision: asrs.revision });
assert.notEqual(get("asrs").attempt, asrs.attempt);
for (const sys of systems) post(sys, "start", { frequency: "monthly" });
service.close();
service = new Reslotting(root);
async function run(sys) {
  const initial = get(sys);
  assert.equal(initial.stage, "waiting");
  const summaries = [];
  for (const month of ["08", "09"]) {
    const prior = get(sys);
    post(sys, "review");
    const preview = await idle(sys);
    assert.equal(preview.stage, "review");
    assert.equal(preview.version, prior.version);
    const changes = preview.proposal.swaps.length;
    console.log(sys, month, "swaps", changes);
    const decision = {
      request: randomUUID(),
      attempt: preview.attempt,
      revision: preview.revision,
      proposal: preview.proposal.id,
      action: changes ? "approve" : "reject",
    };
    if (changes)
      assert.throws(
        () => service.submit(sys, { ...decision, proposal: "stale" }),
        /Proposal changed/,
      );
    service.submit(sys, decision);
    const done = await idle(sys);
    assert.equal(done.stage, month === "08" ? "waiting" : "complete");
    const period = done.periods[0];
    console.log(sys, month, period.metrics);
    assert.equal(done.history, prior.history + period.metrics.lines);
    assert.equal(service.submit(sys, decision).history, done.history);
    assert.equal(done.version, prior.version + (changes ? 1 : 0));
    let exported = -1;
    for (const data of service.export(sys))
      for (const byte of data) if (byte === 10) exported++;
    assert.equal(exported, done.history);
    if (month === "08")
      assert.equal(done.history, 982992 + manifest(root).months.august.lines);
    const archive = service.archive(sys, period.id);
    if (summaries.length) {
      const last = service.archive(sys, summaries[0].id);
      assert.deepEqual(archive.old, last.result.stock);
      assert.deepEqual(archive.opening.units, archive.old.units);
    }
    post(sys, "compare", { period: period.id });
    const compared = await idle(sys);
    assert.equal(compared.history, done.history);
    assert.equal(compared.version, done.version);
    assert.ok(compared.periods[0].comparison);
    summaries.push(compared.periods[0]);
    console.log(sys, month, "comparison", summaries.at(-1).comparison);
    writeFileSync(
      join(root, sys + ".json"),
      JSON.stringify(summaries, null, 2),
    );
  }
  post(sys, "review", { policy: { minutes: 1, seconds: 3600, limit: 1 } });
  const empty = await idle(sys);
  assert.equal(empty.proposal.swaps.length, 0);
  assert.throws(() => post(sys, "approve"), /No changes/);
  post(sys, "reject");
  assert.equal(get(sys).stage, "complete");
  const after = post(sys, "reset");
  assert.equal(after.history, 982992);
  assert.equal(after.version, 0);
  assert.equal(after.stage, "ready");
  assert.equal(after.periods.length, 2);
  assert.notEqual(after.attempt, initial.attempt);
  assert.deepEqual(service.archive(sys, summaries[1].id).period, summaries[1]);
}
try {
  await Promise.all(systems.map(run));
  console.log("PASS", root);
} finally {
  service.close();
}
