import {
  allocationFootprint,
  physicalClasses,
  type Item,
  type Position,
} from "./physicalCapacity.js";
import { hierarchyErrors, locationProfile } from "./attributeHierarchy.js";
import {
  keyFor,
  rackPath,
  targetPath,
  type GridPlan,
  type CoverageRow,
} from "./gridPlanning.js";
import { physicalKeys, type Row } from "./model.js";

export function allocationBlocker(
  project: Row,
  plan: GridPlan,
  stockValid: boolean,
) {
  if (!plan.levels.length)
    return "Apply an attribute hierarchy in Stock requirements.";
  if (plan.levels.length === 1)
    return "Add a child level to suggest allocations.";
  if (!plan.racks.length) return "Add racks to the grid first.";
  if (plan.unzoned.size) return "Assign all racks to a zone in Design first.";
  if (plan.missingZones.size) {
    const zones = new Set(
      plan.racks.filter((r) => plan.missingZones.has(r.id)).map((r) => r.zone),
    );
    return `Set all Level 1 values for ${zones.size} ${zones.size === 1 ? "zone" : "zones"} first. Missing zones include ${[...zones].sort().slice(0, 3).join(", ")}.`;
  }
  if (!stockValid) return "Update stock requirements first.";
  if (!plan.branches.some((b) => b.required > 0))
    return "No complete SKU branches have slot demand.";
  return hierarchyErrors(project)[0] ?? "";
}

export type AllocationMode = "minimum" | "dedicated";
type Cell = Position & { path: string; branch?: CoverageRow };
type Rack = {
  path: string;
  aisle: string;
  trip: number | null;
  reservation?: string;
  cells: Map<number, Cell>;
  fixed: boolean;
  saved: number;
  free: number;
  weight: number;
  counts: Map<Item, number>;
  owner?: string;
};
type Job = {
  branch: CoverageRow;
  item: Item;
  special: boolean;
  separate: boolean;
};

// Geometry measures a complete trip in metres on the directed lane network.
// Address order is provisional until the occupied aisles are known.
function serviceOrder(plan: GridPlan) {
  return plan.racks
    .filter((r) => !plan.unreachable.has(r.id))
    .sort(
      (a, b) =>
        (a.service_round_trip_m ?? Infinity) -
          (b.service_round_trip_m ?? Infinity) ||
        rackPath(a).localeCompare(rackPath(b), "en", { numeric: true }),
    );
}

function matches(cell: Cell, branch: CoverageRow) {
  return Object.keys(branch.values).every(
    (k) => cell.attrs[k] === undefined || cell.attrs[k] === branch.values[k],
  );
}

function branchIds(rack: Rack) {
  return [
    ...new Set(
      [...rack.cells.values()].flatMap((c) => (c.branch ? [c.branch.id] : [])),
    ),
  ].sort();
}

// Compare complete aisle layouts: packed orders can change branches when
// they are grouped. Preserve the number of racks at every travel distance.
function tiedTargets(
  racks: Rack[],
  layouts: Map<Rack, Rack>,
  anchors: Map<string, Set<string>>,
) {
  const spares = new Map<number, Rack[]>();
  for (const rack of racks) {
    if (rack.owner || rack.trip === null || rack.fixed) continue;
    const tied = spares.get(rack.trip) ?? [];
    tied.push(rack);
    spares.set(rack.trip, tied);
  }
  const targets = new Map<Rack, Rack>();
  if (!spares.size) return targets;
  // Count matches on other racks, including saved rules. A rack cannot
  // serve as its own reason to stay in an otherwise unused aisle.
  const counts = new Map<string, Map<string, number>>();
  function count(aisle: string, ids: Iterable<string>, delta: number) {
    const values = counts.get(aisle) ?? new Map<string, number>();
    for (const id of ids) {
      const n = (values.get(id) ?? 0) + delta;
      if (n) values.set(id, n);
      else values.delete(id);
    }
    counts.set(aisle, values);
  }
  for (const [aisle, ids] of anchors) count(aisle, ids, 1);
  for (const [rack, source] of layouts) count(rack.aisle, branchIds(source), 1);
  for (const [rack, source] of layouts) {
    if (rack.fixed || rack.trip === null) continue;
    const tied = spares.get(rack.trip);
    if (!tied?.length) continue;
    const ids = branchIds(source);
    count(rack.aisle, ids, -1);
    const matches = (r: Rack) =>
      ids.every((id) => counts.get(r.aisle)?.has(id));
    let index = -1;
    if (!matches(rack)) {
      index = tied.findIndex(matches);
      // An isolated rack may also fit after regrouping movable batches.
      // Never force an extra combination into a saved aisle.
      if (index < 0 && !counts.get(rack.aisle)?.size)
        index = tied.findIndex(
          (r) => !!counts.get(r.aisle)?.size && !anchors.has(r.aisle),
        );
    }
    const target = index < 0 ? rack : tied.splice(index, 1)[0];
    if (target !== rack) targets.set(rack, target);
    count(target.aisle, ids, 1);
  }
  return targets;
}

