import { useState, useMemo, useEffect, useRef } from "react";
import {
  CheckCircle2,
  AlertTriangle,
  LockKeyhole,
  Search,
  X,
  PencilRuler,
  Layers3,
  ClipboardCheck,
  ChevronRight,
  RotateCcw,
} from "lucide-react";
import { physicalKeys, type Row } from "../../shared/model";
import {
  branchLabel,
  hierarchyErrors,
  locationProfile,
  zoningDefinitions,
} from "../../shared/attributeHierarchy";
import {
  numericDraft,
  physicalAttribute,
  oversizeStorage,
} from "../../shared/editor";
import {
  gridOverlay,
  gridPlan,
  editableDepth,
  levelChoices,
  parentValues,
  planEdit,
  resetChildAttributes,
  selectLocations,
  scopes,
  targetPath,
  palette,
  type GridPlan,
  type Scope,
  type CoverageRow,
} from "../../shared/gridPlanning";
import { count, Field } from "./components";

const title = (s: string) => s[0].toUpperCase() + s.slice(1);
const show = (v: unknown) =>
  v === true
    ? "Yes"
    : v === false
      ? "No"
      : v === undefined
        ? "Unset"
        : String(v);
const summary = (values: unknown[]) =>
  new Set(values).size > 1 ? "Mixed" : show(values[0]);
const empty = new Set<string>();
type Mode = "Design" | "Assign attributes" | "Validate";
type Inputs = {
  reviewBase?: GridPlan;
  project: Row;
  geometry: Row | null;
  attributes: Record<string, Row>;
  stock: Row[];
  stockValid: boolean;
  missing: number;
  invalid: boolean;
  updating: boolean;
  onPrepare: () => void;
  commit: (p: Row) => boolean;
  onStock: () => void;
  onSelect: (id: string) => void;
};

