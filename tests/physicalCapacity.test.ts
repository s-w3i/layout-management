import test from "node:test";
import assert from "node:assert/strict";
import { withHierarchy } from "../shared/attributeHierarchy.js";
import { gridPlan } from "../shared/gridPlanning.js";
import type { Row } from "../shared/model.js";
import { syncBuffers } from "../web/src/warehouse.js";
import { native, physical, project, sku } from "./fixtures.js";

const normal = { ...physical, chilled: false };
const large = {
  ...normal,
  max_item_length: 0.6,
  max_item_height: 0.6,
  max_item_width: 0.6,
};
const heavy = { ...normal, max_item_weight: 16 };
const both = { ...large, max_item_weight: 16 };

function warehouse() {
  return withHierarchy(project(1, 3, 4), [["chilled"]]);
}
function preview(
  p: Row,
  attributes: Record<string, Row>,
  slots: Record<string, number> = {},
) {
  const stock = Object.entries(attributes).map(([name, profile]) => {
    const span = profile.max_item_length === 0.6 ? 2 : 1;
    return {
      ...sku(name, 1, 1, slots[name] ?? span, profile),
      slots_per_unit: span,
    };
  });
  return gridPlan(
    p,
    native({ command: "geometry", project: p }),
    attributes,
    stock,
  );
}

test("physical rows split each user leaf once, with both exceptions in one class", () => {
  const p = warehouse();
  const before = structuredClone(p);
  const plan = preview(
    p,
    {
      A: normal,
      B: large,
      C: heavy,
      D: both,
      E: { ...normal, chilled: true },
      F: { chilled: true },
      G: { ...normal, max_item_weight: 0 },
    },
    { F: 3, G: 2 },
  );
  assert.deepEqual(
    plan.coverage.map((b) => [b.name, b.skus, b.required]),
    [
      ["Ambient", 4, 6],
      ["Standard", 1, 1],
      ["Oversize / Overweight", 3, 5],
      ["Chilled", 1, 1],
      ["Standard", 1, 1],
      ["Oversize / Overweight", 0, 0],
    ],
  );
  assert.equal(plan.requiredSlots, 7);
  assert.equal(plan.excluded, 2);
  assert.equal(plan.excludedSlots, 5);
  assert.deepEqual(
    plan.rackLevels.map((b) => b.racks),
    [2, 3],
  );
  assert.deepEqual(
    plan.branches.map((b) => b.id),
    ["0", "1"],
  );
  assert.deepEqual(plan.levels, [["chilled"]]);
  assert.deepEqual(p, before);
  assert.equal(plan.branches[0].short, 5);
  assert.ok(plan.shortageRacks.has("G1_0"));
  assert.deepEqual(
    plan.shortages.map((b) => b.short),
    [5, 1],
  );
});

test("a shared capable position counts once and can serve standard demand when spare", () => {
  const p = warehouse();
  Object.assign(p.location_attributes.Z1, {
    oversize_capable: true,
    max_item_weight: 20,
  });
  const plan = preview(p, { A: normal, B: heavy }, { A: 11 });
  const [parent, ordinary, special] = plan.coverage;
  assert.deepEqual(
    [ordinary.capacity, special.capacity, parent.capacity],
    [11, 1, 12],
  );
  assert.deepEqual(plan.shortages, []);
  const crowded = preview(p, { A: normal, B: heavy }, { A: 12 });
  assert.deepEqual(
    crowded.shortages.map((b) => b.physical),
    ["Standard"],
  );
  const restricted = preview(p, { B: heavy }, { B: 5 });
  const row = restricted.coverage.at(-1)!;
  assert.deepEqual([row.minRacks, row.capacity, row.short], [2, 4, 1]);
  assert.equal(restricted.coverage[0].short, 1);
  assert.equal(restricted.minimumRacks, 2);
});

