import { test } from "node:test";
import assert from "node:assert/strict";
import { allocationBlocker } from "../shared/allocation.js";
import {
  discoverZoneAttributes,
  stockGeometryKey,
  exportGridAttributes,
  resolveLocationValue,
} from "../shared/editor.js";
import {
  withHierarchy,
  locationProfile,
} from "../shared/attributeHierarchy.js";
import {
  gridPlan,
  inspectRack,
  planEdit,
  resetChildAttributes,
  levelChoices,
  editableDepth,
  gridOverlay,
  selectLocations,
  targetPath,
} from "../shared/gridPlanning.js";
import {
  clearZones,
  editGeometry,
  importPlanningGrid,
  preserveAddresses,
  syncBuffers,
} from "../web/src/warehouse.js";
import { native, project, physical, sku } from "./fixtures.js";
import { type Row } from "../shared/model.js";

const profiles = {
  A: { ...physical, chilled: false, tablet: true, flammable: false },
  B: { ...physical, chilled: false, tablet: false, flammable: true },
  C: { ...physical, chilled: true, tablet: false, flammable: false },
};
const groups = [["chilled"], ["tablet", "flammable"]];
const tablet = { tablet: true, flammable: false },
  flammable = { tablet: false, flammable: true };
function configured() {
  return withHierarchy(
    discoverZoneAttributes(project(4, 2, 2), profiles, "attributes.csv"),
    groups,
  );
}
function geometry(p: Row) {
  return native({ command: "geometry", project: p });
}

test("bulk selection toggles an entire aisle once even across several racks", () => {
  assert.deepEqual(selectLocations(["Z2"], ["Z1", "Z1"], false), ["Z1"]);
  assert.deepEqual(
    selectLocations(["Z1/A01"], ["Z1/A01", "Z1/A01", "Z2/A01"], true),
    ["Z2/A01"],
  );
  assert.equal(
    targetPath({ zone: "Z1", aisle: "A01", bay: "B-G1_0" }, "slot", 2, 3),
    "Z1/A01/B-G1_0/L02/S03",
  );
});

test("a whole level must be assigned and an invalid batch changes nothing", () => {
  const p = configured(),
    paths = ["Z1/A01", "Z1/A02"];
  assert.equal(editableDepth(p, "Z1"), 0);
  assert.equal(editableDepth(p, paths[0]), 1);
  assert.match(
    planEdit(p, paths, { tablet: true }).errors[0],
    /every attribute/,
  );
  assert.match(planEdit(p, ["Z1"], tablet).errors[0], /parent rules/);
  assert.match(planEdit(p, paths, { chilled: true }).errors[0], /inherits/);
  const batch = planEdit(p, paths, tablet);
  assert.equal(batch.changed.size, 2);
  assert.deepEqual(batch.errors, []);
  assert.equal(stockGeometryKey(p), stockGeometryKey(batch.project));
  assert.equal(locationProfile(batch.project, "Z1/A01/B-G1_0").tablet, true);
  assert.equal(editableDepth(batch.project, "Z1/A01/B-G1_0"), -1);
  const conflict = planEdit(
    batch.project,
    ["Z1/A02/B-G3_0", "Z2/A01/B-G2_0"],
    flammable,
  );
  assert.ok(conflict.errors.length);
  assert.equal(conflict.project, batch.project);
  assert.equal(batch.project.location_attributes["Z2/A01/B-G2_0"], undefined);
  const cleared = planEdit(batch.project, ["Z1"], { chilled: undefined });
  assert.ok(cleared.errors.length);
  assert.equal(cleared.project, batch.project);
});

test("arbitrary multi-attribute parents and third levels can skip physical tiers", () => {
  const p = withHierarchy(
    discoverZoneAttributes(
      configured(),
      { D: { organic: true, fragile: false } },
      "other.csv",
    ),
    [["organic", "chilled"], ["fragile"], ["tablet", "flammable"]],
  );
  assert.equal(editableDepth(p, "Z1/A01"), -2);
  const z = planEdit(p, ["Z1", "Z2"], { organic: false, chilled: true });
  assert.deepEqual(z.errors, []);
  const racks = planEdit(z.project, ["Z1/A01/B-G1_0", "Z2/A01/B-G2_0"], {
    fragile: true,
  });
  assert.deepEqual(racks.errors, []);
  const slot = "Z1/A01/B-G1_0/L02/S02";
  const assigned = planEdit(racks.project, [slot], tablet);
  assert.deepEqual(assigned.errors, []);
  const profile = locationProfile(assigned.project, slot);
  assert.equal(profile.organic, false);
  assert.equal(profile.chilled, true);
  assert.equal(profile.fragile, true);
  assert.equal(profile.tablet, true);
});

