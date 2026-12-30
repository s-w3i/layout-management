import {
  physicalDemand,
  physicalCapacity,
  physicalClasses,
  type Position,
  type PhysicalClass,
} from "./physicalCapacity.js";
import type { Row } from "./model.js";
import {
  hierarchyErrors,
  hierarchyPreview,
  locationProfile,
  branchLabel,
  type Levels,
} from "./attributeHierarchy.js";

export type Scope = "zone" | "aisle" | "rack" | "level" | "slot";
export const scopes: Scope[] = ["zone", "aisle", "rack", "level", "slot"];
export const rackPath = (r: Row) => [r.zone, r.aisle, r.bay].join("/");
export function targetPath(r: Row, scope: Scope, level = 1, slot = 1) {
  const parts = [
    r.zone,
    r.aisle,
    r.bay,
    "L" + String(level).padStart(2, "0"),
    "S" + String(slot).padStart(2, "0"),
  ];
  return parts.slice(0, 1 + scopes.indexOf(scope)).join("/");
}
export function selectLocations(
  current: string[],
  paths: string[],
  toggle: boolean,
) {
  const next = new Set(toggle ? current : []);
  for (const path of new Set(paths)) {
    if (toggle && next.has(path)) next.delete(path);
    else next.add(path);
  }
  return [...next];
}
export function parentValues(project: Row, path: string): Row {
  return path.includes("/")
    ? locationProfile(project, path.slice(0, path.lastIndexOf("/")))
    : {};
}

// A zone owns the full first group. Deeper rules may skip physical tiers,
// so sibling racks can have different branches even in the same aisle.
export function editableDepth(project: Row, path: string) {
  const groups: Levels = project.attribute_hierarchy ?? [];
  if (!groups.length) return -1;
  if (!path.includes("/")) return 0;
  const inherited = parentValues(project, path);
  const zone = project.location_attributes?.[path.split("/")[0]] ?? {};
  if (groups[0].some((k) => typeof zone[k] !== "boolean")) return -2;
  return groups.findIndex((g) => g.some((k) => !Object.hasOwn(inherited, k)));
}

export function planEdit(
  project: Row,
  paths: string[],
  patch: Row,
  mode: "assign" | "review" = "assign",
) {
  const levels: Levels = project.attribute_hierarchy ?? [];
  const local = { ...project.location_attributes };
  const changed = new Set<string>();
  const errors: string[] = [];
  const keys = new Set(levels.flat());
  for (const path of new Set(paths)) {
    const inherited = parentValues(project, path);
    const values = { ...local[path] };
    const child = path.includes("/");
    for (const [k, v] of Object.entries(patch)) {
      // Both editors can set several groups at one address. Check the
      // complete draft for gaps after merging all levels, in any input order.
      if (
        mode === "review" &&
        (!child || !keys.has(k) || typeof v !== "boolean")
      ) {
        errors.push(
          `Only child attributes can be edited at ${path} in allocation review.`,
        );
        continue;
      }
      if (v !== undefined && project.attribute_hierarchy) {
        if (
          Object.hasOwn(inherited, k) &&
          (keys.has(k) || k === "oversize_capable")
        ) {
          if (inherited[k] !== v)
            errors.push(`${path} inherits ${k}. Edit its parent first.`);
          continue;
        }
        if (keys.has(k) && child === levels[0].includes(k)) {
          errors.push(
            child
              ? `Set Level 1 on the zone before editing ${path}.`
              : `Only Level 1 parent rules can be assigned to zone ${path}.`,
          );
          continue;
        }
      }
      const value =
        project.positive_child_flags && child && keys.has(k) && v === false
          ? undefined
          : v;
      if (values[k] === value) continue;
      if (value === undefined) delete values[k];
      else values[k] = value;
      changed.add(path);
    }
    if (changed.has(path)) {
      if (levels.length && Object.keys(patch).some((k) => keys.has(k))) {
        // A physical reservation only applies to the suggested branch.
        // Release it when the rack is repurposed manually.
        delete values.__allocation_class;
        for (const group of levels) {
          if (project.positive_child_flags && group !== levels[0]) continue;
          const present = group.filter(
            (k) => Object.hasOwn(values, k) || Object.hasOwn(inherited, k),
          );
          if (
            present.length &&
            present.length !== group.length &&
            group.some((k) => Object.hasOwn(patch, k))
          )
            errors.push(
              `${path} needs a value for every attribute in this group.`,
            );
        }
      }
      if (Object.keys(values).length) local[path] = values;
      else delete local[path];
    }
  }
  const draft: Row = { ...project, location_attributes: local };
  errors.push(...hierarchyErrors(draft));
  return { project: errors.length ? project : draft, errors, changed };
}

