import { rejectionReason, SlottingReview } from "./slottingReview.js";
import { locationFlag, locationProfile } from "./attributeHierarchy.js";
import { layoutScene } from "./layout3d.js";
import { physicalKeys, type Row } from "./model.js";
import { scaledQuantity } from "./inventory.js";
import {
  axisDuration,
  type AsrsModel,
  type AsrsSettings,
  type Vec3,
} from "./asrs.js";

export type ReplenishmentStrategy = "dynamic" | "fixed";
export type ZoneMode = "manual" | "asrs";
export type ZoneModes = Record<string, ZoneMode>;

export function replenishmentStrategy(
  value: unknown = "fixed",
): ReplenishmentStrategy {
  if (value !== "dynamic" && value !== "fixed")
    throw new Error("Choose dynamic or fixed for the whole warehouse");
  return value;
}

export function validateZoneModes(modes: ZoneModes = {}) {
  if (
    !modes ||
    typeof modes !== "object" ||
    Array.isArray(modes) ||
    Object.values(modes).some((m) => m !== "manual" && m !== "asrs")
  )
    throw new Error(
      "zone_modes accepts only manual or asrs equipment per zone",
    );
  return modes;
}

export function handlingModes(
  project: Row,
  names: string[],
  overrides: ZoneModes = {},
): ZoneModes {
  validateZoneModes(overrides);
  const automated = project.storage_layout?.system_type === "Mini-load ASRS";
  const zones: ZoneModes = Object.create(null);
  for (const z of names) {
    if (!z) throw new Error("All storage racks require a zone");
    const mode = Object.hasOwn(overrides, z)
      ? overrides[z]
      : automated
        ? "asrs"
        : "manual";
    if (mode === "asrs" && !automated)
      throw new Error(`${z}: automated putaway requires a Mini-load ASRS grid`);
    zones[z] = mode;
  }
  for (const z of Object.keys(overrides))
    if (!zones[z]) throw new Error("Unknown equipment zone " + z);
  return zones;
}

export interface StorageSlot {
  address: string;
  id: string;
  zone: string;
  rack: string;
  level: number;
  slot: number;
  crane: string;
  position: Vec3;
  attrs: Row;
  assigned?: string;
  blocked?: boolean;
  travel: number;
}
export interface ToteSpec {
  zone: string;
  original: number;
  barcode: string;
  requirements: Row;
  special: boolean;
  heavy: boolean;
}
export interface PutawayPlan {
  strategy: ReplenishmentStrategy;
  zones: Record<string, { mode: ZoneMode; rule?: ReplenishmentStrategy }>;
  slots: StorageSlot[];
  levels: number;
  rackLimit: number | null;
  skuLimit: number;
  machine: Row;
  hierarchy: string[];
  disabled: string[];
}

// Only checkpoints created before warehouse-wide strategies carry zone rules.
export function locationRule(plan: PutawayPlan, zone: string) {
  return plan.strategy ?? plan.zones[zone].rule ?? "fixed";
}

// A destination always comes from the published geometry. The live occupant
// and the SKU allowed to use a fixed slot are independent records.
export function compatible(
  plan: PutawayPlan,
  slot: StorageSlot,
  spec: ToteSpec,
  sku: string,
  units: number,
) {
  if (slot.blocked || slot.zone !== spec.zone) return false;
  const policy = plan.zones[slot.zone],
    a = slot.attrs,
    r = spec.requirements;
  if (locationRule(plan, slot.zone) === "fixed" && slot.assigned !== sku)
    return false;
  if (
    plan.hierarchy.some(
      (k) => typeof r[k] !== "boolean" || locationFlag(a, k) !== r[k],
    )
  )
    return false;
  for (const [k, v] of Object.entries(r)) {
    if (
      typeof v === "boolean" &&
      !plan.disabled.includes(k) &&
      (plan.hierarchy.length === 0 || k === "oversize_capable") &&
      locationFlag(a, k) !== v
    )
      return false;
  }
  if (spec.special && !a.oversize_capable) return false;
  if (
    a.__allocation_class &&
    spec.special !== (a.__allocation_class === "Oversize / Overweight")
  )
    return false;
  if (spec.heavy && slot.level !== Math.min(2, plan.levels)) return false;
  const dims = (v: Row) =>
    physicalKeys
      .slice(0, 3)
      .map((k) => Number(v[k] ?? Infinity))
      .sort((x, y) => x - y);
  const item = dims(r),
    limits = dims(a),
    machine = dims(plan.machine);
  if (![...item, r.max_item_weight].every((n) => Number.isFinite(n) && n > 0))
    return false;
  if (item.some((d, i) => !(d <= limits[i] + 1e-9))) return false;
  // Reject a smaller dynamic cell even when one individual unit would fit.
  const volume = (dimensions: number[]) =>
    dimensions.reduce((v, d) => v * d, 1);
  if (volume(item) * units > volume(limits) + 1e-9) return false;
  if (r.max_item_weight > Number(a.max_item_weight ?? Infinity) + 1e-9)
    return false;
  if (
    policy.mode === "asrs" &&
    (item.some((d, i) => !(d <= machine[i] + 1e-9)) ||
      units * r.max_item_weight >
        Number(plan.machine.max_item_weight ?? Infinity) + 1e-9)
  )
    return false;
  return true;
}

