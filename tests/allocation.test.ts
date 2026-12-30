import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { attributeRows, type Row } from "../shared/model.js";
import {
  locationProfile,
  withHierarchy,
  hierarchyErrors,
} from "../shared/attributeHierarchy.js";
import { discoverZoneAttributes } from "../shared/editor.js";
import { gridPlan, planEdit } from "../shared/gridPlanning.js";
import { allocationBlocker, suggestAllocation } from "../shared/allocation.js";
import { native, project, physical, sku } from "./fixtures.js";
import { syncBuffers } from "../web/src/warehouse.js";

const profiles = {
  A: { ...physical, chilled: false, flammable: false, tablet: true },
  B: { ...physical, chilled: false, flammable: true, tablet: false },
  C: { ...physical, chilled: true, flammable: false, tablet: false },
};
const stock = [
  { sku: "A", required_slots: 5 },
  { sku: "B", required_slots: 3 },
  { sku: "C", required_slots: 4 },
];
const levels = [["chilled"], ["flammable"], ["tablet"]];
function sample() {
  const p = withHierarchy(
    discoverZoneAttributes(project(4, 2, 2), profiles, "sample.csv"),
    levels,
  );
  p.location_attributes.Z2.chilled = true;
  return p;
}
function plan(p: Row, rows: Row[] = stock) {
  return gridPlan(
    p,
    native({ command: "geometry", project: p }),
    profiles,
    rows,
  );
}

test("rack totals round each prefix once and allow siblings to share a parent", () => {
  const p = sample();
  const g = native({ command: "geometry", project: p });
  const attrs = {
    ...profiles,
    D: { ...physical, chilled: false, flammable: false, tablet: false },
  };
  const demand = ["A", "B", "C", "D"].map((sku) => ({
    sku,
    required_slots: sku === "A" ? 3 : 2,
  }));
  const result = gridPlan(p, g, attrs, demand);
  // Four cells per rack. Ambient needs seven and Chilled needs two.
  // Ambient splits to 5 + 2, and then 2 + 3 + 2.
  assert.equal(result.requiredSlots, 9);
  assert.equal(result.minimumRacks, 3);
  assert.deepEqual(
    result.rackLevels.map((l) => l.racks),
    [3, 4, 4, 4],
  );
  const ambient = result.coverage.find((b) => b.id === "0")!;
  assert.equal(ambient.minRacks, 2);
  assert.equal(ambient.capacity, 8);
  assert.deepEqual(ambient.ids, new Set(["G1_0", "G3_0"]));
  assert.equal(result.coverage.find((b) => b.id === "00")!.capacity, 8);
  assert.equal(result.branches.length, 4);
  assert.equal(result.shortages.length, 2);
  const changed = planEdit(p, ["Z1/A01"], { flammable: false }).project;
  const after = gridPlan(changed, g, attrs, demand);
  assert.deepEqual(after.rackLevels, result.rackLevels);
  assert.deepEqual(
    after.coverage.find((b) => b.id === "00")!.ids,
    new Set(["G1_0", "G3_0"]),
  );
  assert.equal(after.coverage.find((b) => b.id === "00")!.capacity, 8);
  assert.equal(after.coverage.find((b) => b.id === "0")!.capacity, 8);
});

test("design estimates work before drawing racks and honor grouped or missing levels", () => {
  const p = sample();
  const demand = stock.map((r) => ({ ...r, required_slots: 1 }));
  assert.equal(gridPlan(p, null, profiles, demand).minimumRacks, 2);
  const grouped = withHierarchy(p, [["chilled", "tablet"], ["flammable"]]);
  const result = gridPlan(grouped, null, profiles, demand);
  assert.deepEqual(
    result.rackLevels.map((l) => l.racks),
    [3, 3, 3],
  );
  assert.deepEqual(
    result.coverage.filter((b) => !b.physical).map((b) => b.id),
    ["00", "001", "01", "010", "10", "100"],
  );
  const noHierarchy = withHierarchy(p, []);
  assert.equal(gridPlan(noHierarchy, null, profiles, demand).minimumRacks, 1);
  assert.equal(gridPlan(p, null, profiles, []).minimumRacks, null);
  assert.equal(gridPlan(p, null, profiles, demand.slice(1)).minimumRacks, null);
  const partial = gridPlan(
    p,
    null,
    { ...profiles, A: { ...physical, chilled: false } },
    demand,
  );
  assert.deepEqual(
    partial.rackLevels.map((l) => l.racks),
    [2, null, null, null],
  );
});

