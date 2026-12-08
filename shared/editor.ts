import { physicalKeys, type Row } from "./model.js";

export type LaneDirection = "both" | "forward" | "reverse";
const samePoint = (a: Row, b: Row) => a.column === b.column && a.row === b.row;
export function lanePair(a: Row, b: Row) {
  const [start, end] =
    a.column < b.column || (a.column === b.column && a.row < b.row)
      ? [a, b]
      : [b, a];
  return {
    start,
    end,
    key: `${start.column},${start.row}:${end.column},${end.row}`,
  };
}
export function laneDirections(project: Row): Map<string, LaneDirection> {
  const directions = new Map<string, LaneDirection>();
  for (const lane of project.one_way_lanes ?? []) {
    const pair = lanePair(lane.start, lane.end),
      direction = samePoint(lane.start, pair.start) ? "forward" : "reverse";
    if (directions.get(pair.key) !== "forward")
      directions.set(pair.key, direction);
  }
  return directions;
}
export function setLaneDirection(
  project: Row,
  a: Row,
  b: Row,
  direction: LaneDirection,
): Row {
  if (!["both", "forward", "reverse"].includes(direction))
    throw new Error("Choose a valid lane direction");
  const pair = lanePair(a, b),
    rules = (project.one_way_lanes ?? []).filter(
      (l: Row) => lanePair(l.start, l.end).key !== pair.key,
    );
  if (direction !== "both") {
    const from = direction === "forward" ? pair.start : pair.end,
      to = direction === "forward" ? pair.end : pair.start;
    rules.push({
      start: { column: from.column, row: from.row },
      end: { column: to.column, row: to.row },
    });
  }
  return { ...project, one_way_lanes: rules };
}
export function addLane(project: Row, a: Row, b: Row): Row {
  if (samePoint(a, b)) throw new Error("Choose two different lane endpoints");
  const pair = lanePair(a, b);
  return {
    ...project,
    added_lanes: [
      ...(project.added_lanes ?? []).filter(
        (l: Row) => lanePair(l.start, l.end).key !== pair.key,
      ),
      {
        start: { column: pair.start.column, row: pair.start.row },
        end: { column: pair.end.column, row: pair.end.row },
      },
    ],
    deleted_lanes: (project.deleted_lanes ?? []).filter(
      (l: Row) => lanePair(l.start, l.end).key !== pair.key,
    ),
  };
}
export function deleteLane(project: Row, a: Row, b: Row): Row {
  const pair = lanePair(a, b),
    p = setLaneDirection(project, a, b, "both");
  return {
    ...p,
    added_lanes: (p.added_lanes ?? []).filter(
      (l: Row) => lanePair(l.start, l.end).key !== pair.key,
    ),
    deleted_lanes: [
      ...(p.deleted_lanes ?? []).filter(
        (l: Row) => lanePair(l.start, l.end).key !== pair.key,
      ),
      {
        start: { column: pair.start.column, row: pair.start.row },
        end: { column: pair.end.column, row: pair.end.row },
      },
    ],
  };
}
export function zoneId(value: string): string {
  const id = value.trim();
  if (
    !id ||
    id.length > 120 ||
    /[\/\x00-\x1f]/.test(id) ||
    ["__proto__", "constructor", "prototype"].includes(id)
  )
    throw new Error(
      "Use a nonempty zone ID without slashes or control characters",
    );
  return id;
}
export const oversizeStorage = {
  key: "oversize_capable",
  label: "Oversize-capable storage",
  value_type: "boolean",
  match_rule: "exact",
  enabled: true,
};

export const physicalAttribute = (key: string) => ({
  key,
  label: `Maximum item ${key.replace("max_item_", "")}`,
  value_type: "number",
  match_rule: "capacity",
  unit: key.endsWith("weight") ? "kg" : "m",
});

export function discoverZoneAttributes(
  project: Row,
  requirements: Record<string, Row>,
  fileName: string,
): Row {
  const keys = new Set(Object.values(requirements).flatMap(Object.keys));
  const catalog = new Map<string, Row>(
    (project.attribute_catalog ?? []).map((definition: Row) => [
      definition.key,
      definition.source === "sku_csv" && !keys.has(definition.key)
        ? { ...definition, enabled: false }
        : definition,
    ]),
  );
  for (const key of keys) {
    if (key === "oversize" || key === oversizeStorage.key) continue;
    const existing = catalog.get(key);
    const physical = physicalKeys.includes(key);
    catalog.set(key, {
      ...(physical ? physicalAttribute(key) : {
        key,
        label: key.split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" "),
        value_type: "boolean",
        match_rule: "exact",
      }),
      ...existing,
      ...(!physical && { source: "sku_csv" }),
    });
  }
  catalog.set(oversizeStorage.key, oversizeStorage);
  return {
    ...project,
    attribute_catalog: [...catalog.values()],
    sku_attribute_source: fileName,
  };
}

