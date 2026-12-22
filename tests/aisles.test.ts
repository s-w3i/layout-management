import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adjustAisles,
  aisleDestinations,
  assignToAisle,
  aisleGroups,
  aisleRacks,
  applyAisles,
  detectAisles,
  lineDirection,
  type AisleMode,
} from "../shared/aisles.js";
import {
  locationProfile,
  withHierarchy,
} from "../shared/attributeHierarchy.js";
import {
  discoverZoneAttributes,
  exportGridAttributes,
} from "../shared/editor.js";
import { rackPath } from "../shared/gridPlanning.js";
import type { Row } from "../shared/model.js";
import {
  clearZones,
  editGeometry,
  importPlanningGrid,
  syncBuffers,
} from "../web/src/warehouse.js";
import { native, project, physical } from "./fixtures.js";

const profiles = {
  A: { ...physical, chilled: false, flammable: true, tablet: false },
};
function layout(rows: string[], asrs = false) {
  const p = withHierarchy(
    discoverZoneAttributes(project(4, 2, 2), profiles, "sku.csv"),
    [["chilled"], ["flammable"], ["tablet"]],
  );
  p.grid.width_m = Math.max(1, ...rows.map((row) => row.length - 1));
  p.grid.length_m = Math.max(1, rows.length - 1);
  if (asrs) p.storage_layout.system_type = "Mini-load ASRS";
  p.zone_assignments = {};
  p.markers = rows.flatMap((line, row) =>
    [...line].flatMap((ch, column) => {
      if (ch === ".") return [];
      const id = "G" + column + "_" + row;
      if (ch !== "W") p.zone_assignments[id] = ch === "-" ? null : "Z" + ch;
      return [
        {
          row,
          column,
          role: ch === "W" ? "workstation" : "rack",
          endpoint_id: "E" + id,
        },
      ];
    }),
  );
  return syncBuffers(p);
}
function geometry(p: Row) {
  return native({ command: "geometry", project: p });
}
function detect(p: Row, mode: AisleMode = "Auto") {
  const g = geometry(p),
    racks = aisleRacks(g);
  const { map, review } = detectAisles(g, mode);
  const lines = [...aisleGroups(racks, map).values()];
  const types = lines.map(lineDirection);
  assert(!types.includes("Invalid"));
  assert.equal(Object.keys(map).length, racks.length);
  return { racks, map, review, lines, types };
}

