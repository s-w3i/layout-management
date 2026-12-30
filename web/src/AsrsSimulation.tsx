import { Utilization } from "./Utilization";
import { DeleteRun } from "./DeleteRun";
import { finishedRunStates as terminal } from "../../shared/simulation";
import { ZoneEquipment } from "./ZoneEquipment";
import type { ReplenishmentStrategy } from "../../shared/putaway";
import { strategyLabel, ToteOperations } from "./ToteOperations";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import {
  Activity,
  CirclePause,
  Play,
  Square,
  Download,
  Link,
  LoaderCircle,
  RefreshCw,
  ExternalLink,
  ArrowLeft,
  Plus,
  CheckCircle2,
} from "lucide-react";
import {
  defaultAsrsSettings,
  asrsEngineVersion,
  asrsSpeedLabel,
  asrsSpeeds,
  type AsrsSpeed,
  type AsrsSettings,
  type AsrsModel,
  type DateMode,
} from "../../shared/asrs";
import { exactQuantity } from "../../shared/inventory";
import type { Row } from "../../shared/model";
import { api } from "./api";
import { Badge, Field, Metric, Panel, Table, count } from "./components";

const Layout3D = lazy(() => import("./Layout3D"));
const ea = (q: unknown) => exactQuantity(Number(q ?? 0));
function SpeedSelect({
  speed,
  onChange,
  disabled,
  label,
}: {
  speed: AsrsSpeed;
  onChange: (speed: AsrsSpeed) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <select
      aria-label={label}
      value={speed}
      disabled={disabled}
      onChange={(e) => {
        const choice = asrsSpeeds.find((s) => String(s) === e.target.value);
        if (choice !== undefined) onChange(choice);
      }}
    >
      {asrsSpeeds.map((s) => (
        <option key={s} value={s}>
          {asrsSpeedLabel(s)}
        </option>
      ))}
    </select>
  );
}
const modes: [DateMode, string][] = [
  ["one_date", "One date"],
  ["multiple_dates", "Multiple dates"],
  ["one_month", "One month"],
  ["multiple_months", "Multiple months"],
  ["full", "Full dataset"],
];
const eventKinds = [
  "OPENING",
  "EMPTY_REMOVED",
  "SLOT_RESERVED",
  "PREPARATION_REQUESTED",
  "PUTAWAY_CONFIRMED",
  "REPLACEMENT_PACKED",
  "PICK_FACE_CONFIRMED",
  "ORDER_OUT",
  "REPLENISH_REQUEST",
  "REPLENISH_IN",
  "RETURN_IN",
  "RETURN_PUTAWAY",
  "UNFULFILLED",
  "MANUAL_REVIEW_REQUIRED",
  "TOTE_PICKUP",
  "WORKSTATION_ARRIVAL",
  "WORKSTATION_DEPARTURE",
  "TOTE_RETURN",
  "NO_MOVEMENT",
  "WORK_INSTRUCTION",
  "OPENING_SUPPLY",
  "STOCK_RESERVED",
  "SUPPLY_RESERVED",
  "SUPPLY_RESERVATION_RELEASED",
  "REFILL_TASK_CREATED",
  "RESERVATION_RELEASED",
  "STOCK_VERIFIED",
  "STOCK_DISCREPANCY",
  "REFILL_CONFIRMED",
  "RECEIPT_IN",
  "COUNT_ADJUSTMENT",
  "TASK_BLOCKED",
  "EXCEPTION_RESOLVED",
];

const identityColumns = [
  { key: "tote_id", label: "Tote" },
  { key: "lot", label: "Lot" },
  { key: "previous_tote_id", label: "Previous tote" },
  { key: "slot_id", label: "Slot" },
  { key: "zone_id", label: "Zone" },
  { key: "location_rule", label: "Location rule" },
];
const supported = (w?: Row) =>
  ["AMR", "Manual", "Mini-load ASRS"].includes(w?.system_type);
const taskColumns = [
  { key: "id", label: "Task" },
  { key: "station_id", label: "Station" },
  ...identityColumns,
  { key: "sku", label: "SKU" },
  { key: "kind", label: "Purpose" },
  { key: "state", label: "State" },
  {
    key: "lines",
    label: "Source orders / rows",
    render: (v: Row[]) =>
      (v ?? [])
        .map(
          (l) =>
            `${l.order_reference || "Order"} / ${l.source_row} (${l.source_date})`,
        )
        .join(", "),
  },
  {
    key: "requested_micro",
    label: "Requested EA",
    render: (v: unknown) => ea(v),
  },
  {
    key: "verified_micro",
    label: "Verified EA",
    render: (v: unknown) => (v == null ? "—" : ea(v)),
  },
  {
    key: "confirmed_micro",
    label: "Confirmed EA",
    render: (v: unknown) => ea(v),
  },
  {
    key: "before_micro",
    label: "Tote before → after EA",
    render: (v: unknown, r: Row) => `${ea(v)} → ${ea(r.after_micro)}`,
  },
  {
    key: "supply_before_micro",
    label: "Supply before → after EA",
    render: (v: unknown, r: Row) =>
      v == null ? "—" : `${ea(v)} → ${ea(r.supply_after_micro)}`,
  },
  { key: "last_request_id", label: "Last confirmation" },
  { key: "exception", label: "Exception" },
];

