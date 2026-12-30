import { applySkuAttributes } from "../shared/preparation.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { attributeRows, type Row } from "../shared/model.js";
import {
  discoverZoneAttributes,
  exportGridAttributes,
  importDesktopAttributeCatalog,
  resolveLocationValue,
  writeLocationValue,
} from "../shared/editor.js";
import {
  hierarchyErrors,
  hierarchyPreview,
  initialLevels,
  suggestHierarchy,
  withHierarchy,
  zoningDefinitions,
} from "../shared/attributeHierarchy.js";
import { native, physical, project, sku } from "./fixtures.js";

const csv = (name: string): Row[] =>
  parse(readFileSync("examples/" + name), {
    columns: true,
    bom: true,
    skip_empty_lines: true,
  });
const levels = [["chilled"], ["tablet", "flammable"]];

test("fresh medicine CSV suggests two levels and reproduces all six groups without catalog hints", () => {
  const attrs = attributeRows(csv("sku-attributes.csv"));
  const p = discoverZoneAttributes(
    { attribute_catalog: [] },
    attrs,
    "sample.csv",
  );
  const keys = zoningDefinitions(p).map((d) => d.key);
  const suggested = suggestHierarchy(keys, attrs);
  assert.deepEqual(suggested.levels, levels);
  assert.equal(Object.keys(attrs).length, 1524);
  const tree = hierarchyPreview(levels, attrs, csv("stock.csv"), p, null);
  assert.deepEqual(
    tree.map((b) => b.skus),
    [1372, 503, 107, 762, 152, 53, 10, 89],
  );
  assert.deepEqual(
    tree.map((b) => b.slots),
    [3073, 1275, 150, 1648, 262, 123, 19, 120],
  );
  const renamed = Object.fromEntries(
    Object.entries(attrs).map(([sku, v]) => [
      sku,
      { blue: v.tablet, red: v.flammable, group: v.chilled },
    ]),
  );
  assert.deepEqual(suggestHierarchy(["blue", "red", "group"], renamed).levels, [
    ["group"],
    ["blue", "red"],
  ]);
});

test("dependencies and missing values are distinguished from observed false values", () => {
  const s = suggestHierarchy(["child", "root", "unknown"], {
    a: { child: true, root: true },
    b: { child: false, root: true },
    c: { child: false, root: false },
    d: { root: false },
  });
  assert.deepEqual(s.levels, [["root"], ["child"]]);
  assert.equal(s.stats[0].missing, 1);
  assert.equal(s.stats[2].missing, 4);
});

function sample() {
  const p = discoverZoneAttributes(
    project(1, 1, 2),
    { a: { special: true } },
    "special.csv",
  );
  const confirmed = withHierarchy(p, [["chilled"], ["special"]]);
  return writeLocationValue(confirmed, ["Z1/A01"], "special", true);
}
const full = "Z1/A01/B-G1_0/L01/S01";
test("editor, import and engine protect inherited yes and no, and recheck all descendants", () => {
  const p = sample();
  assert.deepEqual(hierarchyErrors(p), []);
  assert.deepEqual(resolveLocationValue(p, full, "special"), {
    value: true,
    source: "Z1/A01",
  });
  for (const [path, key, v] of [
    ["Z1/A01", "chilled", true],
    [full, "special", false],
    ["Z1", "special", false],
    ["Z1", "chilled", undefined],
  ] as const) {
    const invalid = writeLocationValue(p, [path], key, v);
    assert.match(hierarchyErrors(invalid)[0], /inherited|needs chilled/);
    assert.match(
      native({ command: "geometry", project: invalid }, true).error,
      /inherited|needs chilled/,
    );
  }
  const reordered = withHierarchy(p, [["special"], ["chilled"]]);
  assert.match(hierarchyErrors(reordered)[0], /needs special/);
  assert.equal(
    native({ command: "geometry", project: reordered }, true).error.includes(
      "needs special",
    ),
    true,
  );
  for (const groups of [
    [["chilled"], ["chilled"]],
    [["chilled"]],
    [["unknown"]],
    [[]],
  ]) {
    const invalid = { ...p, attribute_hierarchy: groups };
    assert.ok(hierarchyErrors(invalid).length);
    native({ command: "geometry", project: invalid }, true);
  }
});