test("inserting a column preserves inherited assignments through export, import and deletion", () => {
  const p = planEdit(configured(), ["Z2/A01"], tablet).project;
  const g = geometry(p);
  const moved = preserveAddresses(
    p,
    { ...p, zone_assignments: { ...p.zone_assignments, G1_0: "Z2" } },
    g,
  );
  const restored = importPlanningGrid(
    JSON.parse(JSON.stringify(exportGridAttributes(moved))),
    p,
    profiles,
  );
  const addresses = (grid: Row) =>
    Object.fromEntries(
      geometry(grid).racks.map((r: Row) => [r.id, targetPath(r, "aisle")]),
    );
  assert.equal(addresses(restored).G2_0, "Z2/A01");
  assert.equal(addresses(restored).G1_0, "Z2/A03");
  assert.equal(addresses(restored).G4_0, "Z2/A02");
  const removed = editGeometry(
    restored,
    {
      ...restored,
      markers: restored.markers.filter((m: Row) => m.column !== 2),
    },
    geometry(restored),
  );
  assert.equal(removed.location_attributes["Z2/A01"], undefined);
  assert.equal(addresses(removed).G4_0, "Z2/A02");
  assert.equal(p.location_attributes["Z2/A01"].tablet, true);
  assert.match(
    native(
      {
        command: "geometry",
        project: { ...restored, aisle_assignments: { G2_0: "A01/B" } },
      },
      true,
    ).error,
    /aisle/,
  );
});

test("zone erasure keeps racks and unaffected addresses, even after a grid round trip", () => {
  const p = planEdit(
    configured(),
    ["Z1/A01/B-G1_0/L01/S01", "Z1/A02"],
    tablet,
  ).project;
  const g = geometry(p);
  const next = clearZones(p, g, new Set(["G1_0", "G0_0", "G0_1"]));
  assert.equal(p.zone_assignments.G1_0, "Z1");
  assert.equal(next.zone_assignments.G1_0, null);
  assert.equal(next.zone_assignments.G0_0, undefined);
  assert.equal(next.aisle_assignments.G1_0, undefined);
  assert.equal(next.aisle_assignments.G3_0, "A02");
  assert.equal(next.location_attributes["Z1/A01/B-G1_0/L01/S01"], undefined);
  assert.equal(next.location_attributes["Z1/A02"].tablet, true);
  assert.deepEqual(next.location_attributes.Z1, p.location_attributes.Z1);
  const restored = importPlanningGrid(
    JSON.parse(JSON.stringify(exportGridAttributes(next))),
    p,
    profiles,
  );
  const after = geometry(restored);
  assert.deepEqual(after.nodes, g.nodes);
  assert.deepEqual(after.lanes, g.lanes);
  assert.equal(after.racks.find((r: Row) => r.id === "G1_0").zone, null);
  assert.equal(clearZones(restored, after, new Set(["G1_0"])), restored);
  const plan = gridPlan(restored, after, profiles, []);
  assert.deepEqual([...plan.unzoned], ["G1_0"]);
  assert.equal(
    inspectRack(
      restored,
      plan,
      after.racks.find((r: Row) => r.id === "G1_0"),
    ),
    null,
  );
  assert.equal(gridOverlay(plan, "issues").captions.get("G1_0"), "No zone");
  assert.match(allocationBlocker(restored, plan, true), /Assign all racks/);
  assert.match(
    native({ command: "generate", project: restored }, true).error,
    /Assign a zone to rack G1_0/,
  );
  const emptied = clearZones(restored, after, new Set(["G3_0"]));
  assert.equal(emptied.location_attributes.Z1, undefined);
  assert.deepEqual(
    emptied.location_attributes.Z2,
    restored.location_attributes.Z2,
  );
});

