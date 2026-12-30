import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "csv-parse/sync";
import type { Row } from "../../shared/model.js";
import {
  buildAsrsModel,
  asrsSettings,
  type SimulationOrder,
} from "../../shared/asrs.js";
import { quantityScale } from "../../shared/inventory.js";
import type { Cell, Inventory, Swap, System } from "../../shared/reslotting.js";
import { methodLayout } from "../amr-layout.js";

export const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
export const fingerprint = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const bundled = fileURLToPath(
  new URL("../../../resources/reslotting/", import.meta.url),
);
// Keep an existing checkout's pinned inputs together, even if one is missing.
export function baselineDirectory(root: string) {
  const local = join(root, "baseline");
  return existsSync(local) ? local : bundled;
}
export const manifest = (root: string) =>
  json(join(baselineDirectory(root), "manifest.json"));
export function file(root: string, name: string) {
  const dir = baselineDirectory(root);
  let data: Buffer;
  if (
    dir === bundled &&
    (name === "unseen_august.csv" || name === "unseen_september.csv")
  ) {
    data = readFileSync(join(dir, "..", "data", name));
  } else if (
    dir === bundled &&
    ["amr.json", "asrs.json", "seen_initial.csv"].includes(name)
  ) {
    data = gunzipSync(readFileSync(join(dir, name + ".gz")), {
      maxOutputLength: 128 * 1024 * 1024,
    });
  } else {
    data = readFileSync(join(dir, name));
  }
  if (fingerprint(data) !== manifest(root).hashes[name])
    throw new Error("Baseline changed: " + name);
  return data;
}
// Only archived trials created before CSV selection use these date ranges.
const sources = [
  ["2023-01-03", "2023-08-01", "seen_initial.csv"],
  ["2023-08-01", "2023-09-01", "unseen_august.csv"],
  ["2023-09-01", "2023-10-01", "unseen_september.csv"],
];
// Prepared rows are sorted by local date. Binary search the start of a record in the CSV.
function offset(buf: Buffer, date: string) {
  let lo = buf.indexOf(10) + 1,
    hi = buf.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const start = buf.lastIndexOf(10, mid - 1) + 1;
    if (buf.toString("ascii", start, start + 10) < date)
      lo = buf.indexOf(10, mid) + 1;
    else hi = start;
  }
  return lo;
}
export function csvBody(data: Buffer, start: string, end: string) {
  return data.subarray(offset(data, start), offset(data, end));
}
export function* csvRange(root: string, start: string, end: string) {
  let header = true;
  for (const [first, last, name] of sources) {
    if (start >= last || end <= first) continue;
    const data = file(root, name);
    if (header) yield data.subarray(0, data.indexOf(10) + 1);
    header = false;
    yield csvBody(data, start, end);
  }
}
export function orders(
  root: string,
  start: string,
  end: string,
): SimulationOrder[] {
  return parseOrders(Buffer.concat([...csvRange(root, start, end)]), true);
}
export function parseOrders(csv: Buffer, legacy = false): SimulationOrder[] {
  const rows: Row[] = parse(csv, {
    columns: true,
  });
  return rows.map((r, i) => ({
    source_row: !legacy
      ? i + 1
      : Number(r.source_row) +
        sources.findIndex(([first, last]) => r.date >= first && r.date < last) *
          2000000,
    sku: r.sku,
    date: r.date,
    store: r.store,
    source_time: r.source_time,
    uom: r.uom,
    order_reference: r.order_reference,
    quantity_micro: Number(r.quantity_ea) * quantityScale,
  }));
}
export interface Baseline {
  name: string;
  system: System;
  layout: Row;
  geometry: Row;
  request: Row;
  stock: Row[];
  assigned: Row[];
  byId: Map<string, Row>;
}
export function baseline(root: string, system: System): Baseline {
  const b = JSON.parse(file(root, system + ".json").toString());
  const assigned: Row[] = b.layout.assignments.filter(
    (a: Row) => a.assignment_status === "ASSIGNED",
  );
  return {
    ...b,
    system,
    assigned,
    byId: new Map(assigned.map((a) => [a.inventory_load_id, a])),
  };
}
export function initial(b: Baseline): Inventory {
  const positions: Record<string, string> = {},
    units: Record<string, number> = {};
  const reserve: Record<string, number> = {};
  for (const a of b.assigned) {
    const id = a.inventory_load_id;
    positions[id] = id;
    units[id] = a.quantity_ea;
    // Fixed test stock from January–July, independent of the replay period.
    reserve[a.sku] = a.total_quantity_ea;
  }
  return { positions, units, ...(b.system === "asrs" ? { reserve } : {}) };
}
export function applySwaps(
  stock: Inventory,
  swaps: Pick<Swap, "first" | "second">[],
): Inventory {
  const positions = { ...stock.positions },
    touched = new Set<string>();
  for (const { first, second } of swaps) {
    if (
      first === second ||
      !Object.hasOwn(positions, first) ||
      !Object.hasOwn(positions, second) ||
      touched.has(first) ||
      touched.has(second)
    )
      throw new Error("Conflicting exchange");
    touched.add(first);
    touched.add(second);
    [positions[first], positions[second]] = [
      positions[second],
      positions[first],
    ];
  }
  return { ...stock, positions };
}
// Compose from the frozen destination metadata every time. ASRS container identity stays with stock.
export function assignments(b: Baseline, inv: Inventory): Row[] {
  const used = new Set<string>();
  return b.layout.assignments.map((a: Row) => {
    if (a.assignment_status !== "ASSIGNED") return a;
    const id = a.inventory_load_id,
      dst = b.byId.get(inv.positions[id]);
    if (
      !dst ||
      used.has(dst.inventory_load_id) ||
      !Number.isSafeInteger(inv.units[id]) ||
      inv.units[id] < 0 ||
      inv.units[id] > a.quantity_ea
    )
      throw new Error("Invalid position or balance for " + id);
    used.add(dst.inventory_load_id);
    if (a === dst) return a;
    const row = { ...a };
    for (const k of [
      "occupied_handling_units",
      "occupied_storage_location_addresses",
      "occupied_static_addresses",
      "occupied_buffer_ids",
      "rack_id",
      "rack_waypoint",
      "pickup_dispenser_id",
      "rack_vertex_index",
      "rack_rank",
      "zone_id",
      "aisle_id",
      "static_bay_id",
      "storage_level",
      "storage_slot",
      "static_address",
      "storage_location_address",
      "buffer_id",
      "buffer_level",
      "rmf_grid_address",
      "effective_location_attributes",
      "storage_area_type",
      "zone_storage_type",
      "planned_zone_id",
      "routing_status",
      "average_workstation_distance_m",
      "workstations_evaluated",
      "center_x",
      "center_y",
      "center_z",
      "length",
      "width",
      "height",
    ])
      row[k] = dst[k];
    if (b.system === "amr") {
      for (const k of [
        "handling_unit_id",
        "dynamic_address",
        "occupied_dynamic_address",
      ])
        row[k] = dst[k];
    } else {
      row.occupied_handling_units = dst.occupied_handling_units.map(
        (unit: Row) => ({ ...unit, handling_unit_id: a.handling_unit_id }),
      );
    }
    return row;
  });
}
export function validate(b: Baseline, inv: Inventory) {
  const request = {
    ...b.request,
    command: "validate",
    assignments: assignments(b, inv),
  };
  const child = spawnSync("./build/layout-engine", [], {
    input: JSON.stringify(request),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120000,
  });
  if (child.error) throw child.error;
  const result = JSON.parse(child.stdout);
  if (
    !result.passed ||
    result.unassigned_loads !== b.layout.validation.unassigned_loads ||
    result.unreachable_loads ||
    result.unverified_loads
  )
    throw new Error(
      result.error ||
        result.errors?.slice(0, 3).join(", ") ||
        "Layout validation failed",
    );
}
export function asrsModel(b: Baseline, inv: Inventory) {
  return buildAsrsModel(
    {
      schema: "layout_generator_release/v1",
      warehouse: { project: b.request.project },
      slotting: { assignments: assignments(b, inv) },
      planning_inputs: { stock: b.stock },
    },
    asrsSettings(),
  );
}
export function amrModel(b: Baseline, inv: Inventory) {
  const profile = json(
    "amr-simulation/warehouse/config/custom/warehouse53-station-bays.json",
  );
  return methodLayout(
    {
      name: b.name,
      ...b.request,
      stock: b.stock,
      result: { ...b.layout, assignments: assignments(b, inv) },
    },
    b.geometry,
    profile,
    false,
  );
}
export function cells(b: Baseline, inv: Inventory): Cell[] {
  const cranes = new Map(
    b.system === "asrs"
      ? asrsModel(b, inv).loads.map((l) => [l.id, l.crane])
      : [],
  );
  return b.assigned.map((a) => {
    const id = a.inventory_load_id,
      dst = b.byId.get(inv.positions[id])!;
    const [x, y] = dst.rack_id.slice(1).split("_").map(Number);
    return {
      id,
      sku: a.sku,
      rack: dst.rack_id,
      level: dst.storage_level,
      slot: dst.storage_slot,
      address: dst.storage_location_address,
      crane: cranes.get(id),
      x,
      y,
      carrier: b.system === "amr" ? dst.handling_unit_id : a.handling_unit_id,
      units: inv.units[id],
      capacity: a.quantity_ea,
      velocity: a.velocity_class,
    };
  });
}
