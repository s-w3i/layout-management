import { useEffect, useRef, useState } from "react";
import {
  MousePointer2,
  Columns3,
  RectangleHorizontal,
  MapPin,
  PaintBucket,
  Eraser,
  Move,
  Undo2,
  Redo2,
  Link2,
  Trash2,
  Download,
  RotateCcw,
} from "lucide-react";
import { type Row } from "../../shared/model";
import { hierarchyErrors } from "../../shared/attributeHierarchy";
import { NumberInput } from "./StorageSettings";
import { MapCanvas } from "./MapCanvas";
import { RackInspector } from "./RackInspector";
import { useGridPlanning } from "./GridPlanning";
import { AisleReview } from "./AisleReview";
import { AllocationButton } from "./AllocationReview";
import "./grid.css";
import { Field, Panel, UploadButton, count } from "./components";
import {
  clearZones,
  editGeometry,
  preserveAddresses,
  standard,
} from "./warehouse";
import { download } from "./api";
import {
  addLane,
  deleteLane,
  exportGridAttributes,
  laneDirections,
  lanePair,
  setLaneDirection,
  zoneId,
  validateGrid,
  type LaneDirection,
} from "../../shared/editor";

type Props = {
  sameSkuLimit: number;
  sizing?: Row;
  attributes: Record<string, Row>;
  stock: Row[];
  stockValid: boolean;
  missing: number;
  onPrepare: () => void;
  onStock: () => void;
  profileCount: number;
  stockStale: boolean;
  project: Row;
  geometry: Row | null;
  onChange: (project: Row) => void;
  onImport: (file: File, kind: string) => void;
  selected: string;
  onSelect: (id: string) => void;
  disabled: boolean;
  updating?: boolean;
  invalid?: boolean;
  onError: (message: string) => void;
};
const isPoint = (value: Row, node: Row) =>
  value.column === node.column && value.row === node.row;
