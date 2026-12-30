import { rackPath } from "../../shared/gridPlanning.js";
import {
  physicalKeys,
  standardSlot as standard,
  planningProject,
  planningWorkspace,
  type Row,
} from "../../shared/model.js";
import {
  hierarchyErrors,
  withHierarchy,
} from "../../shared/attributeHierarchy.js";
import {
  discoverZoneAttributes,
  importDesktopAttributeCatalog,
  physicalAttribute,
  validateGrid,
} from "../../shared/editor.js";
export { standard };
export function newProject(): Row {
  return {
    schema: "rmf_grid_map_editor/v2",
    grid: {
      width_m: 24,
      length_m: 16,
      spacing_m: 2,
      spacing_y_m: 2,
      map_name: "Untitled warehouse",
      level_name: "L1",
    },
    warehouse_storage_defaults: { ...standard },
    machine_carrying_capacity: {
      max_item_length: null,
      max_item_width: null,
      max_item_height: null,
      max_item_weight: 150,
    },
    markers: [],
    zone_assignments: {},
    location_attributes: { Z01: { ...standard } },
    attribute_catalog: physicalKeys.map(physicalAttribute),
    storage_layout: {
      system_type: "AMR",
      handling_unit_type: "AMR shelf",
      buffer_level: "grid",
      levels_per_rack: 3,
      slots_per_level: 4,
      rack_height_m: 3.1,
      clearance_m: 0.05,
      buffers: [],
    },
  };
}
export function syncBuffers(project: Row): Row {
  validateGrid(project.grid);
  const s: Row = { ...project.storage_layout },
    p: Row = { ...project, storage_layout: s },
    amr = (s.system_type ?? "AMR") === "AMR";
  s.system_type ??= "AMR";
  const levels = Number(s.levels_per_rack ?? 3),
    slots = Number(s.slots_per_level ?? 4);
  if (
    !Number.isInteger(levels) ||
    levels < 1 ||
    levels > 64 ||
    !Number.isInteger(slots) ||
    slots < 1 ||
    slots > 64 ||
    levels * slots > 256
  )
    throw new Error("Rack capacity must be between 1 and 256 cells");
  s.buffer_level = amr ? "grid" : "slot";
  s.handling_unit_type = amr
    ? "AMR shelf"
    : s.system_type === "Pallet ASRS"
      ? "Pallet"
      : "Tote";
  s.machine_carrying_capacity =
    p.machine_carrying_capacity ?? s.machine_carrying_capacity;
  s.buffers = [];
  s.slots = [];
  const sx = Number(p.grid.spacing_m),
    sy = Number(p.grid.spacing_y_m ?? sx),
    height = Number(s.rack_height_m ?? 3.1),
    clearance = Number(s.clearance_m ?? 0.05);
  const width = sx - 2 * clearance,
    depth = sy - 2 * clearance,
    slotHeight = (height - 2 * clearance) / levels;
  if (Math.min(width, depth, slotHeight) <= 0)
    throw new Error(
      "Grid spacing and rack height must exceed twice the outer clearance",
    );
  const overrides = new Map<string, Row>(
    (p.coordinate_overrides ?? []).map((o: Row) => [
      `G${o.column}_${o.row}`,
      o,
    ]),
  );
  for (const m of p.markers ?? [])
    if (m.role === "rack") {
      const id = `G${m.column}_${m.row}`,
        base = {
          column: m.column,
          row: m.row,
          grid_waypoint: id,
          rack_endpoint_id: m.endpoint_id,
          buffer_level: s.buffer_level,
          status: "EMPTY",
        };
      if (amr) s.buffers.push({ ...base, buffer_id: `B-${id}` });
      const x = overrides.get(id)?.x ?? Math.min(m.column * sx, p.grid.width_m),
        y = overrides.get(id)?.y ?? Math.min(m.row * sy, p.grid.length_m);
      for (let level = 1; level <= levels; level++)
        for (let slot = 1; slot <= slots; slot++) {
          if (!amr)
            s.buffers.push({
              ...base,
              buffer_id: `B-${id}/L${String(level).padStart(2, "0")}/S${String(slot).padStart(2, "0")}`,
              level,
              slot,
            });
          s.slots.push({
            rack_id: id,
            level,
            slot,
            center_x: x - width / 2 + ((slot - 0.5) * width) / slots,
            center_y: y,
            center_z: clearance + (level - 0.5) * slotHeight,
            length: depth,
            width: width / slots,
            height: slotHeight,
          });
        }
    }
  p.storage_layout = s;
  return p;
}