function groupByAisle(pool: Rack[], plan: GridPlan) {
  const groups = new Map<string, Rack[]>();
  const saved = new Map<string, Set<string>>();
  const keys = plan.levels.flat();
  const useSpecial = pool.some((r) =>
    [...r.counts.keys()].some((i) => i.large || i.heavy),
  );
  const limits = [
    ...physicalKeys,
    "__allocation_class",
    ...(useSpecial ? ["oversize_capable"] : []),
  ];
  function signature(rack: Rack) {
    // Include each real slot index, including gaps in sparse ASRS buffers.
    return JSON.stringify(
      [...rack.cells]
        .sort(([a], [b]) => a - b)
        .map(([index, c]) => [
          index,
          keyFor(keys, c.attrs),
          ...limits.map((k) => c.attrs[k]),
        ]),
    );
  }
  const layouts = new Map<Rack, Rack>();
  const trips = new Set<number>();
  for (const rack of pool) {
    if (rack.saved) {
      const ids = saved.get(rack.aisle) ?? new Set<string>();
      saved.set(rack.aisle, ids);
      for (const cell of rack.cells.values()) {
        const id = keyFor(keys, cell.attrs);
        if (!id.includes("?")) ids.add(id);
        if (cell.branch) ids.add(cell.branch.id);
      }
      if (rack.owner) layouts.set(rack, rack);
      continue;
    }
    if (!rack.owner) continue;
    if (!rack.fixed && rack.trip !== null) trips.add(rack.trip);
    const key = signature(rack);
    const group = groups.get(key) ?? [];
    group.push(rack);
    groups.set(key, group);
  }
  // Spares can only participate in a tie with an open, interchangeable rack.
  // Add them last so they never change the order of the existing groups.
  for (const rack of pool)
    if (
      !rack.owner &&
      !rack.fixed &&
      rack.trip !== null &&
      trips.has(rack.trip)
    )
      groups.get(signature(rack))?.push(rack);
  const prefixes = plan.levels.map(
    (_, i) => plan.levels.slice(0, i + 1).flat().length,
  );
  let anchors = saved;
  for (const racks of groups.values()) {
    const initial = arrange(racks, anchors, prefixes);
    const targets = tiedTargets(racks, initial.layouts, anchors);
    let best = initial;
    if (targets.size) {
      const next = arrange(racks, anchors, prefixes, targets);
      // Keep the address-order result if regrouping adds mixed aisles
      // or spreads a combination across more aisles.
      if (
        next.mixed <= initial.mixed &&
        next.combinations <= initial.combinations &&
        (next.combinations < initial.combinations ||
          next.mixed < initial.mixed ||
          next.anchors.size < initial.anchors.size)
      )
        best = next;
    }
    anchors = best.anchors;
    for (const [target, source] of best.layouts) layouts.set(target, source);
  }
  return layouts;
}

function arrange(
  racks: Rack[],
  existing: Map<string, Set<string>>,
  prefixes: number[],
  replacements = new Map<Rack, Rack>(),
) {
  const layouts = new Map<Rack, Rack>();
  const anchors = new Map(existing);
  const aisles = new Map<string, Rack[]>();
  const batches = new Map<string, { ids: string[]; sources: Rack[] }>();
  for (const rack of racks) {
    if (!rack.owner) continue;
    const target = replacements.get(rack) ?? rack;
    const list = aisles.get(target.aisle) ?? [];
    list.push(target);
    aisles.set(target.aisle, list);
    const ids = branchIds(rack);
    const key = ids.join("/") + ":" + (rack.reservation ?? "");
    const batch = batches.get(key) ?? { ids, sources: [] };
    batch.sources.push(rack);
    batches.set(key, batch);
  }
  // Extend saved assignments first, then walk adjacent aisle addresses.
  const runs = [...aisles].sort(
    ([a], [b]) =>
      Number(anchors.has(b)) - Number(anchors.has(a)) ||
      a.localeCompare(b, "en", { numeric: true }),
  );
  for (const [aisle, targets] of runs) {
    let next = 0;
    while (next < targets.length) {
      const space = targets.length - next;
      const nearby = anchors.get(aisle);
      let best = "",
        bestScore = -1;
      for (const [key, { ids, sources }] of batches) {
        // Match the deepest shared level, then prefer a single branch
        // and the closest batch that can cover the remaining aisle.
        let shared = 0;
        if (nearby)
          for (const id of ids)
            for (const neighbor of nearby) {
              let depth = 0;
              for (const n of prefixes) {
                if (id.slice(0, n) !== neighbor.slice(0, n)) break;
                depth++;
              }
              shared = Math.max(shared, depth);
            }
        const fit = sources.length >= space;
        const score =
          shared * 4 +
          Number(ids.length === 1) * 2 +
          Number(fit) +
          (fit ? space / sources.length : sources.length / space);
        if (score > bestScore) {
          bestScore = score;
          best = key;
        }
      }
      const batch = batches.get(best)!;
      anchors.set(aisle, new Set([...(nearby ?? []), ...batch.ids]));
      while (batch.sources.length && next < targets.length)
        layouts.set(targets[next++], batch.sources.pop()!);
      if (!batch.sources.length) batches.delete(best);
    }
  }
  const sets = [...anchors.values()];
  return {
    layouts,
    anchors,
    mixed: sets.filter((set) => set.size > 1).length,
    combinations: sets.reduce((sum, set) => sum + set.size, 0),
  };
}