export function WarehouseStep({
  sameSkuLimit,
  sizing,
  attributes,
  stock,
  stockValid,
  missing,
  onPrepare,
  onStock,
  profileCount,
  stockStale,
  project,
  geometry,
  onChange,
  onImport,
  selected,
  onSelect,
  disabled,
  updating = false,
  invalid = false,
  onError,
}: Props) {
  const [reviewAisles, setReviewAisles] = useState(false);
  const [tool, setTool] = useState("select"),
    [eraseZone, setEraseZone] = useState(false),
    [zone, setZone] = useState("Z01");
  const [past, setPast] = useState<Row[]>([]),
    [future, setFuture] = useState<Row[]>([]),
    [laneStart, setLaneStart] = useState<Row | null>(null);
  const [column, setColumn] = useState(0),
    [row, setRow] = useState(0),
    [role, setRole] = useState("rack"),
    [endpoint, setEndpoint] = useState("");
  const [pointX, setPointX] = useState(0),
    [pointY, setPointY] = useState(0);
  const [gridDraft, setGridDraft] = useState<Row>({ ...project.grid });
  const [pendingGrid, setPendingGrid] = useState<Row | null>(null);
  const gridConfirmRef = useRef<HTMLDialogElement>(null);
  const zoneConfirmRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (pendingGrid) gridConfirmRef.current?.showModal();
    else gridConfirmRef.current?.close();
  }, [pendingGrid]);
  const lastProject = useRef(project);
  useEffect(() => {
    if (project !== lastProject.current) {
      setPast([]);
      setFuture([]);
      setLaneStart(null);
      setEraseZone(false);
      setZone("Z01");
      setReviewAisles(false);
      setGridDraft({ ...project.grid });
      setPendingGrid(null);
      planner.reset();
    }
    lastProject.current = project;
  }, [project]);
  useEffect(
    () => setGridDraft({ ...project.grid }),
    [
      project.grid.width_m,
      project.grid.length_m,
      project.grid.spacing_m,
      project.grid.spacing_y_m,
    ],
  );
  const node = (geometry?.nodes ?? []).find((n: Row) => n.id === selected),
    rack = (geometry?.racks ?? []).find((r: Row) => r.id === selected);
  const assignedZones = new Set<string>(
    (geometry?.racks ?? []).map((r: Row) => r.zone).filter(Boolean),
  );
  const zones = [
    ...new Set<string>([
      ...assignedZones,
      ...Object.keys(project.location_attributes ?? {}).filter(
        (id) => !id.includes("/"),
      ),
    ]),
  ].sort();
  useEffect(() => {
    if (node) {
      setColumn(node.column);
      setRow(node.row);
      setRole(node.role || "clear");
      setEndpoint(node.endpoint || "");
      setPointX(node.x);
      setPointY(node.y);
      if (rack?.zone && tool !== "rack" && tool !== "zone") setZone(rack.zone);
    }
  }, [
    selected,
    node?.x,
    node?.y,
    node?.role,
    node?.endpoint,
    rack?.zone,
    tool,
  ]);
  const commit = (p: Row, refresh = false, membership = false): boolean => {
    try {
      if ((refresh || membership) && (!geometry || updating))
        throw new Error("Wait for the map to finish updating.");
      const next = refresh
        ? editGeometry(project, p, geometry!)
        : membership
          ? preserveAddresses(project, p, geometry!)
          : p;
      const issue = hierarchyErrors(next)[0];
      if (issue) throw new Error(issue);
      setPast((previous) => [...previous.slice(-19), project]);
      setFuture([]);
      lastProject.current = next;
      onError("");
      onChange(next);
      return true;
    } catch (error) {
      onError(String((error as Error).message));
      return false;
    }
  };
  const paint = (nodes: Row[], action: string) => {
    if (disabled) return;
    if (action === "lane") {
      const n = nodes[0];
      if (!laneStart) {
        setLaneStart(n);
        onSelect(n.id);
        return;
      }
      if (laneStart.id === n.id) return;
      commit(addLane(project, laneStart, n));
      setLaneStart(null);
      return;
    }
    const chosen = new Set(nodes.map((n) => n.id));
    if (action === "zone" && eraseZone) {
      if (invalid) return onError("Fix the grid before erasing zones.");
      if (!geometry || updating)
        return onError("Wait for the map to finish updating.");
      const next = clearZones(project, geometry, chosen);
      if (next !== project) commit(next);
      return;
    }
    const p = structuredClone(project);
    let activeZone = zone;
    if (action === "rack" || action === "zone") {
      try {
        activeZone = zoneId(zone);
      } catch (error) {
        onError((error as Error).message);
        return;
      }
    }
    p.zone_assignments ??= {};
    p.markers ??= [];
    p.location_attributes ??= {};
    if (
      action === "rack" ||
      action === "workstation" ||
      action === "erase" ||
      action === "delete-point"
    )
      p.markers = p.markers.filter(
        (m: Row) => !chosen.has(`G${m.column}_${m.row}`),
      );
    for (const n of nodes) {
      if (action === "rack" || action === "workstation") {
        p.markers.push({
          column: n.column,
          row: n.row,
          role: action,
          endpoint_id: `${action === "rack" ? "RACK" : "WS"}_${n.column}_${n.row}`,
        });
        if (action === "rack") p.zone_assignments[n.id] = activeZone;
        else delete p.zone_assignments[n.id];
      }
      if (action === "zone" && n.role === "rack")
        p.zone_assignments[n.id] = activeZone;
      if (action === "erase" || action === "delete-point")
        delete p.zone_assignments[n.id];
      if (action === "delete-point") {
        p.deleted_positions ??= [];
        if (!p.deleted_positions.some((point: Row) => isPoint(point, n)))
          p.deleted_positions.push({ column: n.column, row: n.row });
        p.coordinate_overrides = (p.coordinate_overrides ?? []).filter(
          (o: Row) => o.column !== n.column || o.row !== n.row,
        );
        for (const key of ["added_lanes", "deleted_lanes", "one_way_lanes"])
          p[key] = (p[key] ?? []).filter(
            (lane: Row) => !isPoint(lane.start, n) && !isPoint(lane.end, n),
          );
      }
    }
    if (
      (action === "rack" || action === "zone") &&
      !Object.hasOwn(p.location_attributes, activeZone)
    )
      p.location_attributes[activeZone] = { ...p.warehouse_storage_defaults };
    commit(p, action !== "zone", action === "zone");
  };
  const planner = useGridPlanning({
    project,
    geometry,
    attributes,
    stock,
    stockValid,
    missing,
    commit,
    onStock,
    onPrepare,
    onSelect,
    invalid,
    updating,
  });
  const envelope = { ...standard, ...project.warehouse_storage_defaults };
  const { minimumRacks, rackLevels, requiredSlots, racks } = planner.plan;
  const dedicated = rackLevels.at(-1)?.racks;
  const tools = [
    { id: "select", name: "Inspect", icon: MousePointer2 },
    { id: "rack", name: "Racks", icon: RectangleHorizontal },
    { id: "workstation", name: "Station", icon: MapPin },
    { id: "zone", name: "Zone", icon: PaintBucket },
    { id: "aisles", name: "Aisles", icon: Columns3 },
    { id: "erase", name: "Erase", icon: Eraser },
    { id: "lane", name: "Lane", icon: Link2 },
    { id: "pan", name: "Pan", icon: Move },
  ];
  return (
    <fieldset
      className={
        planner.design ? "warehouse-layout" : "warehouse-layout rules-mode"
      }
      disabled={disabled}
      aria-label="Warehouse configuration"
    >
      <div className="preparation-bar">
        {planner.nav}
        <div className="grid-files">
          <UploadButton
            label="Import grid JSON"
            small
            accept=".json"
            onFile={(f) => onImport(f, "grid")}
            disabled={disabled}
          />
          <button
            className="button button-small"
            onClick={() =>
              download("warehouse.grid.json", exportGridAttributes(project))
            }
          >
            <Download size={15} />
            Export grid JSON
          </button>
        </div>
      </div>
      <div className="warehouse-main">
        <div
          className="editor-toolbar"
          role="toolbar"
          aria-label="Warehouse editing tools"
        >
          {planner.design ? (
            <div className="tool-group">
              {tools.map((t) => (
                <button
                  key={t.id}
                  className={tool === t.id ? "tool active" : "tool"}
                  aria-label={t.name}
                  aria-pressed={tool === t.id}
                  disabled={
                    disabled ||
                    (t.id === "aisles" &&
                      (!assignedZones.size || updating || invalid))
                  }
                  title={
                    t.id === "aisles"
                      ? assignedZones.size
                        ? "Detect and edit rack aisles"
                        : "Assign zones to racks first"
                      : undefined
                  }
                  onClick={() => {
                    if (t.id === "aisles") {
                      setReviewAisles(true);
                      return;
                    }
                    setTool(t.id);
                    setEraseZone(false);
                    setLaneStart(null);
                  }}
                >
                  <t.icon size={16} />
                  <span>{t.name}</span>
                </button>
              ))}
            </div>
          ) : (
            planner.toolbar
          )}
          <div className="tool-group">
            <button
              className="icon-button"
              aria-label="Undo warehouse edit"
              disabled={!past.length || disabled}
              onClick={() => {
                setFuture((f) => [project, ...f]);
                planner.reset();
                lastProject.current = past.at(-1)!;
                onChange(past.at(-1)!);
                setPast((p) => p.slice(0, -1));
              }}
            >
              <Undo2 size={16} />
            </button>
            <button
              className="icon-button"
              aria-label="Redo warehouse edit"
              disabled={!future.length || disabled}
              onClick={() => {
                setPast((p) => [...p, project]);
                planner.reset();
                lastProject.current = future[0];
                onChange(future[0]);
                setFuture((f) => f.slice(1));
              }}
            >
              <Redo2 size={16} />
            </button>
          </div>
        </div>
        {planner.design && (tool === "zone" || tool === "rack") && (
          <div className="tool-options zone-options">
            {tool === "zone" ? (
              <>
                <button
                  className={eraseZone ? "tool" : "tool active"}
                  aria-pressed={!eraseZone}
                  onClick={() => setEraseZone(false)}
                >
                  <PaintBucket size={15} /> Assign zone
                </button>
                <button
                  className={eraseZone ? "tool active" : "tool"}
                  aria-pressed={eraseZone}
                  onClick={() => setEraseZone(true)}
                >
                  <Eraser size={15} /> Erase zone
                </button>
              </>
            ) : (
              <PaintBucket size={15} />
            )}
            <label>
              {tool === "rack" ? "Place in zone" : "Zone ID"}
              <input
                list="zone-ids"
                aria-label="Active zone"
                disabled={tool === "zone" && eraseZone}
                value={zone}
                onChange={(e) => setZone(e.target.value)}
                pattern="[^/]+"
              />
            </label>
            <datalist id="zone-ids">
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
            {tool === "zone" && (
              <button
                className="button text-danger reset-zones"
                disabled={
                  !geometry || invalid || updating || !assignedZones.size
                }
                onClick={() => zoneConfirmRef.current?.showModal()}
              >
                <RotateCcw size={15} /> Reset zone allocation
              </button>
            )}
            <div className="zone-instructions">
              {tool === "rack"
                ? "Drag across points to apply a rectangle."
                : eraseZone
                  ? "Click or drag to clear zones. Racks stay in place. Rules on cleared racks and emptied aisles or zones are removed."
                  : "Click a rack or drag from empty space. Release to assign the highlighted racks."}
            </div>
          </div>
        )}
        {planner.design && tool === "erase" && (
          <div className="tool-options">
            Erase removes racks and stations. To keep racks and clear their
            assignments, choose Zone → Erase zone.
          </div>
        )}
        {planner.design && tool === "lane" && (
          <div className="tool-options">
            {laneStart
              ? `Start: ${laneStart.id}. Select the lane’s destination point.`
              : "Select the start point, then the destination point."}
          </div>
        )}
        {reviewAisles && geometry && (
          <AisleReview
            geometry={geometry}
            project={project}
            commit={commit}
            close={() => setReviewAisles(false)}
          />
        )}
        {planner.hint}
        <MapCanvas
          geometry={geometry}
          project={project}
          selected={selected}
          onSelect={onSelect}
          onPaint={planner.design ? paint : undefined}
          tool={planner.design ? tool : planner.active ? "pick" : "select"}
          onPick={planner.onPick}
          highlighted={planner.highlighted}
          planning={planner.map}
        />
        {planner.focus}
        {planner.design && (
          <div className="warehouse-facts">
            <div>
              <strong>{count(geometry?.summary?.rack_count)}</strong>
              <span>Rack locations</span>
            </div>
            <div>
              <strong>{count(geometry?.summary?.workstation_count)}</strong>
              <span>Workstations</span>
            </div>
            <div>
              <strong>{assignedZones.size}</strong>
              <span>Storage zones</span>
            </div>
            <div>
              <strong>{count(geometry?.summary?.capacity)}</strong>
              <span>Available cells</span>
            </div>
          </div>
        )}
        {planner.coverage}
        {planner.design && (
          <Panel
            title="Point inspector"
            subtitle={
              selected
                ? `Selected ${selected}`
                : "Select a point on the map, or enter its grid coordinates."
            }
            className="point-panel"
          >
            <div className="form-grid columns-4">
              <Field label="Column">
                <input
                  type="number"
                  min="0"
                  value={column}
                  onChange={(e) => setColumn(Number(e.target.value))}
                />
              </Field>
              <Field label="Row">
                <input
                  type="number"
                  min="0"
                  value={row}
                  onChange={(e) => setRow(Number(e.target.value))}
                />
              </Field>
              <Field label="Point role">
                <select value={role} onChange={(e) => setRole(e.target.value)}>
                  <option value="rack">Rack</option>
                  <option value="workstation">Workstation</option>
                  <option value="clear">Unmarked</option>
                </select>
              </Field>
              <Field label="Endpoint ID">
                <input
                  value={endpoint}
                  placeholder={`${role === "rack" ? "RACK" : "WS"}_${column}_${row}`}
                  onChange={(e) => setEndpoint(e.target.value)}
                />
              </Field>
            </div>
            <div className="inline-actions">
              <button
                className="button"
                disabled={disabled}
                onClick={() => {
                  const n = geometry?.nodes.find(
                    (n: Row) => n.column === column && n.row === row,
                  );
                  if (n) {
                    onSelect(n.id);
                    setRole(n.role || "clear");
                    setEndpoint(n.endpoint || "");
                  } else onError("Choose an active grid point.");
                }}
              >
                Select point
              </button>
              <button
                className="button"
                disabled={disabled}
                onClick={() => {
                  const n = geometry?.nodes.find(
                    (n: Row) => n.column === column && n.row === row,
                  );
                  if (!n) {
                    onError("Choose an active grid point.");
                    return;
                  }
                  const p = structuredClone(project);
                  p.markers ??= [];
                  p.location_attributes ??= {};
                  p.markers = p.markers.filter(
                    (m: Row) => m.column !== column || m.row !== row,
                  );
                  if (role !== "clear") {
                    const id =
                      endpoint.trim() ||
                      `${role === "rack" ? "RACK" : "WS"}_${column}_${row}`;
                    if (p.markers.some((m: Row) => m.endpoint_id === id)) {
                      onError(
                        "Endpoint IDs must be unique. Choose another endpoint ID.",
                      );
                      return;
                    }
                    p.markers.push({
                      column,
                      row,
                      role,
                      endpoint_id: id,
                    });
                  }
                  p.zone_assignments ??= {};
                  if (role !== "rack") delete p.zone_assignments[n.id];
                  else if (
                    n.role !== "rack" ||
                    p.zone_assignments[n.id] !== null
                  ) {
                    let id;
                    try {
                      id = zoneId(zone);
                    } catch (error) {
                      onError((error as Error).message);
                      return;
                    }
                    p.zone_assignments[n.id] = id;
                    if (!Object.hasOwn(p.location_attributes, id))
                      p.location_attributes[id] = {
                        ...p.warehouse_storage_defaults,
                      };
                  }
                  commit(p, true);
                  onSelect(n.id);
                }}
              >
                Apply point
              </button>
              {node && (
                <button
                  className="button text-danger"
                  disabled={disabled}
                  onClick={() => paint([node], "delete-point")}
                >
                  <Trash2 size={14} />
                  Delete point
                </button>
              )}
              <span className="muted">
                Deleted points bridge their surviving neighbors.
              </span>
            </div>
            {node && (
              <details>
                <summary>Edit physical coordinates and lane direction</summary>
                <div className="form-grid columns-3">
                  <Field label="X coordinate (m)">
                    <NumberInput
                      type="number"
                      value={pointX}
                      onValue={(value) => {
                        setPointX(Number(value));
                        return true;
                      }}
                    />
                  </Field>
                  <Field label="Y coordinate (m)">
                    <NumberInput
                      type="number"
                      value={pointY}
                      onValue={(value) => {
                        setPointY(Number(value));
                        return true;
                      }}
                    />
                  </Field>
                  <button
                    className="button align-end"
                    onClick={() => {
                      const p = structuredClone(project);
                      p.coordinate_overrides = (
                        p.coordinate_overrides ?? []
                      ).filter(
                        (o: Row) =>
                          o.column !== node.column || o.row !== node.row,
                      );
                      p.coordinate_overrides.push({
                        column: node.column,
                        row: node.row,
                        x: pointX,
                        y: pointY,
                      });
                      commit(p, true);
                    }}
                  >
                    Move point
                  </button>
                </div>
                <p className="muted">Connected lanes</p>
                {(geometry?.lanes ?? [])
                  .filter(
                    (l: Row) =>
                      geometry?.nodes[l[0]]?.id === node.id ||
                      geometry?.nodes[l[1]]?.id === node.id,
                  )
                  .map((l: Row) => {
                    const {
                      start: a,
                      end: b,
                      key,
                    } = lanePair(geometry!.nodes[l[0]], geometry!.nodes[l[1]]);
                    return (
                      <div className="lane-row" key={key}>
                        <span>
                          {a.id} — {b.id}
                        </span>
                        <select
                          aria-label={`Direction from ${a.id} to ${b.id}`}
                          value={laneDirections(project).get(key) ?? "both"}
                          onChange={(e) => {
                            commit(
                              setLaneDirection(
                                project,
                                a,
                                b,
                                e.target.value as LaneDirection,
                              ),
                            );
                          }}
                        >
                          <option value="both">Both directions</option>
                          <option value="forward">
                            {a.id} → {b.id}
                          </option>
                          <option value="reverse">
                            {b.id} → {a.id}
                          </option>
                        </select>
                        <button
                          className="icon-button"
                          aria-label={`Delete lane ${a.id} to ${b.id}`}
                          onClick={() => {
                            commit(deleteLane(project, a, b));
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                  })}
              </details>
            )}
          </Panel>
        )}
      </div>
      <aside className="configuration-panel">
        {planner.validating && rack && !invalid && !updating && (
          <RackInspector
            key={rack.id}
            rack={rack}
            project={project}
            plan={planner.plan}
            close={() => onSelect("")}
          />
        )}
        {planner.active && (
          <AllocationButton
            sameSkuLimit={sameSkuLimit}
            sizing={sizing}
            {...{
              project,
              geometry,
              attributes,
              stock,
              stockValid,
              missing,
              invalid,
              updating,
            }}
            plan={planner.plan}
            confirm={planner.confirmAllocation}
          />
        )}
        {!planner.design && planner.panel}
        <div className="planning-summary">
          {planner.design && (
            <div className="rack-summary">
              <div className="rack-metrics">
                <div>
                  Minimum racks
                  <strong>
                    {minimumRacks == null ? "—" : count(minimumRacks)}
                  </strong>
                </div>
                <div>
                  Racks on grid<strong>{count(racks.length)}</strong>
                </div>
              </div>
              {minimumRacks != null ? (
                <>
                  <p>
                    {planner.plan.levels.length
                      ? "Separate racks for each Level 1 branch."
                      : "Based on total slots."}
                    {rackLevels.length > 1 && dedicated != null && (
                      <>
                        {" "}
                        <b>{count(dedicated)} racks</b> if all final branches
                        use separate racks.
                      </>
                    )}
                  </p>
                  {racks.length < minimumRacks && (
                    <p className="text-danger">
                      Add at least {count(minimumRacks - racks.length)} more
                      racks.
                    </p>
                  )}
                </>
              ) : (
                <p>
                  {stockValid
                    ? "Complete missing SKU requirements to calculate the minimum."
                    : "Update stock requirements to calculate the minimum."}
                </p>
              )}
              {!!rackLevels.length && (
                <button
                  type="button"
                  className="text-button"
                  onClick={planner.showCapacity}
                >
                  View attribute capacity
                </button>
              )}
            </div>
          )}
          <strong>{count(profileCount)} SKU profiles</strong>
          <p>
            {project.storage_layout.system_type} ·{" "}
            {project.storage_layout.levels_per_rack} levels ×{" "}
            {project.storage_layout.slots_per_level} slots
          </p>
          {stockStale ? (
            <p className="text-danger" role="alert">
              Storage settings changed. Update stock before generating.
            </p>
          ) : (
            stockValid &&
            requiredSlots > 0 && (
              <p>
                {count(requiredSlots)} required slots ·{" "}
                {count(geometry?.summary.capacity)} available
              </p>
            )
          )}
          <button type="button" className="text-button" onClick={onStock}>
            {stockStale
              ? "Update stock requirements"
              : "Review storage and hierarchy"}
          </button>
        </div>
        {planner.design && (
          <>
            <Field label="Warehouse name">
              <input
                value={project.grid.map_name}
                onChange={(event) =>
                  commit(
                    {
                      ...project,
                      grid: { ...project.grid, map_name: event.target.value },
                    },
                    false,
                  )
                }
              />
            </Field>
            <h3>Warehouse dimensions</h3>
            <p className="muted">
              Draw racks and stations or import a grid. Use the Zone tool to
              group racks before assigning attributes.
            </p>
            <div className="form-grid">
              {[
                ["width_m", "Width (m)"],
                ["length_m", "Length (m)"],
                ["spacing_m", "X spacing (m)"],
                ["spacing_y_m", "Y spacing (m)"],
              ].map(([key, label]) => (
                <Field key={key} label={label}>
                  <input
                    type="number"
                    min=".1"
                    step=".1"
                    value={gridDraft[key] ?? gridDraft.spacing_m}
                    onChange={(e) =>
                      setGridDraft((d) => ({
                        ...d,
                        [key]: Number(e.target.value),
                      }))
                    }
                  />
                </Field>
              ))}
            </div>
            <button
              className="button full-width"
              onClick={() => {
                try {
                  validateGrid(gridDraft);
                } catch (error) {
                  onError((error as Error).message);
                  return;
                }
                setPendingGrid({
                  width_m: gridDraft.width_m,
                  length_m: gridDraft.length_m,
                  spacing_m: gridDraft.spacing_m,
                  spacing_y_m: gridDraft.spacing_y_m ?? gridDraft.spacing_m,
                });
              }}
            >
              Create grid
            </button>
            <div className="config-divider" />
            <details>
              <summary>Zone defaults</summary>
              <p className="muted">
                Set all zone limits to the standard slot envelope. Individual
                overrides below the zone stay in place.
              </p>
              <button
                className="button full-width"
                onClick={() => {
                  const location_attributes = {
                    ...project.location_attributes,
                  };
                  for (const z of zones)
                    location_attributes[z] = {
                      ...location_attributes[z],
                      ...envelope,
                    };
                  commit({ ...project, location_attributes });
                }}
              >
                Apply envelope to all zones
              </button>
            </details>
            <button
              className="button full-width"
              disabled={!geometry?.building || updating || invalid}
              onClick={() =>
                download(
                  "warehouse.building.yaml",
                  geometry!.building,
                  "application/yaml",
                )
              }
            >
              <Download size={15} />
              Export RMF building YAML
            </button>
          </>
        )}
      </aside>
      <dialog
        ref={zoneConfirmRef}
        className="help-dialog"
        aria-labelledby="reset-zones-title"
      >
        <div className="dialog-inner">
          <h2 id="reset-zones-title">Reset zone allocation?</h2>
          <p>
            This clears all zone and aisle assignments, local rules and location
            limits. Racks, stations, lanes, warehouse defaults, SKU profiles and
            hierarchy levels stay in place.
          </p>
          <p>
            All racks will be unassigned. Start again with Z01 or enter a new
            zone ID. You can undo this reset.
          </p>
          <div className="dialog-actions">
            <button
              className="button"
              autoFocus
              onClick={() => zoneConfirmRef.current?.close()}
            >
              Cancel
            </button>
            <button
              className="button primary"
              disabled={!geometry || invalid || updating}
              onClick={() => {
                if (!geometry || !commit(clearZones(project, geometry))) return;
                planner.reset();
                setZone("Z01");
                setReviewAisles(false);
                setEraseZone(false);
                zoneConfirmRef.current?.close();
              }}
            >
              Reset all zones
            </button>
          </div>
        </div>
      </dialog>
      <dialog
        ref={gridConfirmRef}
        className="help-dialog"
        aria-labelledby="replace-grid-title"
        onCancel={(event) => {
          event.preventDefault();
          setPendingGrid(null);
        }}
        onClose={() => setPendingGrid(null)}
      >
        <div className="dialog-inner">
          <h2 id="replace-grid-title">Replace warehouse grid?</h2>
          <p>
            Create a {pendingGrid?.width_m} × {pendingGrid?.length_m} m grid
            with {pendingGrid?.spacing_m} × {pendingGrid?.spacing_y_m} m
            spacing.
          </p>
          <p>
            Existing racks, workstations, zone assignments, local rules, moved
            or deleted points and lane rules will be cleared. Storage settings,
            SKU profiles and hierarchy levels stay in this workspace. You can
            undo this change.
          </p>
          <div className="dialog-actions">
            <button
              className="button"
              autoFocus
              onClick={() => setPendingGrid(null)}
            >
              Cancel
            </button>
            <button
              className="button primary"
              onClick={() => {
                if (!pendingGrid) return;
                if (
                  commit(
                    {
                      ...project,
                      grid: { ...project.grid, ...pendingGrid },
                      markers: [],
                      zone_assignments: {},
                      aisle_assignments: {},
                      aisle_mode: undefined,
                      location_attributes: { Z01: { ...envelope } },
                      deleted_positions: [],
                      deleted_lanes: [],
                      added_lanes: [],
                      one_way_lanes: [],
                      coordinate_overrides: [],
                    },
                    true,
                  )
                ) {
                  onSelect("");
                  setColumn(0);
                  setRow(0);
                  setRole("clear");
                  setEndpoint("");
                  setPendingGrid(null);
                }
              }}
            >
              Replace grid
            </button>
          </div>
        </div>
      </dialog>
    </fieldset>
  );
}