// A grid owns addresses and equipment. SKU data and confirmed planning choices
// belong to the workspace and must survive a change of floor plan.
export function importPlanningGrid(
  grid: Row,
  current: Row,
  attributes: Record<string, Row>,
): Row {
  const hasStorage = Object.keys(grid.storage_layout ?? {}).length > 0;
  const storage = hasStorage ? grid.storage_layout : current.storage_layout;
  const machine =
    grid.machine_carrying_capacity ??
    storage.machine_carrying_capacity ??
    current.machine_carrying_capacity;
  const project = importDesktopAttributeCatalog({
    ...planningProject(grid),
    warehouse_storage_defaults:
      grid.warehouse_storage_defaults ?? current.warehouse_storage_defaults,
    machine_carrying_capacity: machine,
    storage_layout: { ...storage, machine_carrying_capacity: machine },
  });
  const gridIssue = hierarchyErrors(project)[0];
  if (gridIssue) throw new Error(gridIssue);
  const catalog = new Map<string, Row>();
  for (const key of physicalKeys) catalog.set(key, physicalAttribute(key));
  for (const d of project.attribute_catalog ?? []) catalog.set(d.key, d);
  for (const d of current.attribute_catalog ?? []) {
    if (
      !physicalKeys.includes(d.key) &&
      (current.attribute_hierarchy ||
        !project.attribute_hierarchy ||
        !catalog.has(d.key))
    )
      catalog.set(d.key, d);
  }
  project.attribute_catalog = [...catalog.values()];
  const groups = current.attribute_hierarchy ?? project.attribute_hierarchy;
  if (groups) project.attribute_hierarchy = groups;
  const merged = Object.keys(attributes).length
    ? discoverZoneAttributes(
        project,
        attributes,
        current.sku_attribute_source || "Workspace SKU profiles",
      )
    : project;
  const result = groups ? withHierarchy(merged, groups) : merged;
  const issue = hierarchyErrors(result)[0];
  if (issue) throw new Error(issue);
  return hasStorage ? result : syncBuffers(result);
}

// Older workspaces could retain all SKU rows but lose their catalog on grid import.
export function restorePlanningAttributes<T extends Row>(workspace: T): T {
  workspace = planningWorkspace(workspace);
  const { project, attributes } = workspace;
  if (!project || !attributes) return workspace;
  const known = new Set(
    (project.attribute_catalog ?? []).map((d: Row) => d.key),
  );
  const missing = Object.values<Row>(attributes).some((row) =>
    Object.keys(row).some((k) => k !== "oversize" && !known.has(k)),
  );
  if (!missing) return workspace;
  const restored = discoverZoneAttributes(
    project,
    attributes,
    project.sku_attribute_source || "Workspace SKU profiles",
  );
  return {
    ...workspace,
    project: project.attribute_hierarchy
      ? withHierarchy(restored, project.attribute_hierarchy)
      : restored,
    stockResult: null,
    result: null,
  };
}

// Missing keys on legacy grids mean Z01. Only explicit null leaves a rack
// outside the zone tree, including after a save or a grid JSON round trip.
export function clearZones(
  project: Row,
  geometry: Row,
  selection?: Set<string>,
): Row {
  const racks: Row[] = geometry.racks;
  if (!selection) {
    return {
      ...project,
      zone_assignments: Object.fromEntries(racks.map((r) => [r.id, null])),
      aisle_assignments: {},
      aisle_mode: undefined,
      location_attributes: {},
    };
  }
  const zones = { ...project.zone_assignments };
  const emptied = new Set<string>();
  for (const r of racks) {
    if (r.zone && selection.has(r.id)) {
      zones[r.id] = null;
      emptied.add(r.zone);
    }
  }
  if (!emptied.size) return project;
  for (const r of racks) if (!selection.has(r.id)) emptied.delete(r.zone);
  const next = preserveAddresses(
    project,
    { ...project, zone_assignments: zones },
    geometry,
  );
  for (const zone of emptied) delete next.location_attributes[zone];
  return next;
}