// Aisles and shared racks can store all their assignments on lower locations.
// Only remove those rules when the user explicitly includes them.
export function resetChildAttributes(
  project: Row,
  paths: string[],
  includeBelow = false,
) {
  const levels: Levels = project.attribute_hierarchy ?? [];
  const keys = levels.slice(1).flat();
  const selected = new Set(paths.filter((path) => path.includes("/")));
  const local: Record<string, Row> = { ...project.location_attributes };
  const changed = new Set<string>();
  let below = 0;
  for (const [path, values] of Object.entries(local)) {
    if (!keys.some((key) => Object.hasOwn(values, key))) continue;
    if (!selected.has(path)) {
      let ancestor = path;
      while (ancestor.includes("/") && !selected.has(ancestor))
        ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"));
      if (!selected.has(ancestor)) continue;
      below++;
      if (!includeBelow) continue;
    }
    const keep = { ...values };
    for (const key of keys) delete keep[key];
    delete keep.__allocation_class;
    if (Object.keys(keep).length) local[path] = keep;
    else delete local[path];
    changed.add(path);
  }
  const draft = changed.size
    ? { ...project, location_attributes: local }
    : project;
  const errors = changed.size ? hierarchyErrors(draft) : [];
  return { project: errors.length ? project : draft, changed, below, errors };
}

export type CoverageRow = {
  id: string;
  label: string;
  name: string;
  depth: number;
  minRacks: number | null;
  incomplete: boolean;
  values: Row;
  skus: number;
  required: number;
  capacity: number;
  ids: Set<string>;
  missing: number;
  physical?: PhysicalClass;
  short: number;
};
export const keyFor = (keys: string[], values: Row) =>
  keys
    .map((k) => (values[k] === true ? "1" : values[k] === false ? "0" : "?"))
    .join("");
