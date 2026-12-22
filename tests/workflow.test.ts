import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { attributeRows, mergeRows } from "../shared/model.js";
import {
  discoverZoneAttributes,
  stockGeometryKey,
  stockGroupingKey,
} from "../shared/editor.js";
import {
  hierarchyErrors,
  suggestHierarchy,
  withHierarchy,
  zoningDefinitions,
} from "../shared/attributeHierarchy.js";
import { applySkuAttributes } from "../shared/preparation.js";
import {
  importPlanningGrid,
  newProject,
  restorePlanningAttributes,
  syncBuffers,
} from "../web/src/warehouse.js";
import { native } from "./fixtures.js";

const profiles = attributeRows(
  parse(readFileSync("examples/sku-attributes.csv"), {
    columns: true,
    bom: true,
    skip_empty_lines: true,
  }),
);
const prepared = discoverZoneAttributes(newProject(), profiles, "profiles.csv");
const levels = suggestHierarchy(
  zoningDefinitions(prepared).map((d) => d.key),
  profiles,
).levels;
const sized = withHierarchy(prepared, levels);

test("stock can be calculated before drawing a grid, then used with the same SKU profiles", () => {
  const sku = "100167";
  const orders = {
    daily: [
      { date: "2023-01-01", sku, quantity: 1, frequency: 1, conversion: 1 },
    ],
  };
  const velocity = applySkuAttributes(
    native({ command: "analyze", orders }).rows,
    profiles,
  );
  const stock = native({
    command: "stock",
    project: sized,
    orders,
    attributes: profiles,
  });
  assert.equal(sized.markers.length, 0);
  assert.equal(stock.rows[0].required_slots, 1);
  const marked = syncBuffers({
    ...sized,
    markers: [
      { column: 0, row: 0, role: "workstation", endpoint_id: "WS" },
      { column: 1, row: 0, role: "rack", endpoint_id: "R1" },
    ],
    zone_assignments: { G1_0: "Z01" },
    location_attributes: {
      Z01: {
        ...sized.warehouse_storage_defaults,
        chilled: false,
        tablet: true,
        flammable: false,
      },
    },
  });
  assert.equal(stockGeometryKey(marked), stockGeometryKey(sized));
  const result = native({
    project: marked,
    sku_rows: mergeRows(velocity, stock.rows, profiles),
  });
  assert.equal(result.summary.assigned_count, 1);
  assert.equal(result.validation.passed, true);
});

test("a bare grid reuses storage specifications and a manually arranged hierarchy", () => {
  const manual = withHierarchy(sized, [["tablet"], ["chilled", "flammable"]]);
  manual.storage_layout = { ...manual.storage_layout, levels_per_rack: 5 };
  const grid = {
    grid: newProject().grid,
    markers: [{ column: 1, row: 1, role: "rack" }],
  };
  const imported = importPlanningGrid(grid, manual, profiles);
  assert.deepEqual(imported.attribute_hierarchy, manual.attribute_hierarchy);
  assert.equal(imported.sku_attribute_source, "profiles.csv");
  assert.equal(imported.storage_layout.slots.length, 20);
  assert.equal(stockGeometryKey(imported), stockGeometryKey(manual));
  assert.equal(stockGroupingKey(imported), stockGroupingKey(manual));
  assert.notEqual(stockGroupingKey(imported), stockGroupingKey(sized));
  assert.equal(hierarchyErrors(imported).length, 0);
});

test("switching between supplied grids keeps all profiles and confirmed choices", () => {
  let current = sized;
  for (const name of ["amr", "asrs"]) {
    const grid = JSON.parse(
      readFileSync("examples/" + name + ".grid.json", "utf8"),
    );
    const imported = importPlanningGrid(grid, current, profiles);
    assert.deepEqual(imported.attribute_hierarchy, levels);
    assert.equal(imported.sku_attribute_source, "profiles.csv");
    assert.equal(
      imported.storage_layout.system_type,
      grid.storage_layout.system_type,
    );
    if (name === "asrs")
      assert.notEqual(stockGeometryKey(imported), stockGeometryKey(current));
    assert.deepEqual(hierarchyErrors(imported), []);
    current = imported;
  }
});

test("a conflicting grid cannot overwrite a saved parent rule or reactivate a disabled hierarchy", () => {
  const other = withHierarchy(prepared, [["chilled", "tablet", "flammable"]]);
  other.location_attributes = {
    Z01: { chilled: false },
    "Z01/A01": { chilled: true },
  };
  assert.throws(
    () => importPlanningGrid(other, sized, profiles),
    /conflicts with inherited chilled/,
  );
  const invalid = { ...sized, attribute_hierarchy: [[]] };
  assert.throws(
    () => importPlanningGrid(invalid, prepared, profiles),
    /nonempty groups/,
  );
  const disabled = withHierarchy(sized, []);
  const merged = importPlanningGrid(sized, disabled, profiles);
  assert.deepEqual(merged.attribute_hierarchy, []);
  assert.ok(zoningDefinitions(merged).every((d) => d.enabled === false));
});

test("older workspace with lost definitions recovers from its stored profiles", () => {
  const saved = {
    project: newProject(),
    attributes: profiles,
    stock: [{ sku: "100167" }],
    result: {},
    stockResult: {},
  };
  const restored = restorePlanningAttributes(saved);
  assert.equal(restored.attributes, profiles);
  assert.equal(restored.stock, saved.stock);
  assert.equal(restored.result, null);
  assert.equal(restored.stockResult, null);
  assert.deepEqual(
    zoningDefinitions(restored.project).map((d) => d.key),
    ["chilled", "tablet", "flammable"],
  );
  assert.equal(restorePlanningAttributes(restored), restored);
});
