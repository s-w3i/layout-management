import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  Layers,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  branchLabel,
  hierarchyErrors,
  hierarchyPreview,
  initialLevels,
  suggestHierarchy,
  withHierarchy,
  zoningDefinitions,
  type Levels,
} from "../../shared/attributeHierarchy";
import type { Row } from "../../shared/model";
import { count } from "./components";

export type HierarchyData = {
  attributes: Record<string, Row>;
  stock: Row[];
  geometry: Row | null;
};

export function HierarchyEditor({
  project,
  attributes,
  stock,
  geometry,
  onChange,
  disabled,
}: HierarchyData & {
  project: Row;
  onChange: (project: Row) => void;
  disabled: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const definitions = useMemo(() => zoningDefinitions(project), [project]);
  const labels = new Map<string, string>(
    definitions.map((d) => [d.key, d.label || d.key]),
  );
  const [draft, setDraft] = useState<Levels | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const applied: Levels | undefined = project.attribute_hierarchy;
  const suggestion = useMemo(
    () =>
      suggestHierarchy(
        definitions.filter((d) => d.enabled !== false).map((d) => d.key),
        attributes,
      ),
    [definitions, attributes],
  );
  const initial = initialLevels(project, suggestion.levels);
  const [positiveOnly, setPositiveOnly] = useState(false);
  const reset = () => {
    setDraft(initial);
    setPositiveOnly(!!project.positive_child_flags);
  };
  const levels = draft ?? [];
  const active = levels.filter((g) => g.length);
  const unused = definitions
    .map((d) => d.key as string)
    .filter((k) => !levels.flat().includes(k));
  const planned = withHierarchy(project, levels, positiveOnly);
  const issues = hierarchyErrors(planned);
  const branches = useMemo(
    () =>
      draft
        ? hierarchyPreview(draft, attributes, stock, project, geometry)
        : [],
    [draft, attributes, stock, project, geometry],
  );
  const uncovered = branches.filter(
    (b) => b.depth === active.length - 1 && !b.incomplete && !b.capacity,
  );
  const hasRacks = Boolean(geometry?.summary?.rack_count);
  const perRack =
    (project.storage_layout?.levels_per_rack ?? 3) *
    (project.storage_layout?.slots_per_level ?? 4);
  function move(key: string, to: number) {
    if (!labels.has(key)) return;
    setDraft(
      levels.map((group, i) =>
        i === to
          ? [...group.filter((k) => k !== key), key]
          : group.filter((k) => k !== key),
      ),
    );
  }
  function reorder(i: number, j: number) {
    const next = [...levels];
    [next[i], next[j]] = [next[j], next[i]];
    setDraft(next);
  }
  function dropArea(group: string[], index: number) {
    const title = index < 0 ? "Unassigned" : `Level ${index + 1}`;
    return (
      <section
        key={index}
        aria-label={title}
        className={"hierarchy-level" + (target === index ? " targeted" : "")}
        onDragOver={(event) => {
          event.preventDefault();
          setTarget(index);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setTarget(null);
          move(event.dataTransfer.getData("text/plain"), index);
        }}
      >
        <header>
          <strong>{title}</strong>
          {index >= 0 && (
            <>
              <button
                className="icon-button"
                type="button"
                aria-label={`Move ${title} up`}
                disabled={!index}
                onClick={() => reorder(index, index - 1)}
              >
                <ArrowUp size={16} />
              </button>
              <button
                className="icon-button"
                type="button"
                aria-label={`Move ${title} down`}
                disabled={index === levels.length - 1}
                onClick={() => reorder(index, index + 1)}
              >
                <ArrowDown size={16} />
              </button>
              <button
                className="icon-button"
                type="button"
                aria-label={`Remove ${title}`}
                title="Move these rules to Unassigned"
                onClick={() => setDraft(levels.filter((_, i) => i !== index))}
              >
                <Trash2 size={15} />
              </button>
            </>
          )}
        </header>
        {group.map((key) => (
          <div
            key={key}
            className="hierarchy-rule"
            draggable
            onDragStart={(event) => {
              event.dataTransfer.setData("text/plain", key);
              event.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={() => setTarget(null)}
          >
            <GripVertical size={16} aria-hidden="true" />
            <span>{labels.get(key)}</span>
            <select
              aria-label={`Move ${labels.get(key)}`}
              value={index}
              onChange={(event) => move(key, Number(event.target.value))}
            >
              {levels.map((_, i) => (
                <option key={i} value={i}>
                  Level {i + 1}
                </option>
              ))}
              <option value={-1}>Unassigned</option>
            </select>
          </div>
        ))}
        {!group.length && (
          <small>
            {index < 0 ? "All attributes assigned" : "Drop an attribute here"}
          </small>
        )}
      </section>
    );
  }
  if (!definitions.length) return null;
  return (
    <>
      <button
        className="button primary full-width"
        type="button"
        disabled={disabled}
        onClick={() => {
          reset();
          dialog.current?.showModal();
        }}
      >
        <Layers size={16} />
        {applied ? "Edit hierarchy" : "Review hierarchy"}
      </button>
      <p className="muted">
        {applied
          ? `${applied.length} levels applied. Edit the hierarchy to change active rules.`
          : "Review the suggested levels before applying strict inheritance."}
      </p>
      {createPortal(
        <dialog
          className="help-dialog hierarchy-dialog"
          ref={dialog}
          aria-labelledby="hierarchy-title"
          onClose={() => {
            setDraft(null);
            setTarget(null);
          }}
        >
          {draft && (
            <>
              <header className="hierarchy-header">
                <div>
                  <h2 id="hierarchy-title">Attribute hierarchy</h2>
                  <span>
                    {count(Object.keys(attributes).length)} SKUs ·{" "}
                    {definitions.length} attributes · {active.length} levels
                  </span>
                </div>
                <button
                  className="icon-button"
                  type="button"
                  aria-label="Close hierarchy"
                  onClick={() => dialog.current?.close()}
                >
                  <X size={20} />
                </button>
              </header>
              <div className="hierarchy-body">
                <div>
                  <h3>Arrange levels</h3>
                  <p>
                    Drag an attribute or choose its level. Children inherit
                    every parent value, including No.
                  </p>
                  <div className="hierarchy-actions">
                    <button
                      type="button"
                      className="button"
                      disabled={!suggestion.levels.length}
                      onClick={() => setDraft(suggestion.levels)}
                    >
                      Auto suggest
                    </button>
                    <button type="button" className="button" onClick={reset}>
                      Reset
                    </button>
                    <button
                      type="button"
                      className="button"
                      onClick={() => setDraft([...levels, []])}
                    >
                      <Plus size={15} />
                      Add level
                    </button>
                  </div>
                  {levels.map(dropArea)}
                  {dropArea(unused, -1)}
                  {active.length > 1 && (
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={positiveOnly}
                        onChange={(event) =>
                          setPositiveOnly(event.target.checked)
                        }
                      />
                      Save only Yes for child levels. Applying clears existing
                      child No values. Unset means No after inheritance.
                      Keep Level 1 explicit on each zone.
                    </label>
                  )}
                  <p>
                    Unassigned attributes are disabled when you apply. Saved
                    location values are kept.
                  </p>
                  <details>
                    <summary>How suggestions are calculated</summary>
                    <p>
                      We compare pairs of enabled attributes. Broader splits
                      come first. Ties and possible alternatives can share a
                      level. Review these patterns against warehouse rules.
                    </p>
                    <ul>
                      {suggestion.observations.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                    {suggestion.stats.map((s) => (
                      <p key={s.key}>
                        {labels.get(s.key)} · {s.yes} yes · {s.no} no ·{" "}
                        {s.missing} missing
                      </p>
                    ))}
                  </details>
                </div>
                <div>
                  <h3>Branch preview</h3>
                  <p>
                    Each row includes its descendants.{" "}
                    {hasRacks
                      ? "Capacity counts matching slots before physical checks."
                      : "Capacity appears after you add racks in Warehouse grid."}
                  </p>
                  {!branches.length ? (
                    <p>
                      Import SKU values and assign at least one attribute to see
                      branches.
                    </p>
                  ) : (
                    <div className="hierarchy-table">
                      <table>
                        <thead>
                          <tr>
                            <th>Branch</th>
                            <th>SKUs</th>
                            {stock.length > 0 && (
                              <>
                                <th>Units</th>
                                <th>Slots</th>
                                <th>Racks¹</th>
                              </>
                            )}
                            <th>Capacity</th>
                            {stock.length > 0 && <th>Short</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {branches.map((b, i) => {
                            const short = Math.max(0, b.slots - b.capacity);
                            return (
                              <tr
                                key={i}
                                className={b.depth === 0 ? "root-branch" : ""}
                              >
                                <th
                                  scope="row"
                                  style={{ paddingLeft: 10 + 14 * b.depth }}
                                >
                                  {branchLabel(
                                    active[b.depth],
                                    b.values,
                                    labels,
                                  )}
                                </th>
                                <td>{count(b.skus)}</td>
                                {!!stock.length && (
                                  <>
                                    <td>{count(b.quantity)}</td>
                                    <td>{count(b.slots)}</td>
                                    <td>
                                      {perRack
                                        ? count(Math.ceil(b.slots / perRack))
                                        : "—"}
                                    </td>
                                  </>
                                )}
                                <td>{hasRacks ? count(b.capacity) : "—"}</td>
                                {!!stock.length && (
                                  <td className={short ? "text-danger" : ""}>
                                    {hasRacks ? count(short) : "—"}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {stock.length > 0 ? (
                    <p>
                      ¹ Minimum racks by slot count. Check the stock report for
                      weight and footprint estimates. Short shows the slot
                      deficit.
                    </p>
                  ) : (
                    <p>
                      Calculate stock to see units, required slots, estimated
                      racks and shortages.
                    </p>
                  )}
                  {stock.length > 0 &&
                    branches.some((b) => b.missingStock > 0) && (
                      <p role="status">
                        Totals exclude SKUs without calculated slot
                        requirements.
                      </p>
                    )}
                  {branches.some((b) => b.incomplete > 0) && (
                    <p role="status">
                      SKUs with missing values cannot be placed until corrected.
                    </p>
                  )}
                  <h3>Before applying</h3>
                  <p>
                    Apply saves the hierarchy and clears the current layout
                    result. Locations inherit their parent’s values. An unset
                    location flag defaults to No. Use Assign attributes to
                    configure locations for SKUs that require Yes.
                  </p>
                  {hasRacks && uncovered.length > 0 && (
                    <p className="hierarchy-warning" role="status">
                      {count(uncovered.reduce((sum, b) => sum + b.skus, 0))}{" "}
                      SKUs have no matching locations across {uncovered.length}{" "}
                      branches. Assign these branches in Assign attributes before
                      generation.
                    </p>
                  )}
                  {!active.length && (
                    <p className="hierarchy-warning" role="status">
                      Applying this draft disables all custom zoning rules.
                    </p>
                  )}
                  {levels.some((g) => !g.length) && (
                    <p role="status">Empty levels will be removed.</p>
                  )}
                  {issues.length > 0 && (
                    <div role="alert" className="text-danger">
                      <strong>
                        Resolve {issues.length} issue(s) in Assign attributes or change the
                        level order.
                      </strong>
                      <ul>
                        {issues.slice(0, 6).map((message, i) => (
                          <li key={i}>{message}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
              <footer className="hierarchy-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => dialog.current?.close()}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={disabled || !!issues.length}
                  onClick={() => {
                    onChange(planned);
                    dialog.current?.close();
                  }}
                >
                  Apply hierarchy
                </button>
              </footer>
            </>
          )}
        </dialog>,
        document.body,
      )}
    </>
  );
}
