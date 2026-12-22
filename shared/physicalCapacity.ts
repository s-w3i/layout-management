import { missingMeasurements } from "./preparation.js";
import { standardSlot, physicalKeys, type Row } from "./model.js";

export const physicalClasses = ["Standard", "Oversize / Overweight"] as const;
export type PhysicalClass = (typeof physicalClasses)[number];
export type Position = {
  rack: string;
  level: number;
  slot: number;
  attrs: Row;
};
export type Item = {
  quantity: number;
  dimensions: number[];
  weight: number;
  heavy: boolean;
  large: boolean;
  required: number;
  span: number;
  missing: boolean;
};

const limit = (attrs: Row, key: string) =>
  attrs[key] == null || attrs[key] === "" ? Infinity : Number(attrs[key]);
const dimensions = (attrs: Row) =>
  physicalKeys.slice(0, 3).map((k) => limit(attrs, k));
const sorted = (dims: number[]) => [...dims].sort((a, b) => a - b);
const exceeds = (item: number[], envelope: number[]) =>
  item.some((d, i) => d > envelope[i]);

// Match native profile() using the warehouse standard, never a user-entered
// SKU flag or the limits of the particular location being inspected.
export function physicalDemand(
  project: Row,
  attributes: Record<string, Row>,
  stock: Row[],
  branch: (values: Row) => string,
) {
  const layout = project.storage_layout ?? {};
  const standard = {
    ...standardSlot,
    ...project.warehouse_storage_defaults,
  };
  const machine = Object.keys(layout.machine_carrying_capacity ?? {}).length
    ? layout.machine_carrying_capacity
    : (project.machine_carrying_capacity ?? {});
  const normal = sorted(dimensions(standard)),
    handling = sorted(dimensions(machine));
  const checkMachine =
    (layout.system_type ?? "AMR") !== "AMR" && handling.every(Number.isFinite);
  const maxWeight = Math.min(
    standard.max_item_weight,
    limit(machine, "max_item_weight"),
  );
  const rows = new Map(stock.map((r) => [String(r.sku), r]));
  const verified: Record<string, Row> = Object.create(null);
  const groups = new Map<string, Item[]>();
  let excluded = 0,
    excludedSlots = 0;
  for (const [sku, attrs] of Object.entries(attributes)) {
    const row = rows.get(sku);
    if (missingMeasurements(attrs).length) {
      excluded++;
      excludedSlots += Number(row?.required_slots || 0);
      continue;
    }
    verified[sku] = attrs;
    const id = branch(attrs);
    const dims = sorted(dimensions(attrs));
    const weight = Number(attrs.max_item_weight);
    const items = groups.get(id) ?? [];
    items.push({
      quantity: Number(row?.total_slotted_ea ?? row?.total_required_ea ?? 0),
      dimensions: dims,
      weight,
      heavy: weight > maxWeight,
      large: exceeds(dims, normal) || (checkMachine && exceeds(dims, handling)),
      required: Number(row?.required_slots || 0),
      span: Math.max(1, Math.ceil(Number(row?.slots_per_unit || 1))),
      missing: row?.required_slots == null || row.required_slots === "",
    });
    groups.set(id, items);
  }
  return { verified, groups, excluded, excludedSlots };
}

// Try the six orientations allowed by native footprint(). Depth cannot span
// racks. Only consecutive real cells in this exact attribute branch qualify.
function footprint<T extends Position>(
  item: Item,
  anchor: T,
  rack: Map<number, T>,
  levels: number,
  slots: number,
) {
  const [depth, width, height] = dimensions(anchor.attrs);
  const d = item.dimensions;
  let rows = 0,
    columns = 0,
    best = Infinity;
  for (let i = 0; i < 3; i++) {
    if (d[i] > depth + 1e-9) continue;
    for (let j = 0; j < 3; j++) {
      if (j === i) continue;
      const h = Math.max(1, Math.ceil(d[3 - i - j] / height - 1e-12));
      const w = Math.max(1, Math.ceil(d[j] / width - 1e-12));
      if (anchor.level + h - 1 > levels || anchor.slot + w - 1 > slots)
        continue;
      if (h * w < best || (h * w === best && h < rows)) {
        best = h * w;
        rows = h;
        columns = w;
      }
    }
  }
  if (!rows || (!item.large && best > 1)) return [];
  const cells: T[] = [];
  for (let l = 0; l < rows; l++)
    for (let s = 0; s < columns; s++) {
      const cell = rack.get((anchor.level + l) * slots + anchor.slot + s);
      if (
        !cell ||
        dimensions(cell.attrs).some((v, i) => v < [depth, width, height][i])
      )
        return [];
      cells.push(cell);
    }
  return cells;
}