export function gridPlan(
  project: Row,
  geometry: Row | null,
  attributes: Record<string, Row>,
  stock: Row[],
) {
  const levels: Levels = project.attribute_hierarchy ?? [];
  const labels = new Map<string, string>(
    (project.attribute_catalog ?? []).map((d: Row) => [
      d.key,
      d.label || d.key,
    ]),
  );
  const keys = levels.flat();
  const childKeys = levels.slice(1).flat();
  const prefixes = levels.map((_, i) => levels.slice(0, i + 1).flat());
  const storage = project.storage_layout ?? {};
  const shelfCount = storage.levels_per_rack ?? 3,
    slots = storage.slots_per_level ?? 4;
  const perRack = shelfCount * slots;
  const demand = physicalDemand(project, attributes, stock, (a) =>
    keyFor(keys, a),
  );
  const positions = new Map<string, Position[]>();
  const unzoned = new Set<string>(),
    missingZones = new Set<string>(),
    incomplete = new Set<string>(),
    unreachable = new Set<string>();
  const cells = new Map<string, number>(),
    paths = new Map<string, number>();
  const matches = new Map<string, Set<string>>();
  const racks: Row[] = geometry?.racks ?? [];
  const valuesByRack = new Map<string, Map<string, Row>>();
  for (const r of racks) {
    if (r.service_round_trip_m === null && geometry?.summary.workstation_count)
      unreachable.add(r.id);
    if (r.zone === null) unzoned.add(r.id);
    else if (
      levels[0]?.some(
        (k) => typeof project.location_attributes?.[r.zone]?.[k] !== "boolean",
      )
    )
      missingZones.add(r.id);
    valuesByRack.set(r.id, new Map());
  }
  const tree = hierarchyPreview(
    levels,
    demand.verified,
    stock,
    project,
    geometry,
    (r, path, attrs, shelf, slot, id) => {
      // Count default No values for capacity, but keep blanks editable
      // for Find space and Auto suggest.
      const configured =
        project.positive_child_flags &&
        !missingZones.has(r.id) &&
        childKeys.some((k) => attrs[k] !== undefined)
          ? id
          : keyFor(keys, attrs);
      if (configured.includes("?")) incomplete.add(r.id);
      const group = positions.get(id) ?? [];
      group.push({ rack: r.id, level: shelf, slot, attrs });
      positions.set(id, group);
      for (const prefix of prefixes) {
        const key = id.slice(0, prefix.length);
        const ids = matches.get(key) ?? new Set<string>();
        ids.add(r.id);
        matches.set(key, ids);
      }
      valuesByRack.get(r.id)!.set(configured, attrs);
      cells.set(r.id, (cells.get(r.id) ?? 0) + 1);
      const level = path.slice(0, path.lastIndexOf("/"));
      paths.set(level, (paths.get(level) ?? 0) + 1);
      paths.set(path, 1);
    },
  );
  const aisleValues = new Map<string, Set<string>>();
  for (const r of racks) {
    const path = targetPath(r, "aisle");
    const values = aisleValues.get(path) ?? new Set<string>();
    // An unused rack does not add another attribute combination.
    for (const id of valuesByRack.get(r.id)!.keys())
      if (!id.includes("?")) values.add(id);
    aisleValues.set(path, values);
  }
  const mixedAisles = new Set(
    [...aisleValues]
      .filter(([, values]) => values.size > 1)
      .map(([path]) => path),
  );
  const userRows: CoverageRow[] = tree.map((b) => {
    const id = keyFor(prefixes[b.depth], b.values);
    const names = levels
      .slice(0, b.depth + 1)
      .map((g) => branchLabel(g, b.values, labels));
    return {
      id,
      values: b.values,
      name: names[b.depth],
      label: names.join(" / "),
      depth: b.depth,
      incomplete: !!b.incomplete,
      minRacks:
        b.missingStock || b.incomplete ? null : Math.ceil(b.slots / perRack),
      required: b.slots,
      short: Math.max(0, b.slots - b.capacity),
      capacity: b.capacity,
      skus: b.skus,
      ids: matches.get(id) ?? new Set<string>(),
      missing: b.missingStock,
    };
  });
  // Only user-defined branches are editable or passed to auto allocation.
  const branches = userRows.filter(
    (b) => b.depth === levels.length - 1 && !b.incomplete,
  );
  const coverage: CoverageRow[] = [];
  const constraints = new Map<string, { short: number; heavyLoads: number }>();
  const shortageRacks = new Set<string>();
  const parents = levels.length ? userRows : [undefined];
  for (const parent of parents) {
    if (parent) coverage.push(parent);
    if (parent && parent.depth !== levels.length - 1) continue;
    const id = parent?.id ?? "";
    const counts = physicalCapacity(
      demand.groups.get(id) ?? [],
      positions.get(id) ?? [],
      shelfCount,
      slots,
    );
    counts.forEach(({ heavyLoads, ...stats }, i) => {
      const name = physicalClasses[i];
      coverage.push({
        ...stats,
        id: id + (i === 0 ? ":standard" : ":special"),
        label: parent ? parent.label + " / " + name : name,
        name,
        physical: name,
        values: parent?.values ?? {},
        depth: levels.length,
        incomplete: !!parent?.incomplete,
        minRacks: stats.missing || parent?.incomplete ? null : stats.minRacks,
      });
      if (parent?.incomplete) return;
      if (stats.short) {
        if (parent) for (const rack of parent.ids) shortageRacks.add(rack);
        else
          for (const cell of positions.get(id) ?? [])
            shortageRacks.add(cell.rack);
      }
      // Sum constraints before rounding. Sibling branches can share a rack.
      for (const prefix of prefixes) {
        const key = id.slice(0, prefix.length);
        const totals = constraints.get(key) ?? { short: 0, heavyLoads: 0 };
        totals.short += stats.short;
        totals.heavyLoads += heavyLoads;
        constraints.set(key, totals);
      }
    });
  }
  for (const b of userRows) {
    const totals = constraints.get(b.id);
    if (!totals) continue;
    b.short = Math.max(b.short, totals.short);
    if (b.minRacks !== null)
      b.minRacks = Math.max(b.minRacks, Math.ceil(totals.heavyLoads / slots));
  }
  const shortages = coverage.filter(
    (b) => b.physical && !b.incomplete && b.short > 0,
  );
  // Each depth partitions the same verified demand. Only Level 1
  // must always use separate racks.
  const requiredSlots =
    stock.reduce((sum, row) => sum + Number(row.required_slots), 0) -
    demand.excludedSlots;
  const levelNames = levels.map((group) =>
    group.map((k) => labels.get(k) || k).join(" + "),
  );
  const rackLevels = [...levelNames, "Physical storage"].map((name, depth) => {
    const rows = coverage.filter((b) => b.depth === depth);
    const complete =
      stock.length &&
      (rows.length || demand.excluded) &&
      rows.every((b) => b.minRacks !== null) &&
      rows.reduce((sum, b) => sum + b.required, 0) === requiredSlots;
    return {
      name,
      racks: complete ? rows.reduce((sum, b) => sum + b.minRacks!, 0) : null,
    };
  });
  // Without a user hierarchy the two physical classes can share a rack.
  let minimumRacks = rackLevels[0].racks;
  if (!levels.length && minimumRacks !== null) {
    minimumRacks = Math.max(
      Math.ceil(requiredSlots / perRack),
      ...coverage.map((b) => b.minRacks ?? 0),
    );
  }
  const incompleteSkus = tree
    .filter((b) => b.depth === levels.length - 1)
    .reduce((n, b) => n + b.incomplete, 0);
  const unassigned = new Set<string>();
  const assigned = new Set<string>();
  const mixedRacks = new Set<string>();
  for (const [id, profiles] of valuesByRack) {
    const complete = [...profiles.keys()].filter((k) => !k.includes("?"));
    if (complete.length) assigned.add(id);
    if (complete.length > 1) mixedRacks.add(id);
    if (
      levels.length > 1 &&
      profiles.size &&
      !missingZones.has(id) &&
      [...profiles.keys()].every((k) => !/[01]/.test(k.slice(levels[0].length)))
    )
      unassigned.add(id);
  }
  return {
    itemsByBranch: demand.groups,
    positiveChildFlags: !!project.positive_child_flags,
    unassigned,
    assigned,
    mixedRacks,
    levels,
    labels,
    racks,
    cells,
    paths,
    tree,
    coverage,
    perRack,
    rackLevels,
    minimumRacks,
    requiredSlots,
    excluded: demand.excluded,
    excludedSlots: demand.excludedSlots,
    valuesByRack,
    mixedAisles,
    branches,
    shortages,
    shortageRacks,
    unzoned,
    missingZones,
    incomplete,
    incompleteSkus,
    unreachable,
  };
}
export type GridPlan = ReturnType<typeof gridPlan>;