// Write uniform rules once, at the rack or shelf. Never install a parent
// above a saved child rule, which would make that child read-only.
function writeRack(
  rack: Rack,
  source: Rack,
  local: Record<string, Row>,
  lower: string[],
  positiveOnly: boolean,
) {
  if (source.reservation)
    local[rack.path] = {
      ...local[rack.path],
      __allocation_class: source.reservation,
    };
  const cells = [...rack.cells].map(([slot, c]) => ({
    ...c,
    branch: source.cells.get(slot)!.branch,
  }));
  const last = [...cells].reverse().find((c) => c.branch)?.branch;
  if (!last) return;
  for (const c of cells) if (!c.branch && matches(c, last)) c.branch = last;
  function write(path: string, group: Cell[], depth: number) {
    const branch = group[0].branch;
    const uniform = branch && group.every((c) => c.branch === branch);
    const savedBelow =
      rack.fixed &&
      depth < 5 &&
      group.some((c) => {
        const shelf = c.path.slice(0, c.path.lastIndexOf("/"));
        return lower.some(
          (k) =>
            local[c.path]?.[k] !== undefined ||
            (depth === 3 && local[shelf]?.[k] !== undefined),
        );
      });
    if (uniform && !savedBelow) {
      const patch: Row = {};
      for (const k of lower)
        if (
          group[0].attrs[k] === undefined &&
          (!positiveOnly || branch.values[k])
        )
          patch[k] = branch.values[k];
      if (Object.keys(patch).length) local[path] = { ...local[path], ...patch };
    } else if (depth < 5) {
      const children = new Map<string, Cell[]>();
      for (const c of group) {
        const child =
          depth === 3 ? c.path.slice(0, c.path.lastIndexOf("/")) : c.path;
        const list = children.get(child) ?? [];
        list.push(c);
        children.set(child, list);
      }
      for (const [child, list] of children) write(child, list, depth + 1);
    }
  }
  write(rack.path, cells, 3);
}

