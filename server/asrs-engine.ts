import { AsrsUtilization } from "./asrs-utilization.js";
import type { Sample } from "../shared/utilization.js";
import { TotePool } from "./tote-pool.js";
import {
  axisDuration,
  phasePosition,
  safeSum,
  type AsrsModel,
  type AsrsSettings,
  type AsrsPhase,
  type Vec3,
  type SimulationOrder,
} from "../shared/asrs.js";
import type { Row } from "../shared/model.js";
import { exactQuantity, scaledQuantity } from "../shared/inventory.js";
import {
  WorkflowConflict,
  type WorkflowOptions,
  type StationTask,
  type DeviceAction,
  type TaskCommand,
  type ReceiptCommand,
  type TaskConfirmationResult,
  type ReceiptResult,
} from "../shared/asrs-workflow.js";

interface Group {
  key: string;
  store: string;
  date: string;
  load: string;
  lines: (SimulationOrder & { remaining: number })[];
  index: number;
  estimate: number;
}
interface Refill {
  lot?: string;
  load: string;
  ready: number;
  cause: SimulationOrder | null;
  external: boolean;
  quantity?: number;
}
interface Cycle {
  id: string;
  load: string;
  kind: "pick" | "refill";
  phases: AsrsPhase[];
  index: number;
  group?: Group;
  refill?: Refill;
  completed: number[];
  start: number;
  waiting?: boolean;
}
interface CraneState {
  id: string;
  position: Vec3;
  queue: Group[];
  work: number;
  refills: Refill[];
  cycle: Cycle | null;
  busy: number;
  cycles: number;
}
interface LoadState {
  quantity: number;
  location: string;
  revision: number;
  reserved: number;
}
interface Event {
  at: number;
  seq: number;
  type: "phase" | "day" | "wake";
  id: string;
}
export interface SimulationSink {
  sample?(sample: Sample): void;
  event(value: Row): void;
  line(
    sourceRow: number,
    fulfilled: number,
    status: string,
    shortage?: number,
  ): void;
  cycle(value: Row): void;
  task?(value: StationTask): void;
}

export class AsrsEngine {
  now = 0;
  readonly utilization: AsrsUtilization;
  readonly loads: Record<string, LoadState> = Object.create(null);
  readonly receiving: Record<string, number> = Object.create(null);
  readonly storage: Record<string, number> = Object.create(null);
  readonly cranes: CraneState[];
  readonly totals = {
    lines: 0,
    completed: 0,
    unfulfilled: 0,
    returned: 0,
    zero: 0,
    opening: 0,
    inbound: 0,
    outbound: 0,
    return_quantity: 0,
    cycles: 0,
    replenishments: 0,
    adjustments: 0,
  };
  readonly tasks: Record<string, StationTask> = Object.create(null);
  readonly supplyReserved: Record<string, number> = Object.create(null);
  readonly supplyRevisions: Record<string, number> = Object.create(null);
  readonly pool?: TotePool;
  private supplyLots: Record<
    string,
    { lot: string; quantity: number; reserved: number }[]
  > = Object.create(null);
  private preparing: Record<string, Refill> = Object.create(null);
  private returnActions: Record<string, DeviceAction> = Object.create(null);
  private audit: Row = {};
  private events: Event[] = [];
  private sequence = 0;
  private cycleId = 0;
  private eventId = 0;
  private readonly byLoad: Map<string, AsrsModel["loads"][number]>;
  private readonly bySku = new Map<string, AsrsModel["loads"]>();
  private readonly byCrane: Map<string, AsrsModel["cranes"][number]>;
  // A negative pick search stays valid until new demand, a split order
  // or a new transport cycle changes what this crane can serve.
  private readonly noPick = new Set<string>();
  private readonly epoch: number;

