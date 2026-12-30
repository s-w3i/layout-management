import { uploadedOrders } from "./imports.js";
import type { Slice } from "../../shared/reslotting.js";
import { spawnSync } from "node:child_process";
import { asrsSettings, type SimulationOrder } from "../../shared/asrs.js";
import { defaultService } from "../../shared/amr.js";
import { quantityScale as scale } from "../../shared/inventory.js";
import type { Inventory, Replay, Activity } from "../../shared/reslotting.js";
import { AsrsEngine } from "../asrs-engine.js";
import { amrModel, asrsModel, type Baseline, orders } from "./data.js";

function amrReplay(
  b: Baseline,
  stock: Inventory,
  start: string,
  lines: SimulationOrder[],
): Replay {
  const { nativeProfile: profile, model } = amrModel(b, stock);
  const ids = Object.fromEntries(
    b.assigned.map((a) => [
      b.byId.get(stock.positions[a.inventory_load_id])!
        .storage_location_address,
      a.inventory_load_id,
    ]),
  );
  const request = {
    profile,
    model: {
      ...model,
      timing: { workerMode: "simulated", speed: 1, ...defaultService },
    },
    ids,
    opening: stock,
    start,
    orders: lines.map((l) => [
      l.date,
      l.source_time,
      l.sku,
      l.quantity_micro / scale,
      l.source_row,
    ]),
  };
  const child = spawnSync("python3", ["-m", "warehouse.reslotting"], {
    cwd: "amr-simulation",
    input: JSON.stringify(request),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 1800000,
  });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw new Error(child.stderr.slice(-800) || "Method 1A stopped early");
  return JSON.parse(child.stdout);
}

function asrsReplay(
  b: Baseline,
  stock: Inventory,
  start: string,
  lines: SimulationOrder[],
): Replay {
  const model = asrsModel(b, stock);
  const balances: Record<string, number> = {},
    supply: Record<string, number> = {},
    available: Record<string, number> = {};
  for (const [sku, qty] of Object.entries(stock.reserve!))
    available[sku] = supply[sku] = qty * scale;
  for (const load of model.loads) {
    balances[load.id] = stock.units[load.id] * scale;
    available[load.sku] += balances[load.id];
  }
  const days = new Map<string, SimulationOrder[]>([[start, []]]);
  const short = new Set<number>();
  for (const l of lines) {
    const qty = Math.min(l.quantity_micro, available[l.sku] ?? 0);
    if (qty < l.quantity_micro) short.add(l.source_row);
    if (!qty) continue;
    available[l.sku] -= qty;
    if (!days.has(l.date)) days.set(l.date, []);
    days.get(l.date)!.push({ ...l, quantity_micro: qty });
  }
  const visits: Activity = {},
    flows: Replay["flows"] = {};
  let fulfilled = 0,
    picks = 0,
    refills = 0;
  const visit = (id: string) =>
    (visits[id] ??= { picks: 0, refills: 0, units: 0 });
  const engine = new AsrsEngine(
    model,
    [...days.keys()],
    asrsSettings(),
    (date) => days.get(date)!,
    {
      event(e) {
        if (e.kind !== "ORDER_OUT" && e.kind !== "RETURN_PUTAWAY") return;
        const flow = (flows[e.sku] ??= { picked: 0, inbound: 0 });
        const q = e.quantity_micro / scale;
        if (e.kind === "ORDER_OUT") {
          flow.picked += q;
          visit(e.load_id).units += q;
        } else flow.inbound += q;
      },
      line(row, _, status) {
        if (status === "completed" && !short.has(row)) fulfilled++;
      },
      cycle(e) {
        if (e.kind === "pick") {
          visit(e.load_id).picks++;
          picks++;
        } else {
          visit(e.load_id).refills++;
          refills++;
        }
      },
    },
    undefined,
    undefined,
    { balances, supply, positions: stock.equipment, delay: stock.delay },
  );
  while (!engine.finished) engine.step();
  const units: Inventory["units"] = {};
  for (const load of model.loads) {
    const state = engine.loads[load.id];
    if (state.location !== load.address || state.reserved)
      throw new Error("Outstanding tote " + load.id);
    units[load.id] = state.quantity / scale;
  }
  const perMachine = Object.fromEntries(
    engine.cranes.map((c) => [c.id, c.busy]),
  );
  return {
    stock: {
      ...stock,
      units,
      reserve: Object.fromEntries(
        Object.entries(engine.receiving).map(([k, q]) => [k, q / scale]),
      ),
      equipment: Object.fromEntries(
        engine.cranes.map((c) => [c.id, c.position]),
      ),
    },
    visits,
    flows,
    metrics: {
      lines: lines.length,
      fulfilled,
      ordered: lines.reduce((s, l) => s + l.quantity_micro / scale, 0),
      picked: engine.totals.outbound / scale,
      inbound: Object.values(flows).reduce((s, f) => s + f.inbound, 0),
      elapsed: engine.now,
      busy: Object.values(perMachine).reduce((s, v) => s + v, 0),
      visits: picks,
      refills,
      perMachine,
    },
  };
}

export function replay(
  b: Baseline,
  stock: Inventory,
  start: string,
  lines: SimulationOrder[],
): Replay {
  const result =
    b.system === "amr"
      ? amrReplay(b, stock, start, lines)
      : asrsReplay(b, stock, start, lines);
  const balances: Record<string, number> = {};
  for (const a of b.assigned) {
    const id = a.inventory_load_id,
      closing = result.stock.units[id];
    if (
      !Number.isSafeInteger(closing) ||
      closing < 0 ||
      closing > a.quantity_ea ||
      stock.positions[id] !== result.stock.positions[id]
    )
      throw new Error("Invalid closing inventory for " + id);
    balances[a.sku] = (balances[a.sku] ?? 0) + stock.units[id] - closing;
  }
  for (const [sku, delta] of Object.entries(balances)) {
    const { picked, inbound } = result.flows[sku] ?? { picked: 0, inbound: 0 };
    if (
      delta + inbound !== picked ||
      (stock.reserve &&
        stock.reserve[sku] - inbound !== result.stock.reserve![sku])
    )
      throw new Error("Stock does not balance for " + sku);
  }
  if (
    result.metrics.lines !== lines.length ||
    result.metrics.picked > result.metrics.ordered ||
    !Number.isFinite(result.metrics.busy + result.metrics.elapsed)
  )
    throw new Error("Incomplete replay");
  return result;
}
export function replayPeriod(
  root: string,
  b: Baseline,
  stock: Inventory,
  start: string,
  end: string,
  file?: Slice,
) {
  const result = replay(
    b,
    stock,
    start,
    file ? uploadedOrders(root, file) : orders(root, start, end),
  );
  result.stock.delay = Math.max(
    0,
    result.metrics.elapsed - (Date.parse(end) - Date.parse(start)) / 1000,
  );
  return result;
}
