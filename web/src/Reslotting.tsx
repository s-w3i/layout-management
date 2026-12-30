import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  FlaskConical,
  Download,
  RotateCcw,
  CirclePause,
  LoaderCircle,
} from "lucide-react";
import { api } from "./api";
import { MapCanvas } from "./MapCanvas";
import { DeleteRun } from "./DeleteRun";
import {
  defaultPolicy,
  exchangeBudget,
  relocationAllowance,
  previousDate,
  lookback,
  type Report,
  type Cell,
  type Policy,
  type System,
  type Proposal,
  type Period,
  type Frequency,
} from "../../shared/reslotting";
import type { Row } from "../../shared/model";
import "./reslotting.css";

const count = (value: number) =>
  value.toLocaleString("en-US", { maximumFractionDigits: 1 });
const lineCount = (n: number) => count(n) + (n === 1 ? " line" : " lines");
const hours = (n: number) =>
  (n / 3600).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " h";
const base = (system: System) => "/api/reslotting/" + system;
type Dispatch = (action: string, extra?: Row) => Promise<void>;

function ReviewMap({
  system,
  report,
  act,
  busy,
  archive,
}: {
  system: System;
  report: Report;
  act: Dispatch;
  busy: boolean;
  archive?: Period;
}) {
  const [map, setMap] = useState<{
    revision: number;
    cells: Cell[];
    proposal?: Proposal;
    geometry: Row;
    project: Row;
  }>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(""),
    [view, setView] = useState("Changes");
  const [choice, setChoice] = useState(-1),
    [search, setSearch] = useState("");
  const proposal = archive ? map?.proposal : report.proposal;
  useEffect(() => {
    let live = true;
    api(base(system) + "/map" + (archive ? "?period=" + archive.id : ""))
      .then((data) => {
        if (live && data.revision === report.revision) setMap(data);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [system, report.revision, archive?.id]);
  useEffect(() => {
    setSelected("");
    setChoice(-1);
    setView(proposal ? "Changes" : "Current");
    setSearch("");
  }, [proposal?.id, report.version]);
  const byId = useMemo(() => new Map(map?.cells.map((c) => [c.id, c])), [map]);
  const swaps = proposal?.swaps;
  const targets = useMemo(() => {
    const pairs = new Map<string, string>();
    for (const s of swaps ?? []) {
      pairs.set(s.first, s.second);
      pairs.set(s.second, s.first);
    }
    return pairs;
  }, [swaps]);
  const layout = useMemo(
    () =>
      map?.cells.map((cell) => {
        const target = byId.get(targets.get(cell.id) ?? "");
        const content = view === "Current" ? cell : (target ?? cell);
        return {
          ...content,
          rack: cell.rack,
          address: cell.address,
          level: cell.level,
          slot: cell.slot,
          carrier: system === "amr" ? cell.carrier : content.carrier,
          changed: !!target,
          prior: cell.sku,
          assignment_status: "ASSIGNED",
          rack_id: cell.rack,
          velocity_class: content.velocity,
        };
      }) ?? [],
    [map, targets, byId, view, system],
  );
  if (error) return <p role="alert">{error}</p>;
  if (!map || map.revision !== report.revision)
    return <p>Loading rack positions…</p>;
  const focused = swaps?.[choice];
  const highlights = focused
    ? [byId.get(focused.first)!.rack, byId.get(focused.second)!.rack]
    : view === "Changes"
      ? [...new Set(layout.filter((c) => c.changed).map((c) => c.rack))]
      : [];
  const matches = layout.filter((c) =>
    search
      ? [c.address, c.sku, c.rack, c.carrier]
          .join(" ")
          .toLowerCase()
          .includes(search.toLowerCase())
      : c.rack === selected,
  );
  return (
    <>
      {proposal && !archive && <PlanSummary proposal={proposal} />}
      <section className="rs-box">
        <div className="rs-line">
          <h2>
            {archive
              ? "Approved layout · " + archive.start
              : proposal
                ? "Review the final layout"
                : "Active test layout"}
          </h2>
          {proposal && (
            <div className="rs-switch">
              {["Current", "Proposed", "Changes"].map((v) => (
                <button
                  key={v}
                  aria-pressed={view === v}
                  onClick={() => {
                    setView(v);
                    setChoice(-1);
                    setSelected("");
                  }}
                >
                  {archive && v !== "Changes"
                    ? v === "Current"
                      ? "Before"
                      : "Approved"
                    : v}
                </button>
              ))}
            </div>
          )}
        </div>
        <p>
          {view === "Changes"
            ? "Orange outlines mark affected racks. Select an exchange to isolate both ends. "
            : ""}
          Select a rack or search for a SKU to inspect its positions.
        </p>
        <div className="rs-preview">
          <MapCanvas
            geometry={map.geometry}
            project={map.project}
            result={{ assignments: layout }}
            selected={selected}
            highlighted={highlights}
            onSelect={(id) => {
              setSelected(id);
              setSearch("");
              setChoice(-1);
            }}
          />
          <div className="rs-positions">
            <input
              aria-label="Search positions"
              placeholder="Search SKU, rack or address"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setSelected("");
              }}
            />
            <div className="rs-line">
              <strong>{selected || "Positions"}</strong>
              <span>
                {search || selected
                  ? count(matches.length)
                  : count(layout.length)}{" "}
                assigned
              </span>
            </div>
            <div className="rs-scroll">
              {(search || selected
                ? matches
                : layout.filter((c) => !proposal || c.changed)
              ).map((c) => (
                <button
                  key={c.address}
                  className={view === "Changes" && c.changed ? "changed" : ""}
                  onClick={() => {
                    setSelected(c.rack);
                    setSearch("");
                  }}
                >
                  <strong>
                    {view === "Changes" && c.changed ? c.prior + " → " : ""}
                    {c.sku}
                  </strong>
                  <span>
                    {c.units} / {c.capacity} EA
                  </span>
                  <small>{c.address}</small>
                  <small>
                    {c.carrier} {c.crane}
                  </small>
                </button>
              ))}
              {!!(search || selected) && !matches.length && (
                <p>No matching positions.</p>
              )}
            </div>
          </div>
        </div>
      </section>
      {proposal && (
        <section className="rs-box">
          <div className="rs-line">
            <h2>{archive ? "Approved exchanges" : "Proposed exchanges"}</h2>
            <span>On hand at review · EA</span>
          </div>
          {!swaps?.length ? (
            <p>
              No compatible exchange meets this budget. Keep the current layout
              or adjust the settings.
            </p>
          ) : (
            <div className="rs-table">
              <table>
                <thead>
                  <tr>
                    <th>Exchange</th>
                    <th>First position</th>
                    <th>Second position</th>
                    <th>Visits</th>
                    <th>Est. saved</th>
                  </tr>
                </thead>
                <tbody>
                  {swaps.map((s, i) => {
                    const a = byId.get(s.first)!,
                      b = byId.get(s.second)!;
                    return (
                      <tr
                        key={a.id}
                        className={choice === i ? "rs-active" : ""}
                      >
                        <td>
                          <button
                            className="button button-small"
                            aria-pressed={choice === i}
                            onClick={() => {
                              setChoice(choice === i ? -1 : i);
                              setSelected(choice === i ? "" : a.rack);
                              setView("Changes");
                              setSearch("");
                            }}
                          >
                            <ArrowLeftRight size={14} /> {i + 1}
                          </button>
                        </td>
                        {[a, b].map((c) => (
                          <td key={c.id}>
                            <strong>{c.sku}</strong> · {c.units} / {c.capacity}
                            <br />
                            {c.address}
                            <br />
                            {c.carrier} {c.crane}
                          </td>
                        ))}
                        <td>
                          {count(s.firstVisits)} / {count(s.secondVisits)}
                        </td>
                        <td>
                          {hours(s.gross)} gross
                          <br />
                          {s.net === null
                            ? "Net unknown"
                            : hours(s.net) + " net"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {archive ? null : report.stage === "running" ? (
            <p>
              Preview uses the last completed period. Review the refreshed
              balances after the current work finishes.
            </p>
          ) : (
            <div className="rs-line rs-decision">
              <p>
                {proposal.manual
                  ? "Approval updates the layout only. It does not run orders."
                  : "Approval applies the exchanges and resumes the selected CSV simulation. Rejection resumes with the current layout."}
              </p>
              <div className="rs-row">
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => act("reject")}
                >
                  {swaps?.length ? "Reject" : "Keep layout"}
                </button>
                <button
                  className="button primary"
                  disabled={busy || !swaps?.length}
                  onClick={() => act("approve")}
                >
                  Approve {swaps?.length} exchanges
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}

function PlanSummary({ proposal: p }: { proposal: Proposal }) {
  const gross = p.swaps.reduce((s, m) => s + m.gross, 0),
    cost = relocationAllowance(p.policy, p.swaps.length);
  return (
    <section className="rs-box">
      <div className="rs-line">
        <h2>{p.swaps.length} exchanges for review</h2>
        <strong>Preview only</strong>
      </div>
      <p>
        {p.observed ? "Replay visits" : "Estimated visits"} from {p.from}{" "}
        through {previousDate(p.cutoff)} · {count(p.screened)} assigned loads
        screened · {p.excluded} unassigned loads excluded
      </p>
      <div className="rs-stats">
        <div>
          Positions changing<strong>{2 * p.swaps.length}</strong>
        </div>
        <div>
          Estimated work saved<strong>{hours(gross)}</strong>
        </div>
        <div>
          Relocation estimate<strong>{cost ? hours(cost) : "Off"}</strong>
        </div>
        <div>
          Estimated net saving
          <strong>{cost ? hours(gross - cost) : "Unknown"}</strong>
        </div>
      </div>
      <details>
        <summary>How these exchanges were selected</summary>
        <p>
          Each position gets its own share of demand. We score both sides of a
          swap and keep up to three compatible partners per source. We check{" "}
          {count(p.candidates)} shortlisted pairs for conflicting positions and
          workload. For AMR we keep same-SKU compartments on a shelf together
          and check savings against the seven-month average. The table divides
          each group’s savings equally among its exchanges. These estimates can
          differ from a replay.
        </p>
        {Object.entries(p.blocked).map(([reason, n]) => (
          <p key={reason}>
            {reason} · {count(n)} screened out
          </p>
        ))}
        <p>
          Screening {count(p.screenMs)} ms · Validation {count(p.validationMs)}{" "}
          ms
        </p>
      </details>
    </section>
  );
}

function Result({
  period: p,
  s,
  act,
  busy,
  onDeleted,
}: {
  period: Period;
  s: Report;
  act: Dispatch;
  busy: boolean;
  onDeleted: () => void;
}) {
  const [inspect, setInspect] = useState(false);
  const m = p.metrics,
    c = p.comparison;
  return (
    <section className="rs-box">
      <div className="rs-line">
        <h3>
          {p.start} – {previousDate(p.end)}{" "}
          {p.attempt !== s.attempt && "· Archived"}
        </h3>
        <div className="rs-row">
          <a href={base(s.system) + "/period?id=" + p.id}>Download run JSON</a>
          <DeleteRun
            archive
            system={s.system === "amr" ? "AMR" : "ASRS"}
            id={p.id}
            label={`${p.start} – ${previousDate(p.end)} · Layout v${p.before} → v${p.version} · ${p.file?.name ?? p.id.slice(0, 8)}`}
            disabled={busy || !!s.queued?.includes(p.id)}
            onDeleted={onDeleted}
          />
        </div>
      </div>
      <p>
        {p.file?.name && p.file.name + " · "}Layout v{p.before} → v{p.version} ·{" "}
        {p.decision} · {p.changes} exchanges · {count(m.lines - m.fulfilled)}{" "}
        unmet lines · {count(m.ordered - m.picked)} unmet units
      </p>
      <div className="rs-table">
        <table>
          <thead>
            <tr>
              <th>Layout</th>
              <th>Fulfilled lines</th>
              <th>Units picked</th>
              <th>Finish time</th>
              <th>Equipment time</th>
              <th>Refills</th>
            </tr>
          </thead>
          <tbody>
            {(c ? [c.old, m] : [m]).map((r, i) => (
              <tr key={i}>
                <td>{c && i === 0 ? "Previous" : "Tested"}</td>
                <td>
                  {count(r.fulfilled)} / {count(r.lines)}
                </td>
                <td>{count(r.picked)}</td>
                <td>{hours(r.elapsed)}</td>
                <td>{hours(r.busy)}</td>
                <td>{count(r.refills)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {p.changes > 0 && (
        <button
          className="button"
          aria-expanded={inspect}
          onClick={() => setInspect(!inspect)}
        >
          {inspect ? "Hide approved layout" : "Inspect approved changes"}
        </button>
      )}
      {inspect && (
        <ReviewMap archive={p} system={s.system} report={s} act={act} busy />
      )}
      {c ? (
        <>
          <strong className={c.success ? "rs-good" : "rs-warn"}>
            {c.success ? "Operating target met" : "Operating target missed"}
          </strong>
          <p>
            Equipment time saved {hours(c.gross)} · Finish time saved{" "}
            {hours(c.elapsed)} ·{" "}
            {c.net === null
              ? "Relocation estimate off"
              : `Estimated net saving ${hours(c.net)} after ${hours(c.allowance!)} allowance`}
          </p>
          <p>
            {!c.service
              ? "Service fell. "
              : c.elapsed < 0
                ? "Finished later. "
                : c.gross <= 0
                  ? "No reduction in equipment time. "
                  : ""}
            {c.success && c.netBenefit === false
              ? "Estimated relocation exceeds or equals the benefit."
              : ""}
          </p>
        </>
      ) : (
        <button
          className="button"
          disabled={!!s.queued?.includes(p.id)}
          onClick={() => act("compare", { period: p.id })}
        >
          {s.queued?.includes(p.id)
            ? "Comparison queued"
            : "Compare performance"}
        </button>
      )}
    </section>
  );
}

function CsvTest({
  s,
  act,
  busy,
}: {
  s: Report;
  act: Dispatch;
  busy: boolean;
}) {
  const [message, setMessage] = useState("");
  const [reading, setReading] = useState(false);
  const [expanded, setExpanded] = useState(!!s.batch);
  const disabled = busy || reading || s.stage !== "ready";
  async function choose(file: File) {
    setMessage("");
    if (
      file.size > 64 * 1024 * 1024 ||
      !file.name.toLowerCase().endsWith(".csv")
    ) {
      setMessage("Select a CSV file up to 64 MB.");
      return;
    }
    setReading(true);
    try {
      await act("import", { name: file.name, csv: await file.text() });
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setReading(false);
    }
  }
  const batch = s.batch,
    last = s.completed.at(-1);
  return (
    <section className="rs-box rs-csv">
      <div className="rs-line">
        <div>
          <h2>Test with CSV</h2>
          <p>
            {batch
              ? batch.name + " · " + lineCount(s.remaining!) + " pending"
              : "Try the algorithm with additional orders in this isolated test."}
          </p>
        </div>
        <button
          className="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <FlaskConical size={15} />
          {expanded ? "Hide CSV test" : "Open CSV test"}
        </button>
      </div>
      {expanded && (
        <>
          {!batch && (
            <>
              {s.start <= "2023-09-01" && (
                <div className="rs-examples">
                  <strong>Generated test orders</strong>
                  <p>
                    Load one month to preview it. History changes only after a
                    mock or simulation finishes.
                  </p>
                  <div className="rs-row">
                    {[
                      {
                        month: "august",
                        label: "August 2023",
                        start: "2023-08-01",
                      },
                      {
                        month: "september",
                        label: "September 2023",
                        start: "2023-09-01",
                      },
                    ]
                      .filter((example) => s.start <= example.start)
                      .map(({ month, label }) => (
                        <div className="rs-row" key={month}>
                          <button
                            className="button"
                            disabled={disabled}
                            onClick={() => act("import", { example: month })}
                          >
                            Load {label}
                          </button>
                          <a
                            href={
                              base(s.system) + "/example.csv?month=" + month
                            }
                            aria-label={"Download " + label + " CSV"}
                            title={"Download " + label + " CSV"}
                          >
                            <Download size={15} aria-hidden="true" /> CSV
                          </a>
                        </div>
                      ))}
                  </div>
                </div>
              )}
              <label>
                Import test orders
                <input
                  type="file"
                  accept=".csv,text/csv"
                  disabled={disabled}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void choose(file);
                  }}
                />
              </label>
              <p>
                Include <code>date</code>, <code>sku</code> and{" "}
                <code>quantity_ea</code>. Use assigned SKUs, positive whole
                units and dates from {s.start} onward. Optional columns include
                store and source_time.
              </p>
              <div className="rs-row">
                <a
                  download="test-orders.csv"
                  href={
                    "data:text/csv;charset=utf-8," +
                    encodeURIComponent(
                      "date,sku,quantity_ea,store,source_time\r\n" +
                        s.start +
                        ",135075,8,TEST,09:00:00\r\n" +
                        s.start +
                        ",110227,3,TEST,09:15:00\r\n",
                    )
                  }
                >
                  Download sample CSV
                </a>
              </div>
            </>
          )}
          {reading && <p>Reading CSV…</p>}
          {message && (
            <p role="alert" className="rs-warn">
              {message}
            </p>
          )}
          {batch && (
            <>
              <div className="rs-line">
                <strong>
                  Next period · {batch.start}
                  {batch.start !== previousDate(batch.end)
                    ? " – " + previousDate(batch.end)
                    : ""}
                </strong>
                <span>
                  {lineCount(batch.rows)} · {count(batch.units)} EA
                </span>
              </div>
              <p>
                These orders are excluded from suggestions until completed. Only
                the displayed period will be added to test history.
              </p>
              <div className="rs-test-options">
                <div>
                  <h3>Quick algorithm test</h3>
                  <p>
                    Mark these orders as completed without running equipment or
                    changing stock. Generate suggestions from the updated
                    history.
                  </p>
                  <button
                    className="button primary"
                    disabled={disabled}
                    onClick={() => act("mock")}
                  >
                    Mock completion
                  </button>
                </div>
                <div>
                  <h3>Simulation test</h3>
                  <p>
                    Pause for a layout decision, then replay the CSV with{" "}
                    {s.system.toUpperCase()} equipment, inventory and
                    replenishment. Compare results on demand.
                  </p>
                  <button
                    className="button"
                    disabled={disabled}
                    onClick={() => act("start")}
                  >
                    Start CSV simulation
                  </button>
                </div>
              </div>
              <button
                className="button button-small"
                disabled={disabled}
                onClick={() => act("discard")}
              >
                Remove unprocessed orders
              </button>
            </>
          )}
          {s.stage === "review" && (
            <p>Finish the current layout review to use a CSV.</p>
          )}
        </>
      )}
      {last && (
        <p>
          Last {last.mock ? "mock completion" : "simulation"} · {last.name} ·{" "}
          {lineCount(last.rows)} added through {previousDate(last.end)}.
        </p>
      )}
    </section>
  );
}

export default function Reslotting({
  dataOnly = false,
  open,
  system,
  setSystem,
}: {
  dataOnly?: boolean;
  open: () => void;
  system: System;
  setSystem: (s: System) => void;
}) {
  const [report, setReport] = useState<Report>(),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false);
  const [policy, setPolicy] = useState<Policy>(defaultPolicy);
  const budget = exchangeBudget(policy);
  const s = report?.system === system ? report : undefined;
  useEffect(() => {
    let live = true,
      timer: number;
    const refresh = async () => {
      try {
        const value: Report = await api(base(system));
        if (live) {
          setReport((old) =>
            old?.system === system &&
            old.revision === value.revision &&
            old.job === value.job &&
            old.queued === value.queued &&
            old.proposal?.id === value.proposal?.id &&
            old.error === value.error &&
            JSON.stringify(old.periods) === JSON.stringify(value.periods)
              ? old
              : value,
          );
          timer = window.setTimeout(refresh, value.job ? 900 : 4000);
        }
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    };
    if (!loading) void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [system, loading]);
  useEffect(() => {
    if (s) {
      setPolicy(s.policy);
    }
  }, [s?.attempt, s?.frequency, s?.proposal?.id]);
  const act: Dispatch = async (action, extra = {}) => {
    if (!s || loading) return;
    setLoading(true);
    setError("");
    try {
      const data = await api(base(system), {
        method: "POST",
        body: JSON.stringify({
          request: crypto.randomUUID(),
          action,
          attempt: s.attempt,
          revision: s.revision,
          proposal: s.proposal?.id,
          frequency: s.frequency,
          policy,
          ...extra,
        }),
      });
      setReport(data);
      if (dataOnly && ["review", "start"].includes(action)) open();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };
  const resetBoth = async () => {
    try {
      const other = await api(base(system === "amr" ? "asrs" : "amr"));
      if (
        confirm(
          "Reset both AMR and ASRS to their initial histories and layouts? This stops both tests and clears pending reviews. Completed results stay archived.",
        )
      )
        await act("resetAll", {
          other: other.attempt,
          otherRevision: other.revision,
        });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const busy = loading || !!s?.job;
  const select = (next: System) => {
    setError("");
    setReport(undefined);
    setSystem(next);
  };
  return (
    <div className="reslotting">
      <section className="rs-box">
        <div className="rs-line">
          <div className="rs-row">
            <h2>{dataOnly ? "Reslotting test history" : "Order history"}</h2>
            <span className="rs-tag">Isolated</span>
          </div>
          <div className="rs-switch">
            {(["amr", "asrs"] as const).map((sys) => (
              <button
                key={sys}
                disabled={loading}
                aria-pressed={sys === system}
                onClick={() => {
                  if (sys !== system) select(sys);
                }}
              >
                {sys.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        {(error || s?.error) && (
          <p role="alert" className="rs-warn">
            {error || s?.error}
          </p>
        )}
        {s && (
          <>
            <p>
              {s.name} · {count(s.eligible)} of {count(s.skus)} SKUs shared by
              both layouts
            </p>
            <div className="rs-stats">
              <div>
                Seen through<strong>{previousDate(s.start)}</strong>
              </div>
              <div>
                Historical lines<strong>{count(s.history)}</strong>
              </div>
              <div>
                Active layout<strong>v{s.version}</strong>
              </div>
              <div>
                Review schedule
                <select
                  aria-label="Review schedule"
                  disabled={busy || s.stage !== "ready"}
                  value={s.frequency}
                  onChange={(e) =>
                    act("schedule", { frequency: e.target.value as Frequency })
                  }
                >
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="quarterly">Quarterly</option>
                </select>
              </div>
            </div>
            <div className="rs-line">
              <div className="rs-row">
                <a className="button" href={base(system) + "/seen.csv"}>
                  <Download size={15} />
                  Export seen CSV
                </a>
                <button
                  className="button"
                  disabled={loading}
                  onClick={() => {
                    if (
                      confirm(
                        "Reset the entire " +
                          system.toUpperCase() +
                          " test to its initial history and layout? Active jobs will stop. Completed results will stay in the archive.",
                      )
                    )
                      act("reset");
                  }}
                >
                  <RotateCcw size={15} />
                  Reset test environment
                </button>
                {dataOnly && (
                  <button
                    className="button"
                    disabled={loading}
                    onClick={resetBoth}
                  >
                    Reset both systems
                  </button>
                )}
              </div>
              {dataOnly && (
                <button className="button primary" onClick={open}>
                  Open reslotting
                </button>
              )}
            </div>
            <p>
              Real orders through {previousDate(s.baseEnd)}. Only completed test
              orders are included after that date. Each system has its own
              history.
            </p>
          </>
        )}
      </section>
      {s && !dataOnly && (
        <>
          <section
            className={"rs-box " + (s.stage === "waiting" ? "rs-prompt" : "")}
            aria-live="polite"
          >
            {s.job ? (
              <div className="rs-line">
                <div className="rs-row">
                  <LoaderCircle size={18} />
                  <strong>{s.job}</strong>
                </div>
                <button
                  className="button"
                  disabled={loading}
                  onClick={() => act("cancel")}
                >
                  Cancel job
                </button>
              </div>
            ) : s.stage === "waiting" ? (
              <div className="rs-line">
                <div>
                  <h2>
                    <CirclePause size={18} /> Reslotting window reached
                  </h2>
                  <p>
                    {s.afterMock
                      ? "Review the updated history or skip this round. Any remaining CSV orders stay on hold."
                      : "CSV simulation paused before " +
                        (s.batch?.start ?? s.start) +
                        ". Review suggestions or continue with layout v" +
                        s.version +
                        "."}
                  </p>
                </div>
                <div className="rs-row">
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => act("skip")}
                  >
                    Skip this round
                  </button>
                  <button
                    className="button primary"
                    disabled={busy}
                    onClick={() => act("review")}
                  >
                    Review now
                  </button>
                </div>
              </div>
            ) : s.stage === "running" ? (
              <button
                className="button primary"
                disabled={busy}
                onClick={() => act("resume")}
              >
                Resume from period opening
              </button>
            ) : (
              <div className="rs-line">
                <div>
                  <h2>
                    {!s.proposal
                      ? "Manual reslotting"
                      : s.proposal.manual
                        ? "Manual review"
                        : "Simulation paused for approval"}
                  </h2>
                  <p>
                    Latest history · {lookback(s.start, s.frequency)} through{" "}
                    {previousDate(s.start)}
                  </p>
                </div>
                <button
                  className="button primary"
                  disabled={busy}
                  onClick={() => act("review")}
                >
                  {s.proposal
                    ? "Regenerate suggestions"
                    : "Generate suggestions"}
                </button>
              </div>
            )}
            {s.stage === "ready" && (
              <p>
                Generate a preview from completed orders. Approval updates only
                the layout and stock locations. No simulation starts.
              </p>
            )}
            {s.stage === "running" && s.job && (
              <button
                className="button"
                disabled={loading || s.queued?.includes("review")}
                onClick={() => act("review")}
              >
                {s.queued?.includes("review")
                  ? "Refresh queued at period close"
                  : "Preview from completed history"}
              </button>
            )}
            <details>
              <summary>Planning settings</summary>
              <div className="rs-row">
                {(
                  [
                    ["seconds", "Estimated seconds per exchange", 3600],
                    ["minutes", "Budget in minutes", 1440],
                    ["limit", "Exchange limit (pairs)", 500],
                  ] as const
                ).map(([k, label, max]) => (
                  <label key={k}>
                    {label}
                    <input
                      type="number"
                      min={k === "limit" ? 1 : 0}
                      max={max}
                      value={policy[k]}
                      onChange={(e) =>
                        setPolicy({ ...policy, [k]: Number(e.target.value) })
                      }
                    />
                  </label>
                ))}
              </div>
              <p aria-live="polite">
                <strong>
                  {budget.seconds
                    ? "Time budget active"
                    : "Time estimate and budget off"}
                  {" · "}Up to {count(budget.limit)} swap{" "}
                  {budget.limit === 1 ? "pair" : "pairs"} (
                  {count(2 * budget.limit)} positions)
                </strong>
              </p>
              <p>
                Enter 0 in either time field to use only the exchange limit. Set
                both time fields above 0 to use the time budget. Regenerate
                suggestions after changing settings.
              </p>
            </details>
          </section>
          <CsvTest key={s.attempt} s={s} act={act} busy={busy} />
          <ReviewMap
            key={s.attempt}
            system={system}
            report={s}
            act={act}
            busy={busy}
          />
          {s.periods.length > 0 && (
            <details
              className="rs-results"
              key={"results" + s.attempt}
              open={s.periods.some((p) => p.attempt === s.attempt)}
            >
              <summary>
                Simulation results and archive ({s.periods.length})
              </summary>
              {s.periods.map((p) => (
                <Result
                  key={p.id}
                  period={p}
                  s={s}
                  act={act}
                  busy={busy}
                  onDeleted={() =>
                    setReport(
                      (current) =>
                        current && {
                          ...current,
                          periods: current.periods.filter(
                            (saved) => saved.id !== p.id,
                          ),
                        },
                    )
                  }
                />
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
}

export function WindowNotice({ open }: { open: (system: System) => void }) {
  const [windows, setWindows] = useState<
    Pick<
      Report,
      "stage" | "attempt" | "revision" | "start" | "system" | "afterMock"
    >[]
  >([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true,
      timer: number;
    async function poll() {
      try {
        const data = await api("/api/reslotting/windows");
        if (!live || !data.available) return;
        setWindows(data.windows);
      } catch {
        if (!live) return;
      }
      timer = window.setTimeout(poll, 5000);
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  if (!windows.length) return null;
  return (
    <div className="reslotting">
      {windows.map((w) => {
        async function decide(action: "review" | "skip") {
          try {
            setError("");
            if (w.stage === "waiting")
              await api(base(w.system), {
                method: "POST",
                body: JSON.stringify({
                  ...w,
                  action,
                  request: crypto.randomUUID(),
                }),
              });
            if (action === "review") open(w.system);
            else
              setWindows((old) => old.filter((p) => p.attempt !== w.attempt));
          } catch (e) {
            setError((e as Error).message);
          }
        }
        return (
          <section className="rs-box rs-prompt" key={w.attempt} role="status">
            <div className="rs-line">
              <strong>
                {w.system.toUpperCase()} reslotting{" "}
                {w.stage === "waiting"
                  ? w.afterMock
                    ? "review due after " + previousDate(w.start)
                    : "window reached before " + w.start
                  : "review awaiting a decision"}
              </strong>
              <div className="rs-row">
                {w.stage === "waiting" && (
                  <button className="button" onClick={() => decide("skip")}>
                    Skip this round
                  </button>
                )}
                <button
                  className="button primary"
                  onClick={() => decide("review")}
                >
                  Review now
                </button>
              </div>
            </div>
            {error && <p role="alert">{error}</p>}
          </section>
        );
      })}
    </div>
  );
}