test("opposite sides of a crane corridor are separate, including when rotated or mirrored", () => {
  for (const right of [true, false]) {
    const rows = ["11111.", ".....W", "11111."].map((row) =>
      right ? row : [...row].reverse().join(""),
    );
    const rotated = [...rows[0]].map((_, i) =>
      rows.map((row) => row[i]).join(""),
    );
    for (const [grid, axis] of [
      [rows, "Horizontal"],
      [rotated, "Vertical"],
    ] as const) {
      const p = layout(grid, true);
      const { map, racks, types, lines, review } = detect(p);
      assert.deepEqual(types, [axis, axis]);
      assert.deepEqual(
        lines.map((r) => r.length),
        [5, 5],
      );
      assert.equal(review.size, 0);
      const confirmed = applyAisles(p, racks, map);
      assert.deepEqual(detect(confirmed).map, map);
      assert.equal(p.aisle_assignments, undefined);
    }
  }
});
test("mixed lines cross gaps while excluding unzoned racks and other zones", () => {
  const p = layout([
    "11.11-22",
    "........",
    "1..1....",
    "1..1....",
    "1..1....",
  ]);
  const { map, types } = detect(p);
  assert.equal(map.G5_0, undefined);
  assert.equal(map.G0_0, map.G3_0);
  assert.deepEqual(types.sort(), [
    "Horizontal",
    "Horizontal",
    "Vertical",
    "Vertical",
  ]);
  assert(!detect(p, "Vertical").types.includes("Horizontal"));
  assert(!detect(p, "Horizontal").types.includes("Vertical"));
});
test("dominant direction joins end racks across breaks without opening a perpendicular aisle", () => {
  const p = layout([...Array(10).fill("1.1.1"), ".....", "..111"]);
  const auto = detect(p);
  assert.equal(auto.types.filter((t) => t === "Vertical").length, 3);
  assert.equal(auto.types.filter((t) => t === "Single").length, 1);
  assert.equal(auto.map.G2_11, auto.map.G2_0);
  assert.equal(auto.map.G4_11, auto.map.G4_0);
  assert(auto.review.has("G3_11"));
  assert(detect(p, "Mixed").types.includes("Horizontal"));
});
test("equally supported orientations and single racks are flagged for review", () => {
  const p = layout(["....W", ".11..", ".11..", "....1"]);
  assert.equal(detect(p).review.size, 5);
});
test("removing the middle keeps the aligned racks together and rejects bends or zone changes", () => {
  const p = layout(["111112", "1....."]);
  const { map, racks } = detect(p, "Horizontal");
  const cut = adjustAisles(racks, map, new Set(["G2_0"]));
  assert.equal(new Set([cut.G0_0, cut.G2_0, cut.G3_0]).size, 2);
  assert.equal(map.G0_0, map.G3_0);
  for (const ids of [
    ["G0_0", "G1_0", "G0_1"],
    ["G3_0", "G0_1"],
    ["G4_0", "G5_0"],
  ]) {
    assert.throws(() => adjustAisles(racks, cut, new Set(ids)), /one row|zone/);
  }
  const all = new Set(["G0_0", "G1_0", "G2_0", "G3_0", "G4_0"]);
  const merged = adjustAisles(racks, cut, all);
  assert.equal(new Set([...all].map((id) => merged[id])).size, 1);
  const separated = adjustAisles(racks, merged, all, true);
  assert.equal(new Set([...all].map((id) => separated[id])).size, 5);
  assert.throws(
    () => applyAisles(p, racks, { ...cut, G0_1: cut.G0_0 }),
    /one row/,
  );
});
test("regrouping carries different parent rules, local limits and shelf and slot values through grid export", () => {
  const p = layout(["111", ".W."], true);
  Object.assign(p.location_attributes, {
    "Z1/A01": { flammable: false, max_item_weight: 8 },
    "Z1/A02": { flammable: true },
    "Z1/A03": { flammable: false },
    "Z1/A01/B-G0_0": { oversize_capable: true },
    "Z1/A02/B-G1_0/L01": { tablet: false },
    "Z1/A03/B-G2_0/L01/S01": { tablet: true },
  });
  const { racks, map } = detect(p);
  const next = applyAisles(p, racks, map);
  const loaded = importPlanningGrid(
    JSON.parse(JSON.stringify(exportGridAttributes(next))),
    p,
    profiles,
  );
  assert.equal(loaded.aisle_mode, "rack_lines");
  assert.deepEqual(loaded.aisle_assignments, map);
  assert.equal(loaded.location_attributes["Z1/A01"]?.flammable, undefined);
  for (const r of racks) {
    for (const suffix of ["", "/L01", "/L01/S01", "/L01/S02"]) {
      assert.deepEqual(
        locationProfile(loaded, rackPath({ ...r, aisle: map[r.id] }) + suffix),
        locationProfile(p, rackPath(r) + suffix),
      );
    }
  }
});
test("removing racks preserves the aisle across gaps and keeps its inherited rules", () => {
  const p = layout(["11111", "W...."]);
  const { racks, map } = detect(p);
  const next = applyAisles(p, racks, map);
  next.location_attributes["Z1/A01"] = { flammable: true };
  for (const edited of [
    clearZones(next, geometry(next), new Set(["G2_0"])),
    editGeometry(
      next,
      { ...next, markers: next.markers.filter((m: Row) => m.column !== 2) },
      geometry(next),
    ),
  ]) {
    const ids = edited.aisle_assignments;
    assert.equal(ids.G2_0, undefined);
    assert.equal(ids.G0_0, ids.G3_0);
    for (const r of aisleRacks(geometry(edited)))
      assert.equal(locationProfile(edited, rackPath(r)).flammable, true);
  }
});