test("allocation requires every Level 1 field on every zone and current stock", () => {
  const p = sample();
  assert.equal(allocationBlocker(p, plan(p), true), "");
  assert.match(allocationBlocker(p, plan(p), false), /stock/);
  const single = withHierarchy(p, [["chilled"]]);
  assert.match(allocationBlocker(single, plan(single), true), /child level/);
  const multi = withHierarchy(sample(), [["chilled", "tablet"], ["flammable"]]);
  multi.location_attributes.Z1.tablet = false;
  assert.throws(() => suggestAllocation(multi, plan(multi)), /Level 1.*Z2/);
  delete p.location_attributes.Z1.chilled;
  assert.throws(() => suggestAllocation(p, plan(p), true), /Level 1.*Z1/);
});

test("enabling Yes-only clears old child No values without changing the input or physical limits", () => {
  const p = sample();
  p.location_attributes["Z1/A01"] = { flammable: false };
  p.location_attributes["Z1/A01/B-G1_0"] = {
    tablet: true,
    oversize_capable: false,
    max_item_weight: 5,
  };
  const next = withHierarchy(p, levels, true);
  assert.equal(next.positive_child_flags, true);
  assert.equal(p.location_attributes["Z1/A01"].flammable, false);
  assert.equal(next.location_attributes["Z1/A01"], undefined);
  assert.equal(next.location_attributes.Z1.chilled, false);
  assert.equal(next.location_attributes.Z2.chilled, true);
  assert.deepEqual(
    next.location_attributes["Z1/A01/B-G1_0"],
    p.location_attributes["Z1/A01/B-G1_0"],
  );
  assert.deepEqual(hierarchyErrors(next), []);
  assert.deepEqual(
    planEdit(next, ["Z1/A01/B-G1_0"], { flammable: true }).errors,
    [],
  );
  assert.match(
    hierarchyErrors(withHierarchy(next, levels, false))[0],
    /flammable/,
  );
});

test("Yes-only editing skips blank child levels and keeps explicit zone rules", () => {
  const p = sample();
  p.positive_child_flags = true;
  const path = "Z1/A01/B-G1_0";
  const edit = planEdit(p, [path], { tablet: true, flammable: false });
  assert.deepEqual(edit.errors, []);
  assert.deepEqual(edit.project.location_attributes[path], { tablet: true });
  assert.equal(edit.project.location_attributes.Z1.chilled, false);
  native({ command: "geometry", project: edit.project });
  const child = path + "/L01/S01";
  assert.match(
    planEdit(edit.project, [child], { tablet: false }).errors[0],
    /inherits tablet/,
  );
  const clear = planEdit(edit.project, [path], { tablet: false }, "review");
  assert.deepEqual(clear.errors, []);
  assert.equal(clear.project.location_attributes[path], undefined);
  delete edit.project.location_attributes.Z1.chilled;
  assert.match(hierarchyErrors(edit.project)[0], /needs chilled/);
  assert.match(
    native({ command: "geometry", project: edit.project }, true).error,
    /needs chilled/,
  );
});

test("Yes-only suggestions and native slotting agree on implicit No", () => {
  const p = sample();
  p.positive_child_flags = true;
  const draft = suggestAllocation(p, plan(p), true, "minimum");
  assert.deepEqual(hierarchyErrors(draft), []);
  assert.deepEqual(plan(draft).shortages, []);
  for (const values of Object.values<Row>(draft.location_attributes)) {
    for (const key of ["flammable", "tablet"])
      assert.notEqual(values[key], false);
  }
  const result = native({
    project: draft,
    sku_rows: stock.map(({ sku: id, required_slots: qty }) =>
      sku(id, 1, qty, qty, profiles[id as keyof typeof profiles]),
    ),
  });
  assert.equal(result.validation.passed, true);
  assert.equal(result.summary.assigned_count, 12);
});

