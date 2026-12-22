import test from "node:test";
import assert from "node:assert/strict";
import { withHierarchy } from "../shared/attributeHierarchy.js";
import type { Row } from "../shared/model.js";
import { native, physical, project } from "./fixtures.js";

function stock(p: Row, items: Row[], settings: Row = {}) {
  return native({
    command: "stock",
    project: p,
    orders: {
      daily: items.map((item, i) => ({
        sku: String(i),
        date: "2024-01-01",
        quantity: item.qty ?? 1,
        frequency: 1,
      })),
    },
    attributes: Object.fromEntries(
      items.map(({ qty, ...profile }, i) => [String(i), profile]),
    ),
    settings: { minimum_stock_days: 1, buffer_stock_days: 0, ...settings },
  });
}
const ambient = { ...physical, chilled: false };

test("exact slot and rack counts separate Level 1, but allow deeper branches to share", () => {
  const p = project(1, 3, 4);
  p.attribute_catalog.push({
    key: "tablet",
    value_type: "boolean",
    match_rule: "exact",
  });
  const levels = withHierarchy(p, [["chilled"], ["tablet"]]);
  const items = [
    { ...ambient, tablet: false },
    { ...ambient, tablet: true },
    { ...ambient, chilled: true, tablet: false },
    { chilled: true, tablet: false, qty: 5 },
    { ...ambient, tablet: false, max_item_weight: 0 },
  ];
  const result = stock(levels, items);
  const s = result.sizing;
  assert.equal(s.minimum_proven, true);
  assert.equal(s.excluded_skus, 2);
  assert.equal(s.included_skus, 3);
  assert.equal(s.required_slots, 3);
  assert.equal(s.required_racks, 2);
  assert.equal(s.dedicated.required_racks, 3);
  assert.equal(result.combinations.length, 3);
  assert.equal(result.rows.length, 5);
  assert.equal(result.rows[3].required_racks, null);
  const grouped = stock(withHierarchy(p, [["chilled", "tablet"]]), items);
  assert.equal(grouped.sizing.required_racks, 3);
  assert.equal(stock(withHierarchy(p, []), items).sizing.required_racks, 1);
});

test("a packing search improves a greedy three-rack placement to the proven two", () => {
  const p = project(1, 2, 3);
  p.storage_layout.machine_carrying_capacity.max_item_weight = 10;
  const r = stock(
    p,
    [6, 5, 3, 2, 2, 2].map((w) => ({ ...ambient, max_item_weight: w })),
  );
  // 6+2+2 and 5+3+2. First-fit decreasing would group 6+3 and 5+2+2.
  assert.equal(r.sizing.required_slots, 6);
  assert.equal(r.sizing.required_racks, 2);
  assert.equal(r.sizing.minimum_proven, true);
  assert.equal(r.combinations[0].minimum_proven, true);
  const impossible = stock(
    p,
    [6, 6, 6].map((w) => ({ ...ambient, max_item_weight: w })),
  );
  assert.equal(impossible.sizing.required_racks, 3);
  assert.equal(impossible.sizing.rack_lower_bound, 3);
});

test("heavy loads use the anchor shelf and the SKU cell limit applies across all shelves", () => {
  const p = withHierarchy(project(1, 3, 4), [["chilled"]]);
  const weight = stock(p, [{ ...ambient, max_item_weight: 16, qty: 5 }]);
  assert.equal(weight.sizing.required_racks, 2);
  assert.equal(weight.sizing.minimum_proven, true);
  const capped = stock(p, [{ ...ambient, max_item_weight: 10, qty: 5 }], {
    maximum_same_sku_slots_per_rack: 2,
  });
  assert.equal(capped.sizing.required_slots, 5);
  assert.equal(capped.sizing.required_racks, 3);
  assert.equal(capped.sizing.minimum_proven, true);
});

test("multi-slot footprints leave stranded slots and incompatible loads block totals", () => {
  const p = withHierarchy(project(1, 1, 3), [["chilled"]]);
  const cube = {
    ...ambient,
    max_item_length: 0.6,
    max_item_height: 0.6,
    max_item_width: 0.6,
    qty: 3,
  };
  const s = stock(p, [cube]).sizing;
  assert.equal(s.required_slots, 6);
  assert.equal(s.required_racks, 3);
  assert.equal(s.minimum_proven, true);
  for (const blocked of [
    stock(p, [cube], { maximum_same_sku_slots_per_rack: 1 }),
    stock(p, [{ ...ambient, max_item_length: 10 }]),
    stock(p, [physical]),
  ]) {
    assert.equal(blocked.sizing.minimum_proven, false);
    assert.equal(blocked.sizing.required_racks, null);
    assert.equal(blocked.sizing.required_slots, null);
    assert.equal(blocked.sizing.unresolved_skus, 1);
  }
});

test("an unproven packing reports bounds and never claims an exact minimum", () => {
  const p = project(1, 3, 4);
  p.storage_layout.machine_carrying_capacity.max_item_weight = 10;
  const r = stock(
    p,
    Array.from({ length: 257 }, () => ({ ...ambient, max_item_weight: 6 })),
  );
  assert.equal(r.sizing.minimum_proven, true);
  assert.equal(r.sizing.required_racks, 257);
  const mixed = stock(
    p,
    Array.from({ length: 258 }, (_, i) => ({
      ...ambient,
      max_item_weight: [6, 5, 3, 2, 2, 2][i % 6],
    })),
  );
  assert.equal(mixed.sizing.minimum_proven, false);
  assert.equal(mixed.sizing.rack_lower_bound, 86);
  assert.ok(mixed.sizing.rack_lower_bound < mixed.sizing.required_racks);
});
