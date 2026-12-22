import type { Row } from "./model.js";
import { hierarchyErrors } from "./attributeHierarchy.js";

export type AisleRack = {
  id: string;
  zone: string;
  aisle: string;
  bay: string;
  column: number;
  row: number;
};
export type AisleMap = Record<string, string>;
type Axis = "Horizontal" | "Vertical";
export type AisleMode = Axis | "Auto" | "Mixed";
const point = (x: number, y: number) => x + "," + y;
const address = (r: AisleRack, id: string) => r.zone + "/" + id;
const order = (a: AisleRack, b: AisleRack) =>
  a.row - b.row || a.column - b.column;

export function aisleRacks(geometry: Row): AisleRack[] {
  const nodes = new Map<string, Row>(geometry.nodes.map((n: Row) => [n.id, n]));
  return geometry.racks
    .filter((r: Row) => r.zone)
    .map((r: Row) => {
      const { column, row } = nodes.get(r.id)!;
      return { ...r, column, row };
    })
    .sort(order);
}

export function aisleGroups(racks: AisleRack[], map: AisleMap) {
  const groups = new Map<string, AisleRack[]>();
  for (const r of racks) {
    const key = address(r, map[r.id]);
    const line = groups.get(key) ?? [];
    line.push(r);
    groups.set(key, line);
  }
  return groups;
}

// Aisles describe rack membership. Only the lane graph determines travel.
export function lineDirection(line: AisleRack[]): Axis | "Single" | "Invalid" {
  if (line.length === 1) return "Single";
  if (line.every((r) => r.row === line[0].row)) return "Horizontal";
  if (line.every((r) => r.column === line[0].column)) return "Vertical";
  return "Invalid";
}

const lineKey = (r: AisleRack, axis: Axis) =>
  r.zone + "/" + axis + "/" + (axis === "Horizontal" ? r.row : r.column);