// Use the same physical eligibility checks in the draft and the capacity table.
export function allocationFootprint<T extends Position>(
  item: Item,
  anchor: T,
  rack: Map<number, T>,
  levels: number,
  slots: number,
): T[] {
  if (item.weight > limit(anchor.attrs, "max_item_weight") + 1e-9) return [];
  if (!item.large && !item.heavy)
    return anchor.attrs.__allocation_class === physicalClasses[1] ||
      exceeds(item.dimensions, sorted(dimensions(anchor.attrs)))
      ? []
      : [anchor];
  if (item.heavy && anchor.level !== Math.min(2, levels)) return [];
  const cells = footprint(item, anchor, rack, levels, slots);
  return cells.every(
    (c) =>
      c.attrs.oversize_capable === true &&
      c.attrs.__allocation_class !== physicalClasses[0],
  )
    ? cells
    : [];
}

// A capacity preview, not a placement plan. Reserve constrained footprints
// first. A spare capable cell can cover standard demand, but only once.
export function physicalCapacity(
  items: Item[],
  cells: Position[],
  levels: number,
  slots: number,
) {
  const standard = items.filter((i) => !i.heavy && !i.large);
  const special = items.filter((i) => i.heavy || i.large);
  function totals(group: Item[]) {
    const required = group.reduce((n, i) => n + i.required, 0);
    const heavyLoads = group.reduce(
      (n, i) => n + (i.heavy ? Math.ceil(i.required / i.span) : 0),
      0,
    );
    return {
      required,
      heavyLoads,
      skus: group.length,
      missing: group.filter((i) => i.missing).length,
      minRacks: Math.max(
        Math.ceil(required / (levels * slots)),
        Math.ceil(heavyLoads / slots),
      ),
      ids: new Set<string>(),
      capacity: 0,
      short: 0,
    };
  }
  const ordinary = totals(standard),
    exceptional = totals(special);
  const capable = cells.filter(
    (c) =>
      c.attrs.oversize_capable === true &&
      c.attrs.__allocation_class !== physicalClasses[0],
  );
  const racks = new Map<string, Map<number, Position>>();
  for (const cell of capable) {
    const rack = racks.get(cell.rack) ?? new Map<number, Position>();
    rack.set(cell.level * slots + cell.slot, cell);
    racks.set(cell.rack, rack);
  }
  const used = new Set<Position>();
  const eligible = new Set<Position>(exceptional.required ? [] : capable);
  // Heavy loads must start on shelf two (one in single-level racks).
  special.sort(
    (a, b) =>
      Number(b.heavy) - Number(a.heavy) ||
      b.span - a.span ||
      b.weight - a.weight,
  );
  for (const item of special) {
    let remaining = item.required;
    if (!remaining) continue;
    for (const c of capable) {
      if (!remaining && eligible.size === capable.length) break;
      const fp = allocationFootprint(
        item,
        c,
        racks.get(c.rack)!,
        levels,
        slots,
      );
      for (const cell of fp) eligible.add(cell);
      if (!remaining || !fp.length || fp.some((cell) => used.has(cell)))
        continue;
      for (const cell of fp) used.add(cell);
      remaining = Math.max(0, remaining - item.span);
    }
    exceptional.short += remaining;
  }
  // Group identical limits to avoid walking all SKUs for every standard slot.
  const pools = new Map<
    string,
    { dims: number[]; weight: number; shared: boolean; cells: Position[] }
  >();
  for (const c of cells) {
    if (used.has(c) || c.attrs.__allocation_class === physicalClasses[1])
      continue;
    const dims = sorted(dimensions(c.attrs)),
      weight = limit(c.attrs, "max_item_weight");
    const shared = eligible.has(c);
    const key = [...dims, weight, shared].join("/");
    const pool = pools.get(key) ?? { dims, weight, shared, cells: [] };
    pool.cells.push(c);
    pools.set(key, pool);
  }
  const ordered = [...pools.values()].sort(
    (a, b) => Number(a.shared) - Number(b.shared) || a.weight - b.weight,
  );
  const fits = (i: Item, p: (typeof ordered)[number]) =>
    i.weight <= p.weight + 1e-9 && !exceeds(i.dimensions, p.dims);
  const demands = standard
    .filter((i) => i.required)
    .map((item) => ({ item, options: ordered.filter((p) => fits(item, p)) }));
  demands.sort((a, b) => a.options.length - b.options.length);
  for (const { item, options } of demands) {
    let left = item.required;
    for (const p of options) {
      while (left > 0 && p.cells.length) {
        const cell = p.cells.pop()!;
        eligible.delete(cell);
        ordinary.ids.add(cell.rack);
        ordinary.capacity++;
        left--;
      }
      if (!left) break;
    }
    ordinary.short += Math.max(0, left);
  }
  for (const p of ordered) {
    if (
      p.shared ||
      (demands.length && !standard.some((i) => i.required && fits(i, p)))
    )
      continue;
    ordinary.capacity += p.cells.length;
    for (const c of p.cells) ordinary.ids.add(c.rack);
  }
  exceptional.capacity = eligible.size;
  for (const c of eligible) exceptional.ids.add(c.rack);
  return [ordinary, exceptional];
}