test("reset clears legacy default zones and restarts at Z01/A01 without old rules", () => {
  const p = configured();
  delete p.zone_assignments.G1_0;
  p.location_attributes.Z01 = { chilled: true };
  const g = geometry(p);
  assert.equal(g.racks.find((r: Row) => r.id === "G1_0").zone, "Z01");
  const reset = clearZones(p, g);
  assert.deepEqual(reset.location_attributes, {});
  assert.deepEqual(reset.aisle_assignments, {});
  assert.equal(stockGeometryKey(reset), stockGeometryKey(p));
  assert.deepEqual(reset.storage_layout, p.storage_layout);
  assert.deepEqual(reset.attribute_hierarchy, p.attribute_hierarchy);
  const fresh = geometry(reset);
  assert.equal(fresh.racks.length, 4);
  assert.ok(fresh.racks.every((r: Row) => r.zone === null && r.aisle === null));
  const painted = preserveAddresses(
    reset,
    { ...reset, zone_assignments: { ...reset.zone_assignments, G3_0: "Z01" } },
    fresh,
  );
  assert.deepEqual(painted.aisle_assignments, { G3_0: "A01" });
  const plan = gridPlan(painted, geometry(painted), profiles, []);
  assert.deepEqual([...plan.missingZones], ["G3_0"]);
  assert.equal(plan.unzoned.size, 3);
});

test("slot coverage and map overlays distinguish missing, mixed and complete rules", () => {
  let p = configured();
  p = planEdit(p, ["Z1/A01/B-G1_0/L01"], tablet).project;
  p = planEdit(p, ["Z1/A01/B-G1_0/L02"], flammable).project;
  const stock = [
    { sku: "A", required_slots: 5 },
    { sku: "B", required_slots: 1 },
    { sku: "C", required_slots: 1 },
  ];
  const plan = gridPlan(p, geometry(p), profiles, stock);
  assert.equal(plan.incomplete.size, 3);
  assert.equal(plan.branches.find((b) => b.values.tablet)?.capacity, 2);
  assert.equal(plan.shortages.length, 2);
  assert.equal(plan.cells.get("G1_0"), 4);
  const overlay = gridOverlay(plan, "branches");
  assert.ok(overlay.mixed.has("G1_0"));
  assert.equal(overlay.captions.get("G2_0"), "Unassigned");
  assert.equal(
    gridOverlay(plan, "level-0").captions.get("G1_0"),
    "Ambient · Mixed aisle",
  );
  assert.equal(
    gridOverlay(plan, "issues").captions.get("G1_0"),
    "Branch short · Mixed aisle",
  );
});

test("rack inspection follows inherited rules and switches slots without changing the grid", () => {
  const p = withHierarchy(configured(), [
    ["chilled"],
    ["flammable"],
    ["tablet"],
  ]);
  const base = "Z1/A01/B-G1_0";
  p.location_attributes["Z1/A01"] = { flammable: false };
  p.location_attributes[base] = { oversize_capable: true };
  p.location_attributes[base + "/L02"] = { max_item_weight: 8 };
  p.location_attributes[base + "/L02/S01"] = { tablet: false };
  p.location_attributes[base + "/L02/S02"] = { tablet: true };
  const original = structuredClone(p);
  const g = geometry(p);
  const plan = gridPlan(p, g, profiles, []);
  const rack = g.racks.find((r: Row) => r.id === "G1_0");
  const first = inspectRack(p, plan, rack)!;
  assert.equal(first.address, base + "/L01/S01");
  assert.equal(
    resolveLocationValue(p, first.address, "tablet").value,
    undefined,
  );
  const next = inspectRack(p, plan, rack, 2, 2)!;
  assert.deepEqual(
    next.rows.map((r) => r.id),
    ["Z1", "A01", "B-G1_0", "L02", "S02"],
  );
  assert.deepEqual(
    next.rows.map((r) => r.scope),
    ["zone", "aisle", "rack", "level", "slot"],
  );
  assert.equal(next.address, base + "/L02/S02");
  const keys = [
    "chilled",
    "flammable",
    "oversize_capable",
    "max_item_weight",
    "tablet",
  ];
  const resolved = keys.map((key) =>
    resolveLocationValue(p, next.address, key),
  );
  assert.deepEqual(
    resolved.map((v) => v.source),
    next.rows.map((r) => r.path),
  );
  assert.deepEqual(
    resolved.map((v) => v.value),
    [false, false, true, 8, true],
  );
  assert.equal(inspectRack(p, plan, rack, 2, 1)!.rows[4].local.tablet, false);
  assert.deepEqual(p, original);
});

