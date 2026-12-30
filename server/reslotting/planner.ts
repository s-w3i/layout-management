import { lookback, type Frequency } from "../../shared/reslotting.js";
import { seenCsv, type Seen } from "./imports.js";
import { randomUUID } from "node:crypto";
import {
  asrsSettings,
  axisDuration,
  type SimulationOrder,
} from "../../shared/asrs.js";
import { quantityScale } from "../../shared/inventory.js";
import type {
  Activity,
  Inventory,
  Policy,
  Proposal,
  Swap,
  Visit,
} from "../../shared/reslotting.js";
import {
  applySwaps,
  asrsModel,
  type Baseline,
  parseOrders,
  validate,
} from "./data.js";

// Future forecast providers supply the same activity per load. Only closed history is used here.
export type Workload = {
  from: string;
  cutoff: string;
  observed: boolean;
  visits: Activity;
};
export function allocate(b: Baseline, lines: SimulationOrder[]): Activity {
  const slots = new Map<string, string[]>(),
    visits: Activity = {};
  const cursor = new Map<string, number>(),
    left = new Map<string, number>();
  for (const load of b.assigned) {
    const id = load.inventory_load_id;
    if (!slots.has(load.sku)) slots.set(load.sku, []);
    slots.get(load.sku)!.push(id);
    left.set(id, load.quantity_ea);
    visits[id] = { picks: 0, units: 0, refills: 0 };
  }
  for (const line of lines) {
    const ids = slots.get(line.sku);
    if (!ids) continue;
    let amount = line.quantity_micro / quantityScale;
    let index = cursor.get(line.sku) ?? 0;
    while (amount > 0) {
      const id = ids[index],
        available = left.get(id)!;
      const picked = Math.min(available, amount);
      visits[id].picks++;
      visits[id].units += picked;
      left.set(id, available - picked);
      amount -= picked;
      if (available === picked) {
        visits[id].refills++;
        left.set(id, b.byId.get(id)!.quantity_ea);
        index = (index + 1) % ids.length;
      }
    }
    cursor.set(line.sku, index);
  }
  return visits;
}
export function history(
  root: string,
  b: Baseline,
  start: string,
  frequency: Frequency,
  seen: Seen,
): Workload {
  const from = lookback(start, frequency);
  return {
    from,
    cutoff: start,
    observed: false,
    visits: allocate(
      b,
      parseOrders(Buffer.concat([...seenCsv(root, seen, from, start)])),
    ),
  };
}

type Cost = { pick: number; refill: number; crane: string };
function costs(b: Baseline, stock: Inventory): Map<string, Cost> {
  const costs = new Map<string, Cost>();
  if (b.system === "asrs") {
    const model = asrsModel(b, stock),
      settings = asrsSettings();
    for (const l of model.loads) {
      const home = model.cranes.find((c) => c.id === l.crane)!.home;
      const [rail, fork, lift] = l.position.map((v, i) =>
        axisDuration(v - home[i], settings.axes[i]),
      );
      // Extraction, delivery and replacement. Service time is constant for both alternatives.
      const work =
        3 * Math.max(rail, lift) +
        4 * fork +
        settings.extraction_seconds +
        settings.replacement_seconds;
      costs.set(l.id, { pick: work, refill: work, crane: l.crane });
    }
  } else {
    const g = b.geometry;
    const nodes: { id: string; x: number; y: number; role: string }[] = g.nodes;
    const edges: number[][] = nodes.map(() => []),
      reverse: number[][] = nodes.map(() => []);
    for (const [i, j, both] of g.lanes) {
      edges[i].push(j);
      reverse[j].push(i);
      if (both) {
        edges[j].push(i);
        reverse[i].push(j);
      }
    }
    function distances(start: number, graph: number[][]) {
      const d = nodes.map(() => Infinity),
        q = [start];
      d[start] = 0;
      for (let i = 0; i < q.length; i++) {
        const u = q[i];
        for (const v of graph[u]) {
          const len = Math.hypot(
            nodes[u].x - nodes[v].x,
            nodes[u].y - nodes[v].y,
          );
          if (d[u] + len >= d[v]) continue;
          d[v] = d[u] + len;
          if (nodes[v].role !== "rack") q.push(v);
        }
      }
      return d;
    }
    const routes = Object.values<number>(g.stations)
      .sort((a, b) => nodes[a].x - nodes[b].x)
      .map((i) => {
        const back = distances(i, edges),
          out = distances(i, reverse);
        return back.map((n, j) => (n + out[j]) / 1.5 + 4);
      });
    const racks = new Map(nodes.map((n, i) => [n.id, i]));
    for (const [id, dest] of Object.entries(stock.positions)) {
      const i = racks.get(b.byId.get(dest)!.rack_id)!;
      // A busy station is locked by Method 1A. Price a trip across all five possible destinations.
      const pick = routes.slice(0, 5).reduce((sum, r) => sum + r[i], 0) / 5;
      costs.set(id, { pick, refill: routes[5][i], crane: "" });
    }
  }
  return costs;
}

