import { handlingModes } from "../shared/putaway.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { Storage } from "./storage.js";
import { warehouseRead } from "./asrs-worker.js";
import { csvString, type Row } from "../shared/model.js";
import { exactQuantity } from "../shared/inventory.js";
import { exportUtilization } from "./utilization-export.js";
import { SimulatedDevices } from "./asrs-devices.js";

export class AsrsApi {
  private worker: Storage;
  private preparations = new Set<Promise<unknown>>();
  private closing: Promise<void> | null = null;
  private devices: SimulatedDevices;
  constructor(
    private warehouse: Storage,
    data: string,
    private localUrl: string,
  ) {
    this.worker = new Storage(
      resolve(data, "asrs.sqlite"),
      undefined,
      new URL("./asrs-worker.js", import.meta.url),
    );
    this.devices = new SimulatedDevices(warehouse, this.worker, localUrl);
  }
  startDevices() {
    return this.devices.start();
  }
  get ready() {
    return this.worker.ready;
  }
  private async source(value: Row): Promise<Row> {
    const url = new URL(value.base_url || this.localUrl);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error(
        "Use the warehouse server's HTTP(S) origin, without a path, password or query string",
      );
    if (
      url.origin === this.localUrl ||
      url.origin === this.localUrl.replace("127.0.0.1", "localhost")
    ) {
      const key = await this.warehouse.call("createKey", {
        name: "Temporary ASRS simulation reader",
        scope: "read",
      });
      return { base_url: this.localUrl, token: key.token, key_id: key.id };
    }
    if (typeof value.token !== "string" || !value.token.trim())
      throw new Error("Paste a read API key from the deployed warehouse");
    return { base_url: url.origin, token: value.token.trim() };
  }
  private async release(source: Row) {
    if (source.key_id) await this.warehouse.call("revokeKey", source.key_id);
  }
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    body: (req: IncomingMessage) => Promise<Row>,
    send: (res: ServerResponse, status: number, value: unknown) => void,
  ) {
    const external = url.pathname.startsWith("/api/v1/asrs/");
    if (!external && !url.pathname.startsWith("/api/asrs/")) return false;
    const key = external
      ? await this.warehouse.call(
          "authenticate",
          (req.headers.authorization || "").replace(/^Bearer /, ""),
          req.method !== "GET",
        )
      : null;
    const parts = url.pathname
        .slice((external ? "/api/v1/asrs/" : "/api/asrs/").length)
        .split("/")
        .map(decodeURIComponent),
      method = req.method;
    const reply = (value: unknown, status = 200) => {
      send(res, status, value);
      return true;
    };
    if (
      external ||
      (method === "POST" &&
        parts[0] === "runs" &&
        ["tasks", "orders", "receipts", "manual-review"].includes(parts[2]))
    ) {
      if (parts[0] !== "runs" || !parts[1])
        return reply({ error: "Unknown ASRS integration endpoint" }, 404);
      const id = parts[1],
        view = parts[2],
        query = Object.fromEntries(url.searchParams);
      if (method === "GET" && parts.length === 3) {
        if (view === "snapshot")
          return reply(await this.worker.call("snapshot", id));
        if (view === "tasks")
          return reply(await this.worker.call("tasks", id, query));
        if (view === "stock") {
          const snapshot = await this.worker.call("snapshot", id);
          return reply({
            totes: snapshot.stock.filter(
              (r: Row) => !query.sku || r.sku === query.sku,
            ),
            supply: snapshot.supply.filter(
              (r: Row) => !query.sku || r.sku === query.sku,
            ),
          });
        }
        if (["events", "orders", "manual-review"].includes(view))
          return reply(await this.worker.call("page", id, view, query));
      }
      if (
        method === "GET" &&
        view === "stations" &&
        parts.length === 5 &&
        parts[4] === "task"
      )
        return reply(await this.worker.call("station", id, parts[3]));
      if (
        method === "POST" &&
        ((["receipts", "orders", "manual-review"].includes(view) &&
          parts.length === 3) ||
          (view === "tasks" &&
            parts.length === 5 &&
            [
              "confirm-movement",
              "verify-stock",
              "confirm-pick",
              "confirm-refill",
              "confirm-empty",
              "confirm-replacement",
              "report-exception",
              "resolve-exception",
            ].includes(parts[4])))
      ) {
        return reply(
          await this.worker.call(
            "command",
            id,
            view === "tasks" ? parts[3] : "",
            view === "tasks" ? parts[4] : view,
            await body(req),
            external ? `integration:${key.name}` : "local operator",
          ),
        );
      }
      return reply({ error: "Unknown ASRS integration endpoint" }, 404);
    }
    if (
      method === "POST" &&
      ["connect", "calendar", "zones"].includes(parts[0])
    ) {
      const value = await body(req),
        source = await this.source(value);
      try {
        if (parts[0] === "zones") {
          const { warehouse } = await warehouseRead(
            source,
            `/api/v1/warehouses/${encodeURIComponent(String(value.warehouse_id))}/published`,
          );
          const zones = [
            ...new Set<string>(
              warehouse.geometry.racks.map((r: Row) => r.zone),
            ),
          ].sort();
          return reply({
            storage_layout: {
              system_type: warehouse.project.storage_layout.system_type,
            },
            zone_modes: handlingModes(warehouse.project, zones),
          });
        }
        if (parts[0] === "calendar")
          return reply(
            await warehouseRead(
              source,
              `/api/v1/datasets/${encodeURIComponent(String(value.dataset_id))}/calendar`,
            ),
          );
        const [warehouses, datasets] = await Promise.all([
          warehouseRead(source, "/api/v1/warehouses"),
          warehouseRead(source, "/api/v1/datasets"),
        ]);
        return reply({ source_url: source.base_url, warehouses, datasets });
      } finally {
        await this.release(source);
      }
    }
    if (method === "GET" && parts.length === 1 && parts[0] === "runs")
      return reply(await this.worker.call("list"));
    if (method === "POST" && parts.length === 1 && parts[0] === "runs") {
      const value = await body(req),
        source = await this.source(value);
      let run: Row;
      try {
        if (value.replenishment_zones !== undefined)
          throw new Error(
            "Choose one replenishment_strategy for the whole warehouse. Use zone_modes only for equipment.",
          );
        run = await this.worker.call("create", {
          name: value.name,
          warehouse_id: value.warehouse_id,
          dataset_id: value.dataset_id,
          selection: value.selection,
          settings: value.settings,
          execution_mode: value.execution_mode,
          replenishment_strategy: value.replenishment_strategy,
          zone_modes: value.zone_modes,
          run_mode: value.run_mode,
          supply_stock: value.supply_stock,
          source_url: source.base_url,
        });
      } catch (e) {
        await this.release(source);
        throw e;
      }
      const preparation = this.worker
        .call("prepare", run.id, source)
        .catch(() => {})
        .finally(() => this.release(source))
        .catch((error) =>
          console.error("ASRS reader cleanup failed:", error.message),
        )
        .finally(() => this.preparations.delete(preparation));
      this.preparations.add(preparation);
      return reply(run, 202);
    }
    if (parts[0] === "runs" && parts[1]) {
      const id = parts[1],
        view = parts[2];
      if (method === "DELETE" && parts.length === 2)
        return reply(await this.worker.call("deleteRun", id));
      if (method === "POST" && view === "control" && parts.length === 3)
        return reply(await this.worker.call("control", id, await body(req)));
      if (method === "GET") {
        const query = Object.fromEntries(url.searchParams);
        if (parts.length === 2) return reply(await this.worker.call("run", id));
        if (view === "model") return reply(await this.worker.call("model", id));
        if (view === "utilization.csv") {
          await exportUtilization(res, "ASRS", id, after => this.worker.call("utilization", id, after));
          return true;
        }
        if (view === "utilization")
          return reply(await this.worker.call("utilization", id, Number(query.after ?? 0)));
        if (view === "stock")
          return reply(await this.worker.call("stock", id, query));
        if (view === "stock.csv") {
          const snapshot = await this.worker.call("snapshot", id);
          const rows = [
            ...snapshot.stock.map((r: Row) => ({ ...r, stock_type: "tote" })),
            ...snapshot.supply.map((r: Row) => ({
              ...r,
              stock_type: "supply",
            })),
          ];
          res.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="asrs-${id}-stock.csv"`,
          });
          res.end("\ufeff" + csvString(rows));
          return true;
        }
        if (view === "snapshot")
          return reply(await this.worker.call("snapshot", id));
        if (view === "tasks")
          return reply(await this.worker.call("tasks", id, query));
        if (
          ["events", "orders", "sku-movements", "manual-review"].includes(view)
        )
          return reply(await this.worker.call("page", id, view, query));
        if (
          [
            "events.csv",
            "orders.csv",
            "manual-review.csv",
            "sku-movements.csv",
            "tasks.csv",
          ].includes(view)
        ) {
          const run = await this.worker.call("run", id),
            kind = view.split(".")[0],
            firstPage = await this.worker.call("page", id, kind, {
              ...query,
              after: 0,
              limit: 5000,
              latest: "0",
            });
          res.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="asrs-${id}-${view}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          try {
            let after = 0,
              first = true;
            while (!res.destroyed) {
              const page = first
                ? firstPage
                : await this.worker.call("page", id, kind, {
                    ...query,
                    after,
                    limit: 5000,
                    latest: "0",
                  });
              if (!page.rows.length) break;
              const rows = page.rows.map((r: Row) => ({
                run_id: id,
                release_id: run.config.release_id,
                dataset_id: run.config.dataset_id,
                time_zone: run.config.time_zone,
                ...(kind === "manual-review"
                  ? { ...r, quantity_ea: exactQuantity(r.quantity_micro) }
                  : kind === "sku-movements"
                    ? {
                        sequence: r.sequence,
                        task_id: r.task_id,
                        task_type: r.task_type,
                        simulation_time_local: r.simulation_time_local,
                        movement_type: r.movement_type,
                        kind: r.kind,
                        sku: r.sku,
                        initial_assigned_ea: exactQuantity(r.initial_sku_micro),
                        sku_before_ea: exactQuantity(r.sku_before_micro),
                        consumed_ea: exactQuantity(r.consumed_micro),
                        replenished_ea: exactQuantity(r.replenished_micro),
                        returned_ea: exactQuantity(r.returned_micro),
                        sku_after_ea: exactQuantity(r.sku_after_micro),
                        source_row: r.source_row,
                        order_reference: r.order_reference,
                        order_date: r.order_date,
                        source_time: r.source_time,
                        store: r.store,
                        load_id: r.load_id,
                        tote_id: r.tote_id,
                        previous_tote_id: r.previous_tote_id,
                        lot: r.lot,
                        slot_id: r.slot_id,
                        zone_id: r.zone_id,
                        mode: r.mode,
                        location_rule: r.location_rule,
                        tote_before_ea:
                          r.tote_before_micro == null
                            ? ""
                            : exactQuantity(r.tote_before_micro),
                        tote_after_ea:
                          r.tote_after_micro == null
                            ? ""
                            : exactQuantity(r.tote_after_micro),
                        from_location: r.from_location,
                        to_location: r.to_location,
                        cycle_id: r.cycle_id,
                      }
                    : r),
              }));
              const csv = csvString(rows),
                lines = first
                  ? "\ufeff" + csv
                  : csv.slice(csv.indexOf("\r\n") + 2);
              if (!res.write((first ? "" : "\r\n") + lines))
                await new Promise<void>((resolve) => {
                  const done = () => {
                    res.off("drain", done);
                    res.off("close", done);
                    resolve();
                  };
                  res.once("drain", done);
                  res.once("close", done);
                });
              first = false;
              after = page.next_after;
              if (page.done) break;
            }
            res.end();
          } catch (error) {
            res.destroy(error as Error);
          }
          return true;
        }
      }
    }
    return reply({ error: "Unknown ASRS endpoint" }, 404);
  }
  close() {
    return (this.closing ??= (async () => {
      await this.devices.close();
      await this.worker.call("shutdown");
      await Promise.allSettled(this.preparations);
      await this.worker.close();
    })());
  }
}