test("a draft can split a boundary, count exact slots and keep its input intact", () => {
  const p = sample(),
    original = structuredClone(p),
    before = plan(p);
  const draft = suggestAllocation(p, before);
  assert.deepEqual(p, original);
  assert.deepEqual(suggestAllocation(p, before), draft);
  const after = plan(draft);
  assert.deepEqual(after.incomplete, new Set(["G4_0"]));
  assert.deepEqual(after.unassigned, after.incomplete);
  assert.deepEqual(after.shortages, []);
  assert.deepEqual(
    after.branches.map((b) => b.capacity),
    [5, 3, 8],
  );
  assert.deepEqual(hierarchyErrors(draft), []);
  assert.deepEqual(suggestAllocation(draft, after), draft);
  assert.match(
    planEdit(draft, ["Z1/A01"], { chilled: true }).errors[0],
    /inherits/,
  );
});

test("manual descendants stay editable, and replanning retains parent and physical values", () => {
  const p = sample();
  const path = "Z1/A01/B-G1_0";
  p.location_attributes[path] = {
    flammable: true,
    max_item_weight: 7,
    oversize_capable: false,
  };
  p.location_attributes[path + "/L01/S02"] = { tablet: false };
  const draft = suggestAllocation(p, plan(p));
  assert.deepEqual(
    draft.location_attributes[path],
    p.location_attributes[path],
  );
  assert.equal(draft.location_attributes["Z1/A01"]?.flammable, undefined);
  assert.equal(locationProfile(draft, path + "/L01/S02").tablet, false);
  assert.deepEqual(plan(draft).incomplete, new Set(["G4_0"]));
  const next = suggestAllocation(p, plan(p), true);
  assert.deepEqual(next.location_attributes.Z1, p.location_attributes.Z1);
  assert.deepEqual(next.location_attributes.Z2, p.location_attributes.Z2);
  assert.equal(next.location_attributes[path].max_item_weight, 7);
  assert.equal(next.location_attributes[path].oversize_capable, false);
  assert.deepEqual(plan(next).shortages, []);
});

test("unavailable temperature capacity stays short instead of changing the zone", () => {
  const p = sample();
  p.location_attributes.Z2.chilled = false;
  const draft = suggestAllocation(p, plan(p));
  const after = plan(draft);
  assert.deepEqual(
    after.shortages.map((b) => [b.id, b.required - b.capacity]),
    [["100:standard", 4]],
  );
  assert.equal(draft.location_attributes.Z2.chilled, false);
});

test("sparse ASRS buffers and grouped child fields use only real slots", () => {
  const p = withHierarchy(sample(), [["chilled"], ["tablet", "flammable"]]);
  p.storage_layout.system_type = "Mini-load ASRS";
  const sparse = syncBuffers(p);
  sparse.storage_layout.buffers = sparse.storage_layout.buffers.filter(
    (b: Row) => b.level === 2 && b.slot === 1,
  );
  const rows = stock.map((r) => ({ ...r, required_slots: 1 }));
  const draft = suggestAllocation(sparse, plan(sparse, rows));
  const check = plan(draft, rows);
  assert.deepEqual(check.incomplete, new Set(["G4_0"]));
  assert.equal(
    check.branches.reduce((s, b) => s + b.capacity, 0),
    4,
  );
  assert.deepEqual(check.shortages, []);
  for (const id of check.assigned)
    for (const attrs of check.valuesByRack.get(id)!.values()) {
      assert.equal(typeof attrs.flammable, "boolean");
      assert.equal(typeof attrs.tablet, "boolean");
    }
});