test("custom order and disabled rules survive grid export, reimport and new CSV columns", () => {
  const p = withHierarchy(sample(), [["special"]]);
  const grid = JSON.parse(JSON.stringify(exportGridAttributes(p)));
  delete grid.attribute_catalog;
  const restored = importDesktopAttributeCatalog(grid);
  assert.deepEqual(initialLevels(restored, levels), [["special"]]);
  const fresh = discoverZoneAttributes(
    restored,
    { a: { chilled: true, new_rule: false } },
    "next.csv",
  );
  assert.deepEqual(hierarchyErrors(fresh), []);
  assert.deepEqual(initialLevels(fresh, levels), [["special"]]);
  assert.equal(
    fresh.attribute_catalog.find((d: Row) => d.key === "new_rule").enabled,
    false,
  );
  assert.equal(fresh.location_attributes["Z1/A01"].special, true);
  assert.deepEqual(
    initialLevels(
      {
        attribute_catalog: [
          { key: "test", value_type: "boolean", hierarchy_level: 2 },
        ],
      },
      [],
    ),
    [["test"]],
  );
});

for (const strategy of ["basic", "abc_affinity"]) {
  test(
    strategy + " uses all levels, reports gaps and rejects a forged assignment",
    () => {
      const p = sample();
      const request = {
        project: p,
        settings: { strategy },
        orders: {
          baskets: [{ date: "2023-01-01", store: "S", skus: ["A", "B"] }],
        },
        sku_rows: [
          sku("A", 10, 1, 1, { ...physical, chilled: false, special: true }),
          sku("B", 4, 1, 1, { ...physical, chilled: false, special: false }),
          sku("C", 3, 1, 1, { ...physical, chilled: true, special: true }),
          sku("D", 2, 1, 1, { ...physical, chilled: false }),
          sku("E", 1, 1, 1, { chilled: true }),
        ],
      };
      const result = native(request);
      const bySku = Object.fromEntries(
        result.assignments.map((r: Row) => [r.sku, r]),
      );
      assert.equal(result.validation.passed, true);
      assert.equal(result.summary.assigned_count, 1);
      assert.equal(bySku.A.effective_location_attributes.special, true);
      assert.match(bySku.B.compatibility_issues[0], /chilled=No.*special=No/);
      assert.match(bySku.C.compatibility_issues[0], /chilled=Yes/);
      assert.equal(bySku.D.assignment_status, "UNASSIGNED_MISSING_ATTRIBUTE");
      assert.equal(
        bySku.E.assignment_status,
        "UNASSIGNED_UNVERIFIED_DIMENSIONS",
      );
      const changed = writeLocationValue(p, ["Z1/A01"], "special", false);
      assert.equal(
        native({
          ...request,
          command: "validate",
          project: changed,
          assignments: result.assignments,
        }).passed,
        false,
      );
    },
  );
}
test("unset storage matches No after inheritance and stays editable without writing defaults", () => {
  const p = writeLocationValue(sample(), ["Z1/A01"], "special", undefined);
  const attrs = attributeRows([{ sku: "A", chilled: "", special: "" }]).A;
  assert.deepEqual(attrs, { chilled: false, special: false });
  assert.equal(resolveLocationValue(p, full, "special").value, undefined);
  const request = {
    project: p,
    sku_rows: [sku("A", 1, 2, 2, { ...physical, ...attrs })],
  };
  const implicit = native(request);
  assert.equal(implicit.summary.assigned_count, 2);
  assert.ok(
    implicit.assignments.every(
      (a: Row) => a.effective_location_attributes.special === false,
    ),
  );
  assert.equal(implicit.location_attributes["Z1/A01"]?.special, undefined);
  assert.equal(
    native({
      ...request,
      command: "validate",
      assignments: implicit.assignments,
    }).passed,
    true,
  );
  const changed = writeLocationValue(p, [full], "special", false);
  const result = native({ ...request, project: changed });
  assert.equal(result.summary.assigned_count, 2);
  const tree = hierarchyPreview(
    changed.attribute_hierarchy,
    { A: attrs },
    request.sku_rows,
    changed,
    native({ command: "geometry", project: changed }),
  );
  assert.deepEqual(
    tree.map((b) => b.capacity),
    [2, 2],
  );
});

