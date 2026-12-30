import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
} from "react";
import {
  Bot,
  Container,
  Download,
  History,
  Info,
  Layers3,
  LayoutDashboard,
  UserRoundCheck,
  ChevronRight,
  X,
} from "lucide-react";
import {
  elapsed,
  metricNames,
  readings,
  resourceIds,
  sum,
  type Utilization as Data,
  type Metric,
} from "../../shared/utilization";
import { api } from "./api";
import { DeleteRun } from "./DeleteRun";
import { finishedRunStates } from "../../shared/simulation";
import "./utilization.css";

const colors = ["#245ad3", "#087c71", "#7049bc"];
const percentFormats = [1, 2].map(
  (digits) =>
    new Intl.NumberFormat("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }),
);
// Round the same precision exported by the API before formatting e.g. 6.95%.
const pct = (v: number, k: number) =>
  percentFormats[k === 2 ? 1 : 0].format(Number(v.toFixed(9))) + "%";
const number = (v: number) =>
  v.toLocaleString("en-US", { maximumFractionDigits: 3 });
type Point = { at: number; rates: (number | null)[]; counts: number[] };
type Report = Omit<Data, "samples"> & { points: Point[] };
type Props = {
  system: "ASRS" | "AMR";
  runId: string;
  status: string;
  children?: ReactNode;
  selector?: ReactNode;
};

function useReport(url: string, status: string) {
  const [report, setReport] = useState<Report | null>();
  const [error, setError] = useState("");
  const cache = useRef<Point[]>([]);
  useEffect(() => {
    const control = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const running = ["running", "starting", "stopping"].includes(status);
    async function update() {
      let delay = 1250;
      try {
        const points = cache.current;
        const after = points.at(-1)?.at ?? 0;
        const data: Data | null = await api(
          url + (url.includes("?") ? "&" : "?") + "after=" + after,
          {
            signal: control.signal,
          },
        );
        if (control.signal.aborted) return;
        setError("");
        if (!data) {
          setReport(null);
          return;
        }
        const { resources, summary, samples } = data;
        let previous = after || resources.start;
        for (const sample of samples) {
          const values = readings(resources, sample, previous);
          const counts = values.map((group) => group[0]?.used ?? 0);
          const rates = values.map((group) => group[0]?.current ?? null);
          points.push({ at: sample.at, rates, counts });
          previous = sample.at;
        }
        const more = summary && previous < summary.at && samples.length > 0;
        if (more) delay = 0;
        if (!more && (!after || samples.length))
          setReport({ resources, summary, points: points.slice() });
      } catch (e) {
        if (!control.signal.aborted) setError((e as Error).message);
      } finally {
        if (!control.signal.aborted && (running || !delay))
          timer = setTimeout(update, delay);
      }
    }
    void update();
    return () => {
      control.abort();
      clearTimeout(timer);
    };
  }, [url, status]);
  return { report, error };
}

function Plot({
  points,
  k,
  index,
}: {
  points: Point[];
  k: number;
  index?: number;
}) {
  const id = useId(),
    compact = index === undefined;
  const { curve, lo, hi, x, y } = useMemo(() => {
    let low = 100,
      high = 0;
    for (const p of points) {
      const v = p.rates[k]!;
      low = Math.min(v, low);
      high = Math.max(v, high);
    }
    const margin = Math.max(k === 2 ? 0.02 : 1, (high - low) * 0.1);
    const lo = compact || k === 2 ? Math.max(0, low - margin) : 0,
      hi = compact || k === 2 ? Math.min(100, high + margin) : 100;
    const x = (i: number) =>
      points.length === 1
        ? 500
        : 10 +
          (980 * (points[i].at - points[0].at)) /
            (points[points.length - 1].at - points[0].at);
    const y = (i: number) =>
      192 - (182 * (points[i].rates[k]! - lo)) / (hi - lo);
    // Preserve peaks and dips without sending an entire month's vertices to SVG.
    const selected = new Set<number>([0, points.length - 1]);
    const step = Math.ceil(points.length / (compact ? 65 : 500));
    for (let i = 0; i < points.length; i += step) {
      let min = i,
        max = i;
      for (let n = i + 1; n < Math.min(points.length, i + step); n++) {
        if (points[n].rates[k]! < points[min].rates[k]!) min = n;
        if (points[n].rates[k]! > points[max].rates[k]!) max = n;
      }
      selected.add(min);
      selected.add(max);
    }
    const curve = [...selected]
      .sort((a, b) => a - b)
      .map((i) => x(i).toFixed(2) + "," + y(i).toFixed(2))
      .join(" ");
    return { curve, lo, hi, x, y };
  }, [k, compact, points]);
  const current = index ?? points.length - 1;
  const svg = (
    <svg viewBox="0 0 1000 204" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor={colors[k]} stopOpacity=".2" />
          <stop offset="1" stopColor={colors[k]} stopOpacity=".01" />
        </linearGradient>
      </defs>
      {!compact &&
        [10, 101, 192].map((n) => (
          <line
            key={n}
            x1="0"
            x2="1000"
            y1={n}
            y2={n}
            stroke="#d5deeb"
            strokeDasharray="5 5"
          />
        ))}
      <polygon
        points={x(0) + ",204 " + curve + " " + x(points.length - 1) + ",204"}
        fill={`url(#${id})`}
      />
      <polyline
        points={curve}
        stroke={colors[k]}
        vectorEffect="non-scaling-stroke"
        strokeWidth={compact ? 2 : 2.5}
        strokeLinejoin="round"
        fill="none"
      />
      {!compact && (
        <line
          x1={x(current)}
          x2={x(current)}
          y1="0"
          y2="204"
          stroke={colors[k]}
          strokeDasharray="4 3"
          strokeWidth="2"
        />
      )}
      <ellipse
        cx={x(current)}
        cy={y(current)}
        rx={compact ? 21 : 10}
        ry={compact ? 13 : 5}
        fill={colors[k]}
        stroke="white"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
  if (compact) return <span className="ut-spark">{svg}</span>;
  return (
    <div className="ut-chart">
      <div>
        <span>{pct(hi, k)}</span>
        <span>{pct((hi + lo) / 2, k)}</span>
        <span>{pct(lo, k)}</span>
      </div>
      {svg}
    </div>
  );
}

function Breakdown({
  report,
  k,
  robot,
}: {
  report: Report;
  k: number;
  robot: boolean;
}) {
  const ids = resourceIds(report.resources)[k],
    stats = report.summary?.groups[k];
  const name = ["Workstation", robot ? "Robot" : "Crane", "Zone"][k];
  return (
    <section className="ut-box">
      <div className="ut-title">
        <h3>{k === 2 ? "Storage zones" : name + "s"}</h3>
        <span>{ids.length} total</span>
      </div>
      {ids.length ? (
        <div
          className="ut-scroll"
          tabIndex={0}
          role="region"
          aria-label={name + " utilization"}
        >
          <table>
            <thead>
              <tr>
                <th>{name}</th>
                <th>Current</th>
                <th>Min</th>
                <th>Max</th>
                <th>Run avg</th>
              </tr>
            </thead>
            <tbody>
              {ids.map((id, i) => {
                const v = stats?.[i + 1];
                return (
                  <tr key={id}>
                    <td>
                      {id}
                      {robot && k === 0 && ids.length === 6 && (
                        <small>
                          WS{i + 1} · {i === 5 ? "Refill" : "Pick"}
                        </small>
                      )}
                      {k === 2 && v && (
                        <small>
                          {number(v.used)} / {number(v.total)}
                        </small>
                      )}
                    </td>
                    <td>
                      <strong>{v ? pct(v.current, k) : "—"}</strong>
                    </td>
                    <td>
                      {v ? (
                        <>
                          {pct(v.min, k)}
                          <small>{elapsed(v.minAt)}</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {v ? (
                        <>
                          {pct(v.max, k)}
                          <small>{elapsed(v.maxAt)}</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>{v ? pct(v.avg, k) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="ut-empty">
          {k === 2
            ? "No stock model on this map. Select a saved warehouse to measure shelf occupancy."
            : "No machines in this run."}
        </p>
      )}
    </section>
  );
}

function Timeline({ report, k }: { report: Report; k: number }) {
  const [pinned, setPinned] = useState<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const { points, resources } = report,
    n = points.length;
  const index = Math.min(pinned ?? n - 1, n - 1);
  const point = points[index];
  useEffect(() => {
    const parent = list.current;
    const row = parent?.querySelector("tr.ut-selected");
    if (!row || !parent) return;
    const rect = row.getBoundingClientRect(),
      bounds = parent.getBoundingClientRect();
    if (rect.top < bounds.top + 40 || rect.bottom > bounds.bottom)
      parent.scrollTop += rect.top - bounds.top - 55;
  }, [index]);
  if (!point || !report.summary)
    return <p className="ut-empty">No recorded intervals yet.</p>;
  const ids = resourceIds(resources)[k];
  const duration = point.at - (points[index - 1]?.at ?? resources.start);
  const cap = k === 2 ? sum(resources.capacities) : duration * ids.length;
  const offset = Math.max(0, Math.min(n - 50, index - 25));
  return (
    <div className="ut-lower">
      <section className="ut-box">
        <div className="ut-title">
          <h3>{metricNames[k]} utilization</h3>
          <strong>{ids.length ? pct(point.rates[k]!, k) : "N/A"}</strong>
        </div>
        {ids.length ? (
          <>
            <Plot points={points} k={k} index={index} />
            <div className="ut-axis">
              <span>{elapsed(points[0].at)}</span>
              <span>{elapsed(points[n - 1].at)}</span>
            </div>
            <div className="ut-title">
              <b>{elapsed(point.at)}</b>
              <span>
                {number(point.counts[k])} / {number(cap)}{" "}
                {k === 2 ? "slots" : "busy seconds"}
              </span>
            </div>
          </>
        ) : (
          <p className="ut-empty">No readings for this metric.</p>
        )}
        <div className="ut-slider">
          <input
            aria-label="Select recorded interval"
            type="range"
            min={0}
            max={n - 1}
            value={index}
            onChange={(e) => setPinned(Number(e.target.value))}
          />
          <button
            type="button"
            className="button button-small"
            onClick={() => setPinned(null)}
          >
            Latest
          </button>
        </div>
      </section>
      <section className="ut-box">
        <div className="ut-title">
          <h3>Recorded utilization</h3>
          <span>{number(n)} intervals</span>
        </div>
        <div
          className="ut-scroll"
          tabIndex={0}
          role="region"
          ref={list}
          aria-label="Recorded utilization"
        >
          <table>
            <thead>
              <tr>
                <th>Elapsed</th>
                <th>Station</th>
                <th>Machine</th>
                <th>Inventory</th>
              </tr>
            </thead>
            <tbody>
              {points
                .slice(offset, offset + 50)
                .reverse()
                .map((p) => (
                  <tr key={p.at} className={p === point ? "ut-selected" : ""}>
                    <td>
                      <button
                        type="button"
                        onClick={() => setPinned(points.indexOf(p))}
                      >
                        {elapsed(p.at)}
                      </button>
                    </td>
                    {p.rates.map((v, j) => (
                      <td key={j}>
                        {v === null ? (
                          "—"
                        ) : j === k ? (
                          <strong>{pct(v, j)}</strong>
                        ) : (
                          pct(v, j)
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        {n > 50 && (
          <div className="ut-title">
            <button
              disabled={!offset}
              onClick={() => setPinned(Math.max(0, index - 50))}
            >
              Earlier
            </button>
            <span>
              {offset + 1}–{offset + 50}
            </span>
            <button
              disabled={offset + 50 >= n}
              onClick={() => setPinned(Math.min(n - 1, index + 50))}
            >
              Later
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

function Range({ value: v, at, k }: { value?: Metric; at: number; k: number }) {
  return (
    <span className="ut-range">
      {(["min", "max", "avg"] as const).map((key, i) => (
        <span key={key}>
          <small>{["Min", "Max", "Run avg"][i]}</small>
          <b>{v ? pct(v[key], k) : "—"}</b>
          <em>
            {v ? elapsed(i === 0 ? v.minAt : i === 1 ? v.maxAt : at) : "—"}
          </em>
        </span>
      ))}
    </span>
  );
}

export function Utilization({
  system,
  runId,
  status,
  children,
  selector,
}: Props) {
  const robot = system === "AMR",
    path = robot
      ? "/api/amr/utilization"
      : "/api/asrs/runs/" + encodeURIComponent(runId) + "/utilization";
  const query = robot ? "?id=" + encodeURIComponent(runId) : "";
  const { report, error } = useReport(path + query, status);
  const [history, setHistory] = useState(status === "saved" || !children),
    [metric, pick] = useState(0);
  const help = useRef<HTMLDialogElement>(null);
  const icons = [UserRoundCheck, robot ? Bot : Container, Layers3];
  const counts = report
    ? resourceIds(report.resources).map((a) => a.length)
    : [];
  const summary = report?.summary;
  const theme = (i: number) =>
    ({
      "--ut-accent": colors[i],
      "--ut-tint": ["#edf3ff", "#e6f6f4", "#f3eefe"][i],
    }) as CSSProperties;
  return (
    <section
      aria-label={system + " utilization"}
      className="ut"
      style={theme(metric)}
    >
      <div className="ut-bar">
        <h2>Utilization</h2>
        <button className="ut-help" onClick={() => help.current?.showModal()}>
          <Info size={16} /> How it works
        </button>
        {selector}
        <div className="ut-controls">
          <div className="ut-toggle">
            <button
              type="button"
              aria-pressed={!history}
              onClick={() => setHistory(false)}
            >
              <LayoutDashboard size={15} /> Monitor
            </button>
            <button
              type="button"
              aria-pressed={history}
              onClick={() => setHistory(true)}
            >
              <History size={16} /> History
            </button>
          </div>
          {summary && (
            <a className="ut-download" href={path + ".csv" + query} download>
              <Download size={16} /> Export CSV
            </a>
          )}
        </div>
      </div>
      {error && (
        <div role="alert" className="notice notice-error">
          {error}
        </div>
      )}
      {report === null && status !== "starting" ? (
        <p className="ut-empty">This run has no recorded utilization data.</p>
      ) : (
        <>
          <div className="ut-cards">
            {metricNames.map((name, k) => {
              const v = summary?.groups[k][0],
                Icon = icons[k],
                missing = counts[k] === 0;
              return (
                <button
                  type="button"
                  key={k}
                  className="ut-card"
                  style={theme(k)}
                  aria-pressed={metric === k}
                  onClick={() => pick(k)}
                >
                  <span className="ut-label">
                    <span>
                      <Icon size={19} />
                    </span>
                    {name} utilization
                    <ChevronRight size={16} />
                  </span>
                  <span className="ut-rate">
                    <strong>
                      {v ? pct(v.current, k) : missing ? "N/A" : "—"}
                    </strong>
                    {v && report && report.points.length > 0 && (
                      <Plot points={report.points} k={k} />
                    )}
                  </span>
                  <span className="ut-caption">
                    {v
                      ? `${number(v.used)} / ${number(v.total)} ${k === 2 ? "slots occupied" : "busy seconds"}`
                      : missing
                        ? k === 2
                          ? "No stock model"
                          : "No machines"
                        : "Waiting for first interval"}
                  </span>
                  <Range
                    k={k}
                    value={v}
                    at={(summary?.at ?? 0) - (report?.resources.start ?? 0)}
                  />
                </button>
              );
            })}
          </div>
          <div className="ut-meta">
            {summary && report ? (
              <>
                Last recorded at <b>{elapsed(summary.at)}</b> ·{" "}
                {number(summary.count)}{" "}
                {summary.count === 1 ? "interval" : "intervals"} ·{" "}
                {number(
                  summary.at -
                    (report.points.at(-2)?.at ?? report.resources.start),
                )}{" "}
                s in latest interval
              </>
            ) : (
              "Recordings use simulated minutes and include the final partial minute."
            )}
            {!!report?.resources.start && (
              <> · Recording started at {elapsed(report.resources.start)}</>
            )}
          </div>
        </>
      )}
      {report && history && <Timeline report={report} k={metric} />}
      <div
        className={report && !history && children ? "ut-lower" : "ut-single"}
      >
        {children && (
          <div hidden={history && !!report} className="ut-stage">
            {children}
          </div>
        )}
        {report && !history && (
          <Breakdown report={report} k={metric} robot={robot} />
        )}
      </div>
      <dialog ref={help} className="ut-dialog">
        <div className="ut-title">
          <h2>How utilization is recorded</h2>
          <button aria-label="Close" onClick={() => help.current?.close()}>
            <X size={20} />
          </button>
        </div>
        <h3>Workstations</h3>
        <p>
          Seconds serving a rack or tote, divided by all station seconds.
          Includes picking, replenishment and waiting for worker confirmation
          during service. Excludes queues and travel.
        </p>
        <h3>Machines</h3>
        <p>
          Time from{" "}
          {robot
            ? "robot assignment to rack release"
            : "crane cycle start to release"}
          , divided by all {robot ? "robot" : "crane"} seconds. Includes travel,
          handling and waiting while assigned.
        </p>
        <h3>Inventory</h3>
        <p>
          Occupied slots divided by all usable slots at the interval end.{" "}
          {robot
            ? "Count shelf slots with stock, including racks in transit."
            : "Count stored totes. Empty reservations and totes in transit do not occupy a slot. Blocked slots are excluded from capacity."}
        </p>
        <h3>Recording</h3>
        <p>
          Each simulated minute produces one reading. Stopping or finishing
          saves the remaining seconds as a shorter interval. Pauses add no time.
          Min and max show the first time each extreme was recorded. Run average
          weights each interval by its duration.
        </p>
        <p>
          Cards show warehouse totals at the latest reading. Use History to
          inspect earlier readings and Export CSV for individual resources and
          totals.
        </p>
      </dialog>
    </section>
  );
}

type Saved = { id: string; created: string; duration: number; state: string };
export function AmrUtilization({
  runId,
  workspaceId,
  status,
  onDeleteCurrent,
  children,
}: {
  runId?: string;
  workspaceId: string;
  status: string;
  onDeleteCurrent: (id: string) => void;
  children: ReactNode;
}) {
  const [runs, setRuns] = useState<Saved[] | null>(null);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const active = ["starting", "running", "stopping"].includes(status);
  useEffect(() => {
    if (active) return;
    const controller = new AbortController();
    void api(
      "/api/amr/utilization/runs?workspaceId=" +
        encodeURIComponent(workspaceId),
      { signal: controller.signal },
    )
      .then((data) => {
        if (!controller.signal.aborted) setRuns(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [workspaceId, status, active]);
  const id = active ? runId : saved || runId || runs?.[0]?.id;
  const selected = runs?.find((r) => r.id === id);
  const selector = !active && id && (
    <>
      {runs && runs.length > 0 && (
        <select
          className="ut-runs"
          aria-label="AMR utilization run"
          value={id}
          onChange={(e) => setSaved(e.target.value)}
        >
          {runId && !runs.some((r) => r.id === runId) && (
            <option value={runId}>Current run</option>
          )}
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.id === runId ? "Latest · " : ""}
              {new Date(r.created).toLocaleString()} · {elapsed(r.duration)} ·{" "}
              {r.state}
            </option>
          ))}
        </select>
      )}
      {finishedRunStates.has(selected?.state ?? status) && (
        <DeleteRun
          key={id}
          system="AMR"
          id={id}
          label={selected
            ? `${new Date(selected.created).toLocaleString()} · ${elapsed(selected.duration)} · ${selected.state}`
            : `Current run · ${id.slice(0, 8)} · ${status}`}
          onDeleted={() => {
            setRuns((list) => list?.filter((r) => r.id !== id) ?? null);
            setSaved("");
            if (id === runId) onDeleteCurrent(id);
          }}
        />
      )}
    </>
  );
  return (
    <>
      {error && <div role="alert">{error}</div>}
      {!active && !id && runs?.length === 0 && (
        <p className="ut-empty" role="status">No saved AMR runs for this layout.</p>
      )}
      {id ? (
        <Utilization
          key={id}
          system="AMR"
          runId={id}
          status={id === runId ? status : "saved"}
          selector={selector}
        >
          {id === runId ? children : null}
        </Utilization>
      ) : (
        children
      )}
      {id && id !== runId && (
        <details>
          <summary>
            {runId ? "Latest run map" : "Preview selected layout"}
          </summary>
          {children}
        </details>
      )}
    </>
  );
}