function aligned(racks: AisleRack[], axis: Axis) {
  const groups = new Map<string, AisleRack[]>();
  for (const r of racks) {
    const key = lineKey(r, axis);
    const group = groups.get(key) ?? [];
    group.push(r);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function idAllocator(used: Set<string>) {
  const last = new Map<string, number>();
  return (zone: string) => {
    let i = last.get(zone) ?? 0;
    let id: string;
    do {
      id = "A" + String(++i).padStart(2, "0");
    } while (used.has(zone + "/" + id));
    last.set(zone, i);
    used.add(zone + "/" + id);
    return id;
  };
}

// Continuous runs provide local evidence of direction. Gaps do not split the final aisle.
function runs(racks: AisleRack[], axis: Axis) {
  const horizontal = axis === "Horizontal";
  const sorted = [...racks].sort(
    horizontal ? order : (a, b) => a.column - b.column || a.row - b.row,
  );
  const lines: AisleRack[][] = [];
  let previous: AisleRack | undefined;
  for (const r of sorted) {
    if (
      !previous ||
      previous.zone !== r.zone ||
      previous.column + Number(horizontal) !== r.column ||
      previous.row + Number(!horizontal) !== r.row
    )
      lines.push([]);
    lines.at(-1)!.push(r);
    previous = r;
  }
  return lines;
}

function mixedLines(
  geometry: Row,
  racks: AisleRack[],
  review: Set<string>,
  auto: boolean,
) {
  const nodes: Row[] = geometry.nodes;
  const byPoint = new Map(nodes.map((n, i) => [point(n.column, n.row), i]));
  const edges = new Set<string>();
  // A one-way lane still provides physical access. Route feasibility is
  // checked separately by the engine before allocation.
  for (const [a, b] of geometry.lanes) {
    edges.add(a + ":" + b);
    edges.add(b + ":" + a);
  }
  function evidence(axis: Axis) {
    const horizontal = axis === "Horizontal";
    const scores = new Map<string, number>();
    for (const line of runs(racks, axis)) {
      // Count consecutive rack faces served by the same parallel lane.
      let parallel = 0;
      for (const offset of [-1, 1]) {
        let prior: number | undefined;
        for (const r of line) {
          const at = byPoint.get(point(r.column, r.row))!;
          const side = byPoint.get(
            point(
              r.column + (horizontal ? 0 : offset),
              r.row + (horizontal ? offset : 0),
            ),
          );
          if (
            side === undefined ||
            nodes[side].role === "rack" ||
            !edges.has(at + ":" + side)
          ) {
            prior = undefined;
            continue;
          }
          if (prior !== undefined && edges.has(prior + ":" + side)) parallel++;
          prior = side;
        }
      }
      for (const r of line) scores.set(r.id, line.length - 1 + parallel);
    }
    return scores;
  }
  const h = evidence("Horizontal"),
    v = evidence("Vertical");
  const preferred = new Map<string, Axis>();
  let balance = 0;
  for (const r of racks) {
    const diff = h.get(r.id)! - v.get(r.id)!;
    if (diff) {
      preferred.set(r.id, diff > 0 ? "Horizontal" : "Vertical");
      balance += Math.sign(diff);
    } else review.add(r.id);
  }
  // At intersections prefer the dominant direction. For isolated racks
  // check which axis has other aligned racks across the empty space.
  const fallback: Axis = balance > 0 ? "Horizontal" : "Vertical";
  const other: Axis = fallback === "Vertical" ? "Horizontal" : "Vertical";
  const axes = [fallback, other] as const;
  for (const axis of axes) {
    for (const group of aligned(racks, axis)) {
      if (group.length < 2) continue;
      for (const r of group)
        if (!preferred.has(r.id)) preferred.set(r.id, axis);
    }
  }
  const candidates = axes.flatMap((axis) =>
    aligned(
      racks.filter((r) => (preferred.get(r.id) ?? fallback) === axis),
      axis,
    ),
  );
  const lines = candidates.filter((line) => line.length > 1);
  const ends = candidates.filter((line) => line.length === 1).flat();
  // Reconnect remaining corner racks to an aligned line, if one exists.
  const existing = new Map(
    lines.map((line) => [
      lineKey(line[0], line[0].row === line[1].row ? "Horizontal" : "Vertical"),
      line,
    ]),
  );
  const free: AisleRack[] = [];
  for (const r of ends) {
    review.add(r.id);
    const neighbor =
      existing.get(lineKey(r, fallback)) ?? existing.get(lineKey(r, other));
    if (neighbor) neighbor.push(r);
    else free.push(r);
  }
  const joined = new Set<string>();
  for (const axis of axes) {
    for (const line of aligned(
      free.filter((r) => !joined.has(r.id)),
      axis,
    )) {
      if (line.length === 1 && axis === fallback) continue;
      lines.push(line);
      for (const r of line) joined.add(r.id);
    }
  }
  // A single perpendicular strip on an otherwise uniform floor can be
  // end storage. Leave those racks separate unless mixed lines are requested.
  const dominantCount = lines
    .filter((line) => lineDirection(line) === fallback)
    .reduce((n, line) => n + line.length, 0);
  const isolatedStrip =
    lines.filter((line) => lineDirection(line) === other).length === 1 &&
    dominantCount >= 0.9 * racks.length;
  return auto && isolatedStrip ? aligned(racks, fallback) : lines;
}

export function detectAisles(geometry: Row, mode: AisleMode = "Auto") {
  const racks = aisleRacks(geometry);
  const review = new Set<string>();
  const lines =
    mode === "Auto" || mode === "Mixed"
      ? mixedLines(geometry, racks, review, mode === "Auto")
      : aligned(racks, mode);
  for (const line of lines) line.sort(order);
  lines.sort((a, b) => order(a[0], b[0]));
  const map: AisleMap = {};
  const used = new Set<string>();
  const nextId = idAllocator(used);
  const original = aisleGroups(
    racks,
    Object.fromEntries(racks.map((r) => [r.id, r.aisle])),
  );
  for (const line of lines) {
    const first = line[0],
      key = address(first, first.aisle);
    if (line.length === 1) review.add(first.id);
    if (
      original.get(key)?.length === line.length &&
      line.every((r) => r.aisle === first.aisle)
    ) {
      used.add(key);
      for (const r of line) map[r.id] = first.aisle;
    }
  }
  for (const line of lines) {
    if (map[line[0].id]) continue;
    const id = nextId(line[0].zone);
    for (const r of line) map[r.id] = id;
  }
  return { map, review };
}

function selectionIssue(picked: AisleRack[], selected: Set<string>) {
  if (!picked.length || picked.length !== selected.size)
    return "Select racks with assigned zones.";
  if (picked.some((r) => r.zone !== picked[0].zone))
    return "Choose racks within one zone.";
  return "";
}

// Keep the full zone/aisle path in the picker because IDs repeat across zones.
export function aisleDestinations(
  racks: AisleRack[],
  map: AisleMap,
  selected: Set<string>,
) {
  const picked = racks.filter((r) => selected.has(r.id));
  const issue = selectionIssue(picked, selected);
  const existing: { path: string; size: number }[] = [];
  const other: typeof existing = [];
  if (issue) return { issue, existing, other, create: "" };
  const first = picked[0];
  const sameRow = picked.every((r) => r.row === first.row);
  const sameColumn = picked.every((r) => r.column === first.column);
  const groups = aisleGroups(racks, map);
  const source = picked.every((r) => map[r.id] === map[first.id])
    ? address(first, map[first.id])
    : "";
  for (const [path, line] of groups) {
    if (line[0].zone !== first.zone || path === source) continue;
    if (
      (sameRow && line.every((r) => r.row === first.row)) ||
      (sameColumn && line.every((r) => r.column === first.column))
    )
      existing.push({ path, size: line.length });
    else other.push({ path, size: line.length });
  }
  for (const list of [existing, other])
    list.sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true }));
  // Reserve all current IDs, even when an entire source aisle is selected.
  const create =
    sameRow || sameColumn
      ? address(first, idAllocator(new Set(groups.keys()))(first.zone))
      : "";
  return { issue, existing, other, create };
}

