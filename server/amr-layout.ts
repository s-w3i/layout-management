import type { Row } from "../shared/model.js";
import type { AmrProfile } from "../shared/amr.js";

// The executor works on a one-metre lattice. Only open points on real grid edges.
export function methodLayout(workspace: Row, geometry: Row, base: Row, sample: boolean) {
  const { result, settings, stock, project } = workspace;
  if (
    !result?.validation?.passed ||
    workspace.stockStale ||
    workspace.demandStale ||
    project.storage_layout.system_type !== "AMR" ||
    geometry.summary.rack_count !== 326 ||
    geometry.summary.workstation_count !== 6 ||
    geometry.summary.unreachable_rack_count ||
    !stock?.length
  )
    throw new Error(
      "Generate and save a current AMR layout with 326 reachable racks and six stations.",
    );
  const { nodes, lanes } = geometry;
  const width = 1 + Math.max(...nodes.map((n: Row) => n.x));
  const height = 1 + Math.max(...nodes.map((n: Row) => n.y));
  if (
    width > 96 ||
    height > 64 ||
    nodes.some(
      (n: Row) =>
        !Number.isInteger(n.x) || !Number.isInteger(n.y) || n.x !== 2 * n.column || n.y !== 2 * n.row,
    )
  )
    throw new Error("AMR-326 needs the original two-metre grid.");
  const cells = Array.from({ length: height }, () => Array<string>(width).fill("#"));
  const directions = cells.map((row) => row.map(() => "." as string));
  for (const [i, j, both] of lanes) {
    const a = nodes[i],
      b = nodes[j];
    const dx = Math.sign(b.x - a.x),
      dy = Math.sign(b.y - a.y);
    if (Math.abs(dx) + Math.abs(dy) !== 1) throw new Error("Expected orthogonal grid lanes.");
    for (let x = a.x + dx, y = a.y + dy; x !== b.x || y !== b.y; x += dx, y += dy) {
      cells[y][x] = ".";
      if (!both) directions[y][x] = dx > 0 ? ">" : dx < 0 ? "<" : dy > 0 ? "v" : "^";
    }
  }
  for (const n of nodes)
    cells[n.y][n.x] = n.role === "rack" ? "x" : n.role === "workstation" ? "g" : ".";
  const stations = nodes
    .filter((n: Row) => n.role === "workstation")
    .sort((a: Row, b: Row) => a.x - b.x)
    .map((n: Row, i: number) => ({
      id: n.endpoint,
      row: n.y,
      col: n.x,
      role: i === 5 ? "refill" : "pick",
    }));
  if (stations.some((s: Row) => s.row !== height - 1))
    throw new Error("Expected the six south workstation bays.");
  const starts = stations.map((s: Row, i: number) => ({
    id: "agv_" + i,
    row: s.row - 8,
    col: s.col,
    yaw: Math.PI / 2,
  }));
  const profile: AmrProfile = { layout: cells.map((r) => r.join("")), cell_pitch: 1, starts, stations };
  const nativeProfile = {
    ...base,
    ...profile,
    world: "AMR-326",
    lanes: directions.map((r) => r.join("")),
    station: { ...base.station, approach_row: stations[0].row, approach_col: stations[0].col + 1 },
    method1a: true,
  };
  const limits = new Map<string, { minimum: number; target: number }>();
  for (const row of stock) {
    const { minimum_stock_ea: minimum, total_slotted_ea: target } = row;
    if (
      row.minimum_stock_days !== settings.minimum_stock_days ||
      row.buffer_stock_days !== settings.buffer_stock_days ||
      !Number.isSafeInteger(minimum) ||
      !Number.isSafeInteger(target) ||
      minimum < 0 ||
      target < minimum
    )
      throw new Error("Recalculate stock requirements and regenerate the layout before starting.");
    limits.set(String(row.sku), { minimum, target });
  }
  const totals = new Map<string, number>(),
    excluded = new Set<string>();
  const storage = result.storage_layout ?? project.storage_layout;
  const slotsPerRack = storage.levels_per_rack * storage.slots_per_level;
  const zoneCapacities: Record<string, number> = Object.create(null);
  const rackZones = new Map<string, string>();
  for (const rack of geometry.racks) {
    rackZones.set(rack.id, rack.zone);
    zoneCapacities[rack.zone] = (zoneCapacities[rack.zone] ?? 0) + slotsPerRack;
  }
  const slots = [];
  for (const a of result.assignments) {
    const sku = String(a.sku);
    if (a.assignment_status !== "ASSIGNED") {
      excluded.add(sku);
      continue;
    }
    const unit = a.occupied_handling_units[0];
    if (!unit || !Number.isSafeInteger(a.quantity_ea) || a.quantity_ea < 1 || !limits.has(sku))
      throw new Error("Invalid assigned SKU or quantity.");
    const zone = rackZones.get(a.rack_id);
    if (!zone || !Number.isSafeInteger(slotsPerRack) || slotsPerRack <= 0)
      throw new Error("Missing AMR rack zone or shelf capacity.");
    slots.push({ sku, zone, rack: a.rack_id, address: unit.storage_location_address, target: a.quantity_ea });
    totals.set(sku, (totals.get(sku) ?? 0) + a.quantity_ea);
  }
  if (!slots.length) throw new Error("The layout has no assigned stock.");
  const products = [...totals].map(([sku, total]) => {
    const limit = limits.get(sku)!;
    if (limit.target !== total)
      throw new Error(
        "Stock target and fixed assignments differ for " + sku + ". Regenerate the layout.",
      );
    return { sku, ...limit };
  });
  const model = {
    reserveMode: "unlimited" as const,
    slots,
    zoneCapacities,
    products,
    sample,
    excluded: [...excluded],
    name: workspace.name,
    minimumDays: settings.minimum_stock_days,
    bufferDays: settings.buffer_stock_days,
  };
  return { profile, nativeProfile, model };
}
