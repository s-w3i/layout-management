import {
  buildPutawayModel,
  replenishmentStrategy,
  validateZoneModes,
} from "../shared/putaway.js";
import { parentPort, workerData } from "node:worker_threads";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { AsrsDatabase, reviewId } from "./asrs-database.js";
import { AsrsEngine } from "./asrs-engine.js";
import {
  asrsSettings,
  asrsEngineVersion,
  simulationDates,
  safeSum,
  type AsrsModel,
  type SimulationOrder,
} from "../shared/asrs.js";
import { scaledQuantity, exactQuantity } from "../shared/inventory.js";
import {
  WorkflowConflict,
  type TaskCommand,
  type ReceiptCommand,
} from "../shared/asrs-workflow.js";
import { canonicalJson } from "./database.js";
import type { Row } from "../shared/model.js";

function commandHash(task: string, route: string, body: Row) {
  return createHash("sha256")
    .update(canonicalJson({ task, route, body }))
    .digest("hex");
}

export async function warehouseRead(
  source: Row,
  path: string,
  signal?: AbortSignal,
) {
  const response = await fetch(source.base_url + path, {
    headers: { Authorization: `Bearer ${source.token}` },
    redirect: "error",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
      : AbortSignal.timeout(15000),
  });
  if (Number(response.headers.get("content-length")) > 128 * 1024 * 1024)
    throw new Error("Warehouse API response is too large");
  const text = await response.text();
  if (text.length > 128 * 1024 * 1024)
    throw new Error("Warehouse API response is too large");
  let result: any;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(
      "Warehouse API returned a non-JSON response; check the deployment URL",
    );
  }
  if (!response.ok)
    throw new Error(
      `Warehouse API (${response.status}): ${result.error ?? response.statusText}`,
    );
  return result;
}

