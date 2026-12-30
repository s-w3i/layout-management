import { useEffect, useMemo, useState } from "react";
import { amrRates, defaultService, type AmrProfile, type AmrStatus } from "../../shared/amr";
import { api } from "./api";
import { AmrUtilization } from "./Utilization";
import { AmrWorkPanel, type Product } from "./AmrWork";
import "./amr.css";

const stateLabel: Record<AmrStatus["state"], string> = {
  idle: "Ready",
  starting: "Starting",
  running: "Running",
  stopping: "Stopping",
  stopped: "Stopped",
  completed: "Completed",
  failed: "Failed",
};

export default function AmrSimulation() {
  const [preview, setPreview] = useState<AmrProfile>();
  const [layouts, setLayouts] = useState<{ id: string; name: string }[]>([]);
  const [selection, select] = useState<string>();
  const [sample, setSample] = useState(true);
  const [products, setProducts] = useState<Product[]>([]);
  const [description, describe] = useState("");
  const [status, setStatus] = useState<AmrStatus>({ state: "idle" });
  const [seconds, setSeconds] = useState("900");
  const [agents, setAgents] = useState("5");
  const [simulated, setSimulated] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [pick, setPick] = useState(String(defaultService.pickSeconds));
  const [refill, setRefill] = useState(String(defaultService.refillSeconds));
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const active = ["starting", "running", "stopping"].includes(status.state);

  const matching = status.workspaceId === (selection || undefined);
  const profile = (active || matching) && status.profile ? status.profile : preview;
  const method = !!profile?.stations;
  const refresh = async () => setStatus(await api("/api/amr/run"));
  useEffect(() => {
    let cancelled = false;
    void api("/api/amr/layouts")
      .then((rows) => {
        if (!cancelled) {
          setLayouts(rows);
          select((prev) => prev ?? rows[0]?.id ?? "");
        }
      })
      .catch((e) => setActionError(e.message));
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (selection === undefined) return;
    let cancelled = false;
    setPreview(undefined);
    describe("");
    setProducts([]);
    void api(selection ? "/api/amr/layout?workspaceId=" + selection : "/api/amr/profile")
      .then((data) => {
        if (cancelled) return;
        setPreview(data.profile ?? data);
        if (data.products) {
          setProducts(data.products);
          const m = data.metadata;
          describe(
            m.minimumDays +
              " d minimum + " +
              m.bufferDays +
              " d buffer · " +
              data.products.length +
              " SKUs · " +
              m.excluded.length +
              " excluded",
          );
        }
      })
      .catch((e) => {
        if (!cancelled) setActionError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [selection]);
  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 400;
      try {
        const snapshot = await api("/api/amr/run", { signal: controller.signal });
        if (!controller.signal.aborted) {
          if (
            ["idle", "starting", "running", "stopping"].includes(snapshot.state) ||
            snapshot.workspaceId === (selection || undefined)
          )
            setStatus(snapshot);
          if (["starting", "running", "stopping"].includes(snapshot.state)) {
            select(snapshot.workspaceId ?? "");
            setAgents(String(snapshot.agents));
            setSeconds(String(snapshot.seconds));
            const timing = snapshot.timing;
            setSimulated(timing?.workerMode === "simulated");
            setSpeed(timing?.speed ?? 1);
            if (timing?.workerMode === "simulated") {
              setPick(String(timing.pickSeconds));
              setRefill(String(timing.refillSeconds));
              delay = Math.max(100, 400 / timing.speed);
            }
          }
          setConnectionError("");
        }
      } catch (error) {
        if (!controller.signal.aborted) setConnectionError((error as Error).message);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, document.hidden ? 2000 : delay);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pending, selection]);

  async function control(stop: boolean) {
    setPending(true);
    setActionError("");
    try {
      const next = await api("/api/amr/run" + (stop ? "/stop" : ""), {
        method: "POST",
        ...(stop
          ? {}
          : {
              body: JSON.stringify({
                seconds: Number(seconds),
                agents: Number(agents),
                ...(selection
                  ? {
                      workspaceId: selection,
                      sample,
                      ...(simulated
                        ? {
                            workerMode: "simulated",
                            speed,
                            pickSeconds: Number(pick),
                            refillSeconds: Number(refill),
                          }
                        : { workerMode: "manual", speed: 1 }),
                    }
                  : {}),
              }),
            }),
      });
      setStatus((previous) => (stop ? { ...previous, ...next } : next));
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setPending(false);
    }
  }

  const map = useMemo(
    () =>
      profile?.layout.flatMap((row, y) =>
        Array.from(row, (cell, x) => ({ cell, x, y })).filter(({ cell }) => cell !== "."),
      ),
    [profile],
  );
  const telemetry = matching ? status.telemetry : undefined;
  const rackIds = new Set(Object.values(telemetry?.robots ?? {}).map((robot) => robot.attached_rack));
  const displayedRobots = telemetry
    ? Object.entries(telemetry.robots).map(([id, pose]) => ({
        id: `agv_${id}`,
        col: pose.x / (profile?.cell_pitch ?? 1),
        row: -pose.y / (profile?.cell_pitch ?? 1),
        yaw: pose.yaw,
        loaded: !!pose.attached_rack,
      }))
    : (profile?.starts ?? [])
        .slice(0, status.agents ?? Number(agents))
        .map((p) => ({ ...p, loaded: false }));
  let rack = 0;
  const error = actionError || connectionError || status.error;

  return (
    <section className="amr-panel" aria-label="AMR run controls and map">
      <form
        className="amr-controls"
        onSubmit={(event) => {
          event.preventDefault();
          void control(false);
        }}
      >
        <div className="amr-profile">
          <label>
            Simulation layout
            <select
              value={selection ?? ""}
              disabled={active || pending || selection === undefined}
              onChange={(e) => {
                select(e.target.value);
                setStatus({ state: "idle" });
                setActionError("");
                setAgents(e.target.value ? "5" : "53");
                setSimulated(false);
                setSpeed(1);
              }}
            >
              {layouts.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
              <option value="">Warehouse 53 · seeded benchmark</option>
            </select>
          </label>
          <span>DRAM · ARGoS · {method ? "Method 1A" : "1× real time"}</span>
          {description && <span>{description}</span>}
        </div>
        <label>
          Robots
          <input
            type="number"
            min={1}
            max={profile?.starts.length ?? 53}
            required
            value={agents}
            onChange={(event) => setAgents(event.target.value)}
            disabled={active || pending}
          />
        </label>
        <label>
          Duration (sim s)
          <input
            type="number"
            min={10}
            max={3600}
            required
            value={seconds}
            onChange={(event) => setSeconds(event.target.value)}
            disabled={active || pending}
          />
        </label>
        {selection && (
          <div className="amr-timing">
            <label>
              Worker mode
              <select
                value={simulated ? "simulated" : "manual"}
                disabled={active || pending}
                onChange={(e) => {
                  setSimulated(e.target.value === "simulated");
                  setSpeed(1);
                }}
              >
                <option value="manual">Manual confirmation</option>
                <option value="simulated">Simulated worker</option>
              </select>
            </label>
            <label>
              Simulation speed
              <select
                value={speed}
                disabled={!simulated || active || pending}
                onChange={(e) => setSpeed(Number(e.target.value))}
              >
                {amrRates.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate === 1 ? "1× real time" : rate + "×"}
                  </option>
                ))}
              </select>
            </label>
            {simulated ? (
              <>
                <label>
                  Pick time (s)
                  <input
                    type="number"
                    required
                    min="0.02"
                    max="3600"
                    step="any"
                    value={pick}
                    onChange={(e) => setPick(e.target.value)}
                    disabled={active || pending}
                  />
                </label>
                <label>
                  Refill time (s)
                  <input
                    type="number"
                    required
                    min="0.02"
                    max="3600"
                    step="any"
                    value={refill}
                    onChange={(e) => setRefill(e.target.value)}
                    disabled={active || pending}
                  />
                </label>
                <span>Simulated seconds per rack visit</span>
              </>
            ) : (
              <span>Select simulated workers to fast-forward.</span>
            )}
          </div>
        )}
        {selection && !active && (
          <label className="amr-sample">
            <input type="checkbox" checked={sample} onChange={(e) => setSample(e.target.checked)} />
            Start with five example orders
          </label>
        )}
        {active ? (
          <button
            className="button"
            type="button"
            onClick={() => void control(true)}
            disabled={pending || status.state === "stopping"}
          >
            Stop simulation
          </button>
        ) : (
          <button className="button button-primary" type="submit" disabled={pending || !preview}>
            {pending ? "Starting…" : "Start simulation"}
          </button>
        )}
      </form>
      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}
      {method && (
        <div className="amr-hint">
          WS1–5 pick · WS6 replenishes.{" "}
          {simulated
            ? "Each visit completes automatically after its service time."
            : "Confirm each visit after arrival."}{" "}
          Stock below the SKU minimum triggers a refill to the saved slot targets. WS6 has unlimited
          replenishment supply.
          {!active && sample && " The WS5 example crosses the minimum so you can try WS6."}
        </div>
      )}
      <dl className="amr-metrics">
        <div>
          <dt>Run status</dt>
          <dd role="status">{connectionError ? "Connection lost" : stateLabel[status.state]}</dd>
        </div>
        <div>
          <dt>Simulation time</dt>
          <dd>
            {(status.simTime ?? 0).toFixed(1)} / {status.seconds ?? (seconds || "–")} s
          </dd>
        </div>
        <div>
          <dt>Completed rack cycles</dt>
          <dd>{status.completedJobs ?? 0}</dd>
        </div>
        <div>
          <dt>Planner calls</dt>
          <dd>{status.plannerCalls ?? 0}</dd>
        </div>
        {matching && status.achievedSpeed !== undefined && status.timing && (
          <div>
            <dt>Achieved / requested speed</dt>
            <dd>
              {status.achievedSpeed.toFixed(2)}× / {status.timing.speed}×
            </dd>
          </div>
        )}
      </dl>
      <AmrUtilization key={(selection ?? "") + status.id} workspaceId={selection ?? ""}
        runId={matching ? status.id : undefined} status={matching ? status.state : "idle"}
        onDeleteCurrent={(id) => setStatus((s) => s.id === id ? { state: "idle" } : s)}>
      {profile && (
        <figure className="amr-map">
          <svg
            viewBox={`-0.5 -0.5 ${profile.layout[0].length} ${profile.layout.length}`}
            role="img"
            aria-label={`Reference warehouse map showing ${displayedRobots.length} robots`}
          >
            <defs>
              <pattern id="amr-grid" width="1" height="1" patternUnits="userSpaceOnUse">
                <path d="M0 1V0H1" fill="none" stroke="#cbd5e1" strokeWidth=".035" />
              </pattern>
            </defs>
            <rect x="-0.5" y="-0.5" width="100%" height="100%" fill="url(#amr-grid)" />
            {map?.map(({ cell, x, y }) => {
              if (method && cell === "#") return null;
              if (cell === "x" && rackIds.has(`rack_${rack++}`)) return null;
              if (method && cell === "g") {
                const ws = profile.stations!.findIndex((s) => s.row === y && s.col === x);
                return (
                  <g key={ws}>
                    <rect
                      x={x - 1.5}
                      y={y - 1}
                      width="3"
                      height="1.5"
                      rx=".2"
                      fill={ws === 5 ? "#a9580e" : "#0f766e"}
                    />
                    <text x={x} y={y + 0.07} fontSize=".95" textAnchor="middle" fill="white">
                      WS{ws + 1}
                    </text>
                  </g>
                );
              }
              if (method && cell === "x")
                return (
                  <rect
                    key={x + "," + y}
                    x={x - 0.65}
                    y={y - 0.65}
                    width="1.3"
                    height="1.3"
                    rx=".13"
                    className="amr-rack"
                  >
                    <title>
                      G{x / 2}_{y / 2}
                    </title>
                  </rect>
                );
              return (
                <rect
                  key={`${x},${y}`}
                  x={x - 0.36}
                  y={y - 0.36}
                  width=".72"
                  height=".72"
                  rx=".08"
                  className={cell === "x" ? "amr-rack" : cell === "g" ? "amr-station" : "amr-wall"}
                />
              );
            })}
            {displayedRobots.map(({ id, col, row, yaw, loaded }) => (
              <g
                key={id}
                transform={`translate(${col} ${row}) rotate(${(-yaw * 180) / Math.PI}) scale(${method ? 1.75 : 1})`}
              >
                <title>
                  {id}
                  {loaded ? " carrying a rack" : ""}
                </title>
                {loaded && (
                  <rect className="amr-loaded" x="-.36" y="-.36" width=".72" height=".72" rx=".06" />
                )}
                <circle className="amr-robot" r=".25" />
                <path d="M-.08 -.11L.13 0-.08 .11Z" fill="white" />
              </g>
            ))}
          </svg>
          <figcaption>
            <span>
              <i className="amr-rack" /> Rack home
            </span>
            <span>
              <i className="amr-station" /> {method ? "Picking" : "Station"}
            </span>
            {method && (
              <span>
                <i style={{ background: "#a9580e" }} />
                Replenishment
              </span>
            )}
            <span>
              <i className="amr-robot" /> Robot
            </span>
            <span>
              <i className="amr-loaded" /> Carried rack
            </span>
          </figcaption>
        </figure>
      )}
      </AmrUtilization>
      {matching && status.work && (
        <AmrWorkPanel key={status.id} status={status} products={products} refresh={refresh} />
      )}
    </section>
  );
}