test("heavy loads require a capable anchor on shelf two with adequate local weight", () => {
  const p = warehouse();
  const slots = p.location_attributes;
  slots["Z1/A01/B-G1_0/L01/S01"] = { oversize_capable: true, max_item_weight: 20 };
  slots["Z1/A01/B-G1_0/L02/S01"] = { oversize_capable: true };
  assert.equal(preview(p, { A: heavy }).shortages[0].short, 1);
  slots["Z1/A01/B-G1_0/L02/S01"].max_item_weight = 20;
  const plan = preview(p, { A: heavy });
  assert.equal(plan.coverage.at(-1)!.capacity, 1);
  assert.deepEqual(plan.shortages, []);
  const result = native({ project: p, sku_rows: [sku("A", 1, 1, 1, heavy)] });
  assert.equal(result.summary.assigned_count, 1);
});

test("the full oversize footprint must fit adjacent capable ASRS buffers", () => {
  const p = warehouse();
  p.storage_layout.system_type = "Mini-load ASRS";
  const sparse = syncBuffers(p);
  const storage = sparse.storage_layout;
  const buffers = storage.buffers;
  sparse.location_attributes.Z1.oversize_capable = true;
  storage.buffers = buffers.filter(
    (b: Row) => b.level === 1 && b.slot % 2 === 1,
  );
  const gap = preview(sparse, { A: large });
  assert.equal(gap.branches[0].capacity, 2);
  assert.equal(gap.shortages[0].short, 2);
  storage.buffers = buffers.filter((b: Row) => b.level === 1 && b.slot <= 2);
  const joined = preview(sparse, { A: large });
  assert.equal(joined.coverage.at(-1)!.capacity, 2);
  assert.deepEqual(joined.shortages, []);
});

test("physical storage stands alone without user levels, respects rotation and machine limits", () => {
  const p = withHierarchy(warehouse(), []);
  const rotated = {
    ...normal,
    max_item_length: 0.5,
    max_item_width: 1.9,
    max_item_height: 1,
    max_item_weight: 12.5,
  };
  const plan = preview(p, { A: rotated });
  assert.deepEqual(
    plan.coverage.map((b) => [b.name, b.depth, b.skus]),
    [
      ["Standard", 0, 1],
      ["Oversize / Overweight", 0, 0],
    ],
  );
  assert.equal(plan.minimumRacks, 1);
  p.storage_layout.machine_carrying_capacity.max_item_weight = 10;
  assert.equal(preview(p, { A: rotated }).coverage[1].skus, 1);
  p.storage_layout.system_type = "Mini-load ASRS";
  p.machine_carrying_capacity = {
    ...rotated,
    max_item_length: 0.4,
  };
  assert.equal(preview(syncBuffers(p), { A: rotated }).coverage[1].skus, 1);
});

for (const strategy of ["basic", "abc_affinity"])
  test(
    strategy + " leaves unknown or zero weight unassigned and out of capacity",
    () => {
      const p = warehouse();
      p.location_attributes.Z1.oversize_capable = true;
      const { max_item_weight, ...unknown } = normal;
      const zero = { ...normal, max_item_weight: 0 };
      const plan = preview(p, { A: unknown, B: zero });
      assert.deepEqual(plan.coverage, []);
      assert.equal(plan.requiredSlots, 0);
      assert.equal(plan.minimumRacks, 0);
      const data = native({
        project: p,
        settings: { strategy },
        orders: {
          baskets: [{ date: "2023-01-01", store: "S", skus: ["A", "B"] }],
        },
        sku_rows: [sku("A", 1, 1, 1, unknown), sku("B", 1, 1, 1, zero)],
      });
      assert.equal(data.validation.unassigned_loads, 2);
      for (const row of data.assignments) {
        assert.equal(row.assignment_status, "UNASSIGNED_UNVERIFIED_WEIGHT");
        assert.equal(row.occupied_slot_count, 0);
      }
    },
  );