for (const kind of ["amr", "asrs"])
  test(
    kind +
      " example covers all six demand combinations with fixed temperatures",
    () => {
      const csv = (file: string): Row[] =>
        parse(readFileSync("examples/" + file + ".csv"), {
          columns: true,
          bom: true,
          skip_empty_lines: true,
        });
      const attrs = attributeRows(csv("sku-attributes"));
      const p = withHierarchy(
        discoverZoneAttributes(
          JSON.parse(readFileSync("examples/" + kind + ".grid.json", "utf8")),
          attrs,
          "sku-attributes.csv",
        ),
        levels,
      );
      for (const zone of Object.values<Row>(p.location_attributes))
        zone.chilled ??= false;
      const g = native({ command: "geometry", project: p }),
        rows = csv("stock");
      const before = gridPlan(p, g, attrs, rows);
      const draft = suggestAllocation(p, before);
      const after = gridPlan(draft, g, attrs, rows);
      assert.equal(after.branches.length, 6);
      assert.equal(after.shortages.length, 0);
      assert.deepEqual(after.incomplete, after.unassigned);
      assert.equal(after.assigned.size, before.minimumRacks);
      assert.equal(
        after.unassigned.size,
        after.racks.length - before.minimumRacks!,
      );
      const separate = gridPlan(
        suggestAllocation(p, before, false, "dedicated"),
        g,
        attrs,
        rows,
      );
      assert.equal(separate.assigned.size, before.rackLevels.at(-1)!.racks);
      assert.equal(separate.mixedRacks.size, 0);
      assert.deepEqual(separate.shortages, []);
      assert.deepEqual(separate.incomplete, separate.unassigned);
      assert.equal(after.racks.length, kind === "amr" ? 342 : 378);
      for (const [zone, rules] of Object.entries(p.location_attributes))
        assert.deepEqual(draft.location_attributes[zone], rules);
    },
  );

test("dedicated stops at one combination per rack and replanning frees the extras", () => {
  const p = sample();
  const rows = stock.map((r) => ({ ...r, required_slots: 1 }));
  const separate = suggestAllocation(p, plan(p, rows), false, "dedicated");
  const check = plan(separate, rows);
  assert.deepEqual(check.assigned, new Set(["G1_0", "G2_0", "G3_0"]));
  assert.equal(check.mixedRacks.size, 0);
  const compact = suggestAllocation(separate, check, true, "minimum");
  const next = plan(compact, rows);
  assert.deepEqual(next.assigned, new Set(["G1_0", "G2_0"]));
  assert.deepEqual(next.mixedRacks, new Set(["G1_0"]));
  assert.deepEqual(next.unassigned, new Set(["G3_0", "G4_0"]));
  assert.equal(compact.location_attributes["Z1/A02/B-G3_0"], undefined);
  assert.throws(
    () => suggestAllocation(compact, next, false, "dedicated"),
    /Replan/,
  );
  assert.deepEqual(
    suggestAllocation(compact, next, true, "dedicated"),
    separate,
  );
});

function travelGrid(stations: number[][], racks: number[][], asrs = false) {
  const p = sample();
  p.grid.length_m = 4;
  if (asrs) p.storage_layout.system_type = "Mini-load ASRS";
  p.markers = [...stations, ...racks].map(([column, row], i) => ({
    column,
    row,
    role: i < stations.length ? "workstation" : "rack",
    endpoint_id: "N" + i,
  }));
  p.zone_assignments = Object.fromEntries(
    racks.map(([x, y]) => ["G" + x + "_" + y, "Z1"]),
  );
  return syncBuffers(p);
}

const smallOrder = stock.map((r) => ({
  ...r,
  required_slots: r.sku === "A" ? 4 : 0,
}));

test("both modes follow the machine from all four sides of an ASRS layout", () => {
  const racks = [
    [1, 1],
    [1, 3],
    [3, 1],
    [3, 3],
  ];
  for (const [side, expected] of [
    [
      [4, 2],
      ["G3_1", "G3_3"],
    ],
    [
      [0, 2],
      ["G1_1", "G1_3"],
    ],
    [
      [2, 0],
      ["G1_1", "G3_1"],
    ],
    [
      [2, 4],
      ["G1_3", "G3_3"],
    ],
  ] as const) {
    const p = travelGrid([[...side]], racks, true);
    const g = native({ command: "geometry", project: p });
    const rows = smallOrder.map((r) => ({
      ...r,
      required_slots: r.required_slots * 2,
    }));
    g.racks.reverse();
    for (const mode of ["minimum", "dedicated"] as const) {
      const draft = suggestAllocation(
        p,
        gridPlan(p, g, profiles, rows),
        true,
        mode,
      );
      assert.deepEqual(plan(draft, rows).assigned, new Set(expected));
    }
  }
});