// Capture the old grid's addresses before editing. Empty columns can disappear
// and new ones can appear to their left without reusing an occupied aisle ID.
export function preserveAddresses(before: Row, next: Row, geometry: Row): Row {
  const old = new Map<string, Row>(
    geometry.racks
      .filter((rack: Row) => rack.zone)
      .map((rack: Row) => [rack.id, rack]),
  );
  const columns = new Map<string, string>();
  const last = new Map<string, number>();
  const assignments: Record<string, string> = {};
  const locations = { ...next.location_attributes };
  const xOverrides = new Map<string, number>(
    (next.coordinate_overrides ?? []).map((v: Row) => [
      `G${v.column}_${v.row}`,
      v.x,
    ]),
  );
  const racks = (next.markers as Row[])
    .filter(
      (m) =>
        m.role === "rack" &&
        next.zone_assignments?.[`G${m.column}_${m.row}`] !== null,
    )
    .map((m) => {
      const id = `G${m.column}_${m.row}`,
        zone = next.zone_assignments?.[id] ?? "Z01";
      const x =
        xOverrides.get(id) ??
        Math.min(m.column * next.grid.spacing_m, next.grid.width_m);
      // A new rack on a reviewed grid starts separately. Re-detection or
      // manual grouping can join it after the user reviews the changed line.
      const column =
        next.aisle_mode === "rack_lines" ? id : Number(x).toFixed(9);
      return {
        id,
        zone,
        x,
        column: zone + "/" + column,
      };
    })
    .sort((a, b) => a.x - b.x);
  for (const { zone, aisle } of old.values())
    last.set(zone, Math.max(last.get(zone) ?? 0, Number(aisle.slice(1))));
  for (const { id, zone, column } of racks) {
    const previous = old.get(id);
    if (previous?.zone === zone) {
      assignments[id] = previous!.aisle;
      columns.set(column, previous!.aisle);
    }
  }
  const active = new Set<string>(),
    moved = new Map<string, string>();
  for (const { id, zone, column } of racks) {
    if (!columns.has(column)) {
      const n = (last.get(zone) ?? 0) + 1;
      last.set(zone, n);
      columns.set(column, "A" + String(n).padStart(2, "0"));
    }
    assignments[id] ??= columns.get(column)!;
    const path = zone + "/" + assignments[id];
    active.add(path);
    const previous = old.get(id);
    if (previous && previous.zone !== zone)
      moved.set(rackPath(previous), path + "/" + previous.bay);
  }
  const removed = new Set(
    [...old.values()].filter((r) => !assignments[r.id]).map(rackPath),
  );
  for (const path of Object.keys(locations)) {
    const parts = path.split("/");
    if (parts.length < 2) continue;
    const aisle = parts.slice(0, 2).join("/"),
      bay = parts.slice(0, 3).join("/");
    const target = moved.get(bay);
    if (target) locations[target + path.slice(bay.length)] = locations[path];
    if (target || removed.has(bay) || !active.has(aisle))
      delete locations[path];
  }
  return {
    ...next,
    aisle_assignments: assignments,
    location_attributes: locations,
  };
}

// Keep imported buffer IDs and holes in sparse ASRS grids on structural edits.
export function editGeometry(before: Row, draft: Row, geometry: Row) {
  const p = preserveAddresses(before, draft, geometry);
  const next = syncBuffers(p);
  const retained = new Map<string, Row>(
    (before.storage_layout?.buffers ?? []).map((b: Row) => [
      [b.grid_waypoint, b.level, b.slot].join("/"),
      b,
    ]),
  );
  const existing = new Set([...retained.values()].map((b) => b.grid_waypoint));
  next.storage_layout.buffers = next.storage_layout.buffers.flatMap(
    (b: Row) => {
      if (!existing.has(b.grid_waypoint)) return [b];
      const old = retained.get([b.grid_waypoint, b.level, b.slot].join("/"));
      return old ? [{ ...old, rack_endpoint_id: b.rack_endpoint_id }] : [];
    },
  );
  return next;
}
