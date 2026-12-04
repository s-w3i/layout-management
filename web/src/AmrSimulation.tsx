import { useEffect, useMemo, useState } from "react";
import type { AmrProfile, AmrStatus } from "../../shared/amr";
import { api } from "./api";
import "./amr.css";

const stateLabel: Record<AmrStatus["state"], string> = {
  idle: "Ready", starting: "Starting", running: "Running", stopping: "Stopping",
  stopped: "Stopped", completed: "Completed", failed: "Failed",
};

export default function AmrSimulation() {
  const [profile, setProfile] = useState<AmrProfile>();
  const [status, setStatus] = useState<AmrStatus>({ state: "idle" });
  const [seconds, setSeconds] = useState("120");
  const [agents, setAgents] = useState("53");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const active = ["starting", "running", "stopping"].includes(status.state);

  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        if (!profile) {
          const warehouse = await api("/api/amr/profile", { signal: controller.signal });
          if (!controller.signal.aborted) setProfile(warehouse);
        }
        const snapshot = await api("/api/amr/run", { signal: controller.signal });
        if (!controller.signal.aborted) {
          setStatus(snapshot);
          setConnectionError("");
        }
      } catch (error) {
        if (!controller.signal.aborted) setConnectionError((error as Error).message);
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(poll, document.hidden ? 2000 : 400);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pending, profile]);

  async function control(stop: boolean) {
    setPending(true);
    setActionError("");
    try {
      const next = await api("/api/amr/run" + (stop ? "/stop" : ""), {
        method: "POST",
        ...(stop ? {} : { body: JSON.stringify({ seconds: Number(seconds), agents: Number(agents) }) }),
      });
      setStatus((previous) => stop ? { ...previous, ...next } : next);
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setPending(false);
    }
  }

  const map = useMemo(() => profile?.layout.flatMap((row, y) =>
    Array.from(row, (cell, x) => ({ cell, x, y })).filter(({ cell }) => cell !== ".")),
  [profile]);
  const rackIds = new Set(Object.values(status.telemetry?.robots ?? {}).map((robot) => robot.attached_rack));
  const displayedRobots = status.telemetry
    ? Object.entries(status.telemetry.robots).map(([id, pose]) => ({
        id: `agv_${id}`, col: pose.x / (profile?.cell_pitch ?? 1),
        row: -pose.y / (profile?.cell_pitch ?? 1), yaw: pose.yaw, loaded: !!pose.attached_rack,
      }))
    : (profile?.starts ?? []).slice(0, status.agents ?? Number(agents)).map((p) => ({ ...p, loaded: false }));
  let rack = 0;
  const error = actionError || connectionError || status.error;

  return (
    <section className="amr-panel" aria-label="AMR run controls and map">
      <form className="amr-controls" onSubmit={(event) => { event.preventDefault(); void control(false); }}>
        <div className="amr-profile">
          <strong>Warehouse 53 · station bays</strong>
          <span>Centralized DRAM · ARGoS · 1× real time</span>
        </div>
        <label>Robots
          <input type="number" min={1} max={profile?.starts.length ?? 53} required
            value={agents} onChange={(event) => setAgents(event.target.value)} disabled={active || pending} />
        </label>
        <label>Duration (s)
          <input type="number" min={10} max={3600} required
            value={seconds} onChange={(event) => setSeconds(event.target.value)} disabled={active || pending} />
        </label>
        {active ? (
          <button className="button" type="button" onClick={() => void control(true)}
            disabled={pending || status.state === "stopping"}>Stop simulation</button>
        ) : (
          <button className="button button-primary" type="submit"
            disabled={pending || !profile}>{pending ? "Starting…" : "Start simulation"}</button>
        )}
      </form>
      {error && <div className="notice notice-error" role="alert">{error}</div>}
      <dl className="amr-metrics">
        <div><dt>Run status</dt><dd role="status">{connectionError ? "Connection lost" : stateLabel[status.state]}</dd></div>
        <div><dt>Simulation time</dt><dd>{(status.simTime ?? 0).toFixed(1)} / {status.seconds ?? (seconds || "–")} s</dd></div>
        <div><dt>Completed rack cycles</dt><dd>{status.completedJobs ?? 0}</dd></div>
        <div><dt>Planner calls</dt><dd>{status.plannerCalls ?? 0}</dd></div>
      </dl>
      {profile && (
        <figure className="amr-map">
          <svg viewBox={`-0.5 -0.5 ${profile.layout[0].length} ${profile.layout.length}`}
            role="img" aria-label={`Reference warehouse map showing ${displayedRobots.length} robots`}>
            <defs>
              <pattern id="amr-grid" width="1" height="1" patternUnits="userSpaceOnUse">
                <path d="M0 1V0H1" fill="none" stroke="#cbd5e1" strokeWidth=".035" />
              </pattern>
            </defs>
            <rect x="-0.5" y="-0.5" width="100%" height="100%" fill="url(#amr-grid)" />
            {map?.map(({ cell, x, y }) => {
              if (cell === "x" && rackIds.has(`rack_${rack++}`)) return null;
              return <rect key={`${x},${y}`} x={x - .36} y={y - .36} width=".72" height=".72" rx=".08"
                className={cell === "x" ? "amr-rack" : cell === "g" ? "amr-station" : "amr-wall"} />;
            })}
            {displayedRobots.map(({ id, col, row, yaw, loaded }) => (
              <g key={id} transform={`translate(${col} ${row}) rotate(${-yaw * 180 / Math.PI})`}>
                <title>{id}{loaded ? " carrying a rack" : ""}</title>
                {loaded && <rect className="amr-loaded" x="-.36" y="-.36" width=".72" height=".72" rx=".06" />}
                <circle className="amr-robot" r=".25" />
                <path d="M-.08 -.11L.13 0-.08 .11Z" fill="white" />
              </g>
            ))}
          </svg>
          <figcaption>
            <span><i className="amr-rack" /> Rack home</span>
            <span><i className="amr-station" /> Station</span>
            <span><i className="amr-robot" /> Robot</span>
            <span><i className="amr-loaded" /> Carried rack</span>
          </figcaption>
        </figure>
      )}
    </section>
  );
}