export function useGridPlanning({
  reviewBase,
  project,
  geometry,
  attributes,
  stock,
  stockValid,
  missing,
  invalid,
  updating,
  commit,
  onStock,
  onPrepare,
  onSelect,
}: Inputs) {
  const [mode, setMode] = useState<Mode>(
      reviewBase ? "Assign attributes" : "Design",
    ),
    [scope, setScope] = useState<Scope>(reviewBase ? "aisle" : "zone");
  const [level, setLevel] = useState(1),
    [slot, setSlot] = useState(1);
  const [selected, setSelected] = useState<string[]>([]),
    [search, setSearch] = useState(""),
    [color, setColor] = useState(reviewBase ? "branches" : "zones");
  const [highlight, setHighlight] = useState(""),
    [notice, setNotice] = useState("");
  const capacityRef = useRef<HTMLDetailsElement>(null);
  const plan = useMemo(
    () => gridPlan(project, geometry, attributes, stockValid ? stock : []),
    [project, geometry, attributes, stock, stockValid],
  );
  const active = mode === "Assign attributes",
    design = mode === "Design";
  useEffect(() => {
    setLevel(1);
    setSlot(1);
    setHighlight("");
  }, [project.grid]);
  const currentColor =
    (!plan.levels.length && color !== "issues") ||
    (color.startsWith("level-") && !plan.levels[Number(color.slice(6))])
      ? "zones"
      : color;
  const overlay = useMemo(
    () =>
      currentColor === "zones" ? undefined : gridOverlay(plan, currentColor),
    [plan, currentColor],
  );
  const groups = useMemo(() => {
    const byPath = new Map<string, Row[]>(),
      byId = new Map<string, string>();
    for (const rack of plan.racks) {
      if (plan.unzoned.has(rack.id)) continue;
      const path = targetPath(rack, scope, level, slot);
      if ((scope === "level" || scope === "slot") && !plan.paths.has(path))
        continue;
      if (!byPath.has(path)) byPath.set(path, []);
      byPath.get(path)!.push(rack);
      byId.set(rack.id, path);
    }
    return { byPath, byId, all: [...byPath.keys()].sort() };
  }, [plan, scope, level, slot]);
  const paths = useMemo(
    () => selected.filter((p) => groups.byPath.has(p)),
    [selected, groups],
  );
  const chosen = paths.flatMap((p) => groups.byPath.get(p)!);
  const ids = chosen.map((r) => r.id);
  const slots =
    scope === "level" || scope === "slot"
      ? paths.reduce((n, p) => n + plan.paths.get(p)!, 0)
      : ids.reduce((n, id) => n + (plan.cells.get(id) ?? 0), 0);
  const filtered = groups.all.filter((p) =>
    p.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const chosenZones = new Set(chosen.map((r) => r.zone));
  function pick(list: string[], toggle = false) {
    setSelected(selectLocations(paths, list, toggle));
    setNotice("");
  }
  function reset() {
    setSelected([]);
    setSearch("");
    setNotice("");
    onSelect("");
  }
  const changeMode = (next: Mode) => {
    if (next === mode) return;
    setMode(next);
    reset();
    setHighlight("");
    setColor(
      next === "Validate"
        ? "issues"
        : next === "Design" || !plan.levels.length
          ? "zones"
          : "branches",
    );
  };
  const branch = plan.coverage.find((b) => "branch-" + b.id === highlight);
  const issues = readiness(
    plan,
    project,
    geometry,
    stockValid,
    missing,
    invalid,
  );
  const issue = issues.find((i) => i.id === highlight);
  const matching = branch?.ids ?? issue?.ids ?? empty;
  const mixedAisles = new Set(
    chosen
      .map((r) => targetPath(r, "aisle"))
      .filter((path) => plan.mixedAisles.has(path)),
  );
  const findSpace = () => {
    if (!branch) return;
    const candidates = plan.racks.filter(
      (r) =>
        plan.incomplete.has(r.id) &&
        !plan.missingZones.has(r.id) &&
        [...plan.valuesByRack.get(r.id)!.values()].every((attrs) =>
          Object.entries(branch.values).every(
            ([key, v]) => attrs[key] === undefined || attrs[key] === v,
          ),
        ),
    );
    setMode("Assign attributes");
    setScopeTo(candidates.length ? "rack" : "zone");
    if (candidates.length) {
      setSelected(candidates.map((r) => targetPath(r, "rack")));
      setNotice(
        "Compatible unfinished racks selected. Choose the highlighted branch or refine the selection.",
      );
    } else {
      setNotice(
        "Select a zone on the map to set its parent rules first. Existing assignments will be checked.",
      );
    }
  };
  const marker = branch?.label ?? issue?.text;
  const critical = issues.filter((i) => i.block).length;
  const locked = invalid || updating;
  const onPick = (nodes: Row[], toggle: boolean) => {
    if (locked) return;
    pick(
      nodes.flatMap((n) =>
        groups.byId.has(n.id) ? [groups.byId.get(n.id)!] : [],
      ),
      toggle,
    );
    if (nodes.some((n) => plan.unzoned.has(n.id))) {
      setNotice(
        "Skipped racks without a zone. Assign them in Design → Zone first.",
      );
    }
  };
  const focusBranch = (b: CoverageRow) => {
    setColor(
      !plan.levels.length
        ? "zones"
        : b.depth >= plan.levels.length - 1
          ? "branches"
          : "level-" + b.depth,
    );
    setHighlight(highlight === "branch-" + b.id ? "" : "branch-" + b.id);
  };
  function setScopeTo(next: Scope) {
    reset();
    setScope(next);
    setLevel(1);
    setSlot(1);
  }
  const levelPicker = (
    name: "level" | "slot",
    v: number,
    set: (n: number) => void,
    max: number,
  ) => (
    <Field label={name === "level" ? "Rack level" : "Slot number"}>
      <select
        value={v}
        onChange={(e) => {
          reset();
          set(Number(e.target.value));
        }}
      >
        {Array.from({ length: max }, (_, i) => (
          <option key={i}>{i + 1}</option>
        ))}
      </select>
    </Field>
  );
  const activeIds = new Set(paths);
  const status = updating
    ? "Updating map…"
    : critical
      ? `${critical} blocking ${critical === 1 ? "issue" : "issues"}`
      : issues.length
        ? `${issues.length} warning${issues.length === 1 ? "" : "s"}`
        : "Checks passed";
  const modes = [
    ["Design", PencilRuler],
    ["Assign attributes", Layers3],
    ["Validate", ClipboardCheck],
  ] as const;
  return {
    plan,
    showCapacity() {
      if (!capacityRef.current) return;
      capacityRef.current.open = true;
      capacityRef.current.scrollIntoView({ block: "start" });
    },
    confirmAllocation: (draft: Row) => {
      if (locked || !commit(draft)) return false;
      reset();
      setColor("branches");
      setHighlight("");
      setNotice(
        "Allocation confirmed. You can edit child rules or undo the entire allocation.",
      );
      return true;
    },
    design,
    active,
    validating: mode === "Validate",
    reset,
    nav: (
      <div
        className="grid-modes"
        role="group"
        aria-label="Warehouse preparation"
      >
        {modes.map(([label, Icon]) => (
          <button
            key={label}
            type="button"
            aria-pressed={label === mode}
            onClick={() => changeMode(label)}
          >
            <Icon size={16} />
            {label}
          </button>
        ))}
        <span
          role="status"
          className={critical ? "bad" : issues.length ? "warn" : "good"}
        >
          {status}
        </span>
      </div>
    ),
    map: {
      mode: currentColor,
      setMode: setColor,
      levels: plan.levels.length,
      overlay,
      matching,
    },
    onPick: active ? onPick : undefined,
    highlighted: active ? ids : [],
    toolbar: active ? (
      <div
        className="tool-group pick-tools"
        role="group"
        aria-label="Select by"
      >
        <strong>Select by</strong>
        {scopes
          .filter((s) => !reviewBase || s !== "zone")
          .map((s) => (
            <button
              type="button"
              key={s}
              className={"tool " + (s === scope ? "active" : "")}
              aria-pressed={s === scope}
              onClick={() => setScopeTo(s)}
            >
              {s === "level" ? "Rack level" : title(s)}
            </button>
          ))}
      </div>
    ) : (
      <strong className="check-heading">Click a rack to inspect it</strong>
    ),
    hint: active ? (
      <div className="tool-options selection-hint">
        Click or drag to select. Ctrl / ⌘ adds or removes locations. Right-drag
        to pan.
      </div>
    ) : null,
    focus: marker ? (
      <div className="grid-focus">
        <span>
          <b>{marker}</b> · {count(matching.size)} matching racks
        </span>
        {!reviewBase &&
          branch &&
          !branch.incomplete &&
          branch.depth === plan.levels.length - 1 &&
          branch.required > branch.capacity && (
            <button className="text-button" onClick={findSpace}>
              Find space
            </button>
          )}
        {!active && !branch && !!matching.size && (
          <button
            className="text-button"
            onClick={() => {
              const s = highlight === "parents" ? "zone" : "rack";
              setScopeTo(s);
              setMode("Assign attributes");
              setSelected([
                ...new Set(
                  plan.racks
                    .filter((r) => matching.has(r.id))
                    .map((r) => targetPath(r, s)),
                ),
              ]);
            }}
          >
            Edit highlighted
          </button>
        )}
        <button
          className="icon-button"
          aria-label="Clear highlights"
          onClick={() => setHighlight("")}
        >
          <X size={16} />
        </button>
      </div>
    ) : null,
    panel: active ? (
      <div className="selection-panel">
        {(scope === "level" || scope === "slot") && (
          <div className="form-grid">
            {levelPicker(
              "level",
              level,
              setLevel,
              geometry?.summary.levels ?? 1,
            )}
            {scope === "slot" &&
              levelPicker("slot", slot, setSlot, geometry?.summary.slots ?? 1)}
          </div>
        )}
        <div className="pick-heading">
          <h3>
            {count(paths.length)} {scope}
            {paths.length === 1 ? "" : "s"} selected
          </h3>
          <button
            className="text-button"
            disabled={!paths.length}
            onClick={reset}
          >
            Clear
          </button>
        </div>
        <div className="pick-summary">
          {count(ids.length)} {ids.length === 1 ? "rack" : "racks"} ·{" "}
          {count(slots)} {slots === 1 ? "slot" : "slots"}
        </div>
        {paths.length > 0 && (
          <p className="pick-address">
            {paths.slice(0, 3).join(", ")}
            {paths.length > 3 ? " +" + (paths.length - 3) : ""}
          </p>
        )}
        {scope === "aisle" && mixedAisles.size > 0 && (
          <p className="warn">
            {mixedAisles.size} mixed{" "}
            {mixedAisles.size === 1 ? "aisle" : "aisles"} · Select by rack to
            inspect different child rules.
          </p>
        )}
        <details className="location-list">
          <summary>
            <Search size={14} /> Find {scope}s · {count(groups.all.length)}
          </summary>
          <input
            type="search"
            placeholder="Search address"
            aria-label="Search locations"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="pick-heading">
            <button
              className="text-button"
              disabled={!filtered.length}
              onClick={() => pick(filtered)}
            >
              Select all {count(filtered.length)}
            </button>
            {scope !== "zone" && chosenZones.size === 1 && (
              <button
                className="text-button"
                onClick={() =>
                  pick(
                    groups.all.filter((p) => chosenZones.has(p.split("/")[0])),
                  )
                }
              >
                All in {[...chosenZones][0]}
              </button>
            )}
          </div>
          <div className="location-options">
            {filtered.map((path) => (
              <label key={path}>
                <input
                  type="checkbox"
                  checked={activeIds.has(path)}
                  onChange={() => pick([path], true)}
                />
                <span>{path}</span>
              </label>
            ))}
            {!filtered.length && <p>No matching locations.</p>}
          </div>
        </details>
        {branch && (
          <p className="grid-note">
            Highlighted · {branch.label}
            {branch.short > 0 && (
              <>
                <br />
                {count(branch.short)} slots short
              </>
            )}
          </p>
        )}
        {notice && (
          <p className="grid-notice" role="status">
            {notice}
          </p>
        )}
        {!plan.levels.length && (
          <div className="grid-note">
            <p>
              {project.attribute_hierarchy
                ? "Custom zoning is disabled."
                : "Review the hierarchy for guided assignments. Existing rules remain available."}
            </p>
            <button className="text-button" onClick={onStock}>
              Review hierarchy
            </button>
          </div>
        )}
        {!paths.length ? (
          <div className="selection-empty">
            <Layers3 size={22} />
            <h3>
              Choose {scope === "aisle" ? "an" : "a"} {scope}
            </h3>
            <p>
              Pick racks on the map or use the address list.{" "}
              {scope === "zone"
                ? "Set the shared parent values first."
                : "Only rules allowed by the parent can be assigned."}
            </p>
          </div>
        ) : (
          <fieldset disabled={locked} className="rule-fields">
            <RuleEditor
              key={JSON.stringify(paths)}
              reviewing={!!reviewBase}
              {...{ plan, project, paths, scope, slots, branch }}
              onCommit={(p, n) => {
                if (!commit(p)) return false;
                setNotice(
                  reviewBase
                    ? "Draft updated. Check capacity before confirming."
                    : `Updated ${count(n)} ${scope}${n === 1 ? "" : "s"}. Undo is available.`,
                );
                return true;
              }}
            />
          </fieldset>
        )}
      </div>
    ) : (
      <div className="readiness">
        <h3>Preparation checks</h3>
        {plan.levels.length > 1 && (
          <p className="muted">
            {count(plan.assigned.size)} assigned racks ·{" "}
            {count(plan.unassigned.size)} unassigned racks
          </p>
        )}
        {[
          "Grid and workstations",
          "Stock and SKU data",
          "Inherited rules",
          "Branch capacity",
        ].map((label, i) => {
          const problems = issues.filter((issue) => issue.section === i);
          return (
            <section key={i}>
              <strong>
                {problems.length ? (
                  <AlertTriangle
                    size={16}
                    className={problems.some((t) => t.block) ? "bad" : "warn"}
                  />
                ) : (
                  <CheckCircle2 size={16} className="good" />
                )}
                {label}
              </strong>
              {problems.map((t) => (
                <button
                  className={"check-item " + (t.block ? "bad" : "warn")}
                  key={t.id}
                  onClick={() => {
                    if (t.action === "prepare") {
                      onPrepare();
                      return;
                    }
                    if (t.action === "stock") {
                      onStock();
                      return;
                    }
                    if (t.action === "design") {
                      changeMode("Design");
                      return;
                    }
                    setHighlight(t.id);
                    setColor(
                      t.id.startsWith("branch-") ? "branches" : "issues",
                    );
                  }}
                >
                  <span>{t.text}</span>
                  <small>
                    {t.block ? "Blocking" : "Warning"} ·{" "}
                    {t.action === "prepare"
                      ? "Open data preparation"
                      : t.action === "stock"
                        ? "Review inputs"
                        : t.action === "design"
                          ? "Open design"
                          : t.ids.size
                            ? "Highlight racks"
                            : "View on map"}
                  </small>
                </button>
              ))}
            </section>
          );
        })}
        <p className="muted">
          Blocking issues prevent generation. You can proceed with warnings if
          you accept partial placement.
        </p>
      </div>
    ),
    coverage:
      plan.rackLevels.length > 0 ? (
        <CapacityTable
          key={JSON.stringify(plan.levels)}
          ref={capacityRef}
          before={reviewBase}
          {...{ plan, stockValid, highlight, focusBranch }}
        />
      ) : null,
  };
}

function RuleEditor({
  reviewing,
  plan,
  project,
  paths,
  scope,
  slots,
  branch,
  onCommit,
}: {
  reviewing: boolean;
  plan: GridPlan;
  project: Row;
  paths: string[];
  scope: Scope;
  slots: number;
  branch?: CoverageRow;
  onCommit: (p: Row, n: number) => boolean;
}) {
  const [patch, setPatch] = useState<Row>({});
  const [key, setKey] = useState("oversize_capable"),
    [raw, setRaw] = useState("");
  const [includeBelow, setIncludeBelow] = useState(false);
  const reset = useMemo(
    () =>
      reviewing ? resetChildAttributes(project, paths, includeBelow) : null,
    [reviewing, project, paths, includeBelow],
  );
  useEffect(() => {
    setPatch({});
    setRaw("");
    setIncludeBelow(false);
  }, [project]);
  const { levels, labels } = plan;
  const depths = paths.map((path) => editableDepth(project, path));
  const missingZone = depths.includes(-2);
  const parents = paths.map((p) => parentValues(project, p)),
    effective = paths.map((p) => locationProfile(project, p));
  // An unapplied choice at this location already constrains the next level.
  const draftProfiles = reviewing
    ? effective
    : effective.map((v) => ({ ...v, ...patch }));
  const proposedProfiles = plan.positiveChildFlags
    ? draftProfiles.map((profile) => {
        const resolved = { ...profile };
        for (const k of levels.slice(1).flat()) resolved[k] ??= false;
        return resolved;
      })
    : draftProfiles;
  const inherited = [...levels.flat(), "oversize_capable"].filter((k) =>
    parents.some((p) => Object.hasOwn(p, k)),
  );
  const extras = [
    oversizeStorage,
    ...physicalKeys.map(physicalAttribute),
    ...(!project.attribute_hierarchy
      ? zoningDefinitions(project).filter((d) => d.enabled !== false)
      : []),
  ];
  const boolean = !physicalKeys.includes(key);
  const locked = inherited.includes(key);
  const parsed = boolean
    ? raw === ""
      ? null
      : raw === "true"
    : numericDraft(raw, Number.MIN_VALUE);
  const localKeys = levels
    .flat()
    .filter((k) =>
      paths.some((path) =>
        Object.hasOwn(project.location_attributes?.[path] ?? {}, k),
      ),
    );
  const preview = Object.keys(patch).length
    ? planEdit(project, paths, patch, reviewing ? "review" : "assign")
    : null;
  const affected = preview
    ? plan.racks.filter((r) => preview.changed.has(targetPath(r, scope))).length
    : 0;
  const clear = (keys: string[]) =>
    setPatch(Object.fromEntries(keys.map((k) => [k, undefined])));
  const apply = () => {
    if (
      preview &&
      !preview.errors.length &&
      onCommit(preview.project, preview.changed.size)
    )
      setPatch({});
  };
  const renderLevel = (depth: number) => {
    const group = levels[depth];
    const editable = group.filter((k) => !inherited.includes(k));
    if (!editable.length) return null;
    const { pending, choices: options } = levelChoices(
      plan,
      depth,
      editable,
      proposedProfiles,
    );
    const child = depth > 0;
    const binary = child && editable.length === 1;
    // Manual assignment also accepts combinations absent from today's SKUs.
    // Never hide a choice just because an earlier local value is still unset.
    if (binary && !reviewing) {
      for (const value of [false, true]) {
        const values = { [editable[0]]: value };
        const id = JSON.stringify(values);
        if (!options.has(id)) options.set(id, { values, skus: 0, matches: 0 });
      }
    }
    const selected = editable.every(
      (k) =>
        typeof proposedProfiles[0][k] === "boolean" &&
        proposedProfiles.every((v) => v[k] === proposedProfiles[0][k]),
    )
      ? JSON.stringify(
          Object.fromEntries(editable.map((k) => [k, proposedProfiles[0][k]])),
        )
      : undefined;
    const proposed =
      branch &&
      parents.every((p) =>
        Object.keys(branch.values).every(
          (k) => !Object.hasOwn(p, k) || p[k] === branch.values[k],
        ),
      ) &&
      JSON.stringify(
        Object.fromEntries(editable.map((k) => [k, branch.values[k]])),
      );
    const current = editable.map((k) => [
      labels.get(k) ?? k,
      summary(draftProfiles.map((v) => v[k] ?? "No (default)")),
    ]);
    return (
      <div key={depth} className={child ? "review-level" : undefined}>
        <h3>
          Level {depth + 1} ·{" "}
          {child
            ? editable.map((k) => labels.get(k) ?? k).join(" / ")
            : "Zone rules"}
        </h3>
        <p className="pick-address">
          {binary
            ? current[0][1]
            : current.map(([name, v]) => name + " · " + v).join("  /  ")}
        </p>
        {options.size > 0 && (
          <div
            className={"branch-buttons" + (binary ? " binary-choices" : "")}
            role="group"
            aria-label={
              child ? "Level " + (depth + 1) + " choices" : "Available branches"
            }
          >
            {[...options]
              .sort(([, a], [, b]) =>
                binary
                  ? Number(a.values[editable[0]]) -
                    Number(b.values[editable[0]])
                  : 0,
              )
              .map(([id, b]) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={selected === id}
                  onClick={() => {
                    if (!reviewing) {
                      const next = { ...patch };
                      if (
                        id === selected &&
                        editable.some((k) => Object.hasOwn(patch, k))
                      ) {
                        for (const k of editable) delete next[k];
                      } else Object.assign(next, b.values);
                      return setPatch(next);
                    }
                    setPatch({});
                    const edit = planEdit(project, paths, b.values, "review");
                    if (edit.errors.length) setPatch(b.values);
                    else if (edit.changed.size)
                      onCommit(edit.project, edit.changed.size);
                  }}
                >
                  <span>
                    {binary
                      ? plan.positiveChildFlags && !b.values[editable[0]]
                        ? "No (unset)"
                        : show(b.values[editable[0]])
                      : branchLabel(editable, b.values, labels)}
                    {id === proposed && <small> · Highlighted</small>}
                  </span>
                  {!pending && (
                    <small>
                      {b.matches ? count(b.skus) + " SKUs" : "Custom"}
                    </small>
                  )}
                </button>
              ))}
          </div>
        )}
        {reviewing && pending && <p>Set the earlier levels first.</p>}
        {reviewing && !pending && !options.size && (
          <p>No shared SKU choices. Select locations with compatible rules.</p>
        )}
        {reviewing &&
          options.size > 0 &&
          selected !== undefined &&
          !options.has(selected) && (
            <p className="warn">
              No matching SKUs for the current value. Choose a value above.
            </p>
          )}
        {reviewing &&
          options.size === 1 &&
          (!selected || options.has(selected)) && (
            <p>
              Only this choice matches the SKU data for the selected locations.
            </p>
          )}
        {!reviewing && !binary && (
          <details open={!options.size || undefined}>
            <summary>Individual attributes</summary>
            {editable.map((k) => (
              <Field key={k} label={labels.get(k) ?? k}>
                <select
                  value={patch[k] === undefined ? "" : String(patch[k])}
                  onChange={(e) => {
                    const next = { ...patch };
                    if (!e.target.value) delete next[k];
                    else next[k] = e.target.value === "true";
                    setPatch(next);
                  }}
                >
                  <option value="">Keep current value</option>
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </select>
              </Field>
            ))}
          </details>
        )}
      </div>
    );
  };
  return (
    <>
      {inherited.length > 0 && (
        <div className="rule-inherited">
          <strong>
            <LockKeyhole size={14} />
            Inherited rules
          </strong>
          {inherited.map((k) => (
            <p key={k}>
              {labels.get(k) ?? k}
              <b>{summary(parents.map((p) => p[k]))}</b>
            </p>
          ))}
        </div>
      )}
      {missingZone && (
        <p className="grid-note">
          Select the parent zone and complete level 1 first.
        </p>
      )}
      {inherited.some((k) => parents.some((p) => !Object.hasOwn(p, k))) && (
        <p className="grid-note">
          Some rules are inherited by only part of this selection. Select
          locations without those inherited rules to edit their local values.
        </p>
      )}
      {depths.every((d) => d === -1) && levels.length > 0 && (
        <p className="grid-note">
          All levels are inherited. Edit the parent to change them.
        </p>
      )}
      {!missingZone &&
        levels.map(
          (_, i) => (scope === "zone" ? i === 0 : i > 0) && renderLevel(i),
        )}
      {reset && (
        <div className="child-reset">
          {reset.below > 0 && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={includeBelow}
                onChange={(e) => setIncludeBelow(e.target.checked)}
              />
              Include {count(reset.below)} lower{" "}
              {reset.below === 1 ? "location" : "locations"}
            </label>
          )}
          <button
            className="button button-small full-width"
            type="button"
            disabled={!reset.changed.size || !!reset.errors.length}
            onClick={() => onCommit(reset.project, reset.changed.size)}
          >
            <RotateCcw size={14} /> Reset child attributes
          </button>
          {reset.errors.length > 0 ? (
            <p className="warn">
              Lower locations depend on these rules. Include them in the reset
              or edit them first.
            </p>
          ) : reset.changed.size > 0 ? (
            <p>
              Clears local values at {count(reset.changed.size)}{" "}
              {reset.changed.size === 1 ? "location" : "locations"}. Inherited
              rules stay locked.
            </p>
          ) : reset.below > 0 ? (
            <p>
              Child attributes are set below this selection. Include lower
              locations to reset them.
            </p>
          ) : null}
        </div>
      )}
      {!reviewing && (
        <details
          className="additional-rules"
          open={!levels.length || undefined}
        >
          <summary>Local limits and overrides</summary>
          <Field label="Attribute">
            <select
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setRaw("");
                setPatch({});
              }}
            >
              {extras.map((d) => (
                <option key={d.key} value={d.key}>
                  {d.label || d.key}
                </option>
              ))}
            </select>
          </Field>
          <p>
            Current ·{" "}
            {summary(
              effective.map(
                (v) => v[key] ?? (boolean ? "No (default)" : undefined),
              ),
            )}
          </p>
          {!locked && (
            <Field label="Local value">
              {boolean ? (
                <select value={raw} onChange={(e) => setRaw(e.target.value)}>
                  <option value="">Choose value</option>
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </select>
              ) : (
                <input
                  type="number"
                  min="0.001"
                  step="any"
                  value={raw}
                  onChange={(e) => setRaw(e.target.value)}
                />
              )}
            </Field>
          )}
          <div className="inline-actions">
            {!locked && (
              <button
                className="button button-small"
                disabled={parsed === null}
                onClick={() => setPatch({ [key]: parsed })}
              >
                Preview value
              </button>
            )}
            <button
              className="text-button"
              disabled={
                !paths.some((p) =>
                  Object.hasOwn(project.location_attributes?.[p] ?? {}, key),
                )
              }
              onClick={() => clear([key])}
            >
              Clear local value
            </button>
          </div>
          {localKeys.length > 0 && (
            <button className="text-button" onClick={() => clear(localKeys)}>
              Clear local hierarchy rules
            </button>
          )}
        </details>
      )}
      {preview && (
        <div className="edit-preview">
          <strong>
            {count(preview.changed.size)} of {count(paths.length)} {scope}
            {paths.length === 1 ? "" : "s"} will change
          </strong>
          <p>
            {Object.keys(patch)
              .map(
                (k) =>
                  (labels.get(k) ?? k) +
                  " → " +
                  (patch[k] === undefined ? "Clear" : show(patch[k])),
              )
              .join(" · ")}
          </p>
          <p>
            {scope === "zone" || scope === "aisle"
              ? `${count(affected)} racks inherit the changes. `
              : ""}
            Selection covers {count(slots)} slots.
          </p>
          {preview.errors.length > 0 && (
            <div className="bad" role="alert">
              {preview.errors[0]}
              {preview.errors.length > 1 &&
                ` (+${preview.errors.length - 1} more)`}{" "}
              No changes applied.
            </div>
          )}
          <button
            className="button primary full-width"
            disabled={!preview.changed.size || !!preview.errors.length}
            onClick={apply}
          >
            Apply to {paths.length} {scope}
            {paths.length === 1 ? "" : "s"}
          </button>
          <button className="text-button" onClick={() => setPatch({})}>
            Cancel
          </button>
        </div>
      )}
    </>
  );
}