test("ASRS structural edits retain custom buffer addresses and sparse capacity", () => {
  const p = configured();
  p.storage_layout.system_type = "Mini-load ASRS";
  const sparse = syncBuffers(p);
  sparse.storage_layout.buffers = sparse.storage_layout.buffers.filter(
    (b: Row) => b.level === 1 && b.slot === 2,
  );
  sparse.storage_layout.buffers[0].buffer_id = "custom/L01/S02";
  const next = editGeometry(
    sparse,
    { ...sparse, coordinate_overrides: [{ column: 2, row: 0, x: 3.1, y: 0 }] },
    geometry(sparse),
  );
  const g = geometry(next);
  const plan = gridPlan(next, g, profiles, []);
  assert.equal(g.summary.capacity, 4);
  assert.equal(plan.cells.get("G1_0"), 1);
  assert.equal(plan.paths.has("Z1/A01/custom/L01/S01"), false);
  assert.equal(plan.paths.get("Z1/A01/custom/L01/S02"), 1);
  assert.equal(plan.paths.get("Z1/A01/custom/L01"), 1);
  const rack = g.racks.find((r: Row) => r.id === "G1_0");
  const view = inspectRack(next, plan, rack, 2, 1)!;
  assert.deepEqual(view.levels, [1]);
  assert.deepEqual(view.slots, [2]);
  assert.equal(view.address, "Z1/A01/custom/L01/S02");
});

const reviewGroups = [["chilled"], ["flammable"], ["tablet"]];
const reviewRack = "Z1/A01/B-G1_0";
test("review edits later local levels at every scope without changing the parent or saved project", () => {
  for (const path of [
    "Z1/A01",
    reviewRack,
    reviewRack + "/L01",
    reviewRack + "/L01/S01",
  ]) {
    const p = withHierarchy(configured(), reviewGroups);
    p.location_attributes[path] = {
      ...tablet,
      max_item_weight: 7,
      __allocation_class: "standard",
    };
    const before = structuredClone(p.location_attributes);
    const edit = planEdit(p, [path], { tablet: false }, "review");
    assert.deepEqual(edit.errors, []);
    assert.deepEqual(edit.project.location_attributes[path], {
      tablet: false,
      flammable: false,
      max_item_weight: 7,
    });
    assert.deepEqual(p.location_attributes, before);
    assert.equal(locationProfile(edit.project, path).chilled, false);
    assert.deepEqual(
      planEdit(p, [path], { tablet: false }).project,
      edit.project,
    );
    assert.equal(planEdit(p, [path], { chilled: true }, "review").project, p);
  }
});

test("review accepts complete earlier groups at the same address and rejects gaps and locked edits atomically", () => {
  const p = withHierarchy(configured(), reviewGroups);
  const other = "Z1/A02/B-G3_0";
  p.location_attributes["Z1/A02"] = { flammable: false };
  p.location_attributes[reviewRack] = { flammable: false };
  const paths = [reviewRack, other];
  const batch = planEdit(p, paths, { tablet: true }, "review");
  assert.deepEqual(batch.errors, []);
  assert.equal(batch.changed.size, 2);
  assert.deepEqual(batch.project.location_attributes[other], { tablet: true });
  for (const [path, patch] of [
    ["Z1", { chilled: true }],
    [reviewRack, { oversize_capable: true }],
    ["Z1/A03", { tablet: true }],
    [other, { flammable: undefined }],
    [other + "/L01", { tablet: false }],
    ["Z1/A01", { flammable: true }],
  ] as const) {
    const rejected = planEdit(batch.project, [path], patch, "review");
    assert.ok(rejected.errors.length, path);
    assert.equal(rejected.project, batch.project);
  }
  const conflict = planEdit(
    batch.project,
    paths,
    { flammable: true },
    "review",
  );
  assert.match(conflict.errors[0], /inherits/);
  assert.equal(conflict.project, batch.project);
  const blank = planEdit(p, ["Z1/A03"], tablet, "review");
  assert.deepEqual(blank.errors, []);
  assert.deepEqual(blank.project.location_attributes["Z1/A03"], tablet);
});