for (const strategy of ["basic", "abc_affinity"]) {
  test(
    strategy +
      " defaults empty storage flags only, preserving required SKU values and inherited Yes",
    () => {
      const p = writeLocationValue(sample(), ["Z1/A01"], "special", undefined);
      delete p.location_attributes.Z1.chilled;
      const request = {
        project: p,
        settings: { strategy },
        orders: {
          baskets: [{ date: "2023-01-01", store: "S", skus: ["A", "B"] }],
        },
        sku_rows: [
          sku("A", 10, 1, 1, { ...physical, chilled: false, special: false }),
          sku("B", 4, 1, 1, { ...physical, chilled: false, special: true }),
          sku("C", 3, 1, 1, { ...physical, chilled: false }),
        ],
      };
      const run = native(request);
      const status = Object.fromEntries(
        run.assignments.map((a: Row) => [a.sku, a.assignment_status]),
      );
      assert.equal(status.A, "ASSIGNED");
      assert.equal(status.B, "UNASSIGNED_NO_MATCHING_BRANCH");
      assert.equal(status.C, "UNASSIGNED_MISSING_ATTRIBUTE");
      const inherited = native({ ...request, project: sample() });
      assert.equal(
        inherited.assignments.find((a: Row) => a.sku === "B").assignment_status,
        "ASSIGNED",
      );
      assert.equal(inherited.summary.assigned_count, 1);
    },
  );
}

test("a blank SKU cell replaces a previous Yes with No in velocity", () => {
  const old = { A: { chilled: true } };
  const source = [
    { sku: "A", req_chilled_required: true, sku_requirements: old.A },
  ];
  const attrs = attributeRows([{ sku: "A", chilled: "" }]);
  const [next] = applySkuAttributes(source, attrs, old);
  assert.equal(next.req_chilled_required, false);
  assert.equal(next.sku_requirements.chilled, false);
  assert.equal(old.A.chilled, true);
});

test("replacing a CSV clears removed Boolean values previously copied to velocity", () => {
  const old = { A: { chilled: false, special: true } };
  const source = [
    {
      sku: "A",
      req_chilled_required: false,
      sku_requirements: { ...physical, ...old.A },
    },
  ];
  const [next] = applySkuAttributes(source, { A: { special: false } }, old);
  assert.equal(next.req_chilled_required, undefined);
  assert.deepEqual(next.sku_requirements, { ...physical, special: false });
  assert.equal(source[0].sku_requirements.chilled, false);
});

test("sparse ASRS branches count and use only real buffers", () => {
  const p = sample();
  Object.assign(p.storage_layout, {
    system_type: "Mini-load ASRS",
    handling_unit_type: "Tote",
    buffer_level: "slot",
    buffers: [
      {
        buffer_id: "B-G1_0/L01/S02",
        grid_waypoint: "G1_0",
        level: 1,
        slot: 2,
        buffer_level: "slot",
      },
    ],
  });
  const attrs = { ...physical, chilled: false, special: true };
  const rows = [sku("A", 1, 1, 1, attrs)];
  const g = native({ command: "geometry", project: p });
  assert.deepEqual(
    hierarchyPreview(p.attribute_hierarchy, { A: attrs }, rows, p, g).map(
      (b) => b.capacity,
    ),
    [1, 1],
  );
  const r = native({ project: p, sku_rows: rows });
  assert.equal(r.assignments[0].storage_slot, 2);
  assert.equal(r.validation.passed, true);
});

test("confirmed branches respect slot weight and existing oversize zone limits", () => {
  const p = sample();
  const attrs = { ...physical, chilled: false, special: true };
  p.location_attributes.Z1.oversize_capable = true;
  const heavy = native({
    project: p,
    sku_rows: [sku("A", 1, 1, 1, { ...attrs, max_item_weight: 13 })],
  });
  assert.equal(heavy.summary.assigned_count, 0);
  delete p.location_attributes.Z1.max_item_weight;
  p.location_attributes["Z1/A01"].max_item_weight = 0.5;
  assert.equal(
    native({ project: p, sku_rows: [sku("B", 1, 1, 1, attrs)] }).summary
      .assigned_count,
    0,
  );
});