test("empty and deleted cells do not split horizontal or vertical aisles", () => {
  for (const rows of [["1..1...1"], ["1", ".", ".", "1", ".", ".", ".", "1"]]) {
    const p = layout(rows);
    const horizontal = rows.length === 1;
    p.deleted_positions = [
      { column: horizontal ? 2 : 0, row: horizontal ? 0 : 2 },
    ];
    const { map, types, racks } = detect(p);
    assert.deepEqual(types, [horizontal ? "Horizontal" : "Vertical"]);
    const all = new Set(racks.map((r) => r.id));
    const split = adjustAisles(racks, map, all, true);
    assert.equal(aisleGroups(racks, split).size, 3);
    const merged = adjustAisles(racks, split, all);
    const next = applyAisles(p, racks, merged);
    assert.equal(aisleGroups(racks, merged).size, 1);
    assert.deepEqual(geometry(p).lanes, geometry(next).lanes);
  }
});

test("assigning a rack to an existing aisle keeps the destination ID and all other addresses", () => {
  const p = layout(["11..112", ".....W."]);
  const { racks } = detect(p);
  const map = {
    G0_0: "A01",
    G1_0: "A02",
    G4_0: "A07",
    G5_0: "A07",
    G6_0: "A07",
  };
  const selected = new Set(["G0_0"]);
  assert.deepEqual(aisleDestinations(racks, map, selected), {
    issue: "",
    existing: [
      { path: "Z1/A02", size: 1 },
      { path: "Z1/A07", size: 2 },
    ],
    other: [],
    create: "Z1/A03",
  });
  const next = assignToAisle(racks, map, selected, "Z1/A07");
  assert.deepEqual(next, { ...map, G0_0: "A07" });
  assert.equal(map.G0_0, "A01");
  assert.throws(
    () => assignToAisle(racks, map, selected, "Z2/A07"),
    /same zone/,
  );
  assert.throws(
    () => assignToAisle(racks, next, selected, "Z1/A01", true),
    /same zone/,
  );
});

test("new aisles get a free ID, including when moving the whole source, and can be merged across gaps", () => {
  const p = layout(["1", "1", ".", "1", "1"]);
  const { racks, map } = detect(p, "Vertical");
  const pair = new Set(["G0_0", "G0_3"]);
  const next = assignToAisle(racks, map, pair, "new");
  assert.equal(next.G0_0, next.G0_3);
  assert.notEqual(next.G0_0, map.G0_0);
  const renamed = assignToAisle(racks, next, pair, "new");
  assert.notEqual(renamed.G0_0, next.G0_0);
  assert.notEqual(renamed.G0_0, map.G0_0);
  const mixed = new Set(["G0_0", "G0_1", "G0_3"]);
  assert.deepEqual(assignToAisle(racks, renamed, mixed, "Z1/" + map.G0_1), map);
});

test("assignment rejects invalid selections and checks the full destination line", () => {
  const { racks, map } = detect(layout(["1112", "1112"]), "Horizontal");
  const wrongRow = "Z1/" + map.G0_1;
  assert.deepEqual(
    aisleDestinations(racks, map, new Set(["G0_0"])).existing,
    [],
  );
  assert.throws(
    () => assignToAisle(racks, map, new Set(["G0_0"]), wrongRow),
    /aligned/,
  );
  for (const ids of [[], ["G0_0", "missing"], ["G0_0", "G3_0"]]) {
    const selected = new Set(ids);
    const choices = aisleDestinations(racks, map, selected);
    assert(choices.issue);
    assert.equal(choices.create, "");
    assert.deepEqual(choices.existing, []);
    assert.throws(() => assignToAisle(racks, map, selected, "new"));
  }
});