test("review choices use local and inherited prefixes and count each matching SKU once", () => {
  const p = withHierarchy(configured(), reviewGroups);
  const attrs = { ...profiles, D: { ...profiles.A, tablet: false } };
  const plan = gridPlan(p, geometry(p), attrs, []);
  const choices = (...values: Row[]) =>
    levelChoices(plan, 2, ["tablet"], values);
  const a = profiles.A,
    b = profiles.B;
  assert.equal(choices({ chilled: false }).pending, true);
  assert.equal(choices({ chilled: false }).choices.size, 0);
  const both = [...choices(a, a).choices.values()];
  assert.equal(both.length, 2);
  assert.equal(
    both.reduce((sum, b) => sum + b.skus, 0),
    2,
  );
  const common = [...choices(a, b).choices.values()];
  assert.equal(common.length, 1);
  assert.deepEqual(common[0].values, { tablet: false });
  assert.equal(common[0].skus, 2);
});

test("review checks every attribute in a later group and leaves other levels intact", () => {
  const p = withHierarchy(
    discoverZoneAttributes(configured(), { D: { organic: true } }, "extra.csv"),
    [["chilled"], ["organic"], ["tablet", "flammable"]],
  );
  p.location_attributes[reviewRack] = { organic: false };
  const partial = planEdit(p, [reviewRack], { tablet: true }, "review");
  assert.match(partial.errors[0], /every attribute/);
  const both = planEdit(p, [reviewRack], tablet, "review");
  assert.deepEqual(both.errors, []);
  assert.deepEqual(both.project.location_attributes[reviewRack], {
    organic: false,
    ...tablet,
  });
});

test("reset removes only local child values, preserving inherited rules, equipment and siblings", () => {
  const p = withHierarchy(configured(), reviewGroups);
  const local = p.location_attributes;
  const other = "Z1/A02/B-G3_0";
  local["Z1/A01"] = { flammable: false };
  local[reviewRack] = {
    tablet: false,
    oversize_capable: true,
    max_item_weight: 12,
    __allocation_class: "standard",
  };
  local[other] = { ...tablet };
  const original = structuredClone(local);
  const reset = resetChildAttributes(p, [reviewRack, reviewRack, other]);
  assert.deepEqual(reset.errors, []);
  assert.deepEqual(reset.changed, new Set([reviewRack, other]));
  assert.deepEqual(reset.project.location_attributes[reviewRack], {
    oversize_capable: true,
    max_item_weight: 12,
  });
  assert.equal(reset.project.location_attributes[other], undefined);
  assert.deepEqual(
    reset.project.location_attributes["Z1/A01"],
    local["Z1/A01"],
  );
  const effective = locationProfile(reset.project, reviewRack);
  assert.equal(effective.chilled, false);
  assert.equal(effective.flammable, false);
  assert.equal(effective.tablet, undefined);
  assert.deepEqual(local, original);
  assert.equal(
    resetChildAttributes(reset.project, [reviewRack]).project,
    reset.project,
  );
  assert.equal(resetChildAttributes(p, ["Z1"], true).project, p);
  assert.equal(resetChildAttributes(p, [reviewRack + "/L01/S01"]).project, p);
});

test("reset respects path boundaries and protects dependent lower rules until included", () => {
  const p = withHierarchy(configured(), reviewGroups);
  const level = reviewRack + "/L01",
    slot = level + "/S01",
    sibling = "Z1/A010/B-G3_0";
  p.location_attributes[reviewRack] = { flammable: false };
  p.location_attributes[slot] = { tablet: true, max_item_height: 4 };
  p.location_attributes[sibling] = { ...tablet };
  const blocked = resetChildAttributes(p, [reviewRack]);
  assert.equal(blocked.project, p);
  assert.ok(blocked.errors.length);
  assert.equal(blocked.below, 1);
  const aisle = resetChildAttributes(p, ["Z1/A01"]);
  assert.equal(aisle.project, p);
  assert.equal(aisle.below, 2);
  const reset = resetChildAttributes(p, ["Z1/A01"], true);
  assert.deepEqual(reset.errors, []);
  assert.deepEqual(reset.changed, new Set([reviewRack, slot]));
  assert.deepEqual(reset.project.location_attributes[slot], {
    max_item_height: 4,
  });
  assert.deepEqual(reset.project.location_attributes[sibling], tablet);
  const slotOnly = resetChildAttributes(p, [slot]);
  assert.equal(locationProfile(slotOnly.project, slot).flammable, false);
  assert.equal(locationProfile(slotOnly.project, slot).tablet, undefined);
  assert.equal(slotOnly.changed.size, 1);
});