test("distance uses physical metres and a valid return path, including detours", () => {
  const p = travelGrid(
    [[0, 0]],
    [
      [1, 0],
      [0, 2],
    ],
  );
  p.grid.spacing_m = 3;
  p.grid.width_m = 12;
  const first = (q: Row) =>
    plan(suggestAllocation(q, plan(q, smallOrder)), smallOrder).assigned;
  assert.deepEqual(first(p), new Set(["G0_2"]));
  p.grid.spacing_m = 1;
  p.grid.width_m = 4;
  assert.deepEqual(first(p), new Set(["G1_0"]));
  p.deleted_lanes = [
    { start: { column: 0, row: 0 }, end: { column: 1, row: 0 } },
  ];
  assert.deepEqual(first(p), new Set(["G0_2"]));
  p.coordinate_overrides = [{ column: 0, row: 2, x: 0, y: 3.5 }];
  assert.deepEqual(first(p), new Set(["G1_0"]));
});

test("one-way trips cannot use different outbound and return workstations", () => {
  const p = travelGrid(
    [
      [0, 0],
      [2, 0],
    ],
    [[1, 0]],
  );
  p.one_way_lanes = [0, 1].map((column) => ({
    start: { column, row: 0 },
    end: { column: column + 1, row: 0 },
  }));
  p.deleted_lanes = [0, 1, 2].map((column) => ({
    start: { column, row: 0 },
    end: { column, row: 1 },
  }));
  p.grid.width_m = 2;
  const blocked = plan(p, smallOrder);
  assert.equal(blocked.racks[0].service_round_trip_m, null);
  assert(blocked.unreachable.has("G1_0"));
  assert.equal(
    plan(suggestAllocation(p, blocked), smallOrder).assigned.size,
    0,
  );
  p.one_way_lanes.pop();
  const open = plan(p, smallOrder);
  assert.equal(open.racks[0].service_station, "N1");
  assert.equal(open.racks[0].service_round_trip_m, 2);
  assert.equal(open.racks[0].distance, null);
  assert.deepEqual(
    plan(suggestAllocation(p, open), smallOrder).assigned,
    new Set(["G1_0"]),
  );
});

test("loaded AMRs cannot cross a rack, and an unfinished map uses stable addresses", () => {
  const p = travelGrid(
    [[0, 0]],
    [
      [1, 0],
      [2, 0],
    ],
  );
  const g = plan(p, smallOrder);
  assert.equal(g.racks.find((r) => r.id === "G2_0")!.service_round_trip_m, 8);
  const draft = travelGrid(
    [],
    [
      [2, 0],
      [1, 0],
    ],
  );
  const before = plan(draft, smallOrder);
  before.racks.reverse();
  assert.deepEqual(
    plan(suggestAllocation(draft, before), smallOrder).assigned,
    new Set(["G1_0"]),
  );
});

test("dedicated flags separate standard and overweight loads without changing the equipment", () => {
  const p = sample();
  Object.assign(p.location_attributes.Z1, {
    oversize_capable: true,
    max_item_weight: 25,
  });
  const attrs = { A: profiles.A, B: { ...profiles.A, max_item_weight: 16 } };
  const rows = stock.slice(0, 2).map((r) => ({ ...r, required_slots: 1 }));
  const g = native({ command: "geometry", project: p });
  const calc = (q: Row) => gridPlan(q, g, attrs, rows);
  const draft = suggestAllocation(p, calc(p), false, "dedicated");
  const after = calc(draft);
  assert.deepEqual(after.assigned, new Set(["G1_0", "G3_0"]));
  assert.deepEqual(after.shortages, []);
  assert.deepEqual(draft.location_attributes.Z1, p.location_attributes.Z1);
  const result = native({
    project: draft,
    sku_rows: Object.entries(attrs).map(([sku, sku_requirements]) => ({
      sku,
      sku_requirements,
      total_slotted_ea: 1,
      total_required_ea: 1,
      required_slots: 1,
      velocity_class: "A",
      pick_frequency: 1,
    })),
  });
  assert.equal(result.summary.assigned_count, 2);
  assert.equal(new Set(result.assignments.map((a: Row) => a.rack_id)).size, 2);
  const compact = suggestAllocation(draft, after, true, "minimum");
  assert.equal(calc(compact).assigned.size, 1);
  assert.deepEqual(calc(compact).shortages, []);
});

