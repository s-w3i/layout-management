import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Columns3,
  MousePointer2,
  Rows3,
  Undo2,
  WandSparkles,
  X,
} from "lucide-react";
import type { Row } from "../../shared/model";
import type { GridOverlay } from "../../shared/gridPlanning";
import {
  adjustAisles,
  aisleDestinations,
  assignToAisle,
  aisleGroups,
  aisleRacks,
  applyAisles,
  detectAisles,
  lineDirection,
  type AisleMap,
  type AisleMode,
} from "../../shared/aisles";
import { MapCanvas } from "./MapCanvas";

type Draft = { map: AisleMap; review: Set<string>; custom?: Set<string> };
const palette = {
  Horizontal: ["#64bca8", "#95d9c3"],
  Vertical: ["#719ed7", "#a3c6ee"],
  Single: ["#d6ad6e", "#e7c68f"],
  Custom: ["#ab8bd8", "#c2aae4"],
  Invalid: ["#ed8080", "#ed8080"],
};
export function AisleReview({
  geometry,
  project,
  commit,
  close,
}: {
  geometry: Row;
  project: Row;
  commit: (p: Row) => boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const racks = useMemo(() => aisleRacks(geometry), [geometry]);
  const racksById = useMemo(
    () => new Map(racks.map((r) => [r.id, r])),
    [racks],
  );
  const current = useMemo(() => {
    const map = Object.fromEntries(racks.map((r) => [r.id, r.aisle]));
    // Confirmed manual groups are stored by rack ID. Recover their labels
    // from membership on reload, including after a grid JSON round trip.
    const custom = new Set<string>();
    if (project.aisle_mode === "rack_lines")
      for (const [path, line] of aisleGroups(racks, map))
        if (lineDirection(line) === "Invalid") custom.add(path);
    return { map, review: new Set<string>(), custom };
  }, [racks, project.aisle_mode]);
  const options = useMemo(
    () => ({
      Auto: detectAisles(geometry),
      Mixed: detectAisles(geometry, "Mixed"),
      Horizontal: detectAisles(geometry, "Horizontal"),
      Vertical: detectAisles(geometry, "Vertical"),
    }),
    [geometry],
  );
  const pinned = project.aisle_mode === "rack_lines";
  const [history, setHistory] = useState<{ draft: Draft; mode: AisleMode }[]>([
    { draft: pinned ? current : options.Auto, mode: "Auto" },
  ]);
  const { draft, mode } = history.at(-1)!;
  const detected = options[mode];
  const [selection, select] = useState(new Set<string>());
  const [destination, setDestination] = useState("");
  const [picking, setPicking] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [notice, setNotice] = useState("");
  const choices = useMemo(
    () => aisleDestinations(racks, draft.map, selection),
    [racks, draft, selection],
  );
  const [filter, setFilter] = useState(false);
  const [error, setError] = useState("");
  const [selected, focus] = useState("");
  const [color, setColor] = useState("aisles");
  const lines = useMemo(
    () =>
      [...aisleGroups(racks, draft.map)]
        .map(([path, line]) => {
          const shape = lineDirection(line);
          const direction: typeof shape | "Custom" =
            shape === "Invalid" && draft.custom?.has(path) ? "Custom" : shape;
          return {
            path,
            line,
            direction,
            review:
              line.some((r) => draft.review.has(r.id)) ||
              direction === "Invalid",
          };
        })
        .sort((a, b) => a.path.localeCompare(b.path, "en", { numeric: true })),
    [racks, draft],
  );
  const preview = useMemo(
    () => ({
      ...geometry,
      racks: geometry.racks.map((r: Row) => ({
        ...r,
        aisle: draft.map[r.id] ?? r.aisle,
      })),
    }),
    [geometry, draft],
  );
  const overlay = useMemo(() => {
    const result: GridOverlay = {
      fills: new Map(),
      captions: new Map(),
      mixed: new Set(),
      legend: new Map(),
    };
    for (const [i, { line, direction, review }] of lines.entries()) {
      const colors = palette[direction];
      result.legend.set(direction, colors[0]);
      for (const r of line) {
        result.fills.set(r.id, colors[i % 2]);
        result.captions.set(
          r.id,
          direction +
            " · " +
            line.length +
            " rack" +
            (line.length === 1 ? "" : "s") +
            (review ? " · Check direction" : ""),
        );
        if (review) result.mixed.add(r.id);
      }
    }
    return result;
  }, [lines]);
  const target = lines.find((l) => l.path === destination);
  const customMove = choices.other.some(
    (option) => option.path === destination,
  );
  const destinations = [...choices.existing, ...choices.other];
  const destinationPaths = new Set(destinations.map((option) => option.path));
  const checks = lines.filter((l) => l.review);
  const invalid = lines.some((l) => l.direction === "Invalid");
  const changed = racks.filter((r) => draft.map[r.id] !== r.aisle).length;
  const unzoned = geometry.racks.length - racks.length;
  const displayed = picking
    ? lines.filter((l) => destinationPaths.has(l.path))
    : filter
      ? checks
      : lines;
  function choose(path: string) {
    setPicking(false);
    setAcknowledged(false);
    setDestination(path);
    setError("");
    setNotice("");
  }
  function selectOnGrid(ids: string[], toggle: boolean) {
    if (!picking) return pick(ids, toggle);
    const paths = new Set(
      ids.map((id) => {
        const rack = racksById.get(id);
        return rack ? rack.zone + "/" + draft.map[id] : "";
      }),
    );
    const [path] = paths;
    if (paths.size !== 1 || !destinationPaths.has(path)) {
      setError(
        "Choose one different aisle in the same zone. Your selected racks are unchanged.",
      );
      return;
    }
    choose(path);
  }
  function show(next: Draft, direction = mode) {
    setHistory([...history.slice(-19), { draft: next, mode: direction }]);
    select(new Set());
    choose("");
    setFilter(false);
  }
  function pick(ids: string[], toggle: boolean) {
    const next = toggle ? new Set(selection) : new Set<string>();
    for (const id of ids)
      if (draft.map[id]) {
        if (toggle && next.has(id)) next.delete(id);
        else next.add(id);
      }
    select(next);
    choose("");
  }
  function adjust(action: "assign" | "join" | "split") {
    try {
      const map =
        action === "assign"
          ? assignToAisle(
              racks,
              draft.map,
              selection,
              destination,
              acknowledged,
            )
          : adjustAisles(racks, draft.map, selection, action === "split");
      const review = new Set(
        [...draft.review].filter((id) => !selection.has(id)),
      );
      const custom = new Set(draft.custom);
      if (action === "assign" && customMove) custom.add(destination);
      show({ map, review, custom });
      if (action === "assign") {
        const path = destination === "new" ? choices.create : destination;
        const moved = [...selection].filter(
          (id) => map[id] !== draft.map[id],
        ).length;
        setNotice(
          `Assigned ${moved} rack${moved === 1 ? "" : "s"} to ${path} in this draft.`,
        );
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function hint() {
    if (picking)
      return "Click a rack on the map or an aisle in the list to choose the destination.";
    if (notice) return notice;
    if (!selection.size)
      return "Click or drag to select racks. Ctrl/⌘-click to add or remove racks.";
    if (choices.issue) return choices.issue;
    if (destination === "new")
      return "Apply to create " + choices.create + " for the selected racks.";
    if (target)
      return "Apply to move the selected racks into " + target.path + ".";
    if (!destinations.length)
      return choices.create
        ? "No other aisle in this zone. You can create a new aisle."
        : "Choose racks in one row or column to create a new aisle.";
    return "Choose a destination from the dropdown or use Pick on map to select it on the map or in the list.";
  }
  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby="aisle-title"
      className="help-dialog hierarchy-dialog allocation-dialog aisle-dialog"
      onCancel={close}
    >
      <header className="hierarchy-header">
        <div>
          <h2 id="aisle-title">Review rack aisles</h2>
          <span>
            {draft === detected
              ? "Auto-detected"
              : draft === current
                ? "Current assignments"
                : "Edited draft"}{" "}
            · Racks in the same zone can share a row or column across gaps.
          </span>
        </div>
        <button
          className="icon-button"
          aria-label="Close aisle review"
          onClick={close}
        >
          <X size={18} />
        </button>
      </header>
      <div className="allocation-body">
        <div className="aisle-summary">
          <strong>{lines.length} aisles</strong>
          <span>
            <Rows3 size={15} />
            {lines.filter((l) => l.direction === "Horizontal").length}{" "}
            horizontal
          </span>
          <span>
            <Columns3 size={15} />
            {lines.filter((l) => l.direction === "Vertical").length} vertical
          </span>
          <span>
            {lines.filter((l) => l.direction === "Single").length} single racks
          </span>
          {lines.some((l) => l.direction === "Custom") && (
            <span>
              {lines.filter((l) => l.direction === "Custom").length} custom
            </span>
          )}
          {!!unzoned && <span>{unzoned} unzoned racks excluded</span>}
          <select
            aria-label="Aisle direction"
            value={mode}
            onChange={(e) => {
              const value = e.target.value as AisleMode;
              show(options[value], value);
            }}
          >
            <option value="Auto">Automatic direction</option>
            <option value="Mixed">Mixed directions</option>
            <option value="Vertical">Vertical only</option>
            <option value="Horizontal">Horizontal only</option>
          </select>
          <button
            className="button button-small"
            onClick={() => show(detected)}
            disabled={draft === detected}
          >
            <WandSparkles size={15} />
            Auto detect aisles
          </button>
          <button
            className="text-button"
            onClick={() => show(current)}
            disabled={draft === current}
          >
            Use current
          </button>
        </div>
        <div className="aisle-layout">
          <div>
            <MapCanvas
              geometry={preview}
              project={project}
              tool="pick"
              selected={selected}
              onSelect={focus}
              highlighted={target?.line
                .filter((r) => !selection.has(r.id))
                .map((r) => r.id)}
              onPick={(nodes, toggle) =>
                selectOnGrid(
                  nodes.map((n) => n.id),
                  toggle,
                )
              }
              planning={{
                mode: color,
                setMode: setColor,
                levels: 0,
                aisles: true,
                overlay: color === "aisles" ? overlay : undefined,
                matching: selection,
                verticalRacks: new Set(
                  lines
                    .filter((l) => l.direction === "Vertical")
                    .flatMap((l) => l.line.map((r) => r.id)),
                ),
              }}
            />
            <div className="aisle-assign">
              <label htmlFor="aisle-destination">Assign to aisle</label>
              <select
                id="aisle-destination"
                disabled={!!choices.issue}
                aria-describedby="aisle-hint"
                value={destination}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">
                  {selection.size ? "Choose destination" : "Select racks first"}
                </option>
                {[
                  { label: "Aligned aisles", items: choices.existing },
                  { label: "Other aisles in this zone", items: choices.other },
                ].map(
                  ({ label, items }) =>
                    items.length > 0 && (
                      <optgroup key={label} label={label}>
                        {items.map(({ path, size }) => (
                          <option key={path} value={path}>
                            {path} · {size} {size === 1 ? "rack" : "racks"}
                          </option>
                        ))}
                      </optgroup>
                    ),
                )}
                {choices.create && (
                  <option value="new">
                    Create new aisle · {choices.create}
                  </option>
                )}
              </select>
              <button
                className="button button-small"
                aria-pressed={picking}
                disabled={!destinations.length}
                onClick={() => {
                  choose("");
                  setPicking(!picking);
                }}
              >
                <MousePointer2 size={14} />
                {picking ? "Stop picking" : "Pick on map"}
              </button>
              <button
                className="button button-small primary"
                disabled={!destination || (customMove && !acknowledged)}
                onClick={() => adjust("assign")}
              >
                Apply
              </button>
              <strong>{selection.size} selected</strong>
              <button
                className="text-button"
                disabled={!selection.size}
                onClick={() => pick([], false)}
              >
                Clear
              </button>
            </div>
            {customMove ? (
              <label id="aisle-hint" className="aisle-warning">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(e) => setAcknowledged(e.target.checked)}
                />
                <span>
                  Allow a custom aisle. <strong>{destination}</strong> will span
                  multiple rows and columns. Physical rack positions stay the
                  same.
                </span>
              </label>
            ) : (
              <p id="aisle-hint" aria-live="polite">
                {hint()}
              </p>
            )}
            <div className="aisle-controls">
              <button
                className="button button-small"
                disabled={!selection.size || !!destination || picking}
                onClick={() => adjust("join")}
              >
                Make one aisle
              </button>
              <button
                className="button button-small"
                disabled={!selection.size || !!destination || picking}
                onClick={() => adjust("split")}
              >
                Separate racks
              </button>
              <button
                className="button button-small"
                disabled={history.length < 2}
                onClick={() => {
                  setHistory(history.slice(0, -1));
                  pick([], false);
                  setFilter(false);
                }}
              >
                <Undo2 size={14} />
                Undo edit
              </button>
            </div>
            {error && (
              <p role="alert" className="aisle-error">
                {error}
              </p>
            )}
          </div>
          <aside>
            {picking ? (
              <>
                <strong className="aisle-pick-title">Choose destination</strong>
                <p>Click an aisle below. Your rack selection stays fixed.</p>
              </>
            ) : (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={filter}
                    onChange={(e) => setFilter(e.target.checked)}
                  />
                  Needs review ({checks.length})
                </label>
                <p>
                  Click an aisle to select its racks. A slash marks lines to
                  check.
                </p>
              </>
            )}
            <div className="aisle-list">
              {displayed.map(({ path, line, direction, review }) => (
                <button
                  key={path}
                  data-destination={destination === path}
                  aria-pressed={
                    picking ? false : line.every((r) => selection.has(r.id))
                  }
                  onClick={(e) =>
                    picking
                      ? choose(path)
                      : pick(
                          line.map((r) => r.id),
                          e.ctrlKey || e.metaKey,
                        )
                  }
                >
                  <b>{path}</b>
                  <span>
                    {direction} · {line.length}
                  </span>
                  <small>
                    {direction === "Custom"
                      ? "Manually grouped"
                      : line[0].id +
                        (line.length > 1 ? " – " + line.at(-1)!.id : "")}
                    {picking && choices.other.some((o) => o.path === path) && (
                      <em>Custom</em>
                    )}
                    {review && <em>Check</em>}
                  </small>
                </button>
              ))}
              {!picking && filter && !checks.length && (
                <p>No lines need review.</p>
              )}
            </div>
          </aside>
        </div>
      </div>
      <footer className="hierarchy-actions">
        <div className="allocation-status" aria-live="polite">
          <strong>{changed} rack addresses will change</strong>
          {invalid ? (
            <span className="aisle-error">
              Keep each aisle on one row or column.
            </span>
          ) : (
            <span>
              Zone rules stay fixed. Different aisle rules follow their racks.
            </span>
          )}
        </div>
        <button className="button" onClick={close}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={
            !!destination ||
            picking ||
            invalid ||
            (!changed && project.aisle_mode === "rack_lines")
          }
          onClick={() => {
            try {
              if (commit(applyAisles(project, racks, draft.map, draft.custom)))
                close();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          Confirm aisles
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
