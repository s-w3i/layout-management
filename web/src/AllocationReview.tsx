import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LockKeyhole, WandSparkles, Undo2, X } from "lucide-react";
import type { Row } from "../../shared/model";
import type { GridPlan } from "../../shared/gridPlanning";
import {
  allocationBlocker,
  suggestAllocation,
  type AllocationMode,
} from "../../shared/allocation";
import { count } from "./components";
import { MapCanvas } from "./MapCanvas";
import { useGridPlanning } from "./GridPlanning";

const allocationModes = {
  minimum: { name: "Minimum racks", help: "Share racks within Level 1." },
  dedicated: {
    name: "Dedicated racks",
    help: "One final combination per rack.",
  },
};
type Props = {
  sameSkuLimit: number;
  sizing?: Row;
  project: Row;
  geometry: Row | null;
  plan: GridPlan;
  attributes: Record<string, Row>;
  stock: Row[];
  stockValid: boolean;
  missing: number;
  invalid: boolean;
  updating: boolean;
  confirm: (draft: Row) => boolean;
};

export function AllocationButton(props: Props) {
  const { project, plan, stockValid, invalid, updating } = props;
  const [mode, setMode] = useState<AllocationMode>("minimum");
  const [replace, setReplace] = useState(false);
  const [draft, setDraft] = useState<Row | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setDraft(null);
    setReplace(false);
    setError("");
  }, [plan]);
  const lower = plan.levels.slice(1).flat();
  const assigned = Object.entries<Row>(project.location_attributes ?? {}).some(
    ([path, attrs]) =>
      path.includes("/") && lower.some((k) => Object.hasOwn(attrs, k)),
  );
  const blocker = updating
    ? "Updating map…"
    : invalid
      ? "Fix the grid first."
      : allocationBlocker(project, plan, stockValid);
  const full =
    !plan.incomplete.size ||
    (assigned &&
      !plan.shortages.length &&
      plan.incomplete.size === plan.unassigned.size);
  const start = () => {
    try {
      setError("");
      setDraft(
        suggestAllocation(project, plan, replace, mode, props.sameSkuLimit),
      );
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="allocation-start">
      <fieldset className="allocation-modes">
        <legend>Allocation mode</legend>
        {(["minimum", "dedicated"] as const).map((key) => {
          const option = allocationModes[key];
          const result =
            key === "minimum" ? props.sizing : props.sizing?.dedicated;
          const target = result?.minimum_proven
            ? result.required_racks
            : key === "minimum"
              ? plan.minimumRacks
              : plan.rackLevels.at(-1)?.racks;
          return (
            <label key={key}>
              <input
                type="radio"
                name="allocation-mode"
                checked={mode === key}
                aria-label={option.name}
                onChange={() => {
                  setMode(key);
                  setError("");
                }}
              />
              <span>
                <strong>{option.name}</strong>
                <small>{option.help}</small>
              </span>
              {stockValid && target != null && (
                <b title="Full racks needed before local constraints">
                  {count(target)}
                </b>
              )}
            </label>
          );
        })}
      </fieldset>
      {!blocker && assigned && (
        <label>
          <input
            type="checkbox"
            checked={replace}
            onChange={(e) => {
              setReplace(e.target.checked);
              setError("");
            }}
          />
          Replan existing child rules
        </label>
      )}
      <button
        type="button"
        className="button full-width"
        disabled={!!blocker || (full && !replace)}
        onClick={start}
        aria-describedby="allocation-help"
      >
        <WandSparkles size={16} /> Auto suggest allocation
      </button>
      <p id="allocation-help">
        {blocker ||
          (full && !replace
            ? assigned
              ? "Enable replanning to change the existing allocation. Level 1 will stay locked."
              : "All rules are set on zones. Change child rules at their source to replan."
            : props.geometry?.summary.workstation_count
              ? "Opens racks with the shortest workstation round trips first. At equal distances, prefers aisles with matching attributes."
              : "Without workstations, racks open in address order. Add workstations to plan by travel distance.")}
      </p>
      {stockValid && plan.assigned.size > 0 && (
        <p>
          <b>{count(plan.assigned.size)}</b> assigned ·{" "}
          <b>{count(plan.unassigned.size)}</b> unassigned
        </p>
      )}
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      {draft && !blocker && (
        <AllocationReview
          {...props}
          mode={mode}
          initial={draft}
          replace={replace}
          close={() => setDraft(null)}
        />
      )}
    </div>
  );
}