export function assignToAisle(
  racks: AisleRack[],
  map: AisleMap,
  selected: Set<string>,
  destination: string,
  allowCustom = false,
) {
  const { issue, existing, other, create } = aisleDestinations(
    racks,
    map,
    selected,
  );
  if (issue) throw new Error(issue);
  if (destination === "new") {
    if (!create)
      throw new Error(
        "Choose racks along one row or one column for a new aisle.",
      );
  } else if (other.some((option) => option.path === destination)) {
    if (!allowCustom)
      throw new Error("Confirm the move to a non-aligned aisle first.");
  } else if (!existing.some((option) => option.path === destination)) {
    throw new Error("Choose another aisle in the same zone.");
  }
  const path = destination === "new" ? create : destination;
  const result = { ...map };
  for (const id of selected) result[id] = path.split("/")[1];
  return result;
}

export function adjustAisles(
  racks: AisleRack[],
  map: AisleMap,
  selected: Set<string>,
  split = false,
) {
  const picked = racks.filter((r) => selected.has(r.id));
  if (!split) {
    const issue = selectionIssue(picked, selected);
    if (issue) throw new Error(issue);
    if (lineDirection(picked) === "Invalid")
      throw new Error("Choose racks along one row or one column.");
  } else if (!picked.length) throw new Error("Select racks on the map first.");
  const rest = racks.filter((r) => !selected.has(r.id));
  const result = { ...map };
  const used = new Set(aisleGroups(rest, result).keys());
  const nextId = idAllocator(used);
  for (const line of split ? picked.map((r) => [r]) : [picked]) {
    const first = line[0];
    const keep = line.find((r) => !used.has(address(r, map[r.id])));
    const id = keep ? map[keep.id] : nextId(first.zone);
    used.add(address(first, id));
    for (const r of line) result[r.id] = id;
  }
  return result;
}

// Rebuild from the original paths in one pass so swapping IDs cannot
// overwrite another aisle. Mixed inherited rules follow their own racks.
export function applyAisles(
  project: Row,
  racks: AisleRack[],
  map: AisleMap,
  custom: ReadonlySet<string> = new Set(),
): Row {
  const original: Record<string, Row> = project.location_attributes ?? {};
  const locations: Record<string, Row> = Object.create(null);
  const moved = new Map<string, string>();
  const assignments: AisleMap = {};
  const targets = new Set<string>();
  for (const [path, line] of aisleGroups(racks, map)) {
    if (lineDirection(line) === "Invalid" && !custom.has(path))
      throw new Error(path + " must follow one row or one column.");
    const rules = line.map((r) => original[address(r, r.aisle)] ?? {});
    const first = rules[0];
    const uniform = rules.every(
      (attrs) =>
        Object.keys(attrs).length === Object.keys(first).length &&
        Object.keys(first).every((k) => attrs[k] === first[k]),
    );
    if (uniform && Object.keys(first).length) locations[path] = first;
    for (const [i, r] of line.entries()) {
      if (!/^A\d{1,15}$/.test(map[r.id]))
        throw new Error("Invalid aisle for " + r.id);
      assignments[r.id] = map[r.id];
      const target = path + "/" + r.bay;
      if (targets.has(target))
        throw new Error(
          "Duplicate rack address " +
            target +
            ". Keep these racks in separate aisles.",
        );
      targets.add(target);
      moved.set(address(r, r.aisle) + "/" + r.bay, target);
      if (!uniform && Object.keys(rules[i]).length)
        locations[target] = rules[i];
    }
  }
  for (const [path, attrs] of Object.entries(original)) {
    const parts = path.split("/");
    if (parts.length === 1) locations[path] = attrs;
    if (parts.length < 3) continue;
    const prev = parts.slice(0, 3).join("/");
    const target = moved.get(prev);
    if (!target)
      throw new Error(
        "Check the unknown rack address " + prev + " before regrouping.",
      );
    const key = target + path.slice(prev.length);
    locations[key] = { ...locations[key], ...attrs };
  }
  const next = {
    ...project,
    aisle_mode: "rack_lines",
    aisle_assignments: assignments,
    location_attributes: locations,
  };
  const error = hierarchyErrors(next)[0];
  if (error) throw new Error(error);
  return next;
}