test("confirmed moves keep independent rack profiles and do not leak the source aisle rules", () => {
  const p = layout(["1111", ".W.."], true);
  p.location_attributes["Z1/A01"] = { flammable: true };
  p.location_attributes["Z1/A02"] = { flammable: false };
  p.location_attributes["Z1/A01/B-G0_0/L01/S01"] = { tablet: true };
  const racks = aisleRacks(geometry(p));
  const map = Object.fromEntries(racks.map((r) => [r.id, r.aisle]));
  const draft = assignToAisle(racks, map, new Set(["G0_0", "G2_0"]), "Z1/A02");
  const next = applyAisles(p, racks, draft);
  for (const r of aisleRacks(geometry(next))) {
    const old = racks.find((b) => b.id === r.id)!;
    for (const suffix of ["", "/L01/S01", "/L01/S02"])
      assert.deepEqual(
        locationProfile(next, rackPath(r) + suffix),
        locationProfile(p, rackPath(old) + suffix),
      );
  }
  assert.equal(next.location_attributes["Z1/A01"], undefined);
});

test("a non-aligned destination requires explicit approval and stays in the same zone", () => {
  const p = layout(["11112", "11112", "11112"]);
  const { racks, map } = detect(p, "Horizontal");
  const selected = new Set(["G1_0", "G2_0"]);
  const dest = "Z1/" + map.G0_1;
  const options = aisleDestinations(racks, map, selected);
  assert.deepEqual(options.existing, []);
  assert.deepEqual(
    options.other.map((o) => o.path),
    [dest, "Z1/" + map.G0_2],
  );
  assert.throws(() => assignToAisle(racks, map, selected, dest), /Confirm/);
  assert.throws(
    () => assignToAisle(racks, map, selected, "Z2/" + map.G4_1, true),
    /same zone/,
  );
  const moved = assignToAisle(racks, map, selected, dest, true);
  for (const r of racks)
    assert.equal(moved[r.id], selected.has(r.id) ? map.G0_1 : map[r.id]);
  assert.throws(() => applyAisles(p, racks, moved), /one row/);
  assert.throws(
    () => applyAisles(p, racks, moved, new Set(["Z2/" + map.G0_1])),
    /one row/,
  );
  const confirmed = applyAisles(p, racks, moved, new Set([dest]));
  const loaded = importPlanningGrid(
    JSON.parse(JSON.stringify(exportGridAttributes(confirmed))),
    p,
    profiles,
  );
  assert.deepEqual(loaded.aisle_assignments, moved);
  assert.deepEqual(loaded.zone_assignments, p.zone_assignments);
  assert.deepEqual(geometry(loaded).lanes, geometry(p).lanes);
  assert.deepEqual(
    aisleRacks(geometry(loaded)).map((r) => r.aisle),
    racks.map((r) => moved[r.id]),
  );
  assert(!detect(loaded).types.includes("Invalid"));
});

test("manual multi-line selections can join an existing aisle, while new aisles stay straight", () => {
  const { racks, map } = detect(layout(["111", "111", "111"]), "Vertical");
  const selected = new Set(["G0_0", "G1_1"]);
  const options = aisleDestinations(racks, map, selected);
  assert.equal(options.issue, "");
  assert.equal(options.create, "");
  assert.equal(options.other.length, 3);
  const path = "Z1/" + map.G2_0;
  assert.throws(() => assignToAisle(racks, map, selected, path), /Confirm/);
  assert.throws(
    () => assignToAisle(racks, map, selected, "new", true),
    /one row/,
  );
  const moved = assignToAisle(racks, map, selected, path, true);
  assert.equal(moved.G0_0, map.G2_0);
  assert.equal(moved.G1_1, map.G2_0);
  assert.equal(moved.G0_2, map.G0_2);
});