export function suggest(
  b: Baseline,
  stock: Inventory,
  input: Workload,
  policy: Policy,
  manual: boolean,
): Proposal {
  const begin = performance.now(),
    travel = costs(b, stock);
  const buckets = new Map<string, string[]>(),
    weights = new Map<string, number>(),
    blocked: Record<string, number> = {};
  const place = (id: string) => b.byId.get(stock.positions[id])!;
  const visit = (id: string): Visit =>
    input.visits[id] ?? { picks: 0, refills: 0, units: 0 };
  const load = (id: string) => b.byId.get(id)!;
  const work = (id: string, at: string) => {
    const v = visit(id),
      t = travel.get(at)!;
    return v.picks * t.pick + v.refills * t.refill;
  };
  const craneWork = new Map<string, number>();
  const skip = (reason: string) => {
    blocked[reason] = (blocked[reason] ?? 0) + 1;
  };
  for (const [id, a] of b.byId) {
    const p = place(id),
      cost = travel.get(id)!;
    weights.set(
      p.rack_id,
      (weights.get(p.rack_id) ?? 0) + a.inventory_load_weight_kg,
    );
    if (
      a.occupied_slot_count !== 1 ||
      a.physical_data_status !== "COMPLETE" ||
      !Number.isFinite(cost.pick + cost.refill)
    ) {
      skip("Unsupported or unreachable position");
      continue;
    }
    craneWork.set(cost.crane, (craneWork.get(cost.crane) ?? 0) + work(id, id));
    // Identical effective constraints ensure both directions match the attribute hierarchy.
    const key = JSON.stringify([
      cost.crane,
      p.effective_location_attributes,
      p.storage_area_type,
    ]);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(id);
  }
  // Protect against a one-off spike and a quiet slot sharing a busy shelf.
  // Compare with a duration-matched January–July reference, using only the saved real inputs.
  const days = (Date.parse(input.cutoff) - Date.parse(input.from)) / 86400000;
  const observationDays =
    (Date.parse(b.request.settings.end_date) -
      Date.parse(b.request.settings.start_date)) /
      86400000 +
    1;
  type Group = {
    ids: string[];
    rack: string;
    sku: string;
    weight: number;
    recent: Visit;
    usual: Visit;
    cost: Cost;
  };
  type Pair = { a: Group; b: Group; gross: number; net: number };
  const pairs: Pair[] = [];
  const cap =
    b.system === "amr"
      ? (b.request.project.machine_carrying_capacity.max_item_weight ??
        Infinity)
      : Infinity;
  const cost = (v: Visit, t: Cost) => v.picks * t.pick + v.refills * t.refill;
  const makeGroup = (ids: string[]): Group => {
    const first = ids[0],
      recent = { picks: 0, refills: 0, units: 0 },
      usual = { ...recent };
    let weight = 0;
    for (const id of ids) {
      const v = visit(id),
        a = load(id);
      recent.picks += v.picks;
      recent.refills += v.refills;
      recent.units += v.units;
      usual.picks +=
        (days / observationDays) *
        (a.quantity_ea / a.total_slotted_ea) *
        a.pick_frequency;
      usual.refills +=
        ((days / observationDays) * a.total_quantity_ea) / a.total_slotted_ea;
      weight += a.inventory_load_weight_kg;
    }
    return {
      ids,
      rack: place(first).rack_id,
      sku: load(first).sku,
      weight,
      recent,
      usual,
      cost: travel.get(first)!,
    };
  };
  const limit = policy.seconds
    ? Math.floor((policy.minutes * 60) / policy.seconds)
    : policy.limit;
  for (const bucket of buckets.values()) {
    // Keep same-SKU compartments on one AMR shelf together. Other shelves of that SKU
    // compete independently. A crane handles one tote at a time.
    const units = new Map<string, string[]>();
    for (const id of bucket) {
      const key =
        b.system === "amr"
          ? JSON.stringify([place(id).rack_id, load(id).sku])
          : id;
      if (!units.has(key)) units.set(key, []);
      units.get(key)!.push(id);
    }
    const sizes = new Map<number, Group[]>();
    for (const ids of units.values()) {
      if (ids.length > limit) continue;
      if (!sizes.has(ids.length)) sizes.set(ids.length, []);
      sizes.get(ids.length)!.push(makeGroup(ids));
    }
    for (const groups of sizes.values()) {
      const workNow = (g: Group) => cost(g.recent, g.cost);
      const near = [...groups].sort((a, c) => a.cost.pick - c.cost.pick);
      const cold = [...groups].sort((a, c) => workNow(a) - workNow(c));
      const partners = new Set([...cold.slice(0, 24), ...near.slice(0, 24)]);
      if (b.system === "amr") {
        const size = Math.ceil(near.length / 8);
        const estimate = (g: Group) => cost(g.usual, g.cost) + workNow(g);
        for (let k = 0; k < near.length; k += size) {
          for (const g of near
            .slice(k, k + size)
            .sort((a, c) => estimate(a) - estimate(c))
            .slice(0, 6))
            partners.add(g);
        }
      }
      for (const a of groups) {
        if (!a.recent.picks && !a.recent.refills) continue;
        const local: Pair[] = [];
        for (const other of partners) {
          if (
            a.sku === other.sku ||
            (b.system === "amr" && a.rack === other.rack)
          )
            continue;
          const diff = a.weight - other.weight;
          if (
            weights.get(a.rack)! - diff > cap + 1e-9 ||
            weights.get(other.rack)! + diff > cap + 1e-9
          ) {
            skip("Rack weight");
            continue;
          }
          const gain = (v: Visit, w: Visit) =>
            cost(v, a.cost) +
            cost(w, other.cost) -
            cost(v, other.cost) -
            cost(w, a.cost);
          const current = gain(a.recent, other.recent);
          const gross =
            b.system === "amr"
              ? Math.min(current, gain(a.usual, other.usual))
              : current;
          const net = gross - policy.seconds * a.ids.length;
          if (net <= 0) {
            skip(
              current > 0
                ? "Below budget threshold or unstable demand"
                : "No positive savings",
            );
            continue;
          }
          local.push({ a, b: other, gross, net });
        }
        pairs.push(...local.sort((a, c) => c.gross - a.gross).slice(0, 3));
      }
    }
  }
  const taken = new Set<Group>(),
    racks = new Set<string>(),
    swaps: Swap[] = [];
  while (swaps.length < limit) {
    let best: Pair | undefined,
      score = 0;
    const currentPeak = Math.max(0, ...craneWork.values());
    for (const pair of pairs) {
      const { a, b: other, gross } = pair;
      if (
        taken.has(a) ||
        taken.has(other) ||
        swaps.length + a.ids.length > limit
      )
        continue;
      if (b.system === "amr" && (racks.has(a.rack) || racks.has(other.rack)))
        continue;
      const crane = a.cost.crane,
        remaining = craneWork.get(crane)! - gross;
      const nextPeak = crane
        ? Math.max(
            remaining,
            ...[...craneWork].filter(([k]) => k !== crane).map(([, v]) => v),
          )
        : currentPeak;
      const value =
        (pair.net + currentPeak - nextPeak) /
        (a.ids.length * (policy.seconds || 1));
      if (value > score) {
        score = value;
        best = pair;
      }
    }
    if (!best) break;
    const { a, b: other, gross, net } = best;
    const n = a.ids.length;
    // The approval is atomic. Split group credit evenly for the per-position audit.
    for (let i = 0; i < n; i++) {
      const first = a.ids[i],
        second = other.ids[i];
      swaps.push({
        first,
        second,
        gross: gross / n,
        net: policy.seconds ? net / n : null,
        firstVisits: visit(first).picks + visit(first).refills,
        secondVisits: visit(second).picks + visit(second).refills,
      });
    }
    const crane = a.cost.crane;
    craneWork.set(crane, craneWork.get(crane)! - gross);
    taken.add(a);
    taken.add(other);
    racks.add(a.rack);
    racks.add(other.rack);
  }
  const screened = performance.now();
  validate(b, applySwaps(stock, swaps));
  return {
    id: randomUUID(),
    manual,
    from: input.from,
    cutoff: input.cutoff,
    observed: input.observed,
    policy,
    swaps,
    screened: b.assigned.length,
    candidates: pairs.length,
    excluded: b.layout.validation.unassigned_loads,
    blocked,
    screenMs: screened - begin,
    validationMs: performance.now() - screened,
  };
}