function CapacityTable({
  ref,
  before,
  plan,
  stockValid,
  highlight,
  focusBranch,
}: {
  ref: React.Ref<HTMLDetailsElement>;
  before?: GridPlan;
  plan: GridPlan;
  stockValid: boolean;
  highlight: string;
  focusBranch: (b: CoverageRow) => void;
}) {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const last = plan.rackLevels.length - 1;
  const previous = new Map(before?.coverage.map((b) => [b.id, b.capacity]));
  const colors = new Map(
    plan.branches.map((b, i) => [b.id, palette[i % palette.length]]),
  );
  const visible: CoverageRow[] = [];
  let hiddenBelow = Infinity;
  // Prefix order places every subtree immediately after its parent.
  for (const b of plan.coverage) {
    if (b.depth > hiddenBelow) continue;
    visible.push(b);
    hiddenBelow = collapsed.has(b.id) ? b.depth : Infinity;
  }
  const deepest = visible.reduce((max, b) => Math.max(max, b.depth), -1);
  const allVisible =
    visible.length === plan.coverage.filter((b) => b.depth <= deepest).length;
  function toggle(id: string) {
    const next = new Set(collapsed);
    if (!next.delete(id)) next.add(id);
    setCollapsed(next);
  }
  return (
    <details className="capacity-table" ref={ref} open>
      <summary>
        Attribute capacity{" "}
        <span>
          {!stockValid ? (
            "Update stock to compare"
          ) : plan.minimumRacks == null ? (
            "Incomplete demand"
          ) : (
            <>
              {count(plan.minimumRacks)} minimum racks ·{" "}
              {count(plan.racks.length)} on grid
              {plan.shortages.length > 0 && (
                <b className="warn">
                  {" "}
                  · {count(plan.shortages.length)}{" "}
                  {plan.shortages.length === 1
                    ? "branch short"
                    : "branches short"}
                </b>
              )}
            </>
          )}
        </span>
      </summary>
      <div
        className="rack-levels"
        role="group"
        aria-label="Show branches through attribute level"
      >
        {plan.rackLevels.map((level, i) => (
          <button
            type="button"
            key={i}
            aria-label={`Show through Level ${i + 1} · ${level.name}`}
            aria-pressed={allVisible && deepest === i}
            onClick={() =>
              setCollapsed(
                new Set(
                  plan.coverage
                    .filter((b) => b.depth >= i && b.depth < last)
                    .map((b) => b.id),
                ),
              )
            }
          >
            <span>
              {i === last && <LockKeyhole size={12} aria-hidden="true" />} L
              {i + 1} · {level.name}
            </span>
            <strong>
              {stockValid && level.racks != null ? count(level.racks) : "—"}{" "}
              {level.racks === 1 ? "rack" : "racks"}
            </strong>
          </button>
        ))}
      </div>
      <p>
        Select a level to see its branches. Each level covers the same stock,
        rounded up to racks of {count(plan.perRack)} slots per branch.
        <br />
        <strong>Physical storage</strong> is always last. The system checks each
        SKU against the warehouse and machine limits.
        {plan.excluded > 0 && (
          <span className="warn">
            {" "}
            Excluded {count(plan.excluded)} SKUs
            {stockValid && <> ({count(plan.excludedSlots)} slots)</>} with
            missing or invalid measurements.
          </span>
        )}
      </p>
      <div className="capacity-scroll">
        <table aria-label="Attribute capacity">
          <thead>
            <tr>
              <th>Branch</th>
              <th>Min. racks</th>
              <th>SKUs</th>
              <th>Slots needed</th>
              {before && <th>Current</th>}
              <th>{before ? "Proposed" : "Assigned"}</th>
              <th>Slots short</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((b) => {
              const short = b.short,
                ready = stockValid && !b.missing,
                parent = b.depth < last,
                active = highlight === "branch-" + b.id;
              return (
                <tr
                  key={b.id}
                  className={
                    active ? "focused" : b.depth === 0 ? "capacity-root" : ""
                  }
                >
                  <th scope="row">
                    <div
                      className="capacity-branch"
                      style={{ paddingLeft: b.depth * 14 }}
                    >
                      {parent ? (
                        <button
                          type="button"
                          className="capacity-toggle"
                          aria-label={
                            (collapsed.has(b.id) ? "Expand " : "Collapse ") +
                            b.label
                          }
                          aria-expanded={!collapsed.has(b.id)}
                          onClick={() => toggle(b.id)}
                        >
                          <ChevronRight size={15} />
                        </button>
                      ) : (
                        <i
                          style={{
                            background:
                              colors.get(b.id.split(":")[0]) ?? "#a1adbd",
                          }}
                        />
                      )}
                      <button
                        type="button"
                        disabled={b.incomplete}
                        aria-pressed={active}
                        aria-label={b.label}
                        title={b.label}
                        onClick={() => focusBranch(b)}
                      >
                        {b.name}
                      </button>
                    </div>
                  </th>
                  <td className="rack-count">
                    {ready && b.minRacks != null ? count(b.minRacks) : "—"}
                  </td>
                  <td>{count(b.skus)}</td>
                  <td>{ready ? count(b.required) : "—"}</td>
                  {before && <td>{count(previous.get(b.id))}</td>}
                  <td>
                    {count(b.capacity)}
                    {ready && b.required > 0 && (
                      <progress
                        aria-label={b.label + " slot coverage"}
                        max={b.required}
                        value={Math.max(0, b.required - short)}
                      />
                    )}
                  </td>
                  <td className={short ? "warn" : ""}>
                    {ready ? count(short) : "—"}
                    {ready && short > 0 && (
                      <small>
                        {b.capacity >= b.required ? (
                          "Check fit"
                        ) : short <= plan.perRack ? (
                          "≥ 1 rack"
                        ) : (
                          <>≥ {count(Math.ceil(short / plan.perRack))} racks</>
                        )}
                      </small>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p>
        {stockValid &&
          plan.shortages.some(
            (b) => b.physical === "Oversize / Overweight",
          ) && (
            <span className="warn">
              Check Oversize-capable storage and weight limits under Assign
              attributes → Local limits and overrides. Overweight loads start on
              shelf 2, or shelf 1 in a single-level rack.{" "}
            </span>
          )}
        {stockValid && plan.incompleteSkus > 0 && (
          <span className="warn">
            {count(plan.incompleteSkus)} SKUs have missing attributes.{" "}
          </span>
        )}
        {stockValid && plan.coverage.some((b) => b.missing) && (
          <span className="warn">Some SKUs have no stock requirements. </span>
        )}
        Click a branch to highlight matching racks. Parent rows count assigned
        slots. Physical rows estimate usable slots, reserving suitable
        oversize-capable positions first. Standard stock can use spare
        positions. Generation checks final placement and total rack weight.
      </p>
    </details>
  );
}

function readiness(
  plan: GridPlan,
  project: Row,
  geometry: Row | null,
  stockValid: boolean,
  missing: number,
  invalid: boolean,
) {
  const issues: {
    id: string;
    text: string;
    section: number;
    block: boolean;
    ids: Set<string>;
    action: string;
  }[] = [];
  function add(
    section: number,
    id: string,
    text: string,
    ids = empty,
    action = "map",
    block = false,
  ) {
    issues.push({ section, id, text, ids, action, block });
  }
  if (invalid) add(0, "invalid", "Fix invalid geometry", empty, "design", true);
  if (!plan.racks.length) add(0, "racks", "Add racks", empty, "design", true);
  if (plan.unzoned.size)
    add(
      0,
      "unzoned",
      count(plan.unzoned.size) +
        (plan.unzoned.size === 1 ? " rack needs a zone" : " racks need a zone"),
      plan.unzoned,
      "design",
      true,
    );
  if (!geometry?.summary.workstation_count)
    add(0, "stations", "Add a workstation", empty, "design", true);
  if (plan.unreachable.size)
    add(
      0,
      "unreachable",
      count(plan.unreachable.size) + " unreachable racks",
      plan.unreachable,
    );
  if (!stockValid)
    add(1, "stock", "Update stock requirements", empty, "stock", true);
  if (missing)
    add(
      1,
      "missing",
      count(missing) + " incomplete physical profiles",
      empty,
      "prepare",
    );
  if (plan.incompleteSkus)
    add(
      1,
      "values",
      count(plan.incompleteSkus) + " SKUs missing rule values",
      empty,
      "prepare",
    );
  const conflict = hierarchyErrors(project)[0];
  if (conflict) add(2, "conflict", conflict, empty, "design", true);
  if (!project.attribute_hierarchy && zoningDefinitions(project).length)
    add(2, "legacy", "Hierarchy not yet applied", empty, "stock");
  if (plan.missingZones.size)
    add(
      2,
      "parents",
      count(plan.missingZones.size) +
        " racks use default No for unset zone flags",
      plan.missingZones,
    );
  const children = new Set(
    [...plan.incomplete].filter(
      (id) =>
        !plan.missingZones.has(id) &&
        !(
          stockValid &&
          plan.assigned.size &&
          !plan.shortages.length &&
          plan.unassigned.has(id)
        ),
    ),
  );
  if (children.size)
    add(
      2,
      "children",
      count(children.size) + " racks use default No for unset child flags",
      children,
    );
  if (stockValid)
    for (const b of plan.shortages)
      add(
        3,
        "branch-" + b.id,
        b.label + " · " + count(b.short) + " slots short",
        b.ids,
      );
  return issues;
}