test("minimum reuses a required rear rack before opening another at the front", () => {
  const p = sample();
  p.location_attributes["Z1/A02/B-G3_0"] = {
    oversize_capable: true,
    max_item_weight: 20,
  };
  const attrs = { A: profiles.A, B: { ...profiles.B, max_item_weight: 16 } };
  const rows = stock.slice(0, 2).map((r) => ({ ...r, required_slots: 1 }));
  const g = native({ command: "geometry", project: p });
  const calc = (q: Row) => gridPlan(q, g, attrs, rows);
  const draft = suggestAllocation(p, calc(p), false, "minimum");
  assert.deepEqual(calc(draft).assigned, new Set(["G3_0"]));
  assert.deepEqual(calc(draft).shortages, []);
  assert.deepEqual(
    calc(suggestAllocation(p, calc(p), false, "dedicated")).assigned,
    new Set(["G1_0", "G3_0"]),
  );
});

test("dedicated keeps branches separate even if the only way to cover demand is to share", () => {
  const p = sample();
  const next = plan(suggestAllocation(p, plan(p), true, "dedicated"));
  assert.equal(next.mixedRacks.size, 0);
  assert.equal(next.shortages.length, 1);
  assert.equal(next.unassigned.size, 1);
  assert.deepEqual(
    plan(suggestAllocation(p, plan(p), true, "minimum")).shortages,
    [],
  );
});

function twoAisles() {
  const p = sample();
  p.grid.length_m = 4;
  p.markers = p.markers.filter((m: Row) => m.role === "workstation");
  // Both aisles have an equally close service lane along their outer edge.
  p.markers.push({
    column: 3,
    row: 0,
    role: "workstation",
    endpoint_id: "WS2",
  });
  p.zone_assignments = {};
  for (let row = 1; row <= 4; row++)
    for (let column = 1; column <= 2; column++) {
      const id = "G" + column + "_" + row;
      p.markers.push({ column, row, role: "rack", endpoint_id: "R" + id });
      p.zone_assignments[id] = "Z1";
    }
  return syncBuffers(p);
}

for (const mode of ["minimum", "dedicated"] as const) {
  test(
    mode +
      " opens the nearest five racks but keeps each combination in its own aisle",
    () => {
      const p = twoAisles();
      // Two columns, four rows. Five open racks give one aisle of three
      // and one of two. Assigning the first three in row order mixes both.
      const rows = stock.map((r, i) => ({
        ...r,
        required_slots: [12, 8, 0][i],
      }));
      const draft = suggestAllocation(p, plan(p, rows), true, mode);
      const result = plan(draft, rows);
      assert.deepEqual(result.unassigned, new Set(["G2_3", "G1_4", "G2_4"]));
      assert.deepEqual(
        result.branches[0].ids,
        new Set(["G1_1", "G1_2", "G1_3"]),
      );
      assert.deepEqual(result.branches[1].ids, new Set(["G2_1", "G2_2"]));
      assert.equal(result.mixedAisles.size, 0);
      assert.deepEqual(result.shortages, []);
      assert.deepEqual(suggestAllocation(draft, result, true, mode), draft);
    },
  );
}
test("a saved child combination anchors the rest of its aisle", () => {
  const p = twoAisles();
  const path = "Z1/A01/B-G1_1";
  p.location_attributes[path] = { flammable: true, tablet: false };
  const rows = stock.map((r, i) => ({ ...r, required_slots: [8, 8, 0][i] }));
  const draft = suggestAllocation(p, plan(p, rows), false, "dedicated");
  const result = plan(draft, rows);
  assert.deepEqual(
    draft.location_attributes[path],
    p.location_attributes[path],
  );
  assert.deepEqual(result.branches[1].ids, new Set(["G1_1", "G1_2"]));
  assert.deepEqual(result.branches[0].ids, new Set(["G2_1", "G2_2"]));
  assert.equal(result.mixedAisles.size, 0);
});