test("reset leaves independent lower assignments alone unless explicitly included", () => {
  const p = withHierarchy(configured(), reviewGroups);
  p.location_attributes[reviewRack] = { flammable: false };
  const level = reviewRack + "/L02";
  p.location_attributes[level] = { ...tablet };
  const reset = resetChildAttributes(p, [reviewRack]);
  assert.deepEqual(reset.errors, []);
  assert.deepEqual(reset.changed, new Set([reviewRack]));
  assert.deepEqual(reset.project.location_attributes[level], tablet);
  assert.equal(reset.below, 1);
});

for (const depth of [1, 2, 3, 4, 6, 8]) {
  test(`manual assignment supports ${depth} attribute levels on one rack through export and placement`, () => {
    const keys = Array.from({ length: depth }, (_, i) =>
      i === 0 ? "chilled" : "rule_" + i,
    );
    const requirements: Row = {
      ...physical,
      ...Object.fromEntries(keys.map((k, i) => [k, i % 2 === 1])),
    };
    const attrs = { A: requirements };
    const base = withHierarchy(
      discoverZoneAttributes(project(1), attrs, "profiles.csv"),
      keys.map((k) => [k]),
    );
    const children = keys.slice(1).reverse();
    const patch = Object.fromEntries(children.map((k) => [k, requirements[k]]));
    const edited = planEdit(base, [reviewRack], patch);
    assert.deepEqual(edited.errors, []);
    assert.equal(edited.changed.size, depth > 1 ? 1 : 0);
    assert.equal(edited.project.location_attributes["Z1/A01"], undefined);
    if (children.length) {
      const last = children[0];
      const changed = planEdit(edited.project, [reviewRack], {
        [last]: !patch[last],
      });
      assert.deepEqual(changed.errors, []);
      assert.deepEqual(changed.project.location_attributes[reviewRack], {
        ...patch,
        [last]: !patch[last],
      });
      assert.equal(
        planEdit(changed.project, [reviewRack + "/L01"], {
          [last]: patch[last],
        }).project,
        changed.project,
      );
    }
    if (depth > 2) {
      const gap = planEdit(base, [reviewRack], { [children[0]]: true });
      assert.match(gap.errors[0], /needs rule_1/);
      assert.equal(gap.project, base);
    }
    const restored = importPlanningGrid(
      JSON.parse(JSON.stringify(exportGridAttributes(edited.project))),
      base,
      attrs,
    );
    const rows = [sku("A", 1, 1, 1, requirements)];
    const plan = gridPlan(restored, geometry(restored), attrs, rows);
    assert.equal(plan.levels.length, depth);
    assert.equal(plan.branches.length, 1);
    assert.equal(plan.branches[0].capacity, 2);
    const result = native({ project: restored, sku_rows: rows });
    assert.equal(result.validation.passed, true);
    assert.equal(result.assignments[0].assignment_status, "ASSIGNED");
  });
}

test("manual bulk edit combines inherited and local earlier groups and rejects gaps atomically", () => {
  const p = withHierarchy(
    discoverZoneAttributes(
      configured(),
      { D: { organic: true, fragile: true } },
      "extra.csv",
    ),
    [["chilled"], ["organic"], ["flammable", "fragile"], ["tablet"]],
  );
  const other = "Z1/A02/B-G3_0",
    paths = [reviewRack, other];
  p.location_attributes["Z1/A01"] = { organic: true };
  p.location_attributes[other] = { organic: false };
  const partial = planEdit(p, paths, { tablet: false, fragile: true });
  assert.match(partial.errors[0], /every attribute/);
  assert.equal(partial.project, p);
  const together = planEdit(p, paths, {
    tablet: false,
    fragile: true,
    flammable: false,
  });
  assert.deepEqual(together.errors, []);
  const changed = planEdit(together.project, paths, { tablet: true });
  assert.deepEqual(changed.errors, []);
  assert.equal(changed.changed.size, 2);
  assert.deepEqual(changed.project.location_attributes[reviewRack], {
    tablet: true,
    fragile: true,
    flammable: false,
  });
  assert.deepEqual(changed.project.location_attributes[other], {
    organic: false,
    tablet: true,
    fragile: true,
    flammable: false,
  });
  const invalid = planEdit(changed.project, paths, {
    organic: false,
    tablet: false,
  });
  assert.match(invalid.errors[0], /inherits/);
  assert.equal(invalid.project, changed.project);
});
