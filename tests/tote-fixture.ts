import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { WarehouseDatabase } from "../server/database.js";
import { native, physical, sku, project } from "./fixtures.js";
import type { Row } from "../shared/model.js";

export function publishedTotes(
  folder: string,
  manual = false,
  three = false,
  rejected = false,
) {
  const db = new WarehouseDatabase(join(folder, "app.sqlite"));
  const p = manual
    ? project(4, 4, 3)
    : JSON.parse(
        readFileSync("resources/map/asrs/asrs_grid.grid.json", "utf8"),
      );
  if (!manual) {
    p.markers = p.markers.filter((m: Row) => m.column >= 19 && m.row <= 5);
    const entries = p.markers
      .filter((m: Row) => m.role === "rack")
      .map((m: Row) => ["G" + m.column + "_" + m.row, m.row < 3 ? "Z1" : "Z2"]);
    p.zone_assignments = Object.fromEntries(entries);
    p.storage_layout.slots = p.storage_layout.slots.filter(
      (s: Row) => p.zone_assignments[s.rack_id],
    );
    p.storage_layout.buffers = p.storage_layout.buffers.filter(
      (s: Row) => p.zone_assignments[s.grid_waypoint],
    );
    p.location_attributes = {
      Z1: { ...p.warehouse_storage_defaults, chilled: false },
      Z2: { ...p.warehouse_storage_defaults, chilled: true },
    };
  } else p.location_attributes.Z2.chilled = true;
  const rows: Row[] = ["A", "B"].map((key, i) => ({
    ...sku(key, 1, three && !i ? 30 : 10, three && !i ? 3 : 1, {
      ...physical,
      chilled: !!i,
    }),
    minimum_buffer_stock_ea: 2,
  }));
  if (rejected)
    rows.push({
      ...sku("NO-DIMS", 1, 3, 3, { chilled: false }),
      minimum_buffer_stock_ea: 0,
    });
  const layout = native({ command: "generate", project: p, sku_rows: rows });
  assert.equal(
    layout.validation.complete,
    !rejected,
    JSON.stringify(layout.validation),
  );
  const id = db.createWorkspace().id,
    dataset = "wave";
  db.beginRawImport(dataset, "Tote exchange");
  const date = "2026-01-05",
    store = "SHOP";
  const orders = rows.map(({ sku }, i) => ({
    source_row: i + 2,
    date,
    store,
    sku,
    quantity_ea: 10,
    conversion: 1,
    source_time: "09:00:00",
    uom: "EA",
    order_reference: "PO-" + (rejected && sku === "NO-DIMS" ? 0 : i),
  }));
  db.appendOrderLines(dataset, orders);
  db.putAsset(
    dataset,
    {
      daily: orders.map(({ sku }) => ({
        date,
        sku,
        quantity: 10,
        frequency: 1,
      })),
      baskets: [{ date, store, skus: ["A", "B"] }],
    },
    { name: "First wave", kind: "orders" },
  );
  db.saveWorkspace(id, {
    name: "Mixed tote operations",
    project: p,
    velocity: rows,
    stock: rows,
    attributes: Object.fromEntries(
      rows.map((r) => [r.sku, r.sku_requirements]),
    ),
    settings: {},
    orders: { id: dataset },
    result: layout,
    _save_revision: 1,
  });
  db.importWorkspaceSkus(id);
  db.syncWarehouse(
    id,
    p,
    native({ command: "geometry", project: p }),
    "Mixed operations",
    "Asia/Kuala_Lumpur",
  );
  if (rejected) {
    assert.equal(layout.validation.passed, true);
    assert.equal(layout.validation.unassigned_loads, 3);
    const input = {
      name: "Mixed",
      expected_revision: 1,
      validation: layout.validation,
    };
    assert.throws(() => db.publish(id, input), /validation/);
    assert.throws(
      () =>
        db.publish(id, {
          ...input,
          allow_manual_review: true,
          validation: { ...layout.validation, passed: false },
        }),
      /validation/,
    );
  }
  db.publish(id, {
    allow_manual_review: rejected,
    name: "Opening stock",
    expected_revision: 1,
    validation: layout.validation,
  });
  const release = db.published(id);
  const key = db.createKey({ name: "Simulation validation", scope: "operate" });
  db.db.close();
  return { id, release, key, dataset };
}