export class AsrsService {
  private database: AsrsDatabase;
  private engine: AsrsEngine | null = null;
  private active = "";
  private config: Row = {};
  private timer: ReturnType<typeof setTimeout> | undefined;
  private anchorWall = 0;
  private anchorSim = 0;
  private runningWall = 0;
  private wallBefore = 0;
  private lastSave = 0;
  private preparing: { id: string; controller: AbortController } | null = null;
  constructor(path: string) {
    this.database = new AsrsDatabase(path);
    try {
      this.database.claimRuntime();
    } catch (error) {
      this.database.db.close();
      throw error;
    }
    this.database.recover();
  }
  list() {
    return this.database.list();
  }
  deleteRun(id: string) {
    if (id === this.active || id === this.preparing?.id)
      throw Object.assign(new Error("Wait for the simulation to finish stopping."), { status: 409 });
    return this.database.deleteRun(id);
  }
  create(config: Row) {
    const settings = asrsSettings(config.settings);
    const selection = {
      mode: config.selection?.mode,
      dates: config.selection?.dates,
      months: config.selection?.months,
    };
    const executionMode = config.execution_mode ?? "simulated";
    if (!["simulated", "external"].includes(executionMode))
      throw new Error("Choose simulated or external execution");
    if (
      config.supply_stock !== undefined &&
      (!config.supply_stock ||
        typeof config.supply_stock !== "object" ||
        Array.isArray(config.supply_stock))
    )
      throw new Error("Supply stock must be a SKU-to-decimal-quantity object");
    const supplyStock =
      config.supply_stock === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(config.supply_stock).map(([sku, value]) => {
              if (!sku || sku.length > 120 || typeof value !== "string")
                throw new Error(
                  "Supply stock requires SKU keys and decimal quantity strings",
                );
              return [sku, scaledQuantity(value)];
            }),
          );
    const mode = config.run_mode ?? "once";
    if (!["once", "live", "repeat"].includes(mode))
      throw new Error("Choose once, live or repeat");
    return this.database.create({
      run_mode: mode,
      replenishment_strategy: replenishmentStrategy(
        config.replenishment_strategy,
      ),
      zone_modes: validateZoneModes(config.zone_modes),
      name: String(config.name || "ASRS simulation").slice(0, 120),
      warehouse_id: String(config.warehouse_id || ""),
      dataset_id: String(config.dataset_id || ""),
      source_url: config.source_url,
      selection,
      settings,
      execution_mode: executionMode,
      supply_stock: supplyStock,
    });
  }
  async prepare(id: string, source: Row) {
    if (this.preparing)
      throw new Error("A simulation is already being prepared");
    const controller = new AbortController();
    this.preparing = { id, controller };
    try {
      const r = this.database.required(id),
        config = JSON.parse(r.config_json);
      const release = await warehouseRead(
        source,
        `/api/v1/warehouses/${encodeURIComponent(config.warehouse_id)}/published`,
        controller.signal,
      );
      const { checksum, ...bundle } = release;
      if (
        createHash("sha256").update(canonicalJson(bundle)).digest("hex") !==
        checksum
      )
        throw new Error("Published release checksum verification failed");
      if (release.warehouse_id !== config.warehouse_id)
        throw new Error("Published release belongs to another warehouse");
      const model = buildPutawayModel(
        release,
        config.settings,
        config.replenishment_strategy,
        config.zone_modes,
      );
      config.zone_modes = Object.fromEntries(
        Object.entries(model.putaway!.zones).map(([z, { mode }]) => [z, mode]),
      );
      const calendar = await warehouseRead(
        source,
        `/api/v1/datasets/${encodeURIComponent(config.dataset_id)}/calendar`,
        controller.signal,
      );
      if (!calendar.raw_count)
        throw new Error(
          "This history contains aggregates only. Reimport the original order file to retain order-line quantities and references",
        );
      const dates = simulationDates(calendar.dates, config.selection),
        wanted = new Set(dates),
        digest = createHash("sha256");
      let after = 0,
        count = 0,
        reviewLines = 0,
        quantityTotal = 0;
      const sampleSupply: Record<string, number> = Object.create(null);
      const eligible = new Set(
        model.loads.filter((l) => l.initial > 0).map((l) => l.sku),
      );
      while (true) {
        controller.signal.throwIfAborted();
        const page = await warehouseRead(
          source,
          `/api/v1/datasets/${encodeURIComponent(config.dataset_id)}/line-feed?after=${after}&limit=5000&start=${dates[0]}&end=${dates.at(-1)}`,
          controller.signal,
        );
        if (!Array.isArray(page.rows) || page.rows.length > 5000)
          throw new Error("Warehouse API returned an invalid order-line page");
        const rows: SimulationOrder[] = [];
        let previous = after;
        for (const line of page.rows) {
          if (
            !Number.isSafeInteger(line.source_row) ||
            line.source_row <= previous
          )
            throw new Error(
              "Order-line cursor must increase strictly; duplicate or changed source data",
            );
          previous = line.source_row;
          if (!wanted.has(line.date)) continue;
          let quantity: number;
          try {
            quantity = scaledQuantity(String(line.quantity_ea), true);
          } catch (e) {
            throw new Error(
              `Source row ${line.source_row}: ${(e as Error).message}`,
            );
          }
          quantityTotal = safeSum(quantityTotal, Math.abs(quantity));
          const row: SimulationOrder = {
            source_row: line.source_row,
            date: line.date,
            sku: String(line.sku),
            store: String(line.store ?? ""),
            quantity_micro: quantity,
            source_time: String(line.source_time ?? ""),
            uom: String(line.uom ?? ""),
            order_reference: String(line.order_reference ?? ""),
          };
          if (!row.sku)
            throw new Error(`Source row ${line.source_row} has no SKU`);
          if (quantity > 0 && !eligible.has(row.sku)) reviewLines++;
          if (quantity > 0 && eligible.has(row.sku))
            sampleSupply[row.sku] = safeSum(
              sampleSupply[row.sku] ?? 0,
              quantity,
            );
          rows.push(row);
          digest.update(canonicalJson(row) + "\n");
        }
        if (rows.length) this.database.appendOrders(id, rows);
        count += rows.length;
        this.database.status(
          id,
          "preparing",
          `Copied ${count.toLocaleString()} selected order lines through the warehouse API`,
        );
        if (page.done === true) break;
        if (
          !page.rows.length ||
          !Number.isSafeInteger(page.next_after) ||
          page.next_after !== previous ||
          previous <= after
        )
          throw new Error(
            "Warehouse API order-line pagination did not advance",
          );
        after = previous;
      }
      if (!count)
        throw new Error("No retained order lines exist for the selected dates");
      controller.signal.throwIfAborted();
      if (
        config.run_mode === "repeat" &&
        !model.loads.some((l) => sampleSupply[l.sku] > 0)
      ) {
        // Route the first wave once. Avoid creating an unlimited backlog of
        // human work when the template has no executable picks at all.
        config.run_mode = "live";
        model.warnings.push(
          "No eligible picks in this wave. Automatic repeats are disabled. Live orders are still accepted.",
        );
      }
      Object.assign(config, {
        dates,
        wave: 1,
        input_line_count: count,
        initial_review_lines: reviewLines,
        input_checksum: digest.digest("hex"),
        release_id: release.id,
        release_version: release.version,
        engine_version: asrsEngineVersion,
        release_checksum: checksum,
        warehouse_name: release.warehouse.name,
        time_zone: release.warehouse.time_zone,
        wall_seconds: 0,
        supply_origin:
          config.supply_stock === undefined
            ? config.run_mode === "repeat" &&
              config.execution_mode === "simulated"
              ? "Sample reserve and simulated supplier deliveries"
              : "Generated sample supply from selected positive demand"
            : "Configured opening supply",
        workflow: {
          run_id: id,
          initial_last_row: this.database.lastRow(id),
          execution_mode: config.execution_mode,
          supply_stock: Object.fromEntries(
            [
              ...new Set([
                ...model.loads.map((l) => l.sku),
                ...Object.keys(sampleSupply),
                ...Object.keys(config.supply_stock ?? {}),
              ]),
            ].map((sku) => [
              sku,
              (config.supply_stock ?? sampleSupply)[sku] ?? 0,
            ]),
          ),
        },
      });
      this.database.transaction(() => {
        this.database.init(id, release, model);
        this.database.config(id, config);
        const engine = new AsrsEngine(
          model,
          dates,
          config.settings,
          (day) => this.database.orders(id, day, config.wave_start),
          this.database.sink(id),
          undefined,
          config.workflow,
        );
        this.database.save(
          id,
          engine.checkpoint(),
          this.summary(engine, config, 0),
        );
        this.database.status(
          id,
          "ready",
          "Ready: published release pinned and opening stock recorded. Start when ready",
        );
      });
      return this.database.run(id);
    } catch (e) {
      if (this.database.required(id).status !== "stopped")
        this.database.status(id, "failed", (e as Error).message);
      throw e;
    } finally {
      this.preparing = null;
    }
  }
  private summary(engine: AsrsEngine, config: Row, wall: number) {
    return {
      ...engine.snapshot(),
      load_quantities: engine.model.loads.map(
        (l) => engine.loads[l.id].quantity,
      ),
      wall_seconds: wall,
      lines_per_second:
        wall > 0
          ? (engine.totals.completed +
              engine.totals.returned +
              engine.totals.zero +
              engine.totals.unfulfilled) /
            wall
          : 0,
      input_line_count: config.input_line_count,
      time_zone: config.time_zone,
      requested_speed: config.settings.speed,
    };
  }
  private wall() {
    return this.wallBefore + (performance.now() - this.runningWall) / 1000;
  }
  private persist() {
    if (!this.engine) return;
    this.config.wall_seconds = this.wall();
    this.database.save(
      this.active,
      this.engine.checkpoint(),
      this.summary(this.engine, this.config, this.config.wall_seconds),
      this.config,
    );
    this.lastSave = performance.now();
  }
  private repeatWave() {
    const engine = this.engine!,
      config = this.config;
    const first = this.database.lastRow(this.active) + 1;
    const rows: SimulationOrder[] = config.dates.flatMap((day: string) =>
      this.database.orders(
        this.active,
        day,
        0,
        config.workflow.initial_last_row,
      ),
    );
    config.wave++;
    config.wave_start = first;
    rows.forEach((r, i) => {
      r.source_row = safeSum(first, i);
      r.order_reference = "W" + config.wave + "/" + r.order_reference;
    });
    this.database.insertOrders(this.active, rows);
    // Simulated sample supplier replaces consumed reserve stock only.
    // Configured stock and external stations require actual receipt commands.
    if (
      config.supply_stock === undefined &&
      config.execution_mode === "simulated"
    ) {
      for (const [sku, opening] of Object.entries<number>(
        config.workflow.supply_stock,
      )) {
        const added = opening - (engine.receiving[sku] ?? 0);
        if (added > 0)
          engine.receipt(
            {
              sku,
              quantity: exactQuantity(added),
              request_id: "sample:" + config.wave + ":" + sku,
              source_reference: "Sample delivery for wave " + config.wave,
              reason: "Restore finite sample reserve between waves",
              expected_source_revision: engine.supplyRevisions[sku] ?? 1,
            },
            "simulated supplier",
          );
      }
    }
    config.input_line_count += rows.length;
    config.next_wave_at = undefined;
    engine.enqueue(rows);
  }
  private loop = () => {
    if (!this.engine || !this.active) return;
    const engine = this.engine,
      lastReading = engine.utilization.state.summary,
      began = performance.now(),
      speed = engine.settings.speed,
      target =
        speed === "max"
          ? Infinity
          : this.anchorSim + ((began - this.anchorWall) * speed) / 1000;
    const continuous = ["live", "repeat"].includes(this.config.run_mode);
    let changed = false;
    try {
      this.database.transaction(() => {
        // At higher rates a wall-clock HTTP poll would delay confirmations
        // by many simulated seconds. Execute the same station commands at
        // their scheduled event time, in the checkpoint transaction.
        const record =
          speed !== 1 && this.config.execution_mode === "simulated"
            ? this.database.simulatedRecorder(this.active)
            : null;
        const deadline = began + (speed === "max" ? 350 : 80);
        while (!engine.finished && performance.now() < deadline) {
          const action = record && engine.readyAction();
          if (record && action) {
            const actor = "simulated station";
            const route =
              action.route === "receipts"
                ? "receipts"
                : (action.body as TaskCommand).command;
            const hash = commandHash(action.task_id, route, action.body);
            const result =
              route === "receipts"
                ? engine.receipt(action.body as ReceiptCommand, actor)
                : engine.command(
                    action.task_id,
                    action.body as TaskCommand,
                    actor,
                  );
            record(action, hash, result, actor);
            engine.refreshActions();
            changed = true;
            continue;
          }
          // Infinity means waiting for stock, external input or a new wave.
          if (!Number.isFinite(engine.nextTime) || engine.nextTime > target)
            break;
          engine.step();
          if (record) engine.refreshActions();
          changed = true;
        }
        if (
          Number.isFinite(target) &&
          target > engine.now &&
          target < engine.nextTime &&
          (!engine.finished || continuous)
        )
          engine.advanceClock(target);
        if (
          this.config.run_mode === "repeat" &&
          this.config.execution_mode === "simulated" &&
          this.config.supply_stock === undefined
        ) {
          for (const { sku, quantity } of engine.missingDeliveries()) {
            const delivery = (this.config.delivery =
              (this.config.delivery ?? 0) + 1);
            engine.receipt(
              {
                sku,
                quantity: exactQuantity(quantity),
                request_id: "sample-delivery:" + delivery,
                reason: "Simulated supplier covers an incomplete reserve tote",
                source_reference: "Sample delivery " + delivery,
                expected_source_revision: engine.supplyRevisions[sku] ?? 1,
              },
              "simulated supplier",
            );
            changed = true;
          }
        }
        if (engine.finished && this.config.run_mode === "repeat") {
          this.config.next_wave_at ??= engine.now + 1;
          if (speed === "max" && engine.now < this.config.next_wave_at)
            engine.advanceClock(this.config.next_wave_at);
          if (engine.now >= this.config.next_wave_at) {
            this.repeatWave();
            changed = true;
          }
        }
        if (changed) engine.refreshActions();
        if (
          changed ||
          lastReading !== engine.utilization.state.summary ||
          performance.now() - this.lastSave >= 500 ||
          (engine.finished && !continuous)
        )
          this.persist();
        if (engine.finished && !continuous)
          this.database.status(
            this.active,
            engine.totals.unfulfilled
              ? "completed_with_shortages"
              : "completed",
            engine.totals.unfulfilled
              ? "Machine work complete. Unfulfilled lines were sent to human review."
              : "Completed; all selected source lines accounted for",
          );
      }, speed !== 1);
      if (engine.finished && !continuous) {
        this.engine = null;
        this.active = "";
        return;
      }
      const due = Number.isFinite(engine.nextTime) && engine.nextTime <= target;
      this.timer = setTimeout(this.loop, due ? 0 : 15);
    } catch (e) {
      this.restore();
      this.database.status(
        this.active,
        "failed",
        `Run stopped: ${(e as Error).message}. Committed stock-flow records remain available`,
      );
      this.engine = null;
      this.active = "";
    }
  };
  control(id: string, command: Row) {
    const run = this.database.run(id);
    if (command.action === "stop" && run.status === "preparing") {
      this.preparing?.controller.abort();
      this.database.status(id, "stopped", "Preparation stopped");
      return this.database.run(id);
    }
    if (!["resume", "pause", "stop", "speed"].includes(command.action))
      throw new Error("Unknown simulation control");
    if (!["ready", "paused", "running"].includes(run.status))
      throw new Error("This run is finished or unavailable; prepare a new run");
    if (command.action === "speed") {
      if (run.config.engine_version !== asrsEngineVersion)
        throw new Error("Prepare a new run to change simulation speed");
      const settings = asrsSettings({
        ...run.config.settings,
        speed: command.speed,
      });
      this.database.config(id, { ...run.config, settings });
      if (this.active === id && this.engine) {
        // Anchor the new multiplier at the last processed instant. Elapsed
        // time under the previous rate must never be scaled retroactively.
        this.anchorWall = performance.now();
        this.anchorSim = this.engine.now;
        this.config.settings.speed = this.engine.settings.speed =
          settings.speed;
      }
      return this.run(id);
    }
    if (command.action === "resume") {
      if (run.status === "running") return this.run(id);
      if (this.active || this.preparing)
        throw new Error(
          "Pause the active simulation before resuming another run",
        );
      const r = this.database.required(id, true),
        config = JSON.parse(r.config_json),
        model: AsrsModel = JSON.parse(r.model_json);
      if (config.engine_version !== asrsEngineVersion)
        throw new Error(
          "This run uses a different simulation engine version; prepare a new run to use this engine",
        );
      config.settings = asrsSettings(config.settings);
      this.config = config;
      this.active = id;
      this.wallBefore = config.wall_seconds || 0;
      this.runningWall = this.anchorWall = performance.now();
      this.engine = new AsrsEngine(
        model,
        config.dates,
        config.settings,
        (day) => this.database.orders(id, day, config.wave_start),
        this.database.sink(id),
        JSON.parse(r.checkpoint_json),
        config.workflow,
      );
      this.anchorSim = this.engine.now;
      this.database.status(id, "running", "Simulation running");
      this.timer = setTimeout(this.loop, 0);
    } else {
      if (id === this.active && this.engine) {
        clearTimeout(this.timer);
        try {
          this.database.transaction(() => this.persist());
        } catch (error) {
          this.restore();
          throw error;
        }
        this.engine = null;
        this.active = "";
      }
      this.database.status(
        id,
        command.action === "stop" ? "stopped" : "paused",
        command.action === "stop"
          ? "Stopped; this run is incomplete and its ledger is retained"
          : "Paused; resume from this exact state",
      );
    }
    return this.run(id);
  }
  private restore() {
    if (!this.active) return;
    const saved = this.database.required(this.active, true);
    this.config = JSON.parse(saved.config_json);
    this.engine = new AsrsEngine(
      JSON.parse(saved.model_json),
      this.config.dates,
      this.config.settings,
      (date) => this.database.orders(this.active, date, this.config.wave_start),
      this.database.sink(this.active),
      JSON.parse(saved.checkpoint_json),
      this.config.workflow,
    );
  }
  snapshot(id: string): Row {
    return this.database.transaction(() => ({
      ...this.database.run(id),
      stock: this.database.stock(id, {}),
      supply: this.database.supply(id),
      tasks: this.database.tasks(id).rows,
      device_actions: this.database.actions(id),
      event_sequence: this.database.eventCursor(id),
    }));
  }
  tasks(id: string, query: Row = {}) {
    return this.database.tasks(id, query);
  }
  station(id: string, station: string) {
    const model = this.model(id).model;
    if (!model.cranes.some((c: Row) => c.workstation === station))
      throw Object.assign(new Error("Station not found"), { status: 404 });
    return this.database.station(id, station);
  }
  supply(id: string, query: Row = {}) {
    return this.database.supply(id, query);
  }
  deviceWork() {
    if (
      !this.engine ||
      this.engine.settings.speed !== 1 ||
      this.config.execution_mode !== "simulated"
    )
      return null;
    return {
      run_id: this.active,
      now: this.engine.now,
      actions: this.engine
        .actions()
        .filter((a) => a.ready_at <= this.engine!.now),
    };
  }
  actionAttempt(id: string, request: string, error: string) {
    this.database.actionAttempt(id, request, error);
  }
  private liveOrder(value: Row) {
    if (!["live", "repeat"].includes(this.config.run_mode))
      throw new WorkflowConflict("Start a continuous run to accept new demand");
    for (const k of ["sku", "store", "order_reference"])
      if (
        typeof value[k] !== "string" ||
        !value[k].trim() ||
        value[k].length > 120
      )
        throw new Error("Expected SKU, store and order reference");
    const quantity =
      typeof value.quantity === "string" ? scaledQuantity(value.quantity) : 0;
    if (quantity <= 0) throw new Error("Expected a positive order quantity");
    const stamp = this.engine!.timestamp();
    const row: SimulationOrder = {
      sku: value.sku,
      store: value.store,
      order_reference: value.order_reference,
      quantity_micro: quantity,
      source_row: safeSum(this.database.lastRow(this.active), 1),
      date: stamp.slice(0, 10),
      source_time: stamp.slice(11),
      uom: "EA",
    };
    this.database.insertOrders(this.active, [row]);
    this.engine!.enqueue([row]);
    this.config.input_line_count++;
    const reason = this.engine!.reviewReason(row.sku);
    return {
      source_row: row.source_row,
      event_sequence: 0,
      ...(reason
        ? {
            routing: "manual_review",
            review_id: reviewId(this.active, row.source_row),
            reason,
          }
        : {}),
    };
  }
  command(id: string, task: string, route: string, value: Row, actor: string) {
    if (
      typeof value.request_id !== "string" ||
      !value.request_id.trim() ||
      value.request_id.length > 240 ||
      typeof value.reason !== "string" ||
      !value.reason.trim() ||
      value.reason.length > 500
    )
      throw new Error("A request_id and reason are required");
    const hash = commandHash(task, route, value);
    const previous = this.database.confirmation(id, value.request_id);
    if (previous) {
      if (previous.request_hash !== hash)
        throw new WorkflowConflict(
          "Request ID already used with a different body",
        );
      return JSON.parse(previous.result_json);
    }
    // A handoff can be recorded after the wave ends. It never performs a
    // simulated pick, changes the source shortage or advances the clock.
    if (route === "manual-review") {
      return this.database.transaction(() => {
        const result = this.database.handoff(
          id,
          value.source_row,
          value.reason,
          actor,
        );
        this.database.confirmed(id, value.request_id, hash, result, actor);
        return result;
      });
    }
    if (id !== this.active || !this.engine || !this.engine.workflow)
      throw new WorkflowConflict(
        "The confirmation run must be running; resume it first",
      );
    try {
      return this.database.transaction(() => {
        const result =
          route === "orders"
            ? this.liveOrder(value)
            : route === "receipts"
              ? this.engine!.receipt(value as ReceiptCommand, actor)
              : this.engine!.command(
                  task,
                  { ...value, command: route } as TaskCommand,
                  actor,
                );
        this.engine!.refreshActions();
        result.event_sequence = this.engine!.snapshot().event_sequence;
        this.persist();
        this.database.confirmed(id, value.request_id, hash, result, actor);
        return result;
      });
    } catch (error) {
      this.restore();
      throw error;
    }
  }
  run(id: string) {
    const run = this.database.run(id);
    if (this.active === id && this.engine)
      run.state = this.summary(this.engine, this.config, this.wall());
    return run;
  }
  model(id: string) {
    const r = this.database.required(id, true);
    if (!r.model_json)
      throw new Error("Simulation configuration is still being prepared");
    return {
      release: JSON.parse(r.release_json),
      model: JSON.parse(r.model_json),
    };
  }
  utilization(id: string, after: number) {
    return this.database.utilization(id, after);
  }
  page(id: string, kind: string, query: Row) {
    return kind === "tasks"
      ? this.database.tasks(id, query)
      : this.database.page(id, kind, query);
  }
  stock(id: string, query: Row) {
    return this.database.stock(id, query);
  }
  shutdown() {
    this.preparing?.controller.abort();
    if (this.active) this.control(this.active, { action: "pause" });
  }
  close() {
    this.shutdown();
    this.database.releaseRuntime();
    this.database.db.close();
  }
}

if (parentPort) {
  const service = new AsrsService(workerData.path);
  parentPort.on("message", async (m) => {
    try {
      const allowed = [
        "list",
        "deleteRun",
        "snapshot",
        "utilization",
        "tasks",
        "station",
        "supply",
        "command",
        "deviceWork",
        "actionAttempt",
        "create",
        "prepare",
        "run",
        "model",
        "control",
        "page",
        "stock",
        "shutdown",
        "close",
      ];
      if (!allowed.includes(m.method))
        throw new Error("Unknown simulation operation");
      const result = await (service as any)[m.method](...m.args);
      parentPort!.postMessage({ id: m.id, result });
    } catch (error) {
      parentPort!.postMessage({
        id: m.id,
        error: (error as Error).message,
        status: (error as any).status,
      });
    }
  });
  parentPort.postMessage({ ready: true });
}