// Count a SKU once per matching branch, even if many selected racks share
// that branch. A bulk edit must work for every earlier attribute combination.
export function levelChoices(
  plan: GridPlan,
  depth: number,
  editable: string[],
  profiles: Row[],
) {
  const fixed = plan.levels
    .slice(0, depth + 1)
    .flat()
    .filter((k) => !editable.includes(k));
  const prefixes = new Set(
    profiles.map((p) => {
      if (!plan.positiveChildFlags) return keyFor(fixed, p);
      const effective = { ...p };
      for (const k of fixed)
        if (!plan.levels[0].includes(k)) effective[k] ??= false;
      return keyFor(fixed, effective);
    }),
  );
  const pending = [...prefixes].some((prefix) => prefix.includes("?"));
  const choices = new Map<
    string,
    { values: Row; skus: number; matches: number }
  >();
  if (!pending && editable.length) {
    for (const b of plan.tree) {
      if (
        b.depth !== depth ||
        b.incomplete ||
        !prefixes.has(keyFor(fixed, b.values))
      )
        continue;
      const values = Object.fromEntries(editable.map((k) => [k, b.values[k]]));
      const id = JSON.stringify(values);
      const option = choices.get(id) ?? { values, skus: 0, matches: 0 };
      option.skus += b.skus;
      option.matches++;
      choices.set(id, option);
    }
    for (const [id, option] of choices)
      if (option.matches !== prefixes.size) choices.delete(id);
  }
  return { pending, choices };
}

