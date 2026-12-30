import { physicalKeys, type Row } from "./model.js";

export type Levels = string[][];
export const zoningRule = (d: Row) =>
  d.value_type === "boolean" &&
  !physicalKeys.includes(d.key) &&
  !["oversize", "oversize_capable"].includes(d.key);

export function zoningDefinitions(project: Row): Row[] {
  return (project.attribute_catalog ?? []).filter(zoningRule);
}

// A missing observation is neither a negative nor evidence of exclusion.
export function suggestHierarchy(
  keys: string[],
  attributes: Record<string, Row>,
) {
  const rows = Object.values(attributes);
  const stats = keys.map((key) => {
    let yes = 0,
      no = 0;
    for (const row of rows) {
      if (row[key] === true) yes++;
      if (row[key] === false) no++;
    }
    return {
      key,
      yes,
      no,
      missing: rows.length - yes - no,
      splits: 0,
      parents: 0,
    };
  });
  const observations: string[] = [];
  const excluded = new Map(keys.map((k) => [k, new Set<string>()]));
  for (const [i, a] of stats.entries()) {
    for (const b of stats.slice(i + 1)) {
      const counts = [0, 0, 0, 0];
      for (const row of rows) {
        if (typeof row[a.key] === "boolean" && typeof row[b.key] === "boolean")
          counts[Number(row[a.key]) * 2 + Number(row[b.key])]++;
      }
      const [neither, bOnly, aOnly, both] = counts;
      if (counts.every((n) => n > 0)) {
        a.splits++;
        b.splits++;
      } else if (!both && aOnly && bOnly) {
        excluded.get(a.key)!.add(b.key);
        excluded.get(b.key)!.add(a.key);
        observations.push(
          `${a.key} and ${b.key} never occur together in complete pairs.`,
        );
      } else if (both && neither && Boolean(aOnly) !== Boolean(bOnly)) {
        const [parent, child] = aOnly ? [a, b] : [b, a];
        child.parents++;
        observations.push(
          `${child.key} only occurs with ${parent.key} in complete pairs.`,
        );
      }
    }
  }
  // Stable ties share a level. The user decides whether to split them.
  const ranked = stats
    .filter((s) => s.yes + s.no > 0)
    .sort(
      (a, b) =>
        a.parents - b.parents || b.splits - a.splits || a.missing - b.missing,
    );
  const levels: Levels = [];
  for (const [i, s] of ranked.entries()) {
    const prev = ranked[i - 1];
    if (
      !prev ||
      s.parents !== prev.parents ||
      (s.splits !== prev.splits &&
        !levels.at(-1)!.every((k) => excluded.get(s.key)!.has(k)))
    )
      levels.push([]);
    levels.at(-1)!.push(s.key);
  }
  for (const s of ranked)
    if (s.splits)
      observations.push(
        `${s.key} splits ${s.splits} other attribute(s) into both Yes and No groups.`,
      );
  return { levels, stats, observations };
}

export function initialLevels(project: Row, fallback: Levels): Levels {
  if (project.attribute_hierarchy) return project.attribute_hierarchy;
  const saved = new Map<number, string[]>();
  for (const d of zoningDefinitions(project)) {
    if (
      d.enabled === false ||
      !Number.isInteger(d.hierarchy_level) ||
      d.hierarchy_level < 1
    )
      continue;
    const group = saved.get(d.hierarchy_level) ?? [];
    group.push(d.key);
    saved.set(d.hierarchy_level, group);
  }
  return saved.size
    ? [...saved].sort(([a], [b]) => a - b).map(([, keys]) => keys)
    : fallback;
}

export function withHierarchy(
  project: Row,
  levels: Levels,
  positiveOnly?: boolean,
): Row {
  const groups = levels.filter((keys) => keys.length);
  const numbers = new Map(
    groups.flatMap((keys, i) => keys.map((k) => [k, i + 1] as const)),
  );
  const next: Row = {
    ...project,
    attribute_hierarchy: groups,
    attribute_catalog: (project.attribute_catalog ?? []).map((d: Row) =>
      zoningRule(d)
        ? {
            ...d,
            enabled: numbers.has(d.key),
            hierarchy_level: numbers.get(d.key) ?? null,
          }
        : d,
    ),
  };
  // Only an explicit choice in the hierarchy editor should migrate saved
  // rules. Restoring a workspace or refreshing its catalog keeps them intact.
  if (positiveOnly === undefined) return next;
  if (!positiveOnly || groups.length < 2) {
    delete next.positive_child_flags;
    return next;
  }
  next.positive_child_flags = true;
  const children = groups.slice(1).flat();
  const locations: Record<string, Row> = { ...project.location_attributes };
  for (const [path, attrs] of Object.entries(locations)) {
    if (!children.some((key) => attrs[key] === false)) continue;
    const keep = { ...attrs };
    for (const key of children) if (keep[key] === false) delete keep[key];
    if (Object.keys(keep).length || !path.includes("/")) locations[path] = keep;
    else delete locations[path];
  }
  next.location_attributes = locations;
  return next;
}

export function locationProfile(project: Row, path: string): Row {
  const values = Object.create(null);
  let prefix = "";
  for (const segment of path.split("/")) {
    prefix = prefix ? prefix + "/" + segment : segment;
    Object.assign(values, project.location_attributes?.[prefix]);
  }
  return values;
}

// Use after inheritance, only for Boolean storage rules. Editors still need
// to distinguish an editable blank from an explicitly inherited No.
export function locationFlag(profile: Row, key: string): boolean {
  return profile[key] ?? false;
}