export default function AsrsSimulation({
  visible,
  workspaceId,
  dataOnly = false,
  initialRunId,
}: {
  visible: boolean;
  workspaceId: string;
  dataOnly?: boolean;
  initialRunId?: string;
}) {
  const [url, setUrl] = useState(window.location.origin),
    [token, setToken] = useState(""),
    [connection, setConnection] = useState<Row | null>(null);
  const [warehouse, setWarehouse] = useState(workspaceId),
    [dataset, setDataset] = useState(""),
    [calendar, setCalendar] = useState<Row | null>(null);
  const [mode, setMode] = useState<DateMode>("one_date"),
    [dates, setDates] = useState<string[]>([]),
    [months, setMonths] = useState<string[]>([]);
  const [settings, setSettings] = useState<AsrsSettings>(() =>
    structuredClone(defaultAsrsSettings),
  );
  const [equipment, setEquipment] = useState<Row | null>(null);
  const [strategy, setStrategy] = useState<ReplenishmentStrategy>("fixed");
  const [runMode, setRunMode] = useState("once");
  const [sampleSupply, setSampleSupply] = useState(true);
  const [executionMode, setExecutionMode] = useState("simulated");
  const [name, setName] = useState("ASRS simulation"),
    [busy, setBusy] = useState(""),
    [error, setError] = useState("");
  const [history, setHistory] = useState<Row[]>([]),
    [id, setId] = useState(
      initialRunId || localStorage.getItem("layout-generator-asrs-run") || "",
    ),
    [run, setRun] = useState<Row | null>(null);
  const [configuration, setConfiguration] = useState<{
    id: string;
    release: Row;
    model: AsrsModel;
  } | null>(null);
  const [view, setView] = useState("3d"),
    [crane, setCrane] = useState(""),
    [rack, setRack] = useState("");
  const [reviewStatus, setReviewStatus] = useState("open");
  const [refreshReview, setRefreshReview] = useState(0);
  const [tab, setTab] = useState(() =>
      dataOnly &&
      new URLSearchParams(window.location.search).get("tab") === "manual-review"
        ? "manual-review"
        : "events",
    ),
    [rows, setRows] = useState<Row[]>([]),
    [stock, setStock] = useState<Row[]>([]);
  const [sku, setSku] = useState(""),
    [sourceRow, setSourceRow] = useState(""),
    [kind, setKind] = useState("");
  const [movement, setMovement] = useState("");
  const [cursor, setCursor] = useState(0),
    [cursors, setCursors] = useState<number[]>([]),
    [page, setPage] = useState<Row | null>(null),
    [follow, setFollow] = useState(true);
  const [received, setReceived] = useState(performance.now());
  const [setupOpen, setSetupOpen] = useState(
    !dataOnly &&
      !initialRunId &&
      !localStorage.getItem("layout-generator-asrs-run"),
  );
  const source = () => ({ base_url: url, token });
  const execute = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError("");
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const selectRun = (next: string) => {
    setError("");
    setSetupOpen(!dataOnly && !next);
    setId(next);
    setConfiguration(null);
    setRun(null);
    setRows([]);
    setStock([]);
    setPage(null);
    setCursor(0);
    setCursors([]);
    setFollow(true);
    if (dataOnly) {
      const destination = new URL(window.location.href);
      if (next) destination.searchParams.set("run", next);
      else destination.searchParams.delete("run");
      window.history.replaceState(null, "", destination);
    } else {
      localStorage.setItem("layout-generator-asrs-run", next);
      if (new URLSearchParams(window.location.search).has("simulation")) {
        const destination = new URL(window.location.href);
        destination.searchParams.set("simulation", next);
        window.history.replaceState(null, "", destination);
      }
    }
  };
  const list = async () => {
    const values: Row[] = await api("/api/asrs/runs");
    setHistory(values);
    return values;
  };
  const forgetRun = (available = history) => {
    const remaining = available.filter((item) => item.id !== id);
    if (localStorage.getItem("layout-generator-asrs-run") === id)
      localStorage.removeItem("layout-generator-asrs-run");
    setHistory(remaining);
    selectRun(remaining[0]?.id ?? "");
    if (available.length === 100) void list().catch((e) => setError(e.message));
  };
  useEffect(() => {
    if (visible)
      void list()
        .then((values) => {
          if (!id || (!initialRunId && !values.some((r) => r.id === id)))
            selectRun(values[0]?.id || "");
        })
        .catch((e) => setError(e.message));
  }, [visible]);
  useEffect(() => {
    if (!visible || !id) return;
    let stopped = false,
      timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const refresh = async () => {
      if (document.hidden) {
        timer = setTimeout(refresh, 1000);
        return;
      }
      try {
        const value = await api(
          `/api/asrs/runs/${id}${dataOnly ? "/snapshot" : ""}`,
          {
            signal: controller.signal,
          },
        );
        if (stopped) return;
        setRun(value);
        setReceived(performance.now());
        if (
          value.status !== "preparing" &&
          value.state &&
          configuration?.id !== id
        ) {
          const model = await api(`/api/asrs/runs/${id}/model`, {
            signal: controller.signal,
          });
          if (!stopped) {
            setConfiguration({ id, ...model });
            setCrane((current) =>
              model.model.cranes.some((c: Row) => c.id === current)
                ? current
                : model.model.cranes[0]?.id || "",
            );
          }
        }
        if (!stopped)
          timer = setTimeout(refresh, terminal.has(value.status) ? 10000 : 600);
      } catch (e) {
        if (!stopped) {
          if ((e as { status?: number }).status === 404) {
            // A second tab may have removed the run while this one was open.
            const available = await list().catch(() => history);
            if (!stopped) forgetRun(available);
            return;
          }
          setError((e as Error).message);
          timer = setTimeout(refresh, 3000);
        }
      }
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [id, visible, configuration?.id, dataOnly]);
  useEffect(() => {
    if (!visible || !connection || !dataset) return;
    let active = true;
    setCalendar(null);
    void api("/api/asrs/calendar", {
      method: "POST",
      body: JSON.stringify({ ...source(), dataset_id: dataset }),
    })
      .then((value) => {
        if (!active) return;
        setCalendar(value);
        setDates(value.dates.slice(0, 1));
        setMonths(value.months.slice(0, 1));
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [connection, dataset]);
  useEffect(() => {
    setEquipment(null);
    if (
      !connection ||
      !connection.warehouses.some(
        (w: Row) =>
          w.id === warehouse && w.published_release_id && supported(w),
      )
    )
      return;
    let active = true;
    void api("/api/asrs/zones", {
      method: "POST",
      body: JSON.stringify({ ...source(), warehouse_id: warehouse }),
    })
      .then((p) => {
        if (active) setEquipment(p);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [connection, warehouse]);
  useEffect(() => {
    setCursor(0);
    setCursors([]);
    setRows([]);
    setPage(null);
  }, [id, sku, sourceRow, kind, movement, tab, follow, reviewStatus]);
  const ledger = tab === "events" || tab === "sku-movements";
  const query = new URLSearchParams({
    sku,
    ...(tab === "manual-review" ? { status: reviewStatus } : {}),
    ...(ledger
      ? {
          source_row: sourceRow,
          ...(tab === "events" ? { kind } : { movement }),
        }
      : {}),
    after: String(cursor),
    limit: "200",
    ...(follow && ledger ? { latest: "1" } : {}),
  }).toString();
  useEffect(() => {
    if (!dataOnly || !visible || !id || !run?.state) return;
    if (tab === "manual-review" && window.location.hash === "#review-tabs") {
      document.getElementById("review-tabs")?.scrollIntoView();
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search,
      );
    }
    let stopped = false,
      timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const refresh = async () => {
      if (document.hidden) {
        timer = setTimeout(refresh, 1000);
        return;
      }
      try {
        if (tab === "stock") {
          const values = await api(
            `/api/asrs/runs/${id}/stock?sku=${encodeURIComponent(sku)}`,
            { signal: controller.signal },
          );
          if (!stopped) setStock(values);
        } else {
          const value = await api(`/api/asrs/runs/${id}/${tab}?${query}`, {
            signal: controller.signal,
          });
          if (!stopped) {
            setRows(value.rows);
            setPage(value);
          }
        }
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      }
      if (!stopped && run.status === "running")
        timer = setTimeout(refresh, 1000);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    dataOnly,
    id,
    visible,
    tab,
    query,
    run?.status,
    !!run?.state,
    refreshReview,
    run?.manual_review?.open,
  ]);
  const control = (action: string, extra: Row = {}) =>
    execute("Updating simulation", async () => {
      const value = await api(`/api/asrs/runs/${id}/control`, {
        method: "POST",
        body: JSON.stringify({ action, ...extra }),
      });
      setRun(value);
      setReceived(performance.now());
      await list();
    });
  const state = run?.state;
  const legacyRun =
    !!run && !!state && run.config.engine_version !== asrsEngineVersion;
  const live = useMemo(
    () =>
      state && configuration
        ? {
            cranes: state.cranes,
            slots: configuration.model.putaway?.slots,
            placements:
              state.placements &&
              Object.fromEntries(
                configuration.model.loads.map((l, i) => [
                  l.id,
                  state.placements[i],
                ]),
              ),
            now: state.now,
            received_at: received,
            axes: run!.config.settings.axes,
            speed: run!.config.settings.speed,
            running: visible && run!.status === "running",
            quantities: Object.fromEntries(
              configuration.model.loads.map((l, i) => [
                l.id,
                state.load_quantities[i],
              ]),
            ),
          }
        : undefined,
    [
      state,
      configuration,
      received,
      visible,
      run?.status,
      run?.config.settings,
    ],
  );
  const selectedCrane = state?.cranes.find((c: Row) => c.id === crane);
  const selectedWarehouse = connection?.warehouses.find(
    (w: Row) => w.id === warehouse,
  );
  const validWarehouse =
    supported(selectedWarehouse) && selectedWarehouse?.published_release_id;
  const chosen =
    mode === "full"
      ? (calendar?.dates?.length ?? 0)
      : mode.includes("month")
        ? (calendar?.dates ?? []).filter((d: string) =>
            months.includes(d.slice(0, 7)),
          ).length
        : dates.length;
  const finishedLines = state
    ? state.totals.completed +
      state.totals.returned +
      state.totals.zero +
      state.totals.unfulfilled
    : 0;
  const skuStock = useMemo(() => {
    const summary = new Map<string, Row>();
    for (const load of stock) {
      const row = summary.get(load.sku) ?? {
        sku: load.sku,
        initial: 0,
        current: 0,
        buffer: configuration?.model.buffers[load.sku] ?? 0,
        receiving: load.receiving_micro,
      };
      row.initial += load.initial_micro;
      row.current += load.quantity_micro;
      summary.set(load.sku, row);
    }
    return [...summary.values()];
  }, [stock, configuration]);
  const activeTasks: Row[] = state?.tasks ?? [];
  const blockedTasks = activeTasks.filter(
    (task) => task.state === "blocked",
  ).length;
  const percent = state?.input_line_count
    ? Math.min(100, Math.round((finishedLines / state.input_line_count) * 100))
    : 0;
  const runSelector = (
    <Field label="Run" className="asrs-run-selector">
      <select
        aria-label="Simulation run"
        value={id}
        disabled={!!busy}
        onChange={(e) => selectRun(e.target.value)}
      >
        <option value="">Choose a run</option>
        {history.map((item) => (
          <option key={item.id} value={item.id}>
            {item.config.name} ·{" "}
            {(run && item.id === run.id ? run.status : item.status).replaceAll(
              "_",
              " ",
            )}
          </option>
        ))}
      </select>
    </Field>
  );
  const deleteRun = run && run.id === id && terminal.has(run.status) && (
    <DeleteRun
      key={id}
      system="ASRS"
      id={id}
      label={`${run.config.name} · ${new Date(run.created_at).toLocaleString()}`}
      disabled={!!busy}
      onDeleted={forgetRun}
    />
  );
  return (
    <div
      className={`asrs-page ${dataOnly ? "asrs-data-page" : "asrs-monitor-page"}`}
    >
      {error && (
        <div className="notice notice-error" role="alert">
          <strong>Simulation needs attention</strong>
          <p>{error}</p>
          <button className="button button-small" onClick={() => setError("")}>
            Dismiss
          </button>
        </div>
      )}

      {dataOnly ? (
        <header className="asrs-data-heading">
          <div>
            <a
              className="asrs-back-link"
              href={`/?simulation=${encodeURIComponent(id)}`}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              Back to simulation
            </a>
            <h1>Simulation data</h1>
            <p>Detailed balances, task records and stock-flow exports.</p>
            {run?.state && (
              <p>
                {run.config.warehouse_name} · published v
                {run.config.release_version} · {run.config.dates.length}{" "}
                selected dates · {run.config.time_zone} ·{" "}
                {strategyLabel(run.config)}
              </p>
            )}
          </div>
          <div className="asrs-data-selection">
            {runSelector}
            <button
              className="icon-button"
              aria-label="Refresh run list"
              disabled={!!busy}
              onClick={() =>
                void execute("Refreshing", async () => {
                  await list();
                })
              }
            >
              <RefreshCw size={17} aria-hidden="true" />
            </button>
            {deleteRun}
          </div>
        </header>
      ) : (
        !setupOpen && (
          <div className="asrs-monitor-toolbar">
            {runSelector}
            {run && (
              <Badge
                tone={
                  run.status === "running" || run.status === "completed"
                    ? "green"
                    : ""
                }
              >
                {run.status.replaceAll("_", " ")}
              </Badge>
            )}
            <div className="asrs-monitor-actions">
              {run && state && !terminal.has(run.status) && (
                <>
                  <label className="asrs-speed">
                    Speed
                    <SpeedSelect
                      label="Simulation speed"
                      speed={run.config.settings.speed}
                      disabled={!!busy || legacyRun}
                      onChange={(speed) => void control("speed", { speed })}
                    />
                  </label>
                  <button
                    className="button button-primary"
                    disabled={
                      !!busy ||
                      legacyRun ||
                      !["ready", "paused", "running"].includes(run.status)
                    }
                    onClick={() =>
                      void control(
                        run.status === "running" ? "pause" : "resume",
                      )
                    }
                  >
                    {run.status === "running" ? (
                      <CirclePause size={16} aria-hidden="true" />
                    ) : (
                      <Play size={16} aria-hidden="true" />
                    )}
                    {run.status === "running"
                      ? "Pause"
                      : run.status === "ready"
                        ? "Start"
                        : "Resume"}
                  </button>
                  <button
                    className="icon-button"
                    aria-label="Stop simulation"
                    title="Stop simulation"
                    disabled={!!busy || terminal.has(run.status)}
                    onClick={() => {
                      if (
                        window.confirm(
                          "Stop this run and retain its incomplete stock-flow ledger? Use Pause to continue later.",
                        )
                      )
                        void control("stop");
                    }}
                  >
                    <Square size={16} aria-hidden="true" />
                  </button>
                </>
              )}
              {id && (
                <a
                  className="button"
                  href={`/?view=asrs-data&run=${encodeURIComponent(id)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open run data
                  <ExternalLink size={15} aria-hidden="true" />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              )}
              {deleteRun}
              <button className="button" onClick={() => setSetupOpen(true)}>
                <Plus size={16} aria-hidden="true" />
                New simulation
              </button>
            </div>
          </div>
        )
      )}
      {dataOnly && !id && history.length === 0 && (
        <p className="ut-empty" role="status">No saved ASRS runs. Go back to simulation to prepare a new run.</p>
      )}
      {!dataOnly && setupOpen && (
        <section className="asrs-setup" aria-label="New simulation settings">
          <div className="asrs-setup-heading">
            <h2>New simulation</h2>
            {id && (
              <button
                className="button button-small"
                onClick={() => setSetupOpen(false)}
              >
                <ArrowLeft size={16} aria-hidden="true" />
                Back to simulation
              </button>
            )}
          </div>
          <div className="asrs-setup-panels">
            <Panel
              title="Connect to a deployed warehouse"
              subtitle="Read a published layout and retained order lines through the warehouse API. Simulated inventory stays in its own ledger."
            >
              <div className="form-grid">
                <Field
                  label="Warehouse API origin"
                  hint="This server connects automatically. For another deployment, use its origin or your SSH tunnel."
                >
                  <input
                    type="url"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      setConnection(null);
                      setCalendar(null);
                    }}
                  />
                </Field>
                <Field
                  label="Read API key"
                  hint="Required for another deployment. Kept in memory only."
                >
                  <input
                    type="password"
                    autoComplete="off"
                    value={token}
                    onChange={(e) => {
                      setToken(e.target.value);
                      setConnection(null);
                    }}
                  />
                </Field>
              </div>
              <button
                className="button"
                disabled={!!busy}
                onClick={() =>
                  void execute("Connecting", async () => {
                    const value = await api("/api/asrs/connect", {
                      method: "POST",
                      body: JSON.stringify(source()),
                    });
                    setConnection(value);
                    setWarehouse(
                      value.warehouses.some(
                        (w: Row) =>
                          w.id === workspaceId && w.published_release_id,
                      )
                        ? workspaceId
                        : value.warehouses.find(
                            (w: Row) => supported(w) && w.published_release_id,
                          )?.id || "",
                    );
                    setDataset(
                      value.datasets.find(
                        (d: Row) => d.raw_count > 0 && d.status === "ready",
                      )?.id || "",
                    );
                  })
                }
              >
                <Link size={16} aria-hidden="true" />
                {busy === "Connecting" ? "Connecting…" : "Connect"}
              </button>
              {connection && (
                <p className="asrs-help" role="status">
                  Connected to {connection.source_url}.{" "}
                  {connection.warehouses.length} warehouses ·{" "}
                  {
                    connection.datasets.filter(
                      (d: Row) => d.raw_count > 0 && d.status === "ready",
                    ).length
                  }{" "}
                  histories with original order lines.
                </p>
              )}
            </Panel>
            {connection && (
              <Panel
                title="Prepare a simulation"
                subtitle="Opening stock comes from the published layout. These settings apply only to this run."
              >
                <div className="form-grid">
                  <Field label="Published warehouse">
                    <select
                      value={warehouse}
                      onChange={(e) => setWarehouse(e.target.value)}
                    >
                      <option value="">Choose a published warehouse</option>
                      {connection.warehouses.map((w: Row) => (
                        <option
                          key={w.id}
                          value={w.id}
                          disabled={!supported(w) || !w.published_release_id}
                        >
                          {w.name} · {w.system_type}
                          {w.published_release_id
                            ? ` · v${w.published_version}`
                            : " · publish first"}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Order history">
                    <select
                      value={dataset}
                      onChange={(e) => setDataset(e.target.value)}
                    >
                      <option value="">Choose retained order lines</option>
                      {connection.datasets.map((d: Row) => (
                        <option
                          key={d.id}
                          value={d.id}
                          disabled={!d.raw_count || d.status !== "ready"}
                        >
                          {d.name} · {count(d.raw_count)} retained lines
                          {!d.raw_count ? " · reimport original file" : ""}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Run name">
                    <input
                      value={name}
                      maxLength={120}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </Field>
                  <Field label="Period mode">
                    <select
                      value={mode}
                      onChange={(e) => {
                        const m = e.target.value as DateMode;
                        setMode(m);
                        if (m === "one_date") setDates(dates.slice(0, 1));
                        if (m === "one_month") setMonths(months.slice(0, 1));
                      }}
                    >
                      {modes.map(([v, label]) => (
                        <option key={v} value={v}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                <Field
                  label="Replenishment strategy"
                  hint={
                    strategy === "fixed"
                      ? "All zones use only the slots assigned to each SKU in the published layout. A SKU with one slot always returns to it."
                      : "All zones allow any free, compatible slot in the original zone."
                  }
                >
                  <select
                    aria-label="Replenishment strategy"
                    value={strategy}
                    onChange={(e) =>
                      setStrategy(e.target.value as ReplenishmentStrategy)
                    }
                  >
                    <option value="dynamic">Item 1 · Dynamic</option>
                    <option value="fixed">Item 2 · Fixed</option>
                  </select>
                </Field>
                {validWarehouse &&
                  equipment?.storage_layout.system_type ===
                    "Mini-load ASRS" && (
                    <ZoneEquipment
                      modes={equipment.zone_modes}
                      onChange={(zone_modes) =>
                        setEquipment({ ...equipment, zone_modes })
                      }
                    />
                  )}
                {!validWarehouse && (
                  <p className="asrs-help">
                    Load a manual shelf or mini-load ASRS grid in the planning
                    workflow, calculate stock, generate the layout, then
                    register and publish it in Data & inventory.
                  </p>
                )}
                {calendar && (
                  <>
                    {mode === "one_date" && (
                      <Field label="Observed date">
                        <select
                          value={dates[0] || ""}
                          onChange={(e) => setDates([e.target.value])}
                        >
                          {calendar.dates.map((d: string) => (
                            <option key={d}>{d}</option>
                          ))}
                        </select>
                      </Field>
                    )}
                    {mode === "one_month" && (
                      <Field label="Observed month">
                        <select
                          value={months[0] || ""}
                          onChange={(e) => setMonths([e.target.value])}
                        >
                          {calendar.months.map((d: string) => (
                            <option key={d}>{d}</option>
                          ))}
                        </select>
                      </Field>
                    )}
                    {(mode === "multiple_dates" ||
                      mode === "multiple_months") && (
                      <fieldset className="asrs-date-list">
                        <legend>
                          {mode === "multiple_dates"
                            ? "Observed dates"
                            : "Observed months"}
                        </legend>
                        <div>
                          {(mode === "multiple_dates"
                            ? calendar.dates
                            : calendar.months
                          ).map((d: string) => {
                            const values =
                                mode === "multiple_dates" ? dates : months,
                              setter =
                                mode === "multiple_dates"
                                  ? setDates
                                  : setMonths;
                            return (
                              <label key={d}>
                                <input
                                  type="checkbox"
                                  checked={values.includes(d)}
                                  onChange={(e) =>
                                    setter(
                                      e.target.checked
                                        ? [...values, d]
                                        : values.filter((v) => v !== d),
                                    )
                                  }
                                />
                                {d}
                              </label>
                            );
                          })}
                        </div>
                      </fieldset>
                    )}
                    <p className="asrs-help">
                      {chosen} observed dates selected · {calendar.dates[0]}{" "}
                      through {calendar.dates.at(-1)}. All selected orders queue
                      at Start. Original dates and times remain in the audit
                      log.
                    </p>
                  </>
                )}
                <div className="form-grid">
                  <Field label="Order flow">
                    <select
                      value={runMode}
                      onChange={(e) => setRunMode(e.target.value)}
                    >
                      <option value="once">
                        One wave · stop when complete
                      </option>
                      <option value="live">
                        Continuous · accept live orders
                      </option>
                      <option value="repeat">
                        Continuous · repeat selected orders
                      </option>
                    </select>
                  </Field>
                  <Field label="Opening reserve">
                    <select
                      value={sampleSupply ? "sample" : "empty"}
                      onChange={(e) =>
                        setSampleSupply(e.target.value === "sample")
                      }
                    >
                      <option value="sample">Sample stock from demand</option>
                      <option value="empty">Empty · require receipts</option>
                    </select>
                  </Field>
                  <Field label="Equipment and stations">
                    <select
                      value={executionMode}
                      onChange={(e) => setExecutionMode(e.target.value)}
                    >
                      <option value="simulated">Automatic demonstration</option>
                      <option value="external">
                        Operator scans or external API
                      </option>
                    </select>
                  </Field>
                  <Field label="Starting speed">
                    <SpeedSelect
                      label="Starting speed"
                      speed={settings.speed}
                      onChange={(speed) => setSettings({ ...settings, speed })}
                    />
                  </Field>
                  <Field
                    label="Replenishment preparation lead time (seconds)"
                    hint="Time to prepare replacement stock. Crane travel and station work take additional time."
                  >
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={settings.replenishment_lead_seconds}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          replenishment_lead_seconds: Number(e.target.value),
                        })
                      }
                    />
                  </Field>
                </div>
                <p className="asrs-help">
                  {runMode === "repeat"
                    ? executionMode === "simulated" && sampleSupply
                      ? "A simulated supplier covers shortages and restores consumed reserve between waves. Each delivery is logged. "
                      : "Receive additional reserve stock as needed between waves. "
                    : runMode === "live"
                      ? "The run stays open after the last order. Submit new orders and receipts in Tote operations. "
                      : ""}
                  1× runs in real time. MAX processes events as quickly as
                  possible. Travel and replenishment delays count in simulated
                  time at every speed. You can change speed during a run.
                  {executionMode === "external" &&
                    " Operator and API confirmations are still required."}
                </p>
                <details className="asrs-assumptions">
                  <summary>Motion settings and replenishment rules</summary>
                  <p>
                    One fixed-aisle crane per workstation. X and Z move
                    together; forks move only after rail and lift travel stop.
                    Engineering assumptions are editable below.
                  </p>
                  <div className="form-grid">
                    {settings.axes.map((axis, i) => (
                      <Field
                        key={i}
                        label={`${["X rail", "Y fork", "Z lift"][i]} · speed m/s / acceleration m/s²`}
                      >
                        <span className="asrs-axis">
                          <input
                            aria-label={`${["X", "Y", "Z"][i]} speed`}
                            type="number"
                            min="0.001"
                            step="0.1"
                            value={axis.speed}
                            onChange={(e) =>
                              setSettings({
                                ...settings,
                                axes: settings.axes.map((a, j) =>
                                  j === i
                                    ? { ...a, speed: Number(e.target.value) }
                                    : a,
                                ) as AsrsSettings["axes"],
                              })
                            }
                          />
                          <input
                            aria-label={`${["X", "Y", "Z"][i]} acceleration`}
                            type="number"
                            min="0.001"
                            step="0.1"
                            value={axis.acceleration}
                            onChange={(e) =>
                              setSettings({
                                ...settings,
                                axes: settings.axes.map((a, j) =>
                                  j === i
                                    ? {
                                        ...a,
                                        acceleration: Number(e.target.value),
                                      }
                                    : a,
                                ) as AsrsSettings["axes"],
                              })
                            }
                          />
                        </span>
                      </Field>
                    ))}
                    {[
                      ["picking_seconds", "Picking / refill handoff seconds"],
                      ["extraction_seconds", "Extraction dwell seconds"],
                      ["replacement_seconds", "Replacement dwell seconds"],
                      ["workstation_height_m", "Workstation height metres"],
                    ].map(([key, label]) => (
                      <Field key={key} label={label}>
                        <input
                          type="number"
                          min="0"
                          step="0.1"
                          value={Number(settings[key as keyof AsrsSettings])}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              [key]: Number(e.target.value),
                            })
                          }
                        />
                      </Field>
                    ))}
                  </div>
                  <p>
                    A planned last pick starts preparation. Confirm zero and
                    remove the empty tote before storing a different tote for
                    the same SKU. Item 1 uses a compatible slot in the zone.
                    Item 2 waits for an assigned SKU slot. Partial totes stay in
                    use.
                  </p>
                  <p>
                    Supply is finite. Opening sample supply equals the selected
                    positive demand; review it in Open run data before Start.
                    Refills transfer that stock into totes; they never create
                    stock. Negative rows become verified return receipts. Orders
                    without eligible slots go to human review. External clients
                    can post additional receipts.
                  </p>
                </details>
                <button
                  className="button button-primary"
                  disabled={
                    !!busy ||
                    !validWarehouse ||
                    !equipment ||
                    !calendar?.raw_count ||
                    !chosen ||
                    run?.status === "preparing" ||
                    run?.status === "running"
                  }
                  onClick={() =>
                    void execute("Preparing", async () => {
                      const value = await api("/api/asrs/runs", {
                        method: "POST",
                        body: JSON.stringify({
                          ...source(),
                          warehouse_id: warehouse,
                          dataset_id: dataset,
                          name,
                          selection: { mode, dates, months },
                          settings,
                          execution_mode: executionMode,
                          replenishment_strategy: strategy,
                          zone_modes: equipment!.zone_modes,
                          run_mode: runMode,
                          supply_stock: sampleSupply ? undefined : {},
                        }),
                      });
                      selectRun(value.id);
                      await list();
                    })
                  }
                >
                  <Activity size={16} aria-hidden="true" />
                  Prepare simulation
                </button>
              </Panel>
            )}
          </div>
        </section>
      )}
      {!dataOnly && !setupOpen && run?.status === "preparing" && (
        <div className="notice" role="status">
          <LoaderCircle className="spin" size={17} aria-hidden="true" />
          Preparing warehouse and orders…
        </div>
      )}
      {!dataOnly && !setupOpen && legacyRun && (
        <div className="notice warning">
          This run uses an earlier engine. Open its data to review results, or
          prepare a new simulation.
        </div>
      )}
      {!dataOnly &&
        !setupOpen &&
        state &&
        !!(
          blockedTasks ||
          state.waiting_for_supply ||
          (state.totals.unfulfilled && !run?.manual_review?.total)
        ) && (
          <div className="asrs-monitor-notice" role="status">
            {blockedTasks
              ? `${blockedTasks} blocked tasks`
              : state.waiting_for_supply
                ? `${state.waiting_for_supply} refills waiting for supply`
                : `${state.totals.unfulfilled} unfulfilled order lines`}
            . Open run data for details.
          </div>
        )}
      {!setupOpen &&
        run?.status === "ready" &&
        !!run.config.initial_review_lines && (
          <div className="notice warning" role="status">
            {count(run.config.initial_review_lines)} of{" "}
            {count(run.config.input_line_count)} selected order lines will go to
            human review at Start. These SKUs have no eligible slot.
          </div>
        )}
      {!setupOpen && !!run?.manual_review?.open && (
        <div className="notice warning" role="status">
          {run.manual_review.open === 1
            ? "1 order line needs human review. No equipment task was issued."
            : `${count(run.manual_review.open)} order lines need human review. No equipment tasks were issued for these lines.`}{" "}
          {dataOnly ? (
            <button
              className="button button-small"
              onClick={() => {
                setTab("manual-review");
                setRows([]);
                setSku("");
                setReviewStatus("open");
                setRefreshReview((n) => n + 1);
                document.getElementById("review-tabs")?.scrollIntoView();
              }}
            >
              Review orders
            </button>
          ) : (
            <a
              href={`/?view=asrs-data&run=${encodeURIComponent(id)}&tab=manual-review#review-tabs`}
              target="_blank"
              rel="noreferrer"
            >
              Review orders
            </a>
          )}
        </div>
      )}
      {!dataOnly && !setupOpen && configuration && state && (
        <>
          <Utilization key={"utilization-" + id} system="ASRS" runId={id} status={visible ? run.status : "hidden"}>
          <div className="asrs-live-stage">
            <Panel
              title="Live warehouse"
              action={
                <div
                  className="asrs-toggle"
                  role="group"
                  aria-label="Warehouse view"
                >
                  <button
                    className="button button-small"
                    aria-pressed={view === "3d"}
                    onClick={() => setView("3d")}
                  >
                    3D
                  </button>
                  <button
                    className="button button-small"
                    aria-pressed={view === "plan"}
                    onClick={() => setView("plan")}
                  >
                    2D plan
                  </button>
                </div>
              }
            >
              {view === "3d" ? (
                <Suspense fallback={<p role="status">Loading 3D renderer…</p>}>
                  <Layout3D
                    project={configuration.release.warehouse.project}
                    geometry={configuration.release.warehouse.geometry}
                    result={configuration.release.slotting}
                    selected={rack}
                    onSelect={setRack}
                    simulation={live}
                    compact
                  />
                </Suspense>
              ) : (
                <AsrsPlan
                  configuration={configuration}
                  state={state}
                  selected={crane}
                />
              )}
              {view === "plan" && (
                <Field label="Highlight crane">
                  <select
                    value={crane}
                    onChange={(event) => setCrane(event.target.value)}
                  >
                    {state.cranes.map((item: Row) => (
                      <option key={item.id} value={item.id}>
                        {item.id} · {item.workstation}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
            </Panel>
          </div>
          </Utilization>
          <aside className="asrs-progress-panel" aria-label="Task progress">
            <div className="asrs-progress-heading">
              <h2>Task progress</h2>
              <span>
                {run.config.settings.speed === 1
                  ? "Real time · 1×"
                  : "Speed · " + asrsSpeedLabel(run.config.settings.speed)}
              </span>
            </div>
            <div className="asrs-overall-progress">
              <strong>{percent}%</strong>
              <span>
                {count(finishedLines)} / {count(state.input_line_count)} order
                lines accounted
              </span>
              <progress
                aria-label="Order progress"
                max={state.input_line_count || 1}
                value={finishedLines}
              />
            </div>
            <dl className="asrs-run-facts">
              <div>
                <dt>Elapsed</dt>
                <dd>
                  {Math.floor(state.now / 3600) > 0
                    ? `${Math.floor(state.now / 3600)}h `
                    : ""}
                  {Math.floor(state.now / 60) % 60}m{" "}
                  {Math.floor(state.now) % 60}s
                </dd>
              </div>
              <div>
                <dt>Outbound EA</dt>
                <dd>{ea(state.totals.outbound)}</dd>
              </div>
              <div>
                <dt>Crane cycles</dt>
                <dd>{count(state.totals.cycles)}</dd>
              </div>
              <div>
                <dt>Active tasks</dt>
                <dd>{activeTasks.length}</dd>
              </div>
            </dl>
            <div
              className="asrs-task-list"
              role="region"
              aria-label="Active tasks"
              tabIndex={activeTasks.length ? 0 : undefined}
            >
              {activeTasks.length ? (
                activeTasks.map((task) => (
                  <TaskProgress key={task.id} task={task} />
                ))
              ) : (
                <div className="asrs-progress-empty">
                  <CheckCircle2 size={25} aria-hidden="true" />
                  <strong>
                    {terminal.has(run.status)
                      ? "Run finished"
                      : run.status === "ready"
                        ? "Ready to start"
                        : "No active tasks"}
                  </strong>
                  <p>
                    {terminal.has(run.status)
                      ? run.progress
                      : run.status === "ready"
                        ? "Press Start to begin the warehouse simulation."
                        : "Stations will appear here when work begins."}
                  </p>
                </div>
              )}
            </div>
            <p className="asrs-progress-caption">
              {run.config.warehouse_name} · {strategyLabel(run.config)} ·{" "}
              {run.config.execution_mode === "external"
                ? "External confirmations"
                : "Automatic stations"}
            </p>
            {configuration.model.warnings.length > 0 && (
              <a
                className="asrs-back-link"
                href={`/?view=asrs-data&run=${encodeURIComponent(id)}`}
                target="_blank"
                rel="noreferrer"
              >
                {configuration.model.warnings.length} model warnings
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
          </aside>
        </>
      )}
      {dataOnly && state && run && (
        <Utilization key={"utilization-" + id} system="ASRS" runId={id} status={visible ? run.status : "hidden"}/>
      )}
      {!setupOpen && run && state?.placements && (
        <ToteOperations run={run} key={run.id} />
      )}
      {dataOnly && state && (
        <>
          <div className="metrics-grid asrs-metrics">
            <Metric
              label="Simulation clock"
              value={state.simulation_time_local.replace("T", " ").slice(0, 19)}
              detail={`${run.config.time_zone} · elapsed ${Number(state.now).toFixed(1)} s`}
            />
            <Metric
              label="Accounted order lines"
              value={`${count(finishedLines)} / ${count(state.input_line_count)}`}
              detail={`${count(state.totals.unfulfilled)} unfulfilled · ${count(state.totals.returned)} returned`}
            />
            <Metric
              label="Confirmed outbound EA"
              value={ea(state.totals.outbound)}
              detail={`${ea(state.totals.inbound)} received into supply`}
            />
            <Metric
              label="On hand EA"
              value={ea(state.onhand_micro)}
              detail={`${count(state.totals.replenishments)} replenishments · ${count(state.totals.cycles)} crane cycles`}
            />
          </div>

          {configuration?.model.warnings.map((warning) => (
            <div className="notice warning" key={warning}>
              {warning}
            </div>
          ))}
        </>
      )}
      {dataOnly && run && state && run.config.workflow && (
        <Panel
          title="Work confirmations"
          subtitle={
            run.config.execution_mode === "external"
              ? "Operator or API confirmations"
              : "Automatic equipment and station confirmations"
          }
        >
          <p className="asrs-help">
            {run.config.supply_origin}. Supply balances below include subsequent
            receipts and refills.
          </p>
          {!!state.waiting_for_supply && (
            <div className="notice warning" role="status">
              {state.waiting_for_supply} refill requests waiting for supply.
              Other executable work continues.
            </div>
          )}
          {(state.tasks ?? []).some((t: Row) => t.state === "blocked") && (
            <div className="notice warning" role="status">
              Station work is blocked. Review the exception and resolve it
              through the API.
            </div>
          )}
          <Table
            label="Finite supply stock"
            rows={run.supply ?? state.supply ?? []}
            columns={[
              { key: "sku", label: "SKU" },
              {
                key: "quantity_micro",
                label: "Supply EA",
                render: (v) => ea(v),
              },
              {
                key: "reserved_micro",
                label: "Reserved EA",
                render: (v) => ea(v),
              },
              {
                key: "available_micro",
                label: "Available EA",
                render: (v) => ea(v),
              },
              { key: "revision", label: "Revision" },
            ]}
          />
          <Table
            label="Current station work"
            rows={state.tasks ?? []}
            columns={taskColumns}
          />
          <Table
            label="Recent API confirmations"
            rows={(run.device_actions ?? []).slice(0, 15)}
            columns={[
              { key: "request_id", label: "Request ID" },
              { key: "route", label: "API command" },
              { key: "status", label: "Outcome" },
              { key: "attempts", label: "Attempts" },
              { key: "error", label: "Last error" },
            ]}
          />
          <a
            className="button button-small"
            href={`/api/asrs/runs/${id}/stock.csv`}
          >
            <Download size={16} aria-hidden="true" />
            Export tote and supply balances
          </a>
        </Panel>
      )}

      {dataOnly && configuration && state && (
        <>
          <Panel title="Cranes and positions">
            <Field label="Inspect crane">
              <select value={crane} onChange={(e) => setCrane(e.target.value)}>
                {state.cranes.map((c: Row) => (
                  <option key={c.id} value={c.id}>
                    {c.id} · {c.workstation}
                  </option>
                ))}
              </select>
            </Field>
            {selectedCrane && (
              <AsrsElevation
                model={configuration.model}
                placements={state.placements}
                crane={selectedCrane}
              />
            )}
            <Table
              label="ASRS cranes"
              rows={state.cranes}
              columns={[
                { key: "id", label: "Crane" },
                { key: "stage", label: "Stage" },
                { key: "sku", label: "SKU" },
                { key: "tote_id", label: "Tote" },
                { key: "queue", label: "Queued groups" },
                { key: "pending_refills", label: "Refill requests" },
                { key: "cycles", label: "Cycles" },
                {
                  key: "position",
                  label: "X / Y / Z m",
                  render: (v) => v.map((n: number) => n.toFixed(2)).join(" / "),
                },
              ]}
            />
          </Panel>
          <Panel
            title="Stock-flow audit"
            subtitle="Immutable movements link simulated time, source row, order reference, SKU, quantity, tote, crane and origin/destination. Source row is the original file row number."
          >
            <div
              className="management-tabs"
              role="group"
              id="review-tabs"
              aria-label="Simulation data view"
            >
              {[
                ["events", "Stock flow"],
                ["sku-movements", "SKU in / out"],
                ["orders", "Order lines"],
                [
                  "manual-review",
                  `Human review (${run.manual_review?.open ?? 0})`,
                ],
                ["stock", "Tote balances"],
                ["tasks", "Task confirmations"],
              ].map(([value, label]) => (
                <button
                  key={value}
                  className={tab === value ? "active" : ""}
                  aria-pressed={tab === value}
                  onClick={() => {
                    if (value === tab) return;
                    setRows([]);
                    setPage(null);
                    setCursor(0);
                    setCursors([]);
                    setTab(value);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <div
              className={
                tab === "sku-movements" ? "form-grid columns-3" : "form-grid"
              }
            >
              <Field label="Exact SKU filter">
                <input
                  value={sku}
                  onChange={(e) => setSku(e.target.value)}
                  placeholder="All SKUs"
                />
              </Field>
              {tab === "manual-review" && (
                <Field label="Handoff status">
                  <select
                    value={reviewStatus}
                    onChange={(e) => setReviewStatus(e.target.value)}
                  >
                    <option value="open">Open</option>
                    <option value="handed_off">Handed off</option>
                    <option value="">All</option>
                  </select>
                </Field>
              )}
              {ledger && (
                <>
                  <Field label="Original source row">
                    <input
                      type="number"
                      min="1"
                      value={sourceRow}
                      onChange={(e) => setSourceRow(e.target.value)}
                      placeholder="All order lines"
                    />
                  </Field>
                  {tab === "events" ? (
                    <Field label="Movement kind">
                      <select
                        value={kind}
                        onChange={(e) => setKind(e.target.value)}
                      >
                        <option value="">All movements</option>
                        {eventKinds.map((k) => (
                          <option key={k}>{k}</option>
                        ))}
                      </select>
                    </Field>
                  ) : (
                    <Field label="SKU movement type">
                      <select
                        value={movement}
                        onChange={(e) => setMovement(e.target.value)}
                      >
                        <option value="">All SKU movements</option>
                        <option value="consume">Consume</option>
                        <option value="replenish">Replenish</option>
                        <option value="return">Return</option>
                      </select>
                    </Field>
                  )}
                </>
              )}
            </div>
            {ledger && (
              <label className="asrs-check">
                <input
                  type="checkbox"
                  checked={follow}
                  onChange={(e) => setFollow(e.target.checked)}
                />
                Follow latest 200{" "}
                {tab === "sku-movements" ? "SKU movements" : "movements"}. Clear
                to browse from the beginning.
              </label>
            )}
            {tab === "stock" ? (
              <>
                <p className="asrs-help">
                  Buffer checks compare the SKU’s total in assigned totes.
                  Refills transfer finite supply stock into totes. Reservations
                  reduce availability without changing physical quantities.
                </p>
                <Table
                  label="SKU stock and buffer targets"
                  rows={skuStock}
                  columns={[
                    { key: "sku", label: "SKU" },
                    {
                      key: "initial",
                      label: "Initial assigned EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "current",
                      label: "Assigned-tote stock EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "buffer",
                      label: "Buffer stock EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "receiving",
                      label: "Receiving EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "buffer_state",
                      label: "Buffer check",
                      render: (_v, r) => (
                        <Badge tone={r.current < r.buffer ? "amber" : "green"}>
                          {r.current < r.buffer
                            ? "Below buffer"
                            : "At or above buffer"}
                        </Badge>
                      ),
                    },
                  ]}
                />
                <Table
                  label="Simulated tote balances"
                  rows={stock}
                  columns={[
                    { key: "sku", label: "SKU" },
                    ...identityColumns,
                    { key: "id", label: "Load" },
                    {
                      key: "initial_micro",
                      label: "Initial EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "quantity_micro",
                      label: "Current EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "reserved_micro",
                      label: "Reserved EA",
                      render: (v) => ea(v),
                    },
                    {
                      key: "available_micro",
                      label: "Available EA",
                      render: (v) => ea(v),
                    },
                    { key: "revision", label: "Revision" },
                    { key: "location", label: "Current location" },
                    { key: "crane", label: "Crane" },
                  ]}
                />
              </>
            ) : (
              <>
                <div className="asrs-export">
                  <a
                    className="button button-small"
                    href={`/api/asrs/runs/${id}/${tab}.csv?${new URLSearchParams({ sku, ...(tab === "manual-review" ? { status: reviewStatus } : {}), ...(ledger ? { source_row: sourceRow, ...(tab === "events" ? { kind } : { movement }) } : {}) })}`}
                  >
                    <Download size={16} aria-hidden="true" />
                    Export{" "}
                    {tab === "manual-review"
                      ? "human review"
                      : tab === "events"
                        ? "stock flow"
                        : tab === "sku-movements"
                          ? "SKU in / out"
                          : "order lines"}{" "}
                    CSV
                  </a>
                  <span>
                    Exports every matching record, including pages outside this
                    view.
                  </span>
                </div>
                {tab === "manual-review" ? (
                  <>
                    <p className="asrs-help">
                      These order lines have no eligible slot. Record who will
                      process each line or enter the external work reference.
                      The line stays unfulfilled in the simulation and the stock
                      balance stays unchanged.
                    </p>
                    <Table
                      label="Human review"
                      empty="No matching order lines need review."
                      rows={rows}
                      columns={[
                        { key: "source_row", label: "Row" },
                        { key: "order_reference", label: "Order" },
                        { key: "date", label: "Order date" },
                        { key: "store", label: "Store" },
                        { key: "sku", label: "SKU" },
                        {
                          key: "quantity_micro",
                          label: "EA",
                          render: (v) => ea(v),
                        },
                        { key: "reason", label: "Why it needs review" },
                        {
                          key: "status",
                          label: "Handoff",
                          render: (v, r) =>
                            v === "open" ? (
                              <form
                                key={r.review_id}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  const reason = new FormData(
                                    e.currentTarget,
                                  ).get("reason");
                                  void execute(
                                    "Recording handoff",
                                    async () => {
                                      await api(
                                        `/api/asrs/runs/${id}/manual-review`,
                                        {
                                          method: "POST",
                                          body: JSON.stringify({
                                            source_row: r.source_row,
                                            reason,
                                            request_id: crypto.randomUUID(),
                                          }),
                                        },
                                      );
                                      setRun(
                                        await api(
                                          `/api/asrs/runs/${id}/snapshot`,
                                        ),
                                      );
                                      setRefreshReview((n) => n + 1);
                                    },
                                  );
                                }}
                              >
                                <input
                                  name="reason"
                                  aria-label={
                                    "Assignee or reference for row " +
                                    r.source_row
                                  }
                                  required
                                  maxLength={500}
                                  placeholder="Person or reference"
                                />
                                <button
                                  className="button button-small"
                                  disabled={!!busy}
                                >
                                  Record handoff
                                </button>
                              </form>
                            ) : (
                              <span>
                                Handed off · {r.note}
                                <br />
                                {r.handed_off_by} · {r.handed_off_at}
                              </span>
                            ),
                        },
                        { key: "review_id", label: "Review ID" },
                      ]}
                    />
                  </>
                ) : tab === "tasks" ? (
                  <Table
                    label="Task confirmation history"
                    rows={rows}
                    columns={taskColumns}
                  />
                ) : tab === "sku-movements" ? (
                  <>
                    <p className="asrs-help">
                      Only completed stock movements are shown. Initial assigned
                      EA is the SKU’s published opening target. SKU before/after
                      includes all totes and receiving stock; moving returned
                      stock from receiving into a tote replenishes that tote
                      without increasing the SKU total. Replenishment order
                      lines identify the refill trigger.
                    </p>
                    <Table
                      label="SKU in and out records"
                      empty="No SKU consumption, replenishment or return records match this view."
                      rows={rows}
                      columns={[
                        {
                          key: "simulation_time_local",
                          label: "Warehouse local time",
                          render: (v) => v.replace("T", " "),
                        },
                        { key: "sku", label: "SKU" },
                        {
                          key: "movement_type",
                          label: "Movement",
                          render: (v, r) => (
                            <span>
                              <Badge
                                tone={
                                  v === "consume"
                                    ? "amber"
                                    : v === "replenish"
                                      ? "green"
                                      : "blue"
                                }
                              >
                                {v === "consume"
                                  ? "Consume"
                                  : v === "return"
                                    ? "Return"
                                    : "Replenish"}
                              </Badge>
                              {v === "replenish" && (
                                <>
                                  <br />
                                  <small>
                                    {r.kind === "RETURN_PUTAWAY" ||
                                    r.kind === "REFILL_CONFIRMED"
                                      ? "From receiving"
                                      : "External supply"}
                                  </small>
                                </>
                              )}
                            </span>
                          ),
                        },
                        { key: "order_reference", label: "Order ref." },
                        {
                          key: "task_id",
                          label: "Task ID",
                          render: (v) =>
                            v ? <code className="task-id">{v}</code> : "—",
                        },
                        { key: "source_row", label: "Order line · source row" },
                        {
                          key: "sku_before_micro",
                          label: "SKU before EA",
                          render: (v) => ea(v),
                        },
                        {
                          key: "consumed_micro",
                          label: "Consumed EA",
                          render: (v) => (v ? ea(v) : "—"),
                        },
                        {
                          key: "replenished_micro",
                          label: "Replenished EA",
                          render: (v) => (v ? ea(v) : "—"),
                        },
                        {
                          key: "sku_after_micro",
                          label: "SKU after EA",
                          render: (v) => ea(v),
                        },
                        {
                          key: "initial_sku_micro",
                          label: "Initial assigned EA",
                          render: (v) => ea(v),
                        },
                        {
                          key: "returned_micro",
                          label: "Returned EA",
                          render: (v) => (v ? ea(v) : "—"),
                        },
                        {
                          key: "load_id",
                          label: "Tote · before → after EA",
                          render: (v, r) => (
                            <span>
                              {r.tote_id || v || "Receiving"}
                              {r.tote_before_micro != null && (
                                <>
                                  <br />
                                  {ea(r.tote_before_micro)} →{" "}
                                  {ea(r.tote_after_micro)}
                                </>
                              )}
                            </span>
                          ),
                        },
                      ]}
                    />
                  </>
                ) : tab === "events" ? (
                  <Table
                    label="Simulation stock flow"
                    rows={rows}
                    columns={[
                      { key: "sequence", label: "Seq." },
                      {
                        key: "simulation_time_local",
                        label: "Warehouse local time",
                        render: (v) => v.replace("T", " "),
                      },
                      { key: "kind", label: "Movement" },
                      ...identityColumns,
                      { key: "sku", label: "SKU" },
                      {
                        key: "quantity_micro",
                        label: "Qty EA",
                        render: (v) => ea(v),
                      },
                      {
                        key: "delta_micro",
                        label: "On-hand change EA",
                        render: (v) => ea(v),
                      },
                      {
                        key: "sku_balance_micro",
                        label: "SKU on hand EA",
                        render: (v) => ea(v),
                      },
                      { key: "source_row", label: "Source row" },
                      { key: "order_reference", label: "Order ref." },
                      { key: "store", label: "Store" },
                      { key: "from_location", label: "From" },
                      { key: "to_location", label: "To" },
                      { key: "crane", label: "Crane" },
                      { key: "cycle_id", label: "Cycle" },
                      { key: "actor", label: "Confirmed by" },
                      { key: "request_id", label: "Request ID" },
                      { key: "wall_time_utc", label: "Recorded UTC" },
                      {
                        key: "reserved_delta_micro",
                        label: "Reservation change EA",
                        render: (v) => ea(v),
                      },
                      {
                        key: "task_id",
                        label: "Task ID",
                        render: (v) =>
                          v ? <code className="task-id">{v}</code> : "—",
                      },
                    ]}
                  />
                ) : (
                  <Table
                    label="Simulation order lines"
                    rows={rows}
                    columns={[
                      { key: "source_row", label: "Source row" },
                      { key: "date", label: "Order date" },
                      { key: "source_time", label: "Source time" },
                      { key: "order_reference", label: "Order ref." },
                      { key: "store", label: "Store" },
                      { key: "sku", label: "SKU" },
                      {
                        key: "quantity_micro",
                        label: "Source qty EA",
                        render: (v) => ea(v),
                      },
                      {
                        key: "fulfilled_micro",
                        label: "Processed EA",
                        render: (v) => ea(v),
                      },
                      { key: "status", label: "Status" },
                      {
                        key: "shortage_micro",
                        label: "Unfulfilled EA",
                        render: (v) => ea(v),
                      },
                    ]}
                  />
                )}
                {!(ledger && follow) && (
                  <div className="asrs-pagination">
                    <button
                      className="button button-small"
                      disabled={!cursors.length}
                      onClick={() => {
                        setCursor(cursors.at(-1)!);
                        setCursors(cursors.slice(0, -1));
                      }}
                    >
                      Previous 200
                    </button>
                    <span>Records after cursor {cursor}</span>
                    <button
                      className="button button-small"
                      disabled={!page || page.done || !page.rows.length}
                      onClick={() => {
                        setCursors([...cursors, cursor]);
                        setCursor(page!.next_after);
                      }}
                    >
                      Next 200
                    </button>
                  </div>
                )}
              </>
            )}
          </Panel>
        </>
      )}
    </div>
  );
}

function TaskProgress({ task }: { task: Row }) {
  const labels: Record<string, string> = {
    awaiting_replacement: "Pack replacement",
    awaiting_empty_removal: "Confirm empty removal",
    travelling_to_pickup:
      task.load_id && task.kind === "refill"
        ? "Going to receiving"
        : task.mode === "manual"
          ? "Walking to pick face"
          : "Retrieving tote",
    awaiting_pickup_confirmation: "Confirming pickup",
    travelling_to_station: "Moving to station",
    awaiting_station_arrival_confirmation: "Confirming arrival",
    awaiting_verification: "Verifying stock",
    picking: "Picking items",
    replenishing: "Refilling tote",
    awaiting_pick_confirmation: "Confirming pick",
    awaiting_refill_confirmation: "Confirming refill",
    returning: "Returning tote",
    awaiting_return_confirmation: "Confirming return",
    blocked: "Needs attention",
  };
  const state = task.state === "blocked" ? task.resume_state : task.state;
  const stage =
    state === "travelling_to_pickup" || state === "awaiting_pickup_confirmation"
      ? 0
      : state === "travelling_to_station" ||
          state === "awaiting_station_arrival_confirmation"
        ? 1
        : state === "awaiting_verification"
          ? 2
          : state === "returning" ||
              state === "awaiting_return_confirmation" ||
              state === "awaiting_empty_removal"
            ? 4
            : 3;
  const empty = state === "awaiting_empty_removal";
  const steps =
    task.load_id && task.kind === "refill"
      ? ["Receiving", "Check ID", "Pack", "Move", "Put away"]
      : task.mode === "manual"
        ? ["Walk", "Slot", "Verify", "Pick", empty ? "Remove" : "Confirm"]
        : [
            "Retrieve",
            "Station",
            "Verify",
            task.kind === "refill" ? "Refill" : "Pick",
            empty ? "Remove" : "Return",
          ];
  return (
    <article
      className={`asrs-task-card ${task.state === "blocked" ? "blocked" : ""}`}
      aria-label={`${task.station_id} ${task.kind} task`}
    >
      <div>
        <strong>{task.station_id}</strong>
        <span>
          {task.kind === "refill"
            ? task.load_id
              ? "Replace"
              : "Refill"
            : "Pick"}{" "}
          · {ea(task.requested_micro)} EA
        </span>
      </div>
      <p>
        {task.sku} {task.load_id && " · " + task.tote_id}
        <span>{labels[task.state] ?? task.state.replaceAll("_", " ")}</span>
      </p>
      <ol aria-label={`${task.station_id} task steps`}>
        {steps.map((step, index) => (
          <li
            key={step}
            aria-current={index === stage ? "step" : undefined}
            data-complete={index < stage}
          >
            <span>{step}</span>
          </li>
        ))}
      </ol>
    </article>
  );
}

function AsrsPlan({
  configuration,
  state,
  selected,
}: {
  configuration: { release: Row; model: AsrsModel };
  state: Row;
  selected: string;
}) {
  const p = configuration.release.warehouse.project,
    sx = Number(p.grid.spacing_m),
    sy = Number(p.grid.spacing_y_m ?? sx);
  return (
    <div className="asrs-map">
      <svg
        viewBox={`-3 -2 ${Number(p.grid.width_m) + 6} ${Number(p.grid.length_m) + 4}`}
        role="img"
        aria-label={`ASRS plan. Rack rows and ${state.cranes.length} fixed-aisle cranes; use Highlight crane to select an aisle.`}
      >
        {p.markers
          .filter((m: Row) => m.role === "rack")
          .map((m: Row) => (
            <rect
              key={`r${m.column}_${m.row}`}
              x={m.column * sx - sx * 0.45}
              y={m.row * sy - sy * 0.35}
              width={sx * 0.9}
              height={sy * 0.7}
              className="asrs-plan-rack"
            />
          ))}
        {state.cranes.map((c: Row) => (
          <g key={c.id}>
            {!c.manual && (
              <line
                x1={-1}
                x2={c.home[0]}
                y1={c.home[1]}
                y2={c.home[1]}
                className={
                  selected === c.id ? "asrs-rail selected" : "asrs-rail"
                }
              />
            )}
            <circle
              cx={c.position[0]}
              cy={c.position[1]}
              r="0.38"
              className={c.loaded ? "asrs-crane loaded" : "asrs-crane"}
            />
            <text x={c.home[0] + 0.6} y={c.home[1] + 0.18}>
              {c.id.replace("ASRS_", "")}
            </text>
          </g>
        ))}
      </svg>
      <p className="asrs-help">
        Green: crane without tote · orange: crane carrying tote · blue rail:
        selected aisle. Select an aisle using Highlight crane.
      </p>
    </div>
  );
}
function AsrsElevation({
  model,
  crane,
  placements,
}: {
  model: AsrsModel;
  crane: Row;
  placements?: [number | null, string, boolean][];
}) {
  const loads = model.loads.flatMap((l, i) => {
      if (!placements || !model.putaway) return l.crane === crane.id ? [l] : [];
      const [index, , placed] = placements[i],
        slot = index === null ? null : model.putaway.slots[index];
      return placed && slot && slot.crane === crane.id
        ? [{ ...l, position: slot.position }]
        : [];
    }),
    maxX = Math.max(crane.home[0], ...loads.map((l) => l.position[0])) + 2,
    minX = Math.min(-2, ...loads.map((l) => l.position[0] - 1)),
    height = Math.max(4, ...loads.map((l) => l.position[2] + 1));
  return (
    <div className="asrs-elevation">
      <svg
        viewBox={`${minX} -0.5 ${maxX - minX} ${height + 1}`}
        role="img"
        aria-label={`${crane.id} elevation: X ${crane.position[0].toFixed(2)} metres, Z ${crane.position[2].toFixed(2)} metres; ${crane.stage}`}
      >
        <g transform={`translate(0 ${height}) scale(1 -1)`}>
          {loads.map((l) => (
            <rect
              key={l.id}
              x={l.position[0] - 0.22}
              y={l.position[2] - 0.19}
              width=".44"
              height=".38"
              className="asrs-plan-rack"
            />
          ))}
          <line
            x1={crane.position[0]}
            x2={crane.position[0]}
            y1="0"
            y2={height}
            className="asrs-rail selected"
          />
          <rect
            x={crane.position[0] - 0.38}
            y={crane.position[2] - 0.13}
            width=".76"
            height=".26"
            className={crane.loaded ? "asrs-crane loaded" : "asrs-crane"}
          />
        </g>
      </svg>
      <p className="asrs-help">
        {crane.id} · {crane.stage.replaceAll("_", " ")} · X{" "}
        {crane.position[0].toFixed(2)} m / fork Y{" "}
        {(crane.position[1] - crane.home[1]).toFixed(2)} m / lift Z{" "}
        {crane.position[2].toFixed(2)} m{crane.sku ? ` · SKU ${crane.sku}` : ""}
        . Both rack faces are projected into this elevation.
      </p>
    </div>
  );
}