// Keep the draft separate until confirmation. Replanning only replaces
// descendant assignments, never zone rules or local equipment capabilities.
export function suggestAllocation(
  project: Row,
  plan: GridPlan,
  replace = false,
  mode: AllocationMode = "minimum",
  sameLimit = plan.perRack,
): Row {
  const reason = allocationBlocker(project, plan, true);
  if (reason) throw new Error(reason);
  if (mode === "dedicated" && !replace && plan.mixedRacks.size)
    throw new Error(
      "Existing racks mix branches. Enable Replan existing child rules to dedicate each rack.",
    );
  const lower = plan.levels.slice(1).flat(),
    rootKeys = plan.levels[0];
  const local: Record<string, Row> = { ...project.location_attributes };
  const draft = { ...project, location_attributes: local };
  if (replace) {
    for (const [path, rules] of Object.entries(local)) {
      if (!path.includes("/")) continue;
      const keep = { ...rules };
      for (const key of lower) delete keep[key];
      delete keep.__allocation_class;
      if (Object.keys(keep).length) local[path] = keep;
      else delete local[path];
    }
  }
  const storage = project.storage_layout ?? {};
  const levels = storage.levels_per_rack ?? 3,
    slots = storage.slots_per_level ?? 4;
  const machine = Object.keys(storage.machine_carrying_capacity ?? {}).length
    ? storage.machine_carrying_capacity
    : project.machine_carrying_capacity;
  const rackLimit =
    (storage.system_type ?? "AMR") === "AMR"
      ? (machine?.max_item_weight ?? Infinity)
      : Infinity;
  const byPath = new Map<string, Rack>();
  const pools = new Map<string, Rack[]>();
  for (const r of serviceOrder(plan)) {
    const root = keyFor(rootKeys, local[r.zone]);
    const pool = pools.get(root) ?? [];
    const rack: Rack = {
      path: rackPath(r),
      aisle: targetPath(r, "aisle"),
      trip: r.service_round_trip_m ?? null,
      cells: new Map(),
      fixed: false,
      saved: 0,
      free: 0,
      weight: 0,
      counts: new Map(),
    };
    byPath.set(rack.path, rack);
    pool.push(rack);
    pools.set(root, pool);
  }
  // Work from the actual buffers, including holes in sparse ASRS racks.
  for (const path of plan.paths.keys()) {
    const parts = path.split("/");
    if (parts.length !== 5) continue;
    const rack = byPath.get(parts.slice(0, 3).join("/"));
    if (!rack) continue;
    const level = Number(parts[3].slice(1)),
      slot = Number(parts[4].slice(1));
    const attrs = locationProfile(draft, path);
    if (lower.every((k) => typeof attrs[k] === "boolean")) rack.saved++;
    rack.fixed ||= lower.some((k) => attrs[k] !== undefined);
    rack.cells.set(level * slots + slot, {
      path,
      level,
      slot,
      rack: rack.path,
      attrs,
    });
    rack.free++;
  }
  const jobs: Job[] = [];
  for (const branch of plan.branches) {
    const items = (plan.itemsByBranch.get(branch.id) ?? []).filter(
      (i) => i.required > 0,
    );
    const separate =
      mode === "dedicated" &&
      items.some((i) => i.large || i.heavy) &&
      items.some((i) => !i.large && !i.heavy);
    for (const item of items)
      jobs.push({ branch, item, special: item.large || item.heavy, separate });
  }
  // Reserve constrained loads first. Within a class keep child combinations
  // together so only boundary racks need slot-level rules.
  jobs.sort(
    (a, b) =>
      Number(b.special) - Number(a.special) ||
      Number(b.item.heavy) - Number(a.item.heavy) ||
      a.branch.id.localeCompare(b.branch.id) ||
      b.item.span - a.item.span ||
      b.item.required - a.item.required,
  );
  for (const pool of pools.values()) {
    pool.sort(
      (a, b) =>
        Number(!!b.saved) - Number(!!a.saved) ||
        Number(b.fixed) - Number(a.fixed),
    );
  }
  for (const { branch, item, special, separate } of jobs) {
    const pool = pools.get(keyFor(rootKeys, branch.values));
    if (!pool) continue;
    const owner = branch.id + (special ? ":special" : ":standard");
    const loads = Math.ceil(item.required / item.span);
    let placed = 0;
    // Use compatible space already committed to this Level 1 group
    // before opening another rack, including a distant special rack.
    const candidates = pool.filter((r) => r.free && (r.saved || r.owner));
    for (const r of pool)
      if (r.free && !r.saved && !r.owner) candidates.push(r);
    for (const rack of candidates) {
      if (placed === loads) break;
      if (mode === "dedicated") {
        if (rack.owner && rack.owner !== owner) continue;
        if (
          rack.fixed &&
          [...rack.cells.values()].some((c) => !matches(c, branch))
        )
          continue;
      }
      for (const c of rack.cells.values()) {
        if (placed === loads) break;
        if (c.branch || !matches(c, branch)) continue;
        const units =
          Math.floor(item.quantity / loads) +
          Number(placed < item.quantity % loads);
        const weight = units * item.weight;
        if (rack.weight + weight > rackLimit + 1e-9) break;
        const footprint = allocationFootprint(
          item,
          c,
          rack.cells,
          levels,
          slots,
        );
        const count = rack.counts.get(item) ?? 0;
        if (
          !footprint.length ||
          count + footprint.length > sameLimit ||
          footprint.some((p) => p.branch || !matches(p, branch))
        )
          continue;
        for (const p of footprint) p.branch = branch;
        rack.counts.set(item, count + footprint.length);
        rack.weight += weight;
        rack.free -= footprint.length;
        rack.owner = owner;
        if (separate) rack.reservation = physicalClasses[special ? 1 : 0];
        placed++;
      }
    }
  }
  for (const pool of pools.values()) {
    for (const [target, source] of groupByAisle(pool, plan))
      writeRack(target, source, local, lower, !!project.positive_child_flags);
  }
  const conflict = hierarchyErrors(draft)[0];
  if (conflict) throw new Error(conflict);
  return draft;
}