export function buildPutawayModel(
  release: Row,
  settings: AsrsSettings,
  strategy: ReplenishmentStrategy = "fixed",
  overrides: ZoneModes = {},
): AsrsModel {
  if (
    release.schema !== "layout_generator_release/v1" ||
    !release.warehouse ||
    !release.slotting
  )
    throw new Error("Expected a published Layout Generator release");
  const { geometry, project, locations } = release.warehouse;
  const storage = project.storage_layout;
  if (!["Mini-load ASRS", "AMR", "Manual"].includes(storage.system_type))
    throw new Error(
      "Choose single-slot tote storage for manual or mini-load ASRS operations",
    );
  const scene = layoutScene(project, geometry, release.slotting);
  const modes = handlingModes(
    project,
    geometry.racks.map((r: Row) => r.zone),
    overrides,
  );
  const zones = Object.fromEntries(
    Object.entries(modes).map(([z, mode]) => [z, { mode }]),
  );
  const sx = Number(project.grid.spacing_m),
    sy = Number(project.grid.spacing_y_m ?? sx);
  if (!(sx > 0 && sy > 0)) throw new Error("Invalid grid spacing");
  const cranes: AsrsModel["cranes"] = [];
  const byRow = new Map<number, (typeof cranes)[number]>();
  const stations: Row[] = project.markers
    .filter((r: Row) => r.role === "workstation")
    .sort((a: Row, b: Row) =>
      String(a.endpoint_id).localeCompare(String(b.endpoint_id), "en", {
        numeric: true,
      }),
    );
  const racks = new Map<string, Row>(
    project.markers
      .filter((r: Row) => r.role === "rack")
      .map((r: Row) => [`G${r.column}_${r.row}`, r]),
  );
  const rows = new Set(
    geometry.racks
      .filter((r: Row) => zones[r.zone].mode === "asrs")
      .map((r: Row) => racks.get(r.id)?.row),
  );
  for (const s of stations) {
    const adjacent = [s.row - 1, s.row + 1].filter((r) => rows.has(r));
    if (!adjacent.length) continue;
    const crane = {
      id: "ASRS_" + String(cranes.length + 1).padStart(2, "0"),
      workstation: String(s.endpoint_id),
      rows: adjacent,
      home: [s.column * sx, s.row * sy, settings.workstation_height_m] as Vec3,
    };
    for (const r of adjacent) {
      if (byRow.has(r))
        throw new Error("Automated rack rows require exclusive crane aisles");
      byRow.set(r, crane);
    }
    cranes.push(crane);
  }
  const operators = new Map<string, (typeof cranes)[number]>();
  for (const [z, p] of Object.entries(zones))
    if (p.mode === "manual") {
      const s = stations[0];
      const op = {
        id: "MANUAL_" + z,
        workstation: "DESK_" + z,
        rows: [],
        manual: true,
        home: [(s?.column ?? 0) * sx, (s?.row ?? 0) * sy, 0] as Vec3,
      };
      operators.set(z, op);
      cranes.push(op);
    }
  const byCell = new Map<string, number>();
  const slots: StorageSlot[] = [];
  const cells = new Map(scene.cells.map((cell) => [cell.key, cell]));
  const addresses = new Set<string>();
  for (const loc of locations as Row[]) {
    if (loc.kind !== "storage" || loc.active === 0) continue;
    const key = [loc.rack_id, loc.level, loc.slot].join("/"),
      cell = cells.get(key),
      rack = racks.get(loc.rack_id);
    if (!cell || !rack) throw new Error("Missing registered cell " + key);
    const op = operators.get(cell.zone),
      crane = op ?? byRow.get(rack.row);
    if (!crane)
      throw new Error(key + ": no adjacent workstation can serve this rack");
    if (
      !op &&
      (cell.estimated ||
        Math.abs(cell.y - rack.row * sy) > 1e-6 ||
        Math.abs(cell.x - rack.column * sx) > sx / 2 + 1e-6)
    )
      throw new Error(key + ": invalid ASRS storage coordinates");
    const address = loc.details.address;
    if (!address || addresses.has(address) || byCell.has(key))
      throw new Error("Invalid or duplicate storage address " + key);
    addresses.add(address);
    byCell.set(key, slots.length);
    const travel = op
      ? Math.abs(crane.home[0] - cell.x) + Math.abs(crane.home[1] - cell.y)
      : Math.max(
          axisDuration(cell.x - crane.home[0], settings.axes[0]),
          axisDuration(cell.z - crane.home[2], settings.axes[2]),
        ) +
        2 * axisDuration(cell.y - crane.home[1], settings.axes[1]);
    slots.push({
      address,
      id: loc.id,
      zone: cell.zone,
      rack: cell.rack,
      level: cell.level,
      slot: cell.slot,
      crane: crane.id,
      position: [cell.x, cell.y, cell.z],
      attrs: {
        ...project.warehouse_storage_defaults,
        ...locationProfile(project, address),
      },
      travel,
    });
  }
  const machine =
    storage.machine_carrying_capacity ??
    project.machine_carrying_capacity ??
    {};
  const plan: PutawayPlan = {
    strategy: replenishmentStrategy(strategy),
    zones,
    slots,
    levels: scene.levels,
    machine,
    rackLimit:
      storage.system_type === "AMR" ? (machine.max_item_weight ?? null) : null,
    skuLimit: release.settings?.maximum_same_sku_slots_per_rack ?? 256,
    hierarchy: (project.attribute_hierarchy ?? []).flat(),
    disabled: (project.attribute_catalog ?? [])
      .filter((x: Row) => x.enabled === false)
      .map((x: Row) => x.key),
  };
  const loads: AsrsModel["loads"] = [],
    ids = new Set<string>(),
    totes = new Set<string>();
  const buffers: Record<string, number> = Object.create(null);
  const stock = new Map<string, Row>(
    (release.planning_inputs.stock ?? []).map((s: Row) => [s.sku, s]),
  );
  const review = new SlottingReview();
  for (const a of release.slotting.assignments as Row[]) {
    const reason = rejectionReason(a);
    if (a.assignment_status !== "ASSIGNED") {
      review.exclude(String(a.sku), reason!);
      continue;
    }
    const id = a.inventory_load_id,
      sku = String(a.sku);
    const index = byCell.get(
      [a.rack_id, a.storage_level, a.storage_slot].join("/"),
    );
    if (
      index === undefined ||
      a.occupied_slot_count !== 1 ||
      a.occupied_handling_units?.length !== 1 ||
      a.compatibility_status === "INCOMPATIBLE"
    )
      throw new Error(
        id + ": tracked replenishment requires one compatible single-slot tote",
      );
    const slot = slots[index];
    if (
      slot.assigned ||
      ids.has(id) ||
      slot.address !== a.storage_location_address
    )
      throw new Error(id + ": duplicate or mismatched storage assignment");
    const unit = a.occupied_handling_units[0];
    if (zones[slot.zone].mode === "asrs" && a.handling_unit_type !== "Tote")
      throw new Error("ASRS requires tote storage");
    if (
      ["x", "y", "z"].some(
        (axis, i) =>
          unit["center_" + axis] != null &&
          Math.abs(unit["center_" + axis] - slot.position[i]) > 1e-6,
      )
    )
      throw new Error(id + ": inconsistent slot geometry");
    slot.assigned = sku;
    ids.add(id);
    const barcode =
      a.handling_unit_type === "Tote"
        ? a.handling_unit_id
        : "BIN_" + String(ids.size).padStart(6, "0");
    if (!barcode || totes.has(barcode))
      throw new Error("Duplicate or missing physical tote barcode");
    totes.add(barcode);
    const initial = scaledQuantity(String(a.quantity_ea));
    const spec: ToteSpec = {
      zone: slot.zone,
      barcode,
      original: index,
      requirements: a.sku_requirements,
      special: [
        "OVERWEIGHT",
        "OVERSIZE",
        "OVERSIZE_AND_OVERWEIGHT",
        "NON_VOLUMETRIC_DATA",
      ].includes(a.physical_storage_class),
      heavy: String(a.physical_storage_class).includes("OVERWEIGHT"),
    };
    if (
      reason ||
      !initial ||
      !spec.requirements ||
      (a.units_per_slot > 0 && initial / 1e6 > a.units_per_slot) ||
      !compatible(plan, slot, spec, sku, initial / 1e6)
    ) {
      slot.blocked = true;
      const flags = Object.entries(spec.requirements ?? {})
        .filter(
          ([k, v]) =>
            typeof v === "boolean" &&
            !plan.disabled.includes(k) &&
            (plan.hierarchy.length === 0 ||
              plan.hierarchy.includes(k) ||
              k === "oversize_capable") &&
            locationFlag(slot.attrs, k) !== v,
        )
        .map(([k, v]) => k + "=" + v);
      review.exclude(
        sku,
        reason ||
          (flags.length
            ? "No matching slot attributes for " + flags.join(", ")
            : "Opening quantity, dimensions or handling limits could not be verified"),
      );
      continue;
    }
    const buffer = stock.get(sku)?.minimum_buffer_stock_ea;
    if (buffer == null)
      throw new Error(
        sku + ": missing buffer, recalculate stock and publish again",
      );
    buffers[sku] = scaledQuantity(String(buffer));
    loads.push({
      id,
      sku,
      initial,
      position: slot.position,
      address: slot.address,
      rack: slot.rack,
      crane: slot.crane,
      spec,
    });
  }
  if (!loads.length && !release.slotting.assignments.length)
    throw new Error("No inventory loads");
  return { loads, cranes, buffers, ...review.summary(loads), putaway: plan };
}