  constructor(
    readonly model: AsrsModel,
    readonly dates: string[],
    readonly settings: AsrsSettings,
    private readonly orders: (date: string) => SimulationOrder[],
    private readonly sink: SimulationSink,
    checkpoint?: Row,
    readonly workflow?: WorkflowOptions,
    // Offline, fixed-position period replay. Targets remain independent of actual stock.
    private readonly periodOpening?: {
      balances: Record<string, number>;
      delay?: number;
      supply: Record<string, number>;
      positions?: Record<string, number[]>;
    },
  ) {
    if (periodOpening && (checkpoint || workflow || model.putaway))
      throw new Error("Period opening requires a fresh fixed-position run");
    this.workflow = checkpoint?.workflow ?? workflow;
    if (model.putaway) {
      if (!this.workflow || (checkpoint && !checkpoint.pool))
        throw new Error("Expected a tracked station workflow");
      this.model = model = {
        ...model,
        loads: model.loads.map((l) => ({ ...l })),
      };
      this.pool = new TotePool(model, checkpoint?.pool);
      Object.assign(this.preparing, checkpoint?.preparing);
      Object.assign(this.supplyLots, checkpoint?.supply_lots);
    }
    this.byLoad = new Map(model.loads.map((l) => [l.id, l]));
    this.byCrane = new Map(model.cranes.map((c) => [c.id, c]));
    this.epoch = Date.parse(dates[0] + "T00:00:00Z");
    for (const load of model.loads) {
      const list = this.bySku.get(load.sku) ?? [];
      list.push(load);
      this.bySku.set(load.sku, list);
    }
    this.cranes = model.cranes.map((c) => ({
      id: c.id,
      position: (periodOpening?.positions?.[c.id] as Vec3 | undefined) ?? c.home,
      queue: [],
      work: 0,
      refills: [],
      cycle: null,
      busy: 0,
      cycles: 0,
    }));
    if (checkpoint) {
      if (![1, 2, 3].includes(checkpoint.version))
        throw new Error("Unsupported simulation checkpoint");
      this.now = checkpoint.now;
      this.events = checkpoint.events;
      this.sequence = checkpoint.sequence;
      this.cycleId = checkpoint.cycleId;
      this.eventId = checkpoint.eventId;
      if (checkpoint.version === 1) Object.assign(this.loads, checkpoint.loads);
      else {
        if (checkpoint.loads.length !== model.loads.length)
          throw new Error(
            "Checkpoint tote count does not match the pinned model",
          );
        model.loads.forEach((load, index) => {
          const [quantity, location] = checkpoint.loads[index];
          this.loads[load.id] = {
            quantity,
            location: location || load.address,
            revision: checkpoint.load_revisions?.[index] ?? 1,
            reserved: checkpoint.load_reserved?.[index] ?? 0,
          };
        });
      }
      Object.assign(this.storage, checkpoint.storage);
      Object.assign(this.receiving, checkpoint.receiving);
      Object.assign(this.totals, checkpoint.totals);
      Object.assign(this.tasks, checkpoint.tasks);
      Object.assign(this.supplyReserved, checkpoint.supply_reserved);
      Object.assign(this.supplyRevisions, checkpoint.supply_revisions);
      Object.assign(this.returnActions, checkpoint.return_actions);
      if (checkpoint.version === 1) this.cranes = checkpoint.cranes;
      else {
        const days = new Map<string, Map<number, SimulationOrder>>();
        const hydrate = (group: Row): Group => {
          if (!days.has(group.date))
            days.set(
              group.date,
              new Map(
                this.orders(group.date).map((row) => [row.source_row, row]),
              ),
            );
          return {
            ...group,
            lines: group.lines.map(([sourceRow, remaining]: number[]) => {
              const original = days.get(group.date)!.get(sourceRow);
              if (!original)
                throw new Error(
                  `Checkpoint source row ${sourceRow} is missing`,
                );
              return { ...original, remaining };
            }),
          } as Group;
        };
        this.cranes = checkpoint.cranes.map((crane: Row) => ({
          ...crane,
          queue: crane.queue.map(hydrate),
          cycle: crane.cycle
            ? {
                ...crane.cycle,
                group: crane.cycle.group
                  ? hydrate(crane.cycle.group)
                  : undefined,
              }
            : null,
        }));
      }
    } else {
      for (const load of model.loads) {
        const opening = periodOpening ? periodOpening.balances[load.id] : load.initial;
        if (!Number.isSafeInteger(opening) || opening < 0 || opening > load.initial)
          throw new Error("Invalid opening quantity for " + load.id);
        this.loads[load.id] = {
          quantity: opening,
          location: load.address,
          revision: 1,
          reserved: 0,
        };
        this.storage[load.sku] = safeSum(
          this.storage[load.sku] ?? 0,
          opening,
        );
        this.totals.opening = safeSum(this.totals.opening, opening);
        this.log(
          "OPENING",
          load,
          opening,
          opening,
          opening,
          0,
          null,
          "EXTERNAL",
          load.address,
          "",
          "",
          periodOpening ? "Carried opening balance" : "Published assigned quantity; simulation opening stock",
        );
      }
      if (periodOpening) {
        for (const [sku, quantity] of Object.entries(periodOpening.supply)) {
          this.receiving[sku] = quantity;
          this.totals.opening = safeSum(this.totals.opening, quantity);
        }
      }
      if (this.workflow) {
        for (const [sku, quantity] of Object.entries(
          this.workflow.supply_stock,
        )) {
          this.receiving[sku] = quantity;
          if (this.pool)
            this.supplyLots[sku] = [{ lot: "RESERVE", quantity, reserved: 0 }];
          this.supplyRevisions[sku] = 1;
          this.totals.opening = safeSum(this.totals.opening, quantity);
          this.log(
            "OPENING_SUPPLY",
            null,
            quantity,
            quantity,
            0,
            quantity,
            null,
            "SAMPLE_SUPPLY",
            "RECEIVING",
            "",
            "",
            "Finite sample opening supply",
            sku,
          );
        }
      }
      for (const date of dates)
        this.push({
          type: "day",
          at: this.workflow
            ? 0
            : Math.max(periodOpening?.delay ?? 0, (Date.parse(date + "T00:00:00Z") - this.epoch) / 1000),
          id: date,
        });
    }
    this.utilization = new AsrsUtilization(
      model, this.now, zone => this.pool?.placedByZone.get(zone) ?? 0,
      sample => this.sink.sample?.(sample), checkpoint?.utilization,
    );
  }
  private push(value: Omit<Event, "seq">) {
    const event = { ...value, seq: ++this.sequence };
    this.events.push(event);
    let i = this.events.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(event, this.events[parent])) break;
      this.events[i] = this.events[parent];
      i = parent;
    }
    this.events[i] = event;
  }
  private before(a: Event, b: Event) {
    return a.at < b.at || (a.at === b.at && a.seq < b.seq);
  }
  private pop(): Event {
    const first = this.events[0],
      last = this.events.pop()!;
    if (this.events.length) {
      let i = 0;
      while (i * 2 + 1 < this.events.length) {
        let child = i * 2 + 1;
        if (
          child + 1 < this.events.length &&
          this.before(this.events[child + 1], this.events[child])
        )
          child++;
        if (!this.before(this.events[child], last)) break;
        this.events[i] = this.events[child];
        i = child;
      }
      this.events[i] = last;
    }
    return first;
  }
  get nextTime() {
    return this.events[0]?.at ?? Infinity;
  }
  get finished() {
    return (
      !Object.keys(this.returnActions).length &&
      !this.events.length &&
      this.cranes.every((c) => !c.cycle && !c.queue.length && !c.refills.length)
    );
  }
  get idle() {
    return this.cranes.every((c) => !c.cycle);
  }
  timestamp(at = this.now) {
    return new Date(this.epoch + Math.round(at * 1000))
      .toISOString()
      .slice(0, -1);
  }
  private log(
    kind: string,
    load: AsrsModel["loads"][number] | null,
    quantity: number,
    delta: number,
    loadDelta: number,
    receivingDelta: number,
    source: SimulationOrder | null,
    from: string,
    to: string,
    crane: string,
    cycle: string,
    reason = "",
    sku = load?.sku ?? source?.sku ?? "",
    sourceLot?: string,
  ) {
    this.sink.event({
      sequence: ++this.eventId,
      sim_seconds: this.now,
      simulation_time_local: this.timestamp(),
      kind,
      sku,
      load_id: load?.id ?? "",
      ...(load && this.pool
        ? {
            ...this.pool.identity(load),
            tote_lot: this.pool.get(load).lot,
            address: load.address,
            rack: load.rack,
            assigned_crane: load.crane,
            load_reserved_micro: this.loads[load.id].reserved,
          }
        : {}),
      lot: this.pool
        ? (sourceLot ??
          this.audit.lot ??
          (load
            ? this.pool.get(load).lot
            : kind === "OPENING_SUPPLY"
              ? "RESERVE"
              : ""))
        : "",
      quantity_micro: quantity,
      delta_micro: delta,
      load_delta_micro: loadDelta,
      receiving_delta_micro: receivingDelta,
      load_balance_micro: load ? this.loads[load.id].quantity : 0,
      load_location: load ? this.loads[load.id].location : "",
      sku_balance_micro: safeSum(
        this.storage[sku] ?? 0,
        this.receiving[sku] ?? 0,
      ),
      storage_balance_micro: this.storage[sku] ?? 0,
      source_row: source?.source_row ?? null,
      order_date: source?.date ?? "",
      source_time: source?.source_time ?? "",
      order_reference: source?.order_reference ?? "",
      store: source?.store ?? "",
      from_location: from,
      to_location: to,
      crane,
      cycle_id: cycle,
      reason: this.audit.reason || reason,
      instruction_json:
        kind === "WORK_INSTRUCTION" && cycle && this.workflow
          ? JSON.stringify(
              this.tasks[
                this.taskId(
                  cycle,
                  this.cranes.find((c) => c.id === crane)!.cycle!.kind,
                )
              ]?.action ?? null,
            )
          : "",
      actor: this.audit.actor || (this.workflow ? "system" : ""),
      request_id: this.audit.request_id || "",
      wall_time_utc: this.workflow ? new Date().toISOString() : "",
      task_revision:
        cycle && this.workflow
          ? (this.tasks[
              this.taskId(
                cycle,
                this.cranes.find((c) => c.id === crane)?.cycle?.kind ?? "pick",
              )
            ]?.revision ?? 0)
          : 0,
      tote_revision: load ? this.loads[load.id].revision : 0,
      reserved_delta_micro: ["STOCK_RESERVED", "SUPPLY_RESERVED"].includes(kind)
        ? quantity
        : ["RESERVATION_RELEASED", "SUPPLY_RESERVATION_RELEASED"].includes(kind)
          ? -quantity
          : 0,
    });
  }
  private travel(a: Vec3, b: Vec3) {
    return Math.max(
      ...this.settings.axes.map((axis, i) => axisDuration(b[i] - a[i], axis)),
    );
  }
  private point(load: AsrsModel["loads"][number]): Vec3 {
    return [
      load.position[0],
      this.byCrane.get(load.crane)!.home[1],
      load.position[2],
    ];
  }
  private delivery(origin: Vec3, load: AsrsModel["loads"][number]) {
    const point = this.point(load),
      home = this.byCrane.get(load.crane)!.home;
    return (
      this.travel(origin, point) +
      2 * this.travel(point, load.position) +
      this.settings.extraction_seconds +
      this.travel(point, home)
    );
  }
  private cycleTime(origin: Vec3, load: AsrsModel["loads"][number]) {
    const point = this.point(load),
      home = this.byCrane.get(load.crane)!.home;
    return (
      this.delivery(origin, load) +
      this.settings.picking_seconds +
      this.travel(home, point) +
      2 * this.travel(point, load.position) +
      this.settings.replacement_seconds
    );
  }
  private refill(sku: string, cause: SimulationOrder | null, external = true) {
    if (this.pool || (this.periodOpening && !this.receiving[sku])) return;
    for (const load of this.bySku.get(sku) ?? []) {
      const crane = this.cranes.find((c) => c.id === load.crane)!;
      if (
        this.loads[load.id].quantity >= load.initial ||
        crane.refills.some((r) => r.load === load.id) ||
        (crane.cycle?.kind === "refill" && crane.cycle.load === load.id)
      )
        continue;
      const ready =
        this.now + (external ? this.settings.replenishment_lead_seconds : 0);
      const request: Refill = { load: load.id, ready, cause, external };
      crane.refills.push(request);
      if (this.workflow) this.reserveSupply(request);
      this.push({ type: "wake", at: ready, id: crane.id });
      this.log(
        "REPLENISH_REQUEST",
        load,
        load.initial - this.loads[load.id].quantity,
        0,
        0,
        0,
        cause,
        "RECEIVING",
        load.address,
        crane.id,
        "",
        external
          ? "Below SKU buffer or stockout; restore initial assigned quantity"
          : "Put away returned stock within initial assigned capacity",
      );
    }
  }
  enqueue(rows: SimulationOrder[]) {
    const byDate = new Map<string, SimulationOrder[]>();
    for (const row of rows) {
      const batch = byDate.get(row.date) ?? [];
      batch.push(row);
      byDate.set(row.date, batch);
    }
    for (const [date, batch] of byDate) this.release(date, batch);
    this.dispatch();
  }
  reviewReason(sku: string) {
    // Temporary stockouts still follow the normal reservation and exchange
    // path. Eligibility comes from the pinned layout, not the current count.
    if (this.bySku.get(sku)?.some((l) => l.initial > 0)) return undefined;
    const reasons = this.model.reviewReasons;
    return reasons && Object.hasOwn(reasons, sku)
      ? reasons[sku]
      : "No eligible slot for this SKU in the published layout";
  }
  private release(date: string, orders = this.orders(date)) {
    this.noPick.clear();
    const groups = new Map<string, SimulationOrder[]>();
    for (const line of orders) {
      this.totals.lines++;
      if (line.quantity_micro < 0) {
        if (this.workflow) {
          const request_id = `${this.workflow.run_id}:return:${line.source_row}`;
          this.returnActions[request_id] = {
            request_id,
            task_id: "",
            route: "receipts",
            ready_at: this.now,
            body: {
              request_id,
              reason: "Simulated verification of returned stock",
              kind: "return",
              source_row: line.source_row,
              sku: line.sku,
              quantity: exactQuantity(-line.quantity_micro),
              source_reference:
                line.order_reference || `source-row-${line.source_row}`,
              expected_source_revision: this.supplyRevisions[line.sku] ?? 1,
              verified: true,
            },
          };
          continue;
        }
        const q = -line.quantity_micro;
        this.receiving[line.sku] = safeSum(this.receiving[line.sku] ?? 0, q);
        this.totals.return_quantity = safeSum(this.totals.return_quantity, q);
        this.totals.returned++;
        this.log(
          "RETURN_IN",
          null,
          q,
          q,
          0,
          q,
          line,
          `STORE:${line.store}`,
          "RECEIVING",
          "",
          "",
          "Negative source quantity is returned to receiving",
        );
        this.sink.line(line.source_row, q, "returned");
        this.refill(line.sku, line, false);
        continue;
      }
      if (line.quantity_micro === 0) {
        this.totals.zero++;
        this.sink.line(line.source_row, 0, "no_movement");
        this.log(
          "NO_MOVEMENT",
          null,
          0,
          0,
          0,
          0,
          line,
          "",
          "",
          "",
          "",
          "Zero source quantity",
        );
        continue;
      }
      const reason = this.reviewReason(line.sku);
      if (reason) {
        this.totals.unfulfilled++;
        this.sink.line(line.source_row, 0, "unfulfilled", line.quantity_micro);
        this.log(
          "MANUAL_REVIEW_REQUIRED",
          null,
          line.quantity_micro,
          0,
          0,
          0,
          line,
          "",
          `STORE:${line.store}`,
          "",
          "",
          reason,
        );
        continue;
      }
      const key = JSON.stringify([line.store, line.sku]);
      const group = groups.get(key) ?? [];
      group.push(line);
      groups.set(key, group);
    }
    const ordered = [...groups.values()].sort(
      (a, b) =>
        a[0].store.localeCompare(b[0].store, "en") ||
        a[0].sku.localeCompare(b[0].sku, "en"),
    );
    for (const lines of ordered) {
      const first = lines[0],
        candidates = this.bySku.get(first.sku)!.filter((l) => l.initial > 0);
      const amount = lines.reduce((n, l) => safeSum(n, l.quantity_micro), 0);
      const score = (load: AsrsModel["loads"][number]) => {
        const crane = this.cranes.find((c) => c.id === load.crane)!;
        return (
          (crane.cycle ? crane.cycle.phases.at(-1)!.end - this.now : 0) +
          crane.work +
          this.cycleTime(crane.position, load) *
            Math.max(1, Math.ceil(amount / load.initial))
        );
      };
      const load = [...candidates].sort(
        (a, b) =>
          score(a) - score(b) ||
          a.crane.localeCompare(b.crane) ||
          a.address.localeCompare(b.address),
      )[0];
      const crane = this.cranes.find((c) => c.id === load.crane)!;
      const group = {
        key: `${date}/${first.store}`,
        store: first.store,
        date,
        load: load.id,
        lines: lines.map((l) => ({ ...l, remaining: l.quantity_micro })),
        index: 0,
        estimate:
          this.cycleTime(crane.position, load) *
          Math.ceil(amount / load.initial),
      };
      crane.queue.push(group);
      crane.work += group.estimate;
    }
  }
  private start(
    crane: CraneState,
    load: AsrsModel["loads"][number],
    group?: Group,
    refill?: Refill,
  ) {
    this.noPick.delete(crane.id);
    const phases: AsrsPhase[] = [],
      point = this.point(load),
      home = this.byCrane.get(crane.id)!.home;
    let now = this.now,
      position = crane.position;
    const add = (
      stage: string,
      target: Vec3,
      loaded: boolean,
      dwell?: number,
    ) => {
      const duration = dwell ?? this.travel(position, target);
      if (!Number.isFinite(now + duration))
        throw new Error("Motion settings produce a non-finite cycle duration");
      // Retain zero-duration boundaries: they can contain stock or completion events.
      phases.push({
        ...(manual ? { walking: true } : {}),
        stage,
        start: now,
        end: now + duration,
        origin: position,
        target,
        loaded,
      });
      now += duration;
      position = target;
    };
    const manual = this.byCrane.get(crane.id)!.manual;
    const walk = (dest: Vec3) =>
      (Math.abs(position[0] - dest[0]) + Math.abs(position[1] - dest[1])) / 1.3;
    if (manual) {
      if (refill) {
        add("to_infeed", home, false, walk(home));
        add("replenishing", home, false, this.settings.picking_seconds);
        add("manual_putaway", load.position, true, walk(load.position));
      } else {
        add("manual_arrival", load.position, false, walk(load.position));
        add("picking", load.position, false, this.settings.picking_seconds);
      }
      if (refill)
        add(
          "replace_retract",
          load.position,
          false,
          this.settings.replacement_seconds,
        );
    } else {
      if (this.pool && refill) {
        add("to_infeed", home, false);
        add("replenishing", home, false, this.settings.picking_seconds);
      } else {
        add("to_pickup", point, false);
        add("extract_extend", load.position, false);
        add(
          "extraction_dwell",
          load.position,
          false,
          this.settings.extraction_seconds,
        );
        add("extract_retract", point, true);
        add("to_workstation", home, true);
        add(
          refill ? "replenishing" : "picking",
          home,
          true,
          this.settings.picking_seconds,
        );
      }
      add("to_return", point, true);
      add("replace_extend", load.position, true);
      add(
        "replacement_dwell",
        load.position,
        true,
        this.settings.replacement_seconds,
      );
      add("replace_retract", point, false);
    }
    crane.cycle = {
      id: `C${++this.cycleId}`,
      load: load.id,
      kind: refill ? "refill" : "pick",
      phases,
      index: 0,
      group,
      refill,
      completed: [],
      start: this.now,
    };
    if (this.workflow) this.createTask(crane);
    this.push({ type: "phase", at: phases[0].end, id: crane.id });
  }
  // Work follows the physical position. A dynamic putaway may change the
  // responsible crane, even while an order is split across several totes.
  private dispatchExchanges() {
    const pool = this.pool!;
    for (const request of Object.values(this.preparing))
      this.reserveSupply(request);
    for (const origin of this.cranes) {
      origin.refills = origin.refills.filter((request) => {
        this.reserveSupply(request);
        if (!request.quantity || request.ready > this.now) return true;
        const load = this.byLoad.get(request.load)!;
        if (pool.get(load).slot === null) {
          if (!pool.reserve(load, request.quantity)) return true;
          const state = this.loads[load.id];
          pool.get(load).lot = request.lot!;
          state.location = "STAGING";
          state.revision++;
          this.log(
            "SLOT_RESERVED",
            load,
            request.quantity,
            0,
            0,
            0,
            request.cause,
            "RECEIVING",
            load.address,
            load.crane,
            "",
          );
        }
        const target = this.cranes.find((c) => c.id === load.crane)!;
        if (target.cycle) return true;
        this.start(target, load, undefined, request);
        return false;
      });
    }
    for (const crane of this.cranes) {
      if (crane.cycle || this.noPick.has(crane.id)) continue;
      for (const source of [crane, ...this.cranes.filter((c) => c !== crane)]) {
        const index = source.queue.findIndex((g) => {
          const candidates = this.bySku.get(g.lines[g.index].sku)!;
          const l = candidates
            .filter(
              (l) =>
                l.crane === crane.id &&
                pool.get(l).placed &&
                this.loads[l.id].quantity > 0 &&
                this.loads[l.id].location === l.address,
            )
            .sort(
              (a, b) =>
                this.loads[a.id].quantity - this.loads[b.id].quantity ||
                this.loads[a.id].revision - this.loads[b.id].revision ||
                this.delivery(crane.position, a) -
                  this.delivery(crane.position, b),
            )[0];
          if (!l) return false;
          g.load = l.id;
          return true;
        });
        if (index < 0) continue;
        const [group] = source.queue.splice(index, 1);
        source.work = Math.max(0, source.work - group.estimate);
        this.start(crane, this.byLoad.get(group.load)!, group);
        break;
      }
      if (!crane.cycle) this.noPick.add(crane.id);
    }
  }
  private dispatch() {
    if (this.pool) return this.dispatchExchanges();
    for (const crane of this.cranes) {
      if (crane.cycle) continue;
      if (this.workflow)
        for (const request of crane.refills) this.reserveSupply(request);
      crane.refills = crane.refills.filter(
        (r) =>
          this.loads[r.load].quantity < this.byLoad.get(r.load)!.initial &&
          (this.workflow ||
            r.external ||
            (this.receiving[this.byLoad.get(r.load)!.sku] ?? 0) > 0),
      );
      const refill = crane.refills
        .filter(
          (r) =>
            r.ready <= this.now && (!this.workflow || (r.quantity ?? 0) > 0),
        )
        .sort((a, b) => a.ready - b.ready || a.load.localeCompare(b.load))[0];
      if (refill) {
        crane.refills.splice(crane.refills.indexOf(refill), 1);
        this.start(crane, this.byLoad.get(refill.load)!, undefined, refill);
        continue;
      }
      if (!crane.queue.length) continue;
      const key = crane.queue[0].key,
        batch = crane.queue.filter((g) => g.key === key);
      const eligible = batch.filter((g) => this.loads[g.load].quantity > 0);
      if (!eligible.length) {
        for (const group of batch) {
          const sku = this.byLoad.get(group.load)!.sku;
          const candidates = (this.bySku.get(sku) ?? []).filter((load) => {
            const owner = this.cranes.find((c) => c.id === load.crane)!,
              cycle = owner.cycle;
            const reserved =
              cycle?.kind === "pick" &&
              cycle.load === load.id &&
              cycle.index <= 5
                ? Math.min(
                    this.loads[load.id].quantity,
                    cycle
                      .group!.lines.slice(cycle.group!.index)
                      .reduce((n, l) => safeSum(n, l.remaining), 0),
                  )
                : 0;
            return this.loads[load.id].quantity - reserved > 0;
          });
          if (candidates.length) {
            const target = candidates.sort((a, b) => {
              const score = (l: typeof a) => {
                const owner = this.cranes.find((c) => c.id === l.crane)!;
                return (
                  owner.work +
                  (owner.cycle
                    ? owner.cycle.phases.at(-1)!.end - this.now
                    : 0) +
                  this.delivery(owner.position, l)
                );
              };
              return (
                score(a) - score(b) ||
                a.crane.localeCompare(b.crane) ||
                a.address.localeCompare(b.address)
              );
            })[0];
            crane.queue.splice(crane.queue.indexOf(group), 1);
            crane.work -= group.estimate;
            group.load = target.id;
            const owner = this.cranes.find((c) => c.id === target.crane)!;
            group.estimate =
              this.cycleTime(owner.position, target) *
              Math.ceil(
                group.lines
                  .slice(group.index)
                  .reduce((n, l) => safeSum(n, l.remaining), 0) /
                  target.initial,
              );
            owner.queue.push(group);
            owner.work += group.estimate;
            owner.queue.sort((a, b) => a.key.localeCompare(b.key, "en"));
            this.push({ type: "wake", at: this.now, id: owner.id });
          } else if (this.storage[sku] === 0)
            this.refill(sku, group.lines[group.index]);
        }
        continue;
      }
      const group = eligible.sort(
        (a, b) =>
          this.delivery(crane.position, this.byLoad.get(a.load)!) -
            this.delivery(crane.position, this.byLoad.get(b.load)!) ||
          this.byLoad
            .get(a.load)!
            .address.localeCompare(this.byLoad.get(b.load)!.address),
      )[0];
      crane.queue.splice(crane.queue.indexOf(group), 1);
      crane.work -= group.estimate;
      this.start(crane, this.byLoad.get(group.load)!, group);
    }
  }
  private move(crane: CraneState, destination: string, kind: string) {
    const cycle = crane.cycle!,
      load = this.byLoad.get(cycle.load)!,
      state = this.loads[load.id];
    const source =
      cycle.group?.lines[cycle.group.index] ??
      cycle.refill?.cause ??
      (this.pool ? cycle.group?.lines.at(-1) : null) ??
      null;
    const from = state.location;
    state.location = destination;
    if (this.workflow) state.revision++;
    this.log(
      kind,
      load,
      state.quantity,
      0,
      0,
      0,
      source,
      from,
      destination,
      crane.id,
      cycle.id,
    );
  }
  private phase(crane: CraneState, emptyRemoved = false) {
    const cycle = crane.cycle!,
      phase = cycle.phases[cycle.index],
      load = this.byLoad.get(cycle.load)!,
      state = this.loads[load.id];
    crane.position = phase.target;
    if (phase.stage === "extract_retract" && this.pool)
      this.pool.setPlaced(load, false);
    if (phase.stage === "extract_retract")
      this.move(crane, `TRANSIT:${crane.id}`, "TOTE_PICKUP");
    if (phase.stage === "to_workstation")
      this.move(
        crane,
        this.byCrane.get(crane.id)!.workstation,
        "WORKSTATION_ARRIVAL",
      );
    if (phase.stage === "picking" && !this.workflow) {
      const group = cycle.group!;
      while (group.index < group.lines.length && state.quantity > 0) {
        const line = group.lines[group.index],
          q = Math.min(state.quantity, line.remaining);
        state.quantity -= q;
        this.storage[load.sku] -= q;
        line.remaining -= q;
        this.totals.outbound = safeSum(this.totals.outbound, q);
        this.log(
          "ORDER_OUT",
          load,
          q,
          -q,
          -q,
          0,
          line,
          state.location,
          `STORE:${line.store}`,
          crane.id,
          cycle.id,
        );
        this.sink.line(line.source_row, q, "picking");
        if (this.storage[load.sku] < this.model.buffers[load.sku])
          this.refill(load.sku, line);
        if (line.remaining === 0) {
          cycle.completed.push(line.source_row);
          group.index++;
        }
      }
      this.move(crane, `TRANSIT:${crane.id}`, "WORKSTATION_DEPARTURE");
    }
    if (phase.stage === "replenishing" && !this.workflow) {
      const refill = cycle.refill!,
        missing = load.initial - state.quantity;
      const fromReceiving = Math.min(missing, this.receiving[load.sku] ?? 0);
      if (fromReceiving) {
        this.receiving[load.sku] -= fromReceiving;
        state.quantity += fromReceiving;
        this.storage[load.sku] += fromReceiving;
        this.log(
          "RETURN_PUTAWAY",
          load,
          fromReceiving,
          0,
          fromReceiving,
          -fromReceiving,
          refill.cause,
          "RECEIVING",
          state.location,
          crane.id,
          cycle.id,
        );
      }
      const external = refill.external && !this.periodOpening ? missing - fromReceiving : 0;
      if (external) {
        state.quantity += external;
        this.storage[load.sku] += external;
        this.totals.inbound = safeSum(this.totals.inbound, external);
        this.log(
          "REPLENISH_IN",
          load,
          external,
          external,
          external,
          0,
          refill.cause,
          "EXTERNAL",
          state.location,
          crane.id,
          cycle.id,
          "Refilled up to this tote's initial assigned quantity",
        );
      }
      if (fromReceiving || external) this.totals.replenishments++;
      this.move(crane, `TRANSIT:${crane.id}`, "WORKSTATION_DEPARTURE");
    }
    const manualPick =
      phase.stage === "picking" && this.byCrane.get(crane.id)!.manual;
    if (phase.stage === "replace_retract" || emptyRemoved || manualPick) {
      const partialRefill =
        !!this.workflow &&
        cycle.kind === "refill" &&
        this.taskFor(crane).confirmed_micro <
          this.taskFor(crane).requested_micro;
      if (!emptyRemoved) {
        const inbound = this.pool && cycle.kind === "refill";
        if (this.pool) this.pool.setPlaced(load, true);
        if (inbound) this.totals.replenishments++;
        this.move(
          crane,
          load.address,
          inbound
            ? "PUTAWAY_CONFIRMED"
            : this.byCrane.get(crane.id)!.manual
              ? "PICK_FACE_CONFIRMED"
              : "TOTE_RETURN",
        );
      } else {
        cycle.phases.length = cycle.index + 1;
        phase.end = this.now;
      }
      for (const sourceRow of this.workflow ? [] : cycle.completed) {
        this.sink.line(sourceRow, 0, "completed");
        this.totals.completed++;
      }
      if (cycle.group && cycle.group.index < cycle.group.lines.length) {
        cycle.group.estimate =
          this.cycleTime(crane.position, load) *
          Math.ceil(
            cycle.group.lines
              .slice(cycle.group.index)
              .reduce((n, l) => safeSum(n, l.remaining), 0) / load.initial,
          );
        crane.queue.unshift(cycle.group);
        if (this.noPick.size)
          for (const candidate of this.bySku.get(load.sku)!)
            if (
              this.pool?.get(candidate).placed &&
              this.loads[candidate.id].quantity
            )
              this.noPick.delete(candidate.crane);
        crane.work += cycle.group.estimate;
        if (this.storage[load.sku] === 0)
          this.refill(load.sku, cycle.group.lines[cycle.group.index]);
      }
      crane.busy += this.now - cycle.start;
      crane.cycles++;
      this.totals.cycles++;
      this.sink.cycle({
        id: cycle.id,
        crane: crane.id,
        load_id: load.id,
        sku: load.sku,
        kind: cycle.kind,
        start: cycle.start,
        end: this.now,
        phases: cycle.phases,
      });
      if (this.workflow) {
        const task = this.tasks[this.taskId(cycle.id, cycle.kind)];
        task.state = "completed";
        if (task.load_id) task.tote_revision = state.revision;
        task.revision++;
        task.action = null;
        this.sink.task?.(task);
        delete this.tasks[task.id];
      }
      crane.cycle = null;
      if (partialRefill) this.refill(load.sku, cycle.refill!.cause);
      if (this.storage[load.sku] < this.model.buffers[load.sku])
        this.refill(
          load.sku,
          cycle.refill?.cause ?? cycle.group?.lines.at(-1) ?? null,
        );
    } else {
      cycle.index++;
      if (this.workflow) {
        // Confirmation latency shifts future phases; never replay travel in the past.
        let at = this.now;
        for (const next of cycle.phases.slice(cycle.index)) {
          const duration = next.end - next.start;
          next.start = at;
          next.end = at + duration;
          at = next.end;
        }
      }
      this.push({
        type: "phase",
        at: cycle.phases[cycle.index].end,
        id: crane.id,
      });
    }
  }
  step() {
    if (!this.events.length) {
      this.dispatch();
      if (!this.workflow && !this.events.length && !this.finished)
        throw new Error(
          "ASRS scheduler has pending work but no executable event",
        );
      if (!this.events.length) return;
    }
    const event = this.pop();
    this.utilization.advance(event.at, this.cranes);
    this.now = event.at;
    if (event.type === "day")
      this.release(
        event.id,
        this.orders(event.id).filter(
          (l) => l.source_row <= (this.workflow?.initial_last_row ?? Infinity),
        ),
      );
    if (event.type === "phase") {
      const crane = this.cranes.find((c) => c.id === event.id)!;
      if (!this.workflow || !this.awaitConfirmation(crane)) this.phase(crane);
    }
    this.dispatch();
    if (
      this.cranes.every(
        (c) => !c.cycle && !c.queue.length && !c.refills.length,
      ) &&
      this.events.every((e) => e.type === "wake")
    )
      this.events = [];
  }
  advanceClock(at: number) {
    if (!Number.isFinite(at) || at < this.now || at > this.nextTime)
      throw new Error("Simulation clock cannot skip unprocessed events");
    this.utilization.advance(at, this.cranes);
    this.now = at;
  }
  private taskId(cycle: string, kind: string) {
    return `${kind === "pick" ? "DEL" : "RPL"}-${this.workflow!.run_id}-${cycle}`;
  }
  private taskFor(crane: CraneState) {
    return this.tasks[this.taskId(crane.cycle!.id, crane.cycle!.kind)];
  }
  private saveTask(task: StationTask) {
    if (task.load_id) task.tote_revision = this.loads[task.load_id].revision;
    this.sink.task?.(structuredClone(task));
  }
  private createTask(crane: CraneState) {
    const cycle = crane.cycle!,
      load = this.byLoad.get(cycle.load)!,
      state = this.loads[load.id];
    let available = state.quantity;
    const lines =
      cycle.group?.lines
        .slice(cycle.group.index)
        .map((line) => {
          const quantity = Math.min(available, line.remaining);
          available -= quantity;
          return {
            source_row: line.source_row,
            order_reference: line.order_reference,
            source_date: line.date,
            requested_micro: quantity,
          };
        })
        .filter((line) => line.requested_micro > 0) ?? [];
    if (cycle.refill?.cause) {
      const source = cycle.refill.cause;
      lines.push({
        source_row: source.source_row,
        order_reference: source.order_reference,
        source_date: source.date,
        requested_micro: 0,
      });
    }
    state.reserved =
      cycle.kind === "pick"
        ? lines.reduce((n, l) => safeSum(n, l.requested_micro), 0)
        : 0;
    state.revision++;
    const task: StationTask = {
      id: this.taskId(cycle.id, cycle.kind),
      cycle_id: cycle.id,
      station_id: this.byCrane.get(crane.id)!.workstation,
      crane_id: crane.id,
      tote_id: this.pool?.get(load).barcode ?? load.id,
      ...(this.pool ? { ...this.pool.identity(load), load_id: load.id } : {}),
      sku: load.sku,
      kind: cycle.kind,
      state: "travelling_to_pickup",
      revision: 1,
      requested_micro:
        cycle.kind === "pick" ? state.reserved : cycle.refill!.quantity!,
      confirmed_micro: 0,
      verified_micro: null,
      lines,
      action: null,
      exception: "",
      last_request_id: "",
      before_micro: state.quantity,
      after_micro: state.quantity,
    };
    if (this.pool && cycle.group && available === 0) {
      const cause = cycle.group.lines.find(
        (l) => l.source_row === lines.at(-1)!.source_row,
      )!;
      this.preparing[load.id] = {
        load: load.id,
        ready: 0,
        cause,
        external: false,
      };
      this.log(
        "PREPARATION_REQUESTED",
        load,
        load.initial,
        0,
        0,
        0,
        cause,
        "RECEIVING",
        task.station_id,
        crane.id,
        cycle.id,
      );
      this.reserveSupply(this.preparing[load.id]);
    }
    this.tasks[task.id] = task;
    this.saveTask(task);
    this.log(
      cycle.kind === "pick" ? "STOCK_RESERVED" : "REFILL_TASK_CREATED",
      load,
      task.requested_micro,
      0,
      0,
      0,
      cycle.group?.lines[cycle.group.index] ?? cycle.refill?.cause ?? null,
      cycle.kind === "pick" ? load.address : "RECEIVING",
      task.station_id,
      crane.id,
      cycle.id,
    );
  }
  // Sample replay may consume the last units of a partially filled tote
  // even when this wave alone would not justify a full reserve tote.
  missingDeliveries() {
    const needed = new Map<string, number>();
    for (const c of this.cranes)
      for (const r of c.refills) {
        if (r.quantity) continue;
        const load = this.byLoad.get(r.load)!;
        needed.set(load.sku, safeSum(needed.get(load.sku) ?? 0, load.initial));
      }
    const deliveries = [];
    for (const [sku, demand] of needed) {
      const lot = this.supplyLots[sku]?.find((b) => b.lot === "RESERVE");
      const quantity = demand - (lot ? lot.quantity - lot.reserved : 0);
      if (quantity > 0) deliveries.push({ sku, quantity });
    }
    return deliveries;
  }
  private reserveSupply(request: Refill) {
    if (request.quantity) return;
    const load = this.byLoad.get(request.load)!,
      available =
        (this.receiving[load.sku] ?? 0) - (this.supplyReserved[load.sku] ?? 0);
    const quantity = Math.min(
      this.pool ? load.initial : load.initial - this.loads[load.id].quantity,
      available,
    );
    if (quantity <= 0 || (this.pool && quantity < load.initial)) return;
    if (this.pool) {
      const batch = this.supplyLots[load.sku]?.find(
        (b) => b.quantity - b.reserved >= quantity,
      );
      if (!batch) return;
      batch.reserved += quantity;
      request.lot = batch.lot;
    }
    request.quantity = quantity;
    request.ready = this.now + this.settings.replenishment_lead_seconds;
    this.supplyReserved[load.sku] = safeSum(
      this.supplyReserved[load.sku] ?? 0,
      quantity,
    );
    this.supplyRevisions[load.sku] = (this.supplyRevisions[load.sku] ?? 1) + 1;
    this.log(
      "SUPPLY_RESERVED",
      load,
      quantity,
      0,
      0,
      0,
      request.cause,
      "RECEIVING",
      load.address,
      load.crane,
      "",
      "",
      load.sku,
      request.lot,
    );
    this.push({ type: "wake", at: request.ready, id: load.crane });
  }
  private setAction(
    crane: CraneState,
    command: TaskCommand["command"],
    extra: Row = {},
  ) {
    const task = this.taskFor(crane),
      tote = this.loads[task.load_id ?? task.tote_id];
    task.revision++;
    const request_id = `${task.id}:${task.revision}:${command}`;
    task.action = {
      request_id,
      task_id: task.id,
      route: `tasks/${encodeURIComponent(task.id)}/${command}`,
      ready_at: this.now,
      body: {
        ...extra,
        command,
        request_id,
        reason: extra.reason || "Automatic simulated station confirmation",
        station_id: task.station_id,
        tote_id: task.tote_id,
        ...(this.pool ? { slot_id: task.slot_id } : {}),
        sku: task.sku,
        expected_task_revision: task.revision,
        expected_tote_revision: tote.revision,
      } as TaskCommand,
    };
    this.saveTask(task);
    this.log(
      "WORK_INSTRUCTION",
      this.byLoad.get(task.load_id ?? task.tote_id)!,
      0,
      0,
      0,
      0,
      crane.cycle!.group?.lines[crane.cycle!.group!.index] ??
        crane.cycle!.refill?.cause ??
        null,
      this.loads[task.load_id ?? task.tote_id].location,
      task.station_id,
      crane.id,
      task.cycle_id,
    );
  }
  private awaitConfirmation(crane: CraneState) {
    const cycle = crane.cycle!,
      stage = cycle.phases[cycle.index].stage,
      task = this.taskFor(crane);
    if (task.state === "blocked") {
      cycle.waiting = true;
      return true;
    }
    const step =
      stage === "extract_retract"
        ? "pickup"
        : stage === "to_workstation" || stage === "manual_arrival"
          ? "station_arrival"
          : stage === "replace_retract"
            ? "return"
            : "";
    if (step) {
      cycle.waiting = true;
      task.state = `awaiting_${step}_confirmation`;
      this.setAction(crane, "confirm-movement", { step });
      return true;
    }
    if (stage === "picking" || stage === "replenishing") {
      cycle.waiting = true;
      if (this.pool && stage === "replenishing") {
        task.state = "awaiting_replacement";
        this.setAction(crane, "confirm-replacement", {
          lot: task.lot,
          gross_weight_kg:
            (task.requested_micro / 1e6) *
            this.byLoad.get(cycle.load)!.spec!.requirements.max_item_weight,
          previous_tote_id: task.previous_tote_id,
          source_position_id: "RECEIVING:" + task.sku,
          expected_source_revision: this.supplyRevisions[task.sku] ?? 1,
          added_quantity: exactQuantity(task.requested_micro),
        });
      } else if (task.verified_micro === null) {
        task.state = "awaiting_verification";
        if (!task.action)
          this.setAction(crane, "verify-stock", {
            observed_quantity: exactQuantity(
              this.loads[task.load_id ?? task.tote_id].quantity,
            ),
          });
      } else if (stage === "picking") {
        task.state = "awaiting_pick_confirmation";
        this.setAction(crane, "confirm-pick", {
          lines: task.lines.map((l) => ({
            source_row: l.source_row,
            picked_quantity: exactQuantity(l.requested_micro),
          })),
          remaining_quantity: exactQuantity(
            this.loads[task.load_id ?? task.tote_id].quantity -
              task.requested_micro,
          ),
        });
      } else {
        task.state = "awaiting_refill_confirmation";
        this.setAction(crane, "confirm-refill", {
          source_position_id: `RECEIVING:${task.sku}`,
          expected_source_revision: this.supplyRevisions[task.sku] ?? 1,
          added_quantity: exactQuantity(task.requested_micro),
          resulting_quantity: exactQuantity(
            this.loads[task.load_id ?? task.tote_id].quantity +
              task.requested_micro,
          ),
        });
      }
      return true;
    }
    return false;
  }
  refreshActions() {
    if (!this.workflow) return;
    for (const crane of this.cranes) {
      if (!crane.cycle) continue;
      const task = this.taskFor(crane),
        action = task.action;
      if (
        action &&
        task.state !== "blocked" &&
        ["confirm-refill", "confirm-replacement"].includes(
          (action.body as TaskCommand).command,
        ) &&
        (action.body as Row).expected_source_revision !==
          (this.supplyRevisions[task.sku] ?? 1)
      )
        this.setAction(crane, (action.body as TaskCommand).command, {
          ...action.body,
          expected_source_revision: this.supplyRevisions[task.sku] ?? 1,
        });
    }
    for (const [key, action] of Object.entries(this.returnActions)) {
      const body = action.body as ReceiptCommand,
        revision = this.supplyRevisions[body.sku] ?? 1;
      if (body.expected_source_revision !== revision) {
        action.request_id = `${key}:revision:${revision}`;
        action.body = {
          ...body,
          request_id: action.request_id,
          expected_source_revision: revision,
        };
      }
    }
  }
  // Read one instruction at a time. A confirmation can change the supply
  // revision and replace another crane's instruction for the same SKU.
  readyAction(): DeviceAction | undefined {
    for (const crane of this.cranes) {
      if (!crane.cycle) continue;
      const task = this.taskFor(crane);
      if (
        task.state !== "blocked" &&
        task.action &&
        task.action.ready_at <= this.now
      )
        return task.action;
    }
    return Object.values(this.returnActions).find(
      (a) => a.ready_at <= this.now,
    );
  }
  actions(): DeviceAction[] {
    return [
      ...Object.values(this.tasks).flatMap((t) =>
        t.action && t.state !== "blocked" ? [structuredClone(t.action)] : [],
      ),
      ...Object.values(this.returnActions).map((a) => structuredClone(a)),
    ];
  }
  supply() {
    return Object.entries(this.receiving).map(([sku, quantity]) => ({
      id: `RECEIVING:${sku}`,
      sku,
      quantity_micro: quantity,
      reserved_micro: this.supplyReserved[sku] ?? 0,
      available_micro: quantity - (this.supplyReserved[sku] ?? 0),
      revision: this.supplyRevisions[sku] ?? 1,
    }));
  }
  stock() {
    return this.model.loads.map((load) => ({
      id: load.id,
      ...(this.pool?.identity(load) ?? {}),
      sku: load.sku,
      location: this.loads[load.id].location,
      quantity_micro: this.loads[load.id].quantity,
      reserved_micro: this.loads[load.id].reserved,
      available_micro:
        this.pool && !this.pool.get(load).placed
          ? 0
          : this.loads[load.id].quantity - this.loads[load.id].reserved,
      revision: this.loads[load.id].revision,
      initial_micro: load.initial,
    }));
  }
  private require(value: unknown, message: string): asserts value {
    if (!value) throw new WorkflowConflict(message);
  }
  private quantity(value: unknown) {
    if (typeof value !== "string")
      throw new Error("Quantity must be an exact decimal string");
    return scaledQuantity(value);
  }
  private cancelPhase(crane: CraneState) {
    this.events = this.events
      .filter((e) => e.type !== "phase" || e.id !== crane.id)
      .sort((a, b) => a.at - b.at || a.seq - b.seq);
  }
  private beginVerification(crane: CraneState) {
    const task = this.taskFor(crane);
    this.cancelPhase(crane);
    crane.cycle!.waiting = true;
    task.verified_micro = null;
    task.state = "awaiting_verification";
    this.setAction(crane, "verify-stock", {
      observed_quantity: exactQuantity(
        this.loads[task.load_id ?? task.tote_id].quantity,
      ),
    });
  }
  command(
    taskId: string,
    command: TaskCommand,
    actor: string,
  ): TaskConfirmationResult {
    const task = this.tasks[taskId];
    this.require(task, "Task is not active");
    const crane = this.cranes.find((c) => c.id === task.crane_id)!,
      cycle = crane.cycle!,
      load = this.byLoad.get(task.load_id ?? task.tote_id)!,
      tote = this.loads[load.id];
    this.require(
      command.station_id === task.station_id &&
        command.tote_id === task.tote_id &&
        command.sku === task.sku &&
        (!this.pool ||
          (command.slot_id === task.slot_id &&
            command.tote_id === this.pool.get(load).barcode)),
      "Station, tote or SKU does not match this task or slot",
    );
    this.require(
      command.expected_task_revision === task.revision &&
        command.expected_tote_revision === tote.revision,
      "Stale task or tote revision; reload current work",
    );
    if (!["report-exception", "resolve-exception"].includes(command.command)) {
      this.require(
        task.state !== "blocked" &&
          task.action?.body &&
          (task.action.body as TaskCommand).command === command.command,
        "Command is not allowed in this task state",
      );
    }
    this.audit = {
      actor,
      request_id: command.request_id,
      reason: command.reason,
    };
    task.last_request_id = command.request_id;
    task.revision++;
    const oldAction = task.action;
    task.action = null;
    if (command.command === "confirm-movement") {
      if (this.pool && command.step === "return") {
        this.require(
          this.pool.owns(load, task.slot_id, task.tote_id) &&
            tote.location === "TRANSIT:" + crane.id,
          "Check the scanned destination and tote before placement",
        );
        if (cycle.kind === "refill")
          this.require(
            task.confirmed_micro === task.requested_micro,
            "Missing verified replacement",
          );
      }
      this.require(
        command.step === (oldAction!.body as Row).step,
        "Unexpected movement step",
      );
      cycle.waiting = false;
      task.state =
        command.step === "pickup"
          ? "travelling_to_station"
          : command.step === "return"
            ? "completed"
            : "awaiting_verification";
      this.phase(crane);
      if (command.step === "station_arrival") this.beginVerification(crane);
    } else if (command.command === "verify-stock") {
      const observed = this.quantity(command.observed_quantity);
      if (observed !== tote.quantity) {
        task.resume_state = "awaiting_verification";
        task.state = "blocked";
        task.exception = `Stock discrepancy: observed ${exactQuantity(observed)}, expected ${exactQuantity(tote.quantity)}`;
        this.log(
          "STOCK_DISCREPANCY",
          load,
          observed,
          0,
          0,
          0,
          null,
          tote.location,
          tote.location,
          crane.id,
          cycle.id,
        );
      } else {
        task.verified_micro = observed;
        task.state = cycle.kind === "pick" ? "picking" : "replenishing";
        cycle.waiting = false;
        const phase = cycle.phases[cycle.index];
        phase.start = this.now;
        phase.end = this.now + this.settings.picking_seconds;
        this.push({ type: "phase", at: phase.end, id: crane.id });
        this.log(
          "STOCK_VERIFIED",
          load,
          observed,
          0,
          0,
          0,
          null,
          tote.location,
          tote.location,
          crane.id,
          cycle.id,
        );
      }
    } else if (command.command === "confirm-pick") {
      this.require(
        task.verified_micro === tote.quantity,
        "Stock must be verified before picking",
      );
      this.require(
        Array.isArray(command.lines) && command.lines.length > 0,
        "Provide picked order lines",
      );
      const seen = new Set<number>();
      const picked = command.lines.map((line) => {
        const requested = task.lines.find(
          (l) => l.source_row === line.source_row,
        );
        this.require(
          requested && !seen.has(line.source_row),
          "Unknown or duplicate order line",
        );
        seen.add(line.source_row);
        const quantity = this.quantity(line.picked_quantity);
        this.require(
          quantity <= requested.requested_micro,
          "Picked quantity exceeds reservation",
        );
        return { source_row: line.source_row, quantity };
      });
      const total = picked.reduce((n, l) => safeSum(n, l.quantity), 0);
      this.require(
        total <= tote.reserved &&
          this.quantity(command.remaining_quantity) === tote.quantity - total,
        "Remaining tote quantity does not reconcile with picking",
      );
      task.before_micro = tote.quantity;
      tote.revision++;
      for (const pick of picked) {
        const line = cycle.group!.lines.find(
          (l) => l.source_row === pick.source_row,
        )!;
        tote.quantity -= pick.quantity;
        this.storage[load.sku] -= pick.quantity;
        line.remaining -= pick.quantity;
        this.totals.outbound = safeSum(this.totals.outbound, pick.quantity);
        if (pick.quantity)
          this.log(
            "ORDER_OUT",
            load,
            pick.quantity,
            -pick.quantity,
            -pick.quantity,
            0,
            line,
            tote.location,
            `STORE:${line.store}`,
            crane.id,
            cycle.id,
          );
        this.sink.line(
          line.source_row,
          pick.quantity,
          line.remaining ? "pending" : "completed",
        );
        if (!line.remaining) this.totals.completed++;
      }
      while (
        cycle.group!.index < cycle.group!.lines.length &&
        cycle.group!.lines[cycle.group!.index].remaining === 0
      )
        cycle.group!.index++;
      tote.reserved = 0;
      task.confirmed_micro = total;
      task.after_micro = tote.quantity;
      task.state = "returning";
      this.log(
        "RESERVATION_RELEASED",
        load,
        task.requested_micro,
        0,
        0,
        0,
        null,
        tote.location,
        tote.location,
        crane.id,
        cycle.id,
      );
      if (this.pool && tote.quantity === 0) {
        task.state = "awaiting_empty_removal";
        this.setAction(crane, "confirm-empty", { observed_quantity: "0" });
      } else {
        const prep = this.preparing[load.id];
        if (prep?.quantity) {
          this.supplyLots[load.sku].find((b) => b.lot === prep.lot)!.reserved -=
            prep.quantity;
          this.supplyReserved[load.sku] -= prep.quantity;
          this.supplyRevisions[load.sku]++;
          this.log(
            "SUPPLY_RESERVATION_RELEASED",
            load,
            prep.quantity,
            0,
            0,
            0,
            prep.cause,
            "RECEIVING",
            "RECEIVING",
            crane.id,
            cycle.id,
            "Partial pick",
            load.sku,
            prep.lot,
          );
        }
        delete this.preparing[load.id];
        if (!this.byCrane.get(crane.id)!.manual)
          this.move(crane, `TRANSIT:${crane.id}`, "WORKSTATION_DEPARTURE");
        cycle.waiting = false;
        this.phase(crane);
        if (this.storage[load.sku] < this.model.buffers[load.sku])
          this.refill(load.sku, cycle.group!.lines.at(-1)!);
      }
    } else if (command.command === "confirm-empty") {
      this.require(
        this.pool &&
          tote.quantity === 0 &&
          this.quantity(command.observed_quantity) === 0,
        "Confirm an empty tote before removal",
      );
      this.move(crane, "EMPTY_POOL", "EMPTY_REMOVED");
      this.pool.remove(load);
      crane.refills.push(
        this.preparing[load.id] ?? {
          load: load.id,
          ready: 0,
          external: false,
          cause: cycle.group!.lines.at(-1)!,
        },
      );
      delete this.preparing[load.id];
      this.phase(crane, true);
    } else if (
      command.command === "confirm-refill" ||
      command.command === "confirm-replacement"
    ) {
      if (command.command === "confirm-replacement") {
        this.require(
          this.pool?.owns(load, task.slot_id, task.tote_id),
          "Replacement slot reservation changed",
        );
        this.require(
          this.pool &&
            command.lot === task.lot &&
            command.lot === cycle.refill?.lot,
          "Verify the reserved lot",
        );
        this.require(
          Number.isFinite(command.gross_weight_kg) &&
            command.gross_weight_kg > 0 &&
            (task.mode !== "asrs" ||
              command.gross_weight_kg <=
                Number(this.pool.plan.machine.max_item_weight ?? Infinity) +
                  1e-9),
          "Gross weight outside machine limits",
        );
        this.require(
          this.pool &&
            command.previous_tote_id === task.previous_tote_id &&
            command.previous_tote_id !== task.tote_id &&
            !this.pool.get(load).placed &&
            tote.quantity === 0 &&
            this.quantity(command.added_quantity) === task.requested_micro &&
            this.supplyReserved[load.sku] >= task.requested_micro,
          "Invalid replacement tote or quantity",
        );
      } else
        this.require(
          task.verified_micro === tote.quantity,
          "Stock must be verified before refilling",
        );
      this.require(
        command.source_position_id === `RECEIVING:${load.sku}` &&
          command.expected_source_revision ===
            (this.supplyRevisions[load.sku] ?? 1),
        "Wrong supply position or stale supply revision",
      );
      const quantity = this.quantity(command.added_quantity);
      this.require(
        (quantity > 0 || task.requested_micro === 0) &&
          quantity <= task.requested_micro &&
          quantity <= (this.receiving[load.sku] ?? 0),
        "Insufficient reserved supply",
      );
      this.require(
        tote.quantity + quantity <= load.initial &&
          (command.command === "confirm-replacement" ||
            this.quantity(command.resulting_quantity) ===
              tote.quantity + quantity),
        "Refill exceeds tote capacity or count does not reconcile",
      );
      task.before_micro = tote.quantity;
      task.supply_before_micro = this.receiving[load.sku];
      if (this.pool) {
        const lot = this.supplyLots[load.sku].find(
          (b) => b.lot === cycle.refill?.lot,
        );
        this.require(
          lot && lot.reserved >= quantity && lot.quantity >= quantity,
          "Insufficient reserved lot",
        );
        lot.reserved -= quantity;
        lot.quantity -= quantity;
        if (!lot.quantity)
          this.supplyLots[load.sku] = this.supplyLots[load.sku].filter(
            (b) => b.quantity,
          );
      }
      this.receiving[load.sku] -= quantity;
      task.supply_after_micro = this.receiving[load.sku];
      this.supplyReserved[load.sku] -= task.requested_micro;
      this.supplyRevisions[load.sku]++;
      tote.quantity += quantity;
      tote.revision++;
      this.storage[load.sku] = safeSum(this.storage[load.sku], quantity);
      task.confirmed_micro = quantity;
      task.after_micro = tote.quantity;
      task.state = "returning";
      if (quantity && !this.pool) this.totals.replenishments++;
      this.log(
        this.pool ? "REPLACEMENT_PACKED" : "REFILL_CONFIRMED",
        load,
        quantity,
        0,
        quantity,
        -quantity,
        cycle.refill!.cause,
        "RECEIVING",
        tote.location,
        crane.id,
        cycle.id,
      );
      this.log(
        "SUPPLY_RESERVATION_RELEASED",
        load,
        task.requested_micro,
        0,
        0,
        0,
        cycle.refill!.cause,
        "RECEIVING",
        tote.location,
        crane.id,
        cycle.id,
      );
      this.move(crane, `TRANSIT:${crane.id}`, "WORKSTATION_DEPARTURE");
      cycle.waiting = false;
      this.phase(crane);
    } else if (command.command === "report-exception") {
      this.require(task.state !== "blocked", "Task is already blocked");
      if (
        typeof command.code !== "string" ||
        !command.code.trim() ||
        command.code.length > 120
      )
        throw new Error("Provide an exception code up to 120 characters");
      task.resume_state = task.state;
      task.blocked_at = this.now;
      task.state = "blocked";
      task.exception = String(command.code || command.reason);
      task.action = oldAction;
      crane.position = phasePosition(
        cycle.phases[cycle.index],
        this.now,
        this.settings.axes,
      );
      this.cancelPhase(crane);
      cycle.waiting = true;
      this.log(
        "TASK_BLOCKED",
        load,
        0,
        0,
        0,
        0,
        null,
        tote.location,
        tote.location,
        crane.id,
        cycle.id,
      );
    } else if (command.command === "resolve-exception") {
      this.require(task.state === "blocked", "Task is not blocked");
      if (command.resolution === "adjust_count") {
        this.require(
          this.pool
            ? cycle.kind === "pick" &&
                task.resume_state === "awaiting_verification" &&
                (task.mode === "manual" || tote.location === task.station_id)
            : tote.location === task.station_id,
          "Count adjustments require the tote at its station",
        );
        const observed = this.quantity(command.observed_quantity);
        this.require(
          observed <= load.initial,
          "Observed count exceeds tote capacity",
        );
        const delta = observed - tote.quantity;
        task.before_micro = tote.quantity;
        task.after_micro = observed;
        tote.quantity = observed;
        tote.revision++;
        this.storage[load.sku] = safeSum(this.storage[load.sku], delta);
        this.totals.adjustments = safeSum(this.totals.adjustments, delta);
        this.log(
          "COUNT_ADJUSTMENT",
          load,
          Math.abs(delta),
          delta,
          delta,
          0,
          null,
          tote.location,
          tote.location,
          crane.id,
          cycle.id,
        );
        if (cycle.kind === "pick") {
          const previousReservation = tote.reserved;
          let available = observed;
          for (const line of task.lines) {
            line.requested_micro = Math.min(line.requested_micro, available);
            available -= line.requested_micro;
          }
          task.requested_micro = observed - available;
          tote.reserved = task.requested_micro;
          this.log(
            "RESERVATION_RELEASED",
            load,
            previousReservation - tote.reserved,
            0,
            0,
            0,
            null,
            tote.location,
            tote.location,
            crane.id,
            cycle.id,
          );
        } else {
          const reduced = Math.min(
            task.requested_micro,
            load.initial - observed,
          );
          this.supplyReserved[load.sku] -= task.requested_micro - reduced;
          this.log(
            "SUPPLY_RESERVATION_RELEASED",
            load,
            task.requested_micro - reduced,
            0,
            0,
            0,
            null,
            "RECEIVING",
            tote.location,
            crane.id,
            cycle.id,
          );
          task.requested_micro = cycle.refill!.quantity = reduced;
          this.supplyRevisions[load.sku]++;
        }
        this.beginVerification(crane);
      } else {
        this.require(
          command.resolution === "retry",
          "Choose retry or adjust_count",
        );
        task.state = task.resume_state || "awaiting_verification";
        if (oldAction)
          this.setAction(
            crane,
            (oldAction.body as TaskCommand).command,
            oldAction.body,
          );
        else if (
          tote.location === task.station_id ||
          (task.mode === "manual" &&
            task.resume_state === "awaiting_verification")
        )
          this.beginVerification(crane);
        else {
          cycle.waiting = false;
          const delay = this.now - (task.blocked_at ?? this.now);
          cycle.phases[cycle.index].start += delay;
          cycle.phases[cycle.index].end += delay;
          this.push({
            type: "phase",
            at: Math.max(this.now, cycle.phases[cycle.index].end),
            id: crane.id,
          });
        }
      }
      task.exception = "";
      task.blocked_at = undefined;
      this.log(
        "EXCEPTION_RESOLVED",
        load,
        0,
        0,
        0,
        0,
        null,
        tote.location,
        tote.location,
        crane.id,
        cycle.id,
      );
    }
    if (this.tasks[task.id]) this.saveTask(task);
    this.dispatch();
    const result = {
      task_id: task.id,
      state: task.state,
      task_revision: task.revision,
      tote_id: task.tote_id,
      tote_revision: tote.revision,
      tote_quantity: exactQuantity(tote.quantity),
      confirmed_quantity: exactQuantity(task.confirmed_micro),
      event_sequence: this.eventId,
    };
    this.audit = {};
    return result;
  }
  receipt(command: ReceiptCommand, actor: string): ReceiptResult {
    this.require(this.workflow, "Receipts require a confirmation run");
    this.require(
      typeof command.sku === "string" &&
        command.sku.length > 0 &&
        command.sku.length <= 120 &&
        typeof command.source_reference === "string" &&
        command.source_reference.length > 0 &&
        command.source_reference.length <= 500,
      "SKU and source reference are required (maximum 120/500 characters)",
    );
    const sku = command.sku,
      revision = this.supplyRevisions[sku] ?? 1;
    this.require(
      command.expected_source_revision === revision,
      "Stale supply revision",
    );
    this.require(
      !command.source_position_id ||
        command.source_position_id === `RECEIVING:${sku}`,
      "Wrong supply position",
    );
    const quantity = this.quantity(command.quantity);
    this.require(quantity > 0, "Receipt quantity must be positive");
    this.require(
      !command.kind || ["receipt", "return"].includes(command.kind),
      "Invalid receipt kind",
    );
    const lot = command.lot ?? "RESERVE";
    this.require(
      typeof lot === "string" && lot.trim() !== "" && lot.length <= 120,
      "Invalid receipt lot",
    );
    let source: SimulationOrder | null = null;
    if (command.kind === "return") {
      source =
        this.dates
          .flatMap((d) => this.orders(d))
          .find((l) => l.source_row === command.source_row) ?? null;
      this.require(
        source &&
          source.sku === sku &&
          source.quantity_micro === -quantity &&
          command.verified === true,
        "Return must match a verified negative source row",
      );
      const pending = Object.values(this.returnActions).find(
        (a) => (a.body as ReceiptCommand).source_row === command.source_row,
      );
      this.require(
        pending,
        "Return has already been received or was not released",
      );
      delete this.returnActions[
        Object.keys(this.returnActions).find(
          (key) => this.returnActions[key] === pending,
        )!
      ];
      this.totals.return_quantity = safeSum(
        this.totals.return_quantity,
        quantity,
      );
      this.totals.returned++;
      this.sink.line(source.source_row, quantity, "returned");
    } else this.totals.inbound = safeSum(this.totals.inbound, quantity);
    this.audit = {
      actor,
      request_id: command.request_id,
      reason: command.reason,
    };
    if (this.pool) {
      const batches = (this.supplyLots[sku] ??= []);
      const batch = batches.find((b) => b.lot === lot);
      if (batch) batch.quantity = safeSum(batch.quantity, quantity);
      else batches.push({ lot, quantity, reserved: 0 });
      this.audit.lot = lot;
    }
    this.receiving[sku] = safeSum(this.receiving[sku] ?? 0, quantity);
    this.supplyRevisions[sku] = revision + 1;
    this.log(
      source ? "RETURN_IN" : "RECEIPT_IN",
      null,
      quantity,
      quantity,
      0,
      quantity,
      source,
      command.source_reference,
      "RECEIVING",
      "",
      "",
      "",
      sku,
    );
    delete this.audit.lot;
    if (source || (this.storage[sku] ?? 0) < (this.model.buffers[sku] ?? 0))
      this.refill(sku, source, false);
    this.dispatch();
    const result = {
      source_position_id: `RECEIVING:${sku}`,
      quantity: exactQuantity(this.receiving[sku]),
      source_revision: this.supplyRevisions[sku],
      event_sequence: this.eventId,
    };
    this.audit = {};
    return result;
  }
  checkpoint(): Row {
    const compact = (group: Group) => ({
      ...group,
      lines: group.lines.map((line) => [line.source_row, line.remaining]),
    });
    return {
      version: this.workflow ? 3 : 2,
      utilization: this.utilization.snapshot(),
      workflow: this.workflow,
      pool: this.pool?.state,
      preparing: this.preparing,
      supply_lots: this.supplyLots,
      tasks: this.tasks,
      supply_reserved: this.supplyReserved,
      supply_revisions: this.supplyRevisions,
      return_actions: this.returnActions,
      load_revisions: this.model.loads.map((l) => this.loads[l.id].revision),
      load_reserved: this.model.loads.map((l) => this.loads[l.id].reserved),
      now: this.now,
      events: this.events,
      sequence: this.sequence,
      eventId: this.eventId,
      cycleId: this.cycleId,
      loads: this.model.loads.map((load) => [
        this.loads[load.id].quantity,
        this.loads[load.id].location === load.address
          ? ""
          : this.loads[load.id].location,
      ]),
      storage: this.storage,
      receiving: this.receiving,
      cranes: this.cranes.map((crane) => ({
        ...crane,
        queue: crane.queue.map(compact),
        cycle: crane.cycle
          ? {
              ...crane.cycle,
              group: crane.cycle.group ? compact(crane.cycle.group) : undefined,
            }
          : null,
      })),
      totals: this.totals,
    };
  }
  snapshot(): Row {
    const onhand = safeSum(
      Object.values(this.storage).reduce(safeSum, 0),
      Object.values(this.receiving).reduce(safeSum, 0),
    );
    if (
      BigInt(onhand) !==
      BigInt(this.totals.opening) +
        BigInt(this.totals.inbound) +
        BigInt(this.totals.return_quantity) +
        BigInt(this.totals.adjustments) -
        BigInt(this.totals.outbound)
    )
      throw new Error("Stock conservation failed");
    return {
      now: this.now,
      simulation_time_local: this.timestamp(),
      totals: this.totals,
      onhand_micro: onhand,
      empty_totes: this.pool?.state.empty,
      supply_lots: this.pool && this.supplyLots,
      placements:
        this.pool &&
        this.model.loads.map((l) => {
          const h = this.pool!.get(l);
          return [h.slot, h.barcode, h.placed];
        }),
      exchanges:
        this.pool &&
        this.cranes.flatMap((c) =>
          c.refills.map((r) => {
            const load = this.byLoad.get(r.load)!;
            return {
              load_id: load.id,
              sku: load.sku,
              ...this.pool!.identity(load),
              required_micro: load.initial,
              waiting_for: !r.quantity
                ? "supply"
                : r.ready > this.now
                  ? "preparation"
                  : this.pool!.get(load).slot === null
                    ? "eligible slot or tote"
                    : "transport",
            };
          }),
        ),
      pending_events: this.events.length,
      event_sequence: this.eventId,
      tasks: Object.values(this.tasks),
      supply: this.supply(),
      pending_actions: this.actions(),
      waiting_for_supply: this.workflow
        ? this.cranes.reduce(
            (n, c) => n + c.refills.filter((r) => !r.quantity).length,
            0,
          )
        : 0,
      cranes: this.cranes.map((c) => {
        const cycle = c.cycle,
          phase = cycle?.phases[cycle.index];
        return {
          id: c.id,
          workstation: this.byCrane.get(c.id)!.workstation,
          manual: this.byCrane.get(c.id)!.manual,
          home: this.byCrane.get(c.id)!.home,
          position:
            cycle && this.workflow && this.taskFor(c).state === "blocked"
              ? c.position
              : phase
                ? phasePosition(phase, this.now, this.settings.axes)
                : c.position,
          phase:
            cycle && this.workflow && this.taskFor(c).state === "blocked"
              ? undefined
              : phase,
          task_id:
            cycle && this.workflow ? this.taskId(cycle.id, cycle.kind) : "",
          stage:
            (cycle && this.workflow
              ? this.tasks[this.taskId(cycle.id, cycle.kind)]?.state
              : undefined) ??
            phase?.stage ??
            (c.queue.length || c.refills.length
              ? this.workflow
                ? "waiting_for_supply"
                : "awaiting_replenishment"
              : "idle"),
          tote_id:
            cycle && this.pool
              ? this.pool.get(this.byLoad.get(cycle.load)!).barcode
              : cycle?.load,
          loaded:
            cycle && this.pool
              ? this.loads[cycle.load].location.startsWith("TRANSIT:")
              : cycle && this.workflow
                ? this.loads[cycle.load].location !==
                  this.byLoad.get(cycle.load)!.address
                : (phase?.loaded ?? false),
          load_id: cycle?.load ?? "",
          sku: cycle ? this.byLoad.get(cycle.load)!.sku : "",
          kind: cycle?.kind ?? "",
          queue: c.queue.length,
          pending_refills: c.refills.length,
          cycles: c.cycles,
          busy_seconds: c.busy + (cycle ? this.now - cycle.start : 0),
        };
      }),
    };
  }
}
