// Run headless acceptance in a fresh disposable database. Keep outputs for inspection.
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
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
mkdirSync(root, { recursive: true });
if (existsSync(join(base, "baseline")))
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
async function upload(sys, name, csv) {
  const before = get(sys);
  post(sys, "import", { name, csv });
  const staged = await idle(sys);
  assert.equal(staged.history, before.history);
  assert.equal(staged.stage, "ready");
  assert.ok(staged.batch);
}
async function selectMonth(sys, month) {
  const prior = get(sys);
  post(sys, "import", { example: month });
  const staged = await idle(sys);
  assert.equal(staged.history, prior.history);
  assert.equal(staged.batch.name, "unseen_" + month + ".csv");
  assert.equal(staged.batch.rows, manifest(root).months[month].lines);
  post(sys, "start", { frequency: "monthly" });
}
for (const sys of systems) {
  await upload(
    sys,
    "example.csv",
    "date,sku,quantity_ea\n2025-03-04,135075,4\n",
  );
  const staged = get(sys);
  post(sys, "review");
  const manual = await idle(sys);
  assert.equal(manual.proposal.manual, true);
  assert.equal(manual.proposal.cutoff, staged.start);
  assert.ok(manual.proposal.swaps.length);
  post(sys, "approve");
  const edited = await idle(sys);
  assert.equal(edited.stage, "ready");
  assert.equal(edited.version, staged.version + 1);
  assert.deepEqual(edited.batch, staged.batch);
  assert.equal(edited.history, staged.history);
  assert.equal(edited.periods.length, 0);
  const cells = service.map(sys).cells;
  const mock = post(sys, "mock");
  assert.equal(mock.history, staged.history + 1);
  assert.equal(mock.start, "2025-03-05");
  assert.equal(mock.stage, "ready");
  assert.equal(mock.periods.length, 0);
  assert.deepEqual(service.map(sys).cells, cells);
  post(sys, "review");
  const fresh = await idle(sys);
  assert.equal(fresh.proposal.cutoff, mock.start);
  assert.equal(fresh.proposal.from, "2025-02-05");
  post(sys, "reject");
  assert.equal(get(sys).stage, "ready");
  console.log(
    sys,
    "manual approval leaves the CSV untouched and mock completion only updates history",
  );
  await upload(
    sys,
    "second.csv",
    "date,sku,quantity_ea\n2025-03-10,135075,4\n",
  );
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
for (const sys of systems) await selectMonth(sys, "august");
service.close();
service = new Reslotting(root);
async function run(sys) {
  const initial = get(sys);
  assert.equal(initial.stage, "waiting");
  const summaries = [];
  for (const month of ["08", "09"]) {
    if (month === "09") await selectMonth(sys, "september");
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
    assert.equal(done.stage, "ready");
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
  assert.equal(get(sys).stage, "ready");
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