const noop = () => {};
function AllocationReview({
  project,
  geometry,
  attributes,
  stock,
  missing,
  plan: base,
  initial,
  mode,
  replace,
  close,
  confirm,
}: Props & {
  mode: AllocationMode;
  initial: Row;
  replace: boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [history, setHistory] = useState<Row[]>([initial]);
  const draft = history.at(-1)!;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const editor = useGridPlanning({
    reviewBase: base,
    project: draft,
    geometry,
    attributes,
    stock,
    stockValid: true,
    missing,
    invalid: false,
    updating: false,
    onPrepare: noop,
    onStock: noop,
    onSelect: noop,
    commit: (next) => {
      setHistory((list) => [...list.slice(-19), next]);
      return true;
    },
  });
  const { plan } = editor;
  const trips = plan.racks.filter(
    (r) => plan.assigned.has(r.id) && Number.isFinite(r.service_round_trip_m),
  );
  const changes = useMemo(() => {
    const keys = [...base.levels.slice(1).flat(), "__allocation_class"];
    const before = project.location_attributes ?? {},
      after = draft.location_attributes;
    const addresses = new Set([...Object.keys(before), ...Object.keys(after)]);
    const counts = [0, 0, 0, 0, 0];
    for (const path of addresses) {
      if (keys.some((k) => before[path]?.[k] !== after[path]?.[k]))
        counts[path.split("/").length - 1]++;
    }
    return counts
      .flatMap((n, i) =>
        n
          ? [
              `${count(n)} ${["zone", "aisle", "rack", "rack level", "slot"][i]}${n === 1 ? "" : "s"}`,
            ]
          : [],
      )
      .join(" · ");
  }, [base, draft, project]);
  const mixedDedicated = mode === "dedicated" && plan.mixedRacks.size > 0;
  const partial = plan.incomplete.size - plan.unassigned.size;
  const unknown = plan.branches.filter((b) => b.missing).length;
  const short = plan.shortages.reduce((n, b) => n + b.short, 0);
  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby="allocation-title"
      className="help-dialog hierarchy-dialog allocation-dialog"
      onCancel={close}
    >
      <header className="hierarchy-header">
        <div>
          <h2 id="allocation-title">Review suggested allocation</h2>
          <span>
            <LockKeyhole size={14} /> {allocationModes[mode].name} · Level 1
            locked ·{" "}
            {replace
              ? "Replanning child rules"
              : "Filling unassigned locations"}
          </span>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Discard allocation"
          onClick={close}
        >
          <X size={18} />
        </button>
      </header>
      <div className="allocation-body">
        <div
          className="allocation-rack-counts"
          aria-label="Proposed rack allocation"
        >
          <span>
            <b>{count(plan.assigned.size)}</b> assigned racks
          </span>
          <span>
            <b>{count(plan.unassigned.size)}</b> unassigned racks
          </span>
          <span>
            <b>{count(plan.mixedRacks.size)}</b> shared racks
          </span>
          <span title="Aisles containing more than one assigned child combination">
            <b>{count(plan.mixedAisles.size)}</b> mixed{" "}
            {plan.mixedAisles.size === 1 ? "aisle" : "aisles"}
          </span>
        </div>
        <p className="allocation-instructions">
          {trips.length > 0 && (
            <strong title="Shortest return trip to the same workstation, averaged across reachable assigned racks. Each rack counts once.">
              Mean round trip{" "}
              {(
                trips.reduce((total, r) => total + r.service_round_trip_m, 0) /
                trips.length
              ).toFixed(1)}{" "}
              m.{" "}
            </strong>
          )}
          Gray racks have no child assignment. Unset flags count as No.
          Select a rack to edit the draft.
          {missing > 0 &&
            " " +
              count(missing) +
              " incomplete physical profiles still need review."}
        </p>
        <div className="warehouse-layout rules-mode">
          <div className="warehouse-main">
            <div className="editor-toolbar">
              {editor.toolbar}
              <button
                type="button"
                className="button button-small"
                disabled={history.length === 1}
                onClick={() => {
                  editor.reset();
                  setHistory((list) => list.slice(0, -1));
                }}
              >
                <Undo2 size={15} />
                Undo draft edit
              </button>
            </div>
            {editor.hint}
            <MapCanvas
              geometry={geometry}
              project={draft}
              selected=""
              onSelect={noop}
              tool="pick"
              onPick={editor.onPick}
              highlighted={editor.highlighted}
              planning={editor.map}
            />
            {editor.focus}
            {editor.coverage}
          </div>
          <aside className="configuration-panel">{editor.panel}</aside>
        </div>
      </div>
      <footer className="hierarchy-actions">
        <div className="allocation-status" role="status">
          <strong>
            {changes ? "Changes · " + changes : "No changes to confirm"}
          </strong>
          <span
            className={
              short ||
              unknown ||
              partial ||
              mixedDedicated ||
              plan.incompleteSkus
                ? "warn"
                : "good"
            }
          >
            {short
              ? count(short) +
                " slots short across " +
                plan.shortages.length +
                " combinations"
              : "No known slot shortages"}
            {mixedDedicated && " · Draft edits created shared racks"}
            {!!unknown &&
              " · " + count(unknown) + " combinations missing stock"}
            {!!partial && " · " + count(partial) + " partially assigned racks"}
            {!!plan.incompleteSkus &&
              " · " + count(plan.incompleteSkus) + " incomplete SKU rules"}
          </span>
        </div>
        <button
          className="text-button"
          type="button"
          onClick={editor.showCapacity}
        >
          View capacity
        </button>
        <button className="button" type="button" onClick={close}>
          Cancel
        </button>
        <button
          className="button primary"
          type="button"
          disabled={!changes}
          onClick={() => {
            if (confirm(draft)) close();
          }}
        >
          Confirm allocation
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
