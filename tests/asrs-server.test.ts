import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WarehouseDatabase } from "../server/database.js";
import { AsrsDatabase } from "../server/asrs-database.js";
import { AsrsEngine } from "../server/asrs-engine.js";
import { native, physical, sku } from "./fixtures.js";
import { defaultAsrsSettings } from "../shared/asrs.js";
import type { Row } from "../shared/model.js";
import { parse as parseCsv } from "csv-parse/sync";
import { exactQuantity } from "../shared/inventory.js";

test("ASRS connects through the deployed API, enforces real time, exports results for every date mode and recovers a crashed run", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "layout-asrs-http-"));
  const db = new WarehouseDatabase(join(folder, "app.sqlite"));
  const project = JSON.parse(
    await readFile("resources/map/asrs/asrs_grid.grid.json", "utf8"),
  );
  const rows = [sku("A", 1, 10), sku("B", 1, 10)].map((r) => ({
    ...r,
    minimum_buffer_stock_ea: 3,
  }));
  const layout = native({ command: "generate", project, sku_rows: rows });
  assert.equal(layout.validation.complete, true);
  const warehouse = db.createWorkspace().id,
    dataset = "history";
  db.beginRawImport(dataset, "Selected order history");
  const inputs = [
    {
      source_row: 2,
      date: "2023-01-03",
      sku: "A",
      store: "S1",
      quantity_ea: 3,
    },
    {
      source_row: 3,
      date: "2023-01-03",
      sku: "A",
      store: "S1",
      quantity_ea: 0,
    },
    {
      source_row: 5,
      date: "2023-01-05",
      sku: "B",
      store: "S1",
      quantity_ea: -2,
    },
    {
      source_row: 6,
      date: "2023-02-01",
      sku: "A",
      store: "S2",
      quantity_ea: 12,
    },
    {
      source_row: 8,
      date: "2023-03-02",
      sku: "B",
      store: "S1",
      quantity_ea: 4,
    },
    {
      source_row: 9,
      date: "2023-03-02",
      sku: "MISSING",
      store: "S1",
      quantity_ea: 1,
    },
  ].map((r) => ({
    ...r,
    conversion: 1,
    source_time: "08:15:00",
    uom: "EA",
    order_reference: `ORDER-${r.source_row}`,
  }));
  db.appendOrderLines(dataset, inputs);
  db.putAsset(
    dataset,
    {
      daily: inputs
        .map((r) => ({
          date: r.date,
          sku: r.sku,
          quantity: r.quantity_ea,
          frequency: 1,
        }))
        .filter(
          (r, i, a) =>
            a.findIndex((x) => x.date === r.date && x.sku === r.sku) === i,
        ),
      baskets: inputs
        .map((r) => ({ date: r.date, store: r.store, skus: [r.sku] }))
        .filter(
          (r, i, a) =>
            a.findIndex((x) => x.date === r.date && x.store === r.store) === i,
        ),
    },
    { name: "Selected order history", kind: "orders" },
  );
  db.saveWorkspace(warehouse, {
    name: "ASRS API fixture",
    project,
    velocity: rows,
    stock: rows,
    attributes: { A: physical, B: physical },
    settings: {},
    orders: { id: dataset },
    result: layout,
    _save_revision: 1,
  });
  db.importWorkspaceSkus(warehouse);
  db.syncWarehouse(
    warehouse,
    project,
    native({ command: "geometry", project }),
    "ASRS API fixture",
    "Asia/Kuala_Lumpur",
  );
  const published = db.publish(warehouse, {
    name: "v1",
    expected_revision: 1,
    validation: layout.validation,
  });
  const key = db.createKey({ name: "Remote ASRS read-only", scope: "read" });
  db.close();
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as any).port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess;
  const start = async () => {
    child = spawn(process.execPath, ["dist-server/server/index.js"], {
      env: { ...process.env, DATA_DIR: folder, PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr!.on("data", (b) => (errors += b.toString()));
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout!.once("data", () => resolve());
      child.once("exit", (code) =>
        reject(new Error(`Server exited ${code}: ${errors}`)),
      );
    });
  };
  const paths: string[] = [];
  const proxy = createServer(async (req, res) => {
    paths.push(req.url!);
    try {
      assert.equal(req.headers.authorization, `Bearer ${key.token}`);
      const outgoing = httpRequest(
        base + req.url,
        {
          headers: {
            authorization: req.headers.authorization!,
            host: req.headers.host!,
          },
        },
        (response) => {
          res.writeHead(response.statusCode!, {
            "content-type": "application/json",
          });
          response.pipe(res);
        },
      );
      outgoing.on("error", (e) => {
        res.writeHead(502);
        res.end(JSON.stringify({ error: e.message }));
      });
      outgoing.end();
    } catch (e) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const remote = `http://127.0.0.1:${(proxy.address() as any).port}`;
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
    await rm(folder, { recursive: true, force: true });
  });
  await start();
  const request = async (path: string, value?: unknown) => {
    const response = await fetch(
      base + path,
      value === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(value),
          },
    );
    const data = (await response.json()) as any;
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  const wait = async (id: string, status: string[]) => {
    for (let i = 0; i < 500; i++) {
      const run = await request(`/api/asrs/runs/${id}`);
      if (status.includes(run.status)) return run;
      if (run.status === "failed") throw new Error(run.progress);
      await delay(20);
    }
    throw new Error("ASRS run did not reach expected state");
  };
  // Finish fixtures offline so export coverage does not need months of wall time.
  const finishOffline = async (id: string) => {
    child.kill("SIGTERM");
    await once(child, "exit");
    const results = new AsrsDatabase(join(folder, "asrs.sqlite"));
    try {
      const saved = results.required(id, true),
        config = JSON.parse(saved.config_json),
        model = JSON.parse(saved.model_json);
      results.transaction(() => {
        const engine = new AsrsEngine(
          model,
          config.dates,
          config.settings,
          (date) => results.orders(id, date),
          results.sink(id),
          JSON.parse(saved.checkpoint_json),
        );
        let steps = 0;
        while (!engine.finished) {
          const action = engine.actions()[0];
          if (action) {
            if (action.route === "receipts")
              engine.receipt(action.body as any, "offline-fixture");
            else
              engine.command(
                action.task_id,
                action.body as any,
                "offline-fixture",
              );
            engine.refreshActions();
          } else engine.step();
          assert.ok(++steps < 100000, "Fixture scheduler did not finish");
        }
        results.save(id, engine.checkpoint(), {
          ...engine.snapshot(),
          load_quantities: engine.model.loads.map(
            (l) => engine.loads[l.id].quantity,
          ),
        });
        results.status(
          id,
          engine.totals.unfulfilled ? "completed_with_shortages" : "completed",
          "Offline export fixture",
        );
      });
    } finally {
      results.db.close();
    }
    await start();
    return request(`/api/asrs/runs/${id}`);
  };
  const auth = { Authorization: `Bearer ${key.token}` };
  const calendar = (await (
    await fetch(base + `/api/v1/datasets/${dataset}/calendar`, {
      headers: auth,
    })
  ).json()) as Row;
  assert.deepEqual(calendar.dates, [
    "2023-01-03",
    "2023-01-05",
    "2023-02-01",
    "2023-03-02",
  ]);
  const feed = (await (
    await fetch(
      base + `/api/v1/datasets/${dataset}/line-feed?after=2&limit=2`,
      { headers: auth },
    )
  ).json()) as Row;
  assert.deepEqual(
    feed.rows.map((r: Row) => r.source_row),
    [3, 5],
  );
  assert.equal(feed.next_after, 5);
  assert.equal(feed.done, false);
  assert.equal(
    (
      await fetch(base + `/api/v1/datasets/${dataset}/line-feed?after=-1`, {
        headers: auth,
      })
    ).status,
    400,
  );
  assert.equal(
    (await fetch(base + `/api/v1/datasets/${dataset}/calendar`)).status,
    401,
  );
  const foreignHostStatus = (path: string, token = key.token) =>
    new Promise<number>((resolve, reject) => {
      const outgoing = httpRequest(
        base + path,
        {
          headers: { Authorization: `Bearer ${token}`, host: "localhost:9999" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
  assert.equal(await foreignHostStatus("/api/manage/keys"), 403);
  assert.equal(await foreignHostStatus("/api/v1/warehouses"), 200);
  assert.equal(await foreignHostStatus("/api/v1/warehouses", "invalid"), 401);
  const connection = await request("/api/asrs/connect", {
    base_url: remote,
    token: key.token,
  });
  assert.equal(connection.warehouses[0].published_release_id, published.id);
  const prepare = async (selection: Row, settings: Row = {}, local = false) => {
    const result = await request("/api/asrs/runs", {
      name: "ASRS replay",
      base_url: local ? base : remote,
      ...(!local ? { token: key.token } : {}),
      warehouse_id: warehouse,
      dataset_id: dataset,
      selection,
      settings: {
        ...defaultAsrsSettings,
        ...settings,
        replenishment_lead_seconds: 2,
      },
    });
    return wait(result.id, ["ready"]);
  };
  const selections = [
    { mode: "one_date", dates: ["2023-01-03"] },
    { mode: "multiple_dates", dates: ["2023-01-03", "2023-02-01"] },
    { mode: "one_month", months: ["2023-01"] },
    { mode: "multiple_months", months: ["2023-01", "2023-03"] },
    { mode: "full" },
  ];
  for (let index = 0; index < selections.length; index++) {
    let run = await prepare(selections[index], undefined, index === 0);
    if (index === 0) {
      await request(`/api/manage/warehouses/${warehouse}/publish`, {
        name: "v2",
        expected_revision: 1,
      });
      const pinned = await request(`/api/asrs/runs/${run.id}/model`);
      assert.equal(pinned.release.id, published.id);
      assert.equal(pinned.release.checksum, published.checksum);
      for (const speed of [2500, "max"]) {
        const response = await fetch(
          base + `/api/asrs/runs/${run.id}/control`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "speed", speed }),
          },
        );
        assert.equal(response.status, 400);
      }
    }
    await request(`/api/asrs/runs/${run.id}/control`, { action: "resume" });
    await delay(100);
    run = await request(`/api/asrs/runs/${run.id}/control`, {
      action: "pause",
    });
    assert.equal(run.config.settings.speed, 1);
    assert.equal(run.config.settings.skip_idle, false);
    assert.ok(run.state.now < 2, "Live API must not fast-forward");
    run = await finishOffline(run.id);
    const orders = (await request(`/api/asrs/runs/${run.id}/orders?limit=5000`))
      .rows;
    assert.equal(orders.length, run.config.input_line_count);
    assert.ok(orders.every((r: Row) => run.config.dates.includes(r.date)));
    const events = (await request(`/api/asrs/runs/${run.id}/events?limit=5000`))
      .rows;
    assert.equal(
      events.reduce((n: number, e: Row) => n + e.delta_micro, 0),
      run.state.onhand_micro,
    );
    assert.equal(events.filter((e: Row) => e.kind === "OPENING").length, 2);
    assert.ok(
      events
        .filter((e: Row) => e.kind === "ORDER_OUT")
        .every(
          (e: Row) =>
            e.source_row && e.order_reference && e.source_time === "08:15:00",
        ),
    );
    assert.ok(
      orders.every((r: Row) =>
        ["completed", "returned", "no_movement", "unfulfilled"].includes(
          r.status,
        ),
      ),
    );
    assert.ok(!JSON.stringify(run.config).includes(key.token));
    const csv = await (
      await fetch(base + `/api/asrs/runs/${run.id}/events.csv?kind=ORDER_OUT`)
    ).text();
    assert.ok(
      csv.includes("source_row") &&
        csv.includes("Asia/Kuala_Lumpur") &&
        csv.includes("ORDER-2"),
    );
    assert.ok(!csv.includes("REPLENISH_REQUEST"));
    const movements = (
      await request(
        `/api/asrs/runs/${run.id}/sku-movements?movement=consume&limit=5000`,
      )
    ).rows;
    assert.equal(
      movements.length,
      events.filter((e: Row) => e.kind === "ORDER_OUT").length,
    );
    assert.ok(
      movements.every(
        (r: Row) =>
          r.movement_type === "consume" &&
          r.sku_before_micro - r.sku_after_micro === r.consumed_micro,
      ),
    );
    const skuCsv = await (
      await fetch(
        base +
          `/api/asrs/runs/${run.id}/sku-movements.csv?movement=consume&latest=1`,
      )
    ).text();
    const exported = parseCsv(skuCsv, { columns: true, bom: true }) as Row[];
    assert.equal(exported.length, movements.length);
    for (let i = 0; i < exported.length; i++) {
      assert.equal(
        exported[i].sku_before_ea,
        exactQuantity(movements[i].sku_before_micro),
      );
      assert.equal(
        exported[i].consumed_ea,
        exactQuantity(movements[i].consumed_micro),
      );
      assert.equal(
        exported[i].sku_after_ea,
        exactQuantity(movements[i].sku_after_micro),
      );
      assert.equal(exported[i].source_row, String(movements[i].source_row));
      assert.equal(exported[i].task_id, movements[i].task_id);
      assert.equal(exported[i].task_type, "delivery");
      assert.match(movements[i].task_id, new RegExp(`^DEL-${run.id}-C`));
    }
    assert.equal(
      (
        await fetch(
          base + `/api/asrs/runs/${run.id}/sku-movements?movement=invalid`,
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(
          base + `/api/asrs/runs/${run.id}/sku-movements.csv?movement=invalid`,
        )
      ).status,
      400,
    );
    if (index === 4) {
      assert.equal(run.state.totals.outbound, 19_000_000);
      assert.equal(run.state.onhand_micro, 23_000_000);
      assert.equal(run.state.totals.unfulfilled, 1);
    }
  }
  assert.ok(paths.some((p) => p.endsWith("/published")));
  assert.ok(paths.some((p) => p.includes("/line-feed?")));
  assert.deepEqual(
    await request(`/api/manage/warehouses/${warehouse}/inventory`),
    [],
  );
  assert.deepEqual(
    await request(`/api/manage/warehouses/${warehouse}/events`),
    [],
  );
  const invalid = await request("/api/asrs/runs", {
    warehouse_id: warehouse,
    dataset_id: dataset,
    selection: { mode: "one_date", dates: ["2023-01-04"] },
    settings: {},
  });
  const invalidRun = await wait(invalid.id, ["failed"]);
  assert.match(invalidRun.progress, /present/);
  let run = await prepare(
    { mode: "full" },
    { speed: 1, skip_idle: false },
    true,
  );
  await request(`/api/asrs/runs/${run.id}/control`, { action: "resume" });
  await delay(100);
  run = await request(`/api/asrs/runs/${run.id}`);
  assert.equal(run.status, "running");
  assert.ok(run.state.now < 2);
  child!.kill("SIGKILL");
  await once(child!, "exit");
  await start();
  const recovered = await request(`/api/asrs/runs/${run.id}`);
  assert.equal(recovered.status, "paused");
  assert.ok(recovered.state.now <= run.state.now);
  await request(`/api/asrs/runs/${run.id}/control`, { action: "resume" });
  await delay(100);
  const resumed = await request(`/api/asrs/runs/${run.id}/control`, {
    action: "pause",
  });
  assert.ok(resumed.state.now >= recovered.state.now);
  assert.ok(resumed.state.now - recovered.state.now < 2);
  const completed = await finishOffline(run.id);
  assert.equal(completed.state.totals.outbound, 19_000_000);
  assert.equal(
    (await request(`/api/asrs/runs/${run.id}/events?kind=OPENING`)).rows.length,
    2,
  );
  const stopped = await prepare(
    { mode: "one_date", dates: ["2023-01-03"] },
    { speed: 1 },
    true,
  );
  await request(`/api/asrs/runs/${stopped.id}/control`, { action: "stop" });
  assert.equal(
    (await request(`/api/asrs/runs/${stopped.id}`)).status,
    "stopped",
  );
  const automatic = await request("/api/asrs/runs", {
    warehouse_id: warehouse,
    dataset_id: dataset,
    selection: { mode: "one_date", dates: ["2023-02-01"] },
    settings: {
      ...defaultAsrsSettings,
      axes: [0, 1, 2].map(() => ({ speed: 1e8, acceleration: 1e8 })),
      picking_seconds: 0.01,
      replenishment_lead_seconds: 0.01,
    },
  });
  await wait(automatic.id, ["ready"]);
  const integrationPrefix = `/api/v1/asrs/runs/${automatic.id}`;
  assert.equal(
    (await fetch(base + integrationPrefix + "/snapshot")).status,
    401,
  );
  assert.equal(
    (await fetch(base + integrationPrefix + "/snapshot", { headers: auth }))
      .status,
    200,
  );
  assert.equal(
    (
      await fetch(base + integrationPrefix + "/receipts", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).status,
    403,
  );
  const revoked = await request("/api/manage/keys", {
    name: "Revoked station",
    scope: "operate",
  });
  assert.equal(
    (await fetch(base + `/api/manage/keys/${revoked.id}`, { method: "DELETE" }))
      .status,
    200,
  );
  assert.equal(
    (
      await fetch(base + integrationPrefix + "/snapshot", {
        headers: { Authorization: `Bearer ${revoked.token}` },
      })
    ).status,
    401,
  );
  await request(`/api/asrs/runs/${automatic.id}/control`, { action: "resume" });
  const autoCompleted = await wait(automatic.id, ["completed"]);
  assert.equal(autoCompleted.state.totals.outbound, 12_000_000);
  assert.equal(autoCompleted.state.totals.inbound, 0);
  const autoEvents = (
    await request(`/api/asrs/runs/${automatic.id}/events?limit=5000`)
  ).rows;
  assert.ok(autoEvents.some((e: Row) => e.kind === "REFILL_CONFIRMED"));
  assert.ok(
    autoEvents
      .filter((e: Row) =>
        ["ORDER_OUT", "REFILL_CONFIRMED", "TOTE_RETURN"].includes(e.kind),
      )
      .every(
        (e: Row) =>
          e.request_id &&
          e.actor === "integration:ASRS simulated device (temporary)",
      ),
  );
  const autoSnapshot = await request(`/api/asrs/runs/${automatic.id}/snapshot`);
  assert.ok(
    autoSnapshot.tasks.every(
      (task: Row) => task.state === "completed" && task.last_request_id,
    ),
  );
  assert.ok(
    autoSnapshot.device_actions.some((a: Row) => a.status === "completed"),
  );
  const externalRun = await request("/api/asrs/runs", {
    warehouse_id: warehouse,
    dataset_id: dataset,
    execution_mode: "external",
    supply_stock: {},
    selection: { mode: "one_date", dates: ["2023-01-03"] },
    settings: {
      ...defaultAsrsSettings,
      axes: [0, 1, 2].map(() => ({ speed: 1e8, acceleration: 1e8 })),
      picking_seconds: 0,
      replenishment_lead_seconds: 0,
    },
  });
  await wait(externalRun.id, ["ready"]);
  const externalKey = await request("/api/manage/keys", {
    name: "External station",
    scope: "operate",
  });
  const externalPrefix = `/api/v1/asrs/runs/${externalRun.id}`;
  const externalRequest = async (path: string, value?: Row) => {
    const response = await fetch(base + externalPrefix + path, {
      method: value ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${externalKey.token}`,
        ...(value ? { "Content-Type": "application/json" } : {}),
      },
      body: value ? JSON.stringify(value) : undefined,
    });
    return { status: response.status, body: (await response.json()) as Row };
  };
  await request(`/api/asrs/runs/${externalRun.id}/control`, {
    action: "resume",
  });
  let pickAction: Row | undefined;
  for (let i = 0; i < 500; i++) {
    const snapshot = (await externalRequest("/snapshot")).body;
    const action = snapshot.state.pending_actions[0];
    if (action?.route.endsWith("confirm-pick")) {
      pickAction = action;
      break;
    }
    if (action)
      assert.equal(
        (await externalRequest(`/${action.route}`, action.body)).status,
        200,
      );
    await delay(5);
  }
  assert.ok(pickAction);
  const pair = await Promise.all([
    externalRequest(`/${pickAction.route}`, pickAction.body),
    externalRequest(`/${pickAction.route}`, pickAction.body),
  ]);
  assert.equal(pair[0].status, 200);
  assert.equal(pair[1].status, 200);
  assert.deepEqual(pair[0].body, pair[1].body);
  assert.equal(pair[0].body.tote_quantity, "7");
  assert.equal(
    (
      await externalRequest(`/${pickAction.route}`, {
        ...pickAction.body,
        request_id: "stale-new-request",
      })
    ).status,
    409,
  );
  const supplySnapshot = (await externalRequest("/snapshot")).body;
  const supplyA = supplySnapshot.supply.find((r: Row) => r.sku === "A");
  const receiptBody = {
    request_id: "external-receipt-1",
    reason: "Confirmed supply receipt",
    sku: "A",
    quantity: "5",
    source_reference: "GR-001",
    expected_source_revision: supplyA.revision,
  };
  const receipt = await externalRequest("/receipts", receiptBody);
  assert.equal(receipt.status, 200);
  assert.deepEqual(
    (await externalRequest("/receipts", receiptBody)).body,
    receipt.body,
  );
  assert.equal(receipt.body.quantity, "5");
  for (let i = 0; i < 500; i++) {
    const snapshot = (await externalRequest("/snapshot")).body;
    if (snapshot.status === "completed") break;
    const action = snapshot.state.pending_actions[0];
    if (action)
      assert.equal(
        (await externalRequest(`/${action.route}`, action.body)).status,
        200,
      );
    await delay(5);
  }
  assert.equal(
    (await wait(externalRun.id, ["completed"])).state.totals.outbound,
    3_000_000,
  );
  assert.deepEqual(
    (await externalRequest(`/${pickAction.route}`, pickAction.body)).body,
    pair[0].body,
  );
  const taskCsv = await (
    await fetch(base + `/api/asrs/runs/${externalRun.id}/tasks.csv`)
  ).text();
  assert.ok(
    taskCsv.includes("last_request_id") && taskCsv.includes("confirmed_micro"),
  );
  const stockCsv = await (
    await fetch(base + `/api/asrs/runs/${externalRun.id}/stock.csv`)
  ).text();
  assert.ok(
    stockCsv.includes("supply") && stockCsv.includes("available_micro"),
  );
  const keys: Row[] = await request("/api/manage/keys");
  assert.ok(
    keys
      .filter((k) => k.name === "Temporary ASRS simulation reader")
      .every((k) => k.revoked_at),
  );
  const operate = await request("/api/manage/keys", {
    name: "Task integration",
    scope: "operate",
  });
  let operationId = 0;
  const operateStock = async (value: Row) => {
    const response = await fetch(
      base + `/api/v1/warehouses/${warehouse}/inventory`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${operate.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: `task-http-${++operationId}`,
          reason: "Task ID integration check",
          ...value,
        }),
      },
    );
    const result = (await response.json()) as Row;
    assert.equal(response.status, 201, JSON.stringify(result));
    return result;
  };
  const supply = await operateStock({
    kind: "receipt",
    sku: "A",
    quantity: "10",
    location_id: "RECEIVING",
  });
  for (const [purpose, prefix] of [
    ["delivery", "DEL"],
    ["replenishment", "RPL"],
  ]) {
    const task = await operateStock({
      kind: "task_create",
      task_type: purpose,
      position_id: supply.position_id,
      quantity: "2",
      destination: "DISPATCH",
    });
    assert.match(task.task_id, new RegExp(`^${prefix}-`));
    assert.equal(task.task_type, purpose);
    const response = await fetch(
      base + `/api/v1/warehouses/${warehouse}/tasks`,
      { headers: { Authorization: `Bearer ${operate.token}` } },
    );
    const tasks = (await response.json()) as Row[];
    assert.equal(
      tasks.find((r: Row) => r.id === task.task_id)?.task_type,
      purpose,
    );
    const cancelled = await operateStock({
      kind: "task_cancel",
      task_id: task.task_id,
    });
    assert.equal(cancelled.task_type, purpose);
  }
});