export function importDesktopAttributeCatalog(project: Row): Row {
  if (!Array.isArray(project.active_sku_attributes)) return project;
  const summary = project.sku_attribute_summary?.attributes ?? {};
  const existing = new Map<string, Row>(
    (project.attribute_catalog ?? []).map((definition: Row) => [definition.key, definition]),
  );
  for (const [key, definition] of Object.entries<Row>(summary)) {
    if (existing.has(key) || definition.derived || key === oversizeStorage.key) continue;
    const physical = physicalKeys.includes(key);
    if (!physical && definition.value_type !== "boolean") continue;
    existing.set(key, {
      ...definition, key,
      enabled: physical || project.active_sku_attributes.includes(key),
      ...(!physical && { source: "sku_csv" }),
    });
  }
  for (const key of physicalKeys)
    if (!existing.has(key)) existing.set(key, physicalAttribute(key));
  if (project.sku_attribute_source || Object.keys(summary).length)
    existing.set(oversizeStorage.key, oversizeStorage);
  return { ...project, attribute_catalog: [...existing.values()] };
}

export function exportGridAttributes(project: Row): Row {
  const catalog = (project.attribute_catalog ?? []) as Row[];
  const previous = project.sku_attribute_summary?.attributes ?? {};
  const attributes = Object.fromEntries(catalog
    .filter((definition) => definition.key !== oversizeStorage.key)
    .map((definition) => [
      definition.key,
      { ...previous[definition.key], ...definition },
    ]));
  return {
    ...project,
    active_sku_attributes: Object.keys(attributes).filter((key) => attributes[key].enabled !== false),
    sku_attribute_summary: {
      ...project.sku_attribute_summary,
      attributes: {
        ...Object.fromEntries(Object.entries<Row>(previous).filter(([, definition]) => definition.derived)),
        ...attributes,
      },
    },
  };
}

export function removeZoneAttribute(project: Row, key: string): Row {
  if (physicalKeys.includes(key) || key === oversizeStorage.key)
    throw new Error("Built-in storage fields cannot be deleted.");
  const next = structuredClone(project);
  next.attribute_catalog = (next.attribute_catalog ?? []).flatMap((definition: Row) =>
    definition.key !== key ? [definition]
      : definition.source === "sku_csv" ? [{ ...definition, enabled: false }] : [],
  );
  for (const attributes of Object.values<Row>(next.location_attributes ?? {}))
    delete attributes[key];
  if (next.warehouse_storage_defaults)
    delete next.warehouse_storage_defaults[key];
  return next;
}

export function writeLocationValue(
  project: Row, paths: string[], key: string, value: number | boolean | undefined,
): Row {
  const locations: Record<string, Row> = Object.assign(
    Object.create(null), project.location_attributes,
  );
  for (const path of paths) {
    const local = { ...locations[path], [key]: value };
    if (value === undefined) delete local[key];
    locations[path] = local;
  }
  return { ...project, location_attributes: locations };
}

export function resolveLocationValue(project: Row, path: string, key: string) {
  for (let prefix = path; prefix; prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf("/")))) {
    const local = project.location_attributes?.[prefix];
    if (local && Object.hasOwn(local, key)) return { value: local[key], source: prefix };
  }
  return { value: undefined, source: "" };
}
export function stockGeometryKey(project: Row): string {
  const s = project.storage_layout ?? {};
  return JSON.stringify([
    project.grid.spacing_m,
    project.grid.spacing_y_m ?? project.grid.spacing_m,
    project.warehouse_storage_defaults,
    project.machine_carrying_capacity ?? s.machine_carrying_capacity,
    s.system_type,
    s.levels_per_rack,
    s.slots_per_level,
    s.rack_height_m,
    s.clearance_m,
    project.location_attributes,
    project.attribute_catalog,
  ]);
}
export function numericDraft(
  text: string,
  min?: number,
  max?: number,
  integer = false,
): number | null {
  if (!text.trim()) return null;
  const value = Number(text);
  return !Number.isFinite(value) ||
    (min != null && value < min) ||
    (max != null && value > max) ||
    (integer && !Number.isInteger(value))
    ? null
    : value;
}
export function nextGridPoint(
  nodes: Row[],
  current: Row,
  dx: number,
  dy: number,
): Row | undefined {
  let next: Row | undefined,
    distance = Infinity;
  for (const node of nodes) {
    const delta = dx
      ? (node.column - current.column) * dx
      : (node.row - current.row) * dy;
    if (
      (dx ? node.row === current.row : node.column === current.column) &&
      delta > 0 &&
      delta < distance
    ) {
      next = node;
      distance = delta;
    }
  }
  return next;
}
export function validateGrid(grid: Row): void {
  const width = Number(grid.width_m),
    length = Number(grid.length_m),
    sx = Number(grid.spacing_m),
    sy = Number(grid.spacing_y_m ?? grid.spacing_m);
  if ([width, length, sx, sy].some((n) => !Number.isFinite(n) || n <= 0))
    throw new Error(
      "Warehouse dimensions and grid spacing must be positive numbers",
    );
  const cols = Math.ceil(width / sx - 1e-12),
    rows = Math.ceil(length / sy - 1e-12);
  if (cols > 9999 || rows > 9999 || (cols + 1) * (rows + 1) > 10000)
    throw new Error("A grid may contain at most 10,000 points");
}