// Use the same addresses and real storage positions as the capacity checks.
// A sparse ASRS rack may start at a later level or skip individual slots.
export function inspectRack(
  project: Row,
  plan: GridPlan,
  rack: Row,
  requestedLevel?: number,
  requestedSlot?: number,
) {
  if (!rack.zone || !rack.aisle) return null;
  const storage = project.storage_layout ?? {};
  const positions = new Map<number, number[]>();
  for (let l = 1; l <= (storage.levels_per_rack ?? 3); l++) {
    if (!plan.paths.has(targetPath(rack, "level", l))) continue;
    const slots: number[] = [];
    for (let s = 1; s <= (storage.slots_per_level ?? 4); s++) {
      if (plan.paths.has(targetPath(rack, "slot", l, s))) slots.push(s);
    }
    if (slots.length) positions.set(l, slots);
  }
  const levels = [...positions.keys()];
  const level =
    requestedLevel && positions.has(requestedLevel)
      ? requestedLevel
      : levels[0];
  const slots = positions.get(level) ?? [];
  const slot =
    requestedSlot && slots.includes(requestedSlot) ? requestedSlot : slots[0];
  const rows = (slots.length ? scopes : scopes.slice(0, 3)).map((scope) => {
    const path = targetPath(rack, scope, level, slot);
    return {
      scope,
      path,
      id: path.split("/").at(-1)!,
      local: project.location_attributes?.[path] ?? {},
    };
  });
  return { levels, level, slots, slot, rows, address: rows.at(-1)!.path };
}

export const palette = [
  "#6e9de0",
  "#44b9ae",
  "#db9555",
  "#a787de",
  "#d87d9a",
  "#89b859",
  "#5bbbe0",
  "#efbd56",
];
export type GridOverlay = {
  fills: Map<string, string>;
  captions: Map<string, string>;
  legend: Map<string, string>;
  mixed: Set<string>;
};
export function gridOverlay(plan: GridPlan, mode: string): GridOverlay {
  const fills = new Map<string, string>(),
    captions = new Map<string, string>(),
    legend = new Map<string, string>(),
    mixed = new Set<string>();
  const groups = mode.startsWith("level-")
    ? [plan.levels[Number(mode.slice(6))]].filter(Boolean)
    : plan.levels;
  const colors = new Map<string, string>();
  for (const b of plan.branches) {
    const name = groups
      .map((g) => branchLabel(g, b.values, plan.labels))
      .join(" / ");
    if (!colors.has(name))
      colors.set(name, palette[colors.size % palette.length]);
  }
  for (const r of plan.racks) {
    const names = new Set<string>();
    for (const [id, raw] of plan.valuesByRack.get(r.id)!) {
      const attrs =
        plan.positiveChildFlags && !id.includes("?")
          ? Object.fromEntries(
              plan.levels.flat().map((k) => [k, raw[k] ?? false]),
            )
          : raw;
      const missing = groups.some((g) => g.some((k) => attrs[k] === undefined));
      names.add(
        missing
          ? "Unassigned"
          : groups.map((g) => branchLabel(g, attrs, plan.labels)).join(" / "),
      );
    }
    let name = names.size > 1 ? "Mixed" : [...names][0] || "Unassigned";
    if (mode === "issues" || mode === "unassigned") {
      name =
        mode === "issues" && plan.unreachable.has(r.id)
          ? "Unreachable"
          : plan.incomplete.has(r.id) || plan.missingZones.has(r.id)
            ? "Unassigned"
            : mode === "issues" && plan.shortageRacks.has(r.id)
              ? "Branch short"
              : "Covered";
    }
    if (plan.unzoned.has(r.id)) name = "No zone";
    const fixed: Record<string, string> = {
      "No zone": "#ffffff",
      Unassigned: "#e4e9ef",
      Mixed: "#a9b8cd",
      Unreachable: "#d76b66",
      "Branch short": "#edb65c",
      Covered: "#63baa4",
    };
    if (!colors.has(name))
      colors.set(name, palette[colors.size % palette.length]);
    const color = fixed[name] ?? colors.get(name)!;
    if (name === "Mixed") mixed.add(r.id);
    captions.set(
      r.id,
      name +
        (plan.mixedAisles.has(targetPath(r, "aisle")) ? " · Mixed aisle" : ""),
    );
    fills.set(r.id, color);
    legend.set(name, color);
  }
  return { fills, captions, legend, mixed };
}