test("equipment limits take priority over keeping an aisle uniform", () => {
  const p = twoAisles();
  p.location_attributes["Z1/A01/B-G1_1"] = { max_item_weight: 2 };
  p.location_attributes["Z1/A02/B-G2_1"] = { max_item_weight: 2 };
  const attrs = { ...profiles, B: { ...profiles.B, max_item_weight: 8 } };
  const rows = stock.map((r, i) => ({ ...r, required_slots: [8, 8, 0][i] }));
  const g = native({ command: "geometry", project: p });
  const draft = suggestAllocation(
    p,
    gridPlan(p, g, attrs, rows),
    true,
    "dedicated",
  );
  const result = gridPlan(draft, g, attrs, rows);
  assert.deepEqual(result.branches[1].ids, new Set(["G1_2", "G2_2"]));
  assert.equal(result.mixedAisles.size, 2);
  assert.deepEqual(result.shortages, []);
});

const twoRackOrder = smallOrder.map((r) => ({
  ...r,
  required_slots: r.required_slots * 2,
}));

for (const mode of ["minimum", "dedicated"] as const) {
  test(mode + " breaks travel ties by extending a matching aisle", () => {
    for (const asrs of [false, true]) {
      // A01 has the earlier address, but A02 already has the nearest rack.
      const p = travelGrid(
        [[0, 0]],
        [
          [1, 0],
          [1, 1],
          [0, 2],
        ],
        asrs,
      );
      const before = plan(p, twoRackOrder);
      const draft = suggestAllocation(p, before, true, mode);
      const result = plan(draft, twoRackOrder);
      assert.deepEqual(result.assigned, new Set(["G1_0", "G1_1"]));
      assert.deepEqual(result.unassigned, new Set(["G0_2"]));
      assert.deepEqual(result.shortages, []);
      assert.deepEqual(suggestAllocation(draft, result, true, mode), draft);
      before.racks.reverse();
      assert.deepEqual(suggestAllocation(p, before, true, mode), draft);
    }
  });
}

test("an equal trip extends a saved match before an empty or conflicting aisle", () => {
  const p = travelGrid(
    [[0, 0]],
    [
      [0, 2],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ],
    true,
  );
  const other = "Z1/A02/B-G1_0",
    match = "Z1/A03/B-G2_1";
  p.location_attributes[other] = { flammable: true, tablet: false };
  p.location_attributes[match] = { flammable: false, tablet: true };
  const draft = suggestAllocation(p, plan(p, twoRackOrder), false, "dedicated");
  const result = plan(draft, twoRackOrder);
  assert.deepEqual(result.unassigned, new Set(["G0_2", "G1_1"]));
  assert.equal(result.mixedAisles.size, 0);
  assert.deepEqual(
    draft.location_attributes[match],
    p.location_attributes[match],
  );
  assert.deepEqual(
    draft.location_attributes[other],
    p.location_attributes[other],
  );
});

test("extending an aisle cannot increase travel or bypass a weight limit", () => {
  for (const y of [1, 2]) {
    const p = travelGrid(
      [[0, 0]],
      [
        [1, 0],
        [1, y],
        [0, 2],
      ],
    );
    if (y === 1)
      p.location_attributes["Z1/A02/B-G1_1"] = { max_item_weight: 0.01 };
    const draft = suggestAllocation(p, plan(p, twoRackOrder), true, "minimum");
    const result = plan(draft, twoRackOrder);
    assert.deepEqual(result.assigned, new Set(["G1_0", "G0_2"]));
    assert.deepEqual(result.shortages, []);
  }
});