export function hierarchyErrors(project: Row): string[] {
  const levels: Levels | undefined = project.attribute_hierarchy;
  if (levels === undefined) return [];
  const active = zoningDefinitions(project)
    .filter((d) => d.enabled !== false)
    .map((d) => d.key);
  if (
    !Array.isArray(levels) ||
    levels.some((group) => !Array.isArray(group) || !group.length)
  )
    return [
      "Invalid attribute hierarchy. Use nonempty groups of Boolean attributes.",
    ];
  const keys = levels.flat();
  if (
    new Set(keys).size !== keys.length ||
    active.length !== keys.length ||
    keys.some((k) => !active.includes(k))
  )
    return ["Place each enabled zoning attribute in exactly one level."];
  const errors: string[] = [];
  for (const [path, local] of Object.entries<Row>(
    project.location_attributes ?? {},
  )) {
    const parent = path.includes("/")
      ? locationProfile(project, path.slice(0, path.lastIndexOf("/")))
      : {};
    for (const key of [...keys, "oversize_capable"]) {
      if (!Object.hasOwn(local, key)) continue;
      if (typeof local[key] !== "boolean")
        errors.push(`${path} needs Yes or No for ${key}.`);
      else if (Object.hasOwn(parent, key) && parent[key] !== local[key])
        errors.push(
          `${path} conflicts with inherited ${key}. Clear its local value first.`,
        );
    }
    let gap = "";
    for (const group of levels) {
      if (gap && group.some((k) => Object.hasOwn(local, k))) {
        errors.push(`${path} needs ${gap} before a later level can be set.`);
        break;
      }
      if (group === levels[0] || !project.positive_child_flags)
        gap ||=
          group.find(
            (k) => !Object.hasOwn(parent, k) && !Object.hasOwn(local, k),
          ) ?? "";
    }
  }
  return errors;
}

export function branchLabel(
  group: string[],
  values: Row,
  labels: Map<string, string>,
) {
  const label = (k: string) => labels.get(k) || k;
  if (group.length === 1) {
    const k = group[0];
    return values[k] === true
      ? label(k)
      : values[k] === false
        ? k === "chilled"
          ? "Ambient"
          : `${label(k)} · No`
        : `${label(k)} missing`;
  }
  return (
    group
      .filter((k) => values[k] !== false)
      .map((k) => (values[k] === true ? label(k) : `${label(k)} missing`))
      .join(" + ") || "General"
  );
}

export type Branch = {
  values: Row;
  depth: number;
  skus: number;
  quantity: number;
  slots: number;
  capacity: number;
  incomplete: number;
  missingStock: number;
};

// Count actual cells (including sparse ASRS buffers), once per matching prefix.
// These are gross zoning capacities, before weight and footprint checks.
export function hierarchyPreview(
  levels: Levels,
  attributes: Record<string, Row>,
  stock: Row[],
  project: Row,
  geometry: Row | null,
  visit?: (
    rack: Row,
    path: string,
    attributes: Row,
    level: number,
    slot: number,
    branchId: string,
  ) => void,
) {
  const groups = levels.filter((g) => g.length);
  const tree = new Map<string, Branch>();
  const bySku = new Map(stock.map((r) => [String(r.sku), r]));
  const step = (keys: string[], row: Row) =>
    keys
      .map((k) => (row[k] === true ? "1" : row[k] === false ? "0" : "?"))
      .join("");
  for (const [sku, a] of Object.entries(attributes)) {
    const row = bySku.get(sku);
    let id = "";
    const values: Row = {};
    groups.forEach((group, depth) => {
      id += step(group, a);
      for (const key of group) values[key] = a[key];
      const b = tree.get(id) ?? {
        values: { ...values },
        depth,
        skus: 0,
        quantity: 0,
        slots: 0,
        capacity: 0,
        incomplete: 0,
        missingStock: 0,
      };
      b.skus++;
      if (id.includes("?")) b.incomplete++;
      if (row?.required_slots == null || row.required_slots === "")
        b.missingStock++;
      else {
        b.slots += Number(row.required_slots);
        b.quantity += Number(row.total_required_ea || 0);
      }
      tree.set(id, b);
    });
  }
  const storage = project.storage_layout ?? {};
  const racks = new Map<string, Row>(
    (geometry?.racks ?? []).map((r: Row) => [r.id, r]),
  );
  const capacity = (rack: Row, l: number, s: number) => {
    if (rack.zone === null) return;
    const path = [
      rack.zone,
      rack.aisle,
      rack.bay,
      "L" + String(l).padStart(2, "0"),
      "S" + String(s).padStart(2, "0"),
    ].join("/");
    const attrs = locationProfile(project, path);
    let id = "";
    for (const group of groups) {
      for (const key of group) id += locationFlag(attrs, key) ? "1" : "0";
      const b = tree.get(id);
      if (b) b.capacity++;
    }
    visit?.(rack, path, attrs, l, s, id);
  };
  if (
    (tree.size || visit) &&
    storage.system_type &&
    storage.system_type !== "AMR" &&
    storage.buffers
  ) {
    for (const b of storage.buffers) {
      const rack = racks.get(b.grid_waypoint);
      if (rack) capacity(rack, b.level, b.slot);
    }
  } else if (tree.size || visit) {
    for (const rack of racks.values())
      for (let l = 1; l <= geometry?.summary.levels; l++)
        for (let s = 1; s <= geometry?.summary.slots; s++) capacity(rack, l, s);
  }
  return [...tree.keys()].sort().map((k) => tree.get(k)!);
}
