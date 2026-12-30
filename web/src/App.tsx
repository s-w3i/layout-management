import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowLeft,
  Check,
  ChevronDown,
  Download,
  FolderOpen,
  Grid3X3,
  ChartNoAxesCombined,
  Boxes,
  SlidersHorizontal,
  CircleCheck,
  Plus,
  CircleHelp,
  LoaderCircle,
  X,
  Save,
  TriangleAlert,
  CheckCheck,
  FileJson,
  Workflow,
  ShieldCheck,
  CircleDashed,
  RefreshCw,
  MapPinned,
  PackageCheck,
  Database,
  Activity,
  Network,
} from "lucide-react";
import {
  defaultSettings,
  mergeRows,
  csvString,
  type Row,
  type Settings,
} from "../../shared/model";
import { api, engine, upload, download } from "./api";
import { hierarchyErrors } from "../../shared/attributeHierarchy";
import { importPlanningGrid, newProject, restorePlanningAttributes } from "./warehouse";
import { LayoutAttributes } from "./WarehouseAttributes";
import { StockSizing, rackTotal } from "./StockSizing";
import { StorageSettings } from "./StorageSettings";
import { WarehouseStep } from "./WarehouseStep";
import LayoutViewer from "./LayoutViewer";
import Reslotting, { WindowNotice } from "./Reslotting";
import type { System } from "../../shared/reslotting";
import InventoryOperations from "./InventoryOperations";
import DataManagement from "./DataManagement";
import AmrSimulation from "./AmrSimulation";
import AsrsSimulation from "./AsrsSimulation";
import HistoricalData from "./HistoricalData";
import {
  applySkuAttributes,
  incompleteSkus,
  preparationKey,
} from "../../shared/preparation";
import { dateRangeError } from "../../shared/dates";
import {
  discoverZoneAttributes,
  stockGroupingKey,
  stockGeometryKey,
} from "../../shared/editor";
import {
  demandFilters,
  inventoryFilters,
  stockFilters,
  stockTableRows,
} from "../../shared/table";
import {
  Badge,
  Empty,
  Field,
  Metric,
  Panel,
  Table,
  UploadButton,
  count,
} from "./components";

interface Workspace {
  name: string;
  project: Row;
  velocity: Row[];
  stock: Row[];
  attributes: Record<string, Row>;
  orders: Row | null;
  analysis: Row | null;
  stockResult: Row | null;
  settings: Settings;
  result: Row | null;
  reference: Row | null;
  stockStale: boolean;
  demandStale: boolean;
  example: boolean;
  step: number;
  preparationAcknowledged?: string;
}
const blank = (): Workspace => ({
  name: "Untitled warehouse",
  project: newProject(),
  velocity: [],
  stock: [],
  attributes: {},
  orders: null,
  analysis: null,
  stockResult: null,
  settings: { ...defaultSettings, store_workstation_mapping: {} },
  result: null,
  reference: null,
  stockStale: false,
  demandStale: false,
  example: false,
  step: 2,
  preparationAcknowledged: undefined,
});
const steps = [
  { name: "Warehouse grid", detail: "Space, racks & zones", icon: Grid3X3 },
  {
    name: "Demand",
    detail: "Orders & ABC analysis",
    icon: ChartNoAxesCombined,
  },
  {
    name: "Stock requirements",
    detail: "Storage, hierarchy & sizing",
    icon: Boxes,
  },
  {
    name: "Generate layout",
    detail: "Strategy & constraints",
    icon: SlidersHorizontal,
  },
  {
    name: "Review & export",
    detail: "Validation & comparison",
    icon: CircleCheck,
  },
];
const headings = [
  [
    "Build your warehouse grid.",
    "Design the space, assign storage rules and check coverage before generation.",
  ],
  [
    "Understand your demand.",
    "Turn order history into reliable SKU priorities and co-order relationships.",
  ],
  [
    "Give every SKU enough space.",
    "Set storage limits, review the attribute hierarchy and calculate how many slots you need.",
  ],
  [
    "Choose how your layout works.",
    "Review the inputs and select the placement strategy for this warehouse.",
  ],
  [
    "A layout you can inspect.",
    "Review inventory coverage, check storage rules and compare the result.",
  ],
];
function exampleWorkspace(data: Row): Workspace {
  const w = blank();
  return {
    ...w,
    name: data.project.grid.map_name || "Existing warehouse",
    project: { ...data.project, sku_attribute_source: "sku-attributes.csv" },
    velocity: data.velocity,
    stock: data.stock,
    attributes: data.attributes,
    orders: data.orders ?? null,
    example: true,
    settings: {
      ...w.settings,
      minimum_stock_days: Number(data.stock[0]?.minimum_stock_days ?? 2),
      buffer_stock_days: Number(data.stock[0]?.buffer_stock_days ?? 1),
      maximum_same_sku_slots_per_rack:
        data.project.storage_layout.levels_per_rack *
        data.project.storage_layout.slots_per_level,
      store_workstation_mapping: data.mapping ?? {},
    },
  };
}

export default function App() {
  const [workspace, setWorkspace] = useState<Workspace>(blank),
    [ready, setReady] = useState(false),
    [geometry, setGeometry] = useState<Row | null>(null),
    [geometryError, setGeometryError] = useState("");
  const [geometryUpdating, setGeometryUpdating] = useState(false);
  const [area, setArea] = useState("history");
  const [testSystem, setTestSystem] = useState<System>("amr");
  const openReslotting = () => {
    setArea("reslotting");
    setError("");
    setTimeout(() => titleRef.current?.focus(), 0);
  };
  const [operationsOpened, setOperationsOpened] = useState(false);
  const [simulationOpened, setSimulationOpened] = useState(false);
  useEffect(() => {
    if (ready && new URLSearchParams(window.location.search).has("reslotting")) {
      setArea("reslotting");
      setTestSystem(new URLSearchParams(window.location.search).get("reslotting") === "asrs" ? "asrs" : "amr");
      return;
    }
    if (ready && new URLSearchParams(window.location.search).has("amr")) {
      setArea("amr");
      return;
    }
    if (
      ready &&
      new URLSearchParams(window.location.search).has("simulation")
    ) {
      setArea("simulation");
      setSimulationOpened(true);
    }
  }, [ready]);
  const [selected, setSelected] = useState(""),
    [busy, setBusy] = useState<{
      label: string;
      text: string;
      id: string;
    } | null>(null),
    [error, setError] = useState(""),
    [saveStatus, setSaveStatus] = useState("Saved locally"),
    [help, setHelp] = useState(false),
    [lastSaved, setLastSaved] = useState("");
  const [mappingQuery, setMappingQuery] = useState(""),
    [referenceComparison, setReferenceComparison] = useState<Row | null>(null),
    [workspaceId, setWorkspaceId] = useState("");
  const errorRef = useRef<HTMLDivElement>(null),
    titleRef = useRef<HTMLHeadingElement>(null),
    helpRef = useRef<HTMLDialogElement>(null);
  const [historyView, setHistoryView] = useState("prepare");
  // Saved workspaces use 0 for the grid, 1 for demand and 2 for stock.
  const generationSteps = [2, 0, 3, 4];
  const generationIndex = generationSteps.indexOf(workspace.step);
  const historyNames: Record<string, string> = {
    prepare: "Data preparation",
    velocity: "SKU velocity",
    affinity: "SKU affinity",
  };
  const saveVersion = useRef(0);
  const skipInitialSave = useRef(false);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const saveNow = async () => {
    clearTimeout(autosaveTimer.current);
    const revision = ++saveVersion.current;
    await api(`/api/workspaces/${workspaceId}`, {
      method: "PUT",
      body: JSON.stringify({ ...workspace, _save_revision: revision }),
    });
    return revision;
  };
  const openSavedWorkspace = async (id: string) => {
    await saveNow();
    const saved = await api(`/api/workspaces/${id}`);
    if (!saved.project)
      throw new Error("This workspace has no warehouse configuration yet");
    saveVersion.current = Number(saved._save_revision || 0);
    skipInitialSave.current = true;
    localStorage.setItem("layout-generator-workspace", id);
    setWorkspaceId(id);
    setWorkspace({
      ...blank(),
      ...restorePlanningAttributes(saved),
      settings: { ...defaultSettings, ...saved.settings },
    });
    setArea(saved.step === 1 ? "history" : "planning");
    setHistoryView("prepare");
  };
  const w = workspace,
    step = w.step;
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let id = localStorage.getItem("layout-generator-workspace");
      let saved: Row | null = null;
      if (id)
        try {
          saved = await api(`/api/workspaces/${id}`);
        } catch {}
      if (!id || !saved) {
        const created = await api("/api/workspaces", { method: "POST" });
        id = created.id;
        localStorage.setItem("layout-generator-workspace", id!);
      }
      if (cancelled) return;
      setWorkspaceId(id!);
      saveVersion.current = Number(saved?._save_revision ?? 0);
      skipInitialSave.current = Boolean(saved?.project);
      if (saved?.project)
        setWorkspace({
          ...blank(),
          ...restorePlanningAttributes(saved),
          settings: { ...defaultSettings, ...saved.settings },
        } as Workspace);
      setReady(true);
    })().catch((e) => {
      setError(e.message);
      setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!ready || !workspaceId) return;
    if (skipInitialSave.current) {
      skipInitialSave.current = false;
      return;
    }
    setSaveStatus("Saving…");
    const timer = (autosaveTimer.current = setTimeout(() => {
      const revision = ++saveVersion.current;
      api(`/api/workspaces/${workspaceId}`, {
        method: "PUT",
        body: JSON.stringify({ ...w, _save_revision: revision }),
      })
        .then(() => {
          if (revision !== saveVersion.current) return;
          setSaveStatus("Saved locally");
          setLastSaved(
            new Date().toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            }),
          );
        })
        .catch((e) => {
          if (revision !== saveVersion.current) return;
          setSaveStatus("Save failed");
          setError(`The workspace could not be saved: ${e.message}`);
        });
    }, 700));
    return () => clearTimeout(timer);
  }, [w, workspaceId, ready]);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    setGeometryUpdating(true);
    const abort = new AbortController();
    const timer = setTimeout(() => {
      api("/api/geometry", {
        method: "POST",
        body: JSON.stringify({ project: w.project }),
        signal: abort.signal,
      })
        .then((result) => {
          if (!cancelled) {
            setGeometry(result);
            setGeometryError("");
          }
        })
        .catch((e) => {
          if (!cancelled && e.name !== "AbortError")
            setGeometryError(e.message);
        })
        .finally(() => {
          if (!cancelled) setGeometryUpdating(false);
        });
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      abort.abort();
    };
  }, [w.project, ready]);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);
  useEffect(() => {
    if (help) helpRef.current?.showModal();
    else helpRef.current?.close();
  }, [help]);
  const merge = useMemo(() => {
    try {
      return { rows: mergeRows(w.velocity, w.stock, w.attributes), error: "" };
    } catch (e) {
      return { rows: [], error: (e as Error).message };
    }
  }, [w.velocity, w.stock, w.attributes]);
  const rows = merge.rows;
  const hierarchyAttributes = useMemo(() => {
    // Include demand rows missing from the CSV so gaps are visible in preview.
    const values = { ...w.attributes };
    for (const row of rows) values[row.sku] = row.sku_requirements;
    return values;
  }, [w.attributes, rows]);
  const demandDateError = w.orders
    ? dateRangeError(w.settings, {
        date_start: w.orders.date_start,
        date_end: w.orders.date_end,
      })
    : "";
  const stockRows = useMemo(
    () => stockTableRows(w.stock, w.velocity),
    [w.stock, w.velocity],
  );
  const stockValid =
    rows.length > 0 &&
    !w.stockStale &&
    w.stock.length > 0 &&
    rows.every(
      (r) =>
        r.required_slots !== undefined &&
        r.required_slots !== null &&
        r.required_slots !== "" &&
        r.total_required_ea !== undefined &&
        r.total_slotted_ea !== undefined &&
        Number.isFinite(Number(r.required_slots)) &&
        Number(r.required_slots) >= 0 &&
        Number(r.total_slotted_ea) >= Number(r.total_required_ea),
    );
  const warehouseValid = Boolean(
    geometry?.summary.rack_count &&
      geometry?.summary.workstation_count &&
      !geometry.racks.some((r: Row) => r.zone === null) &&
      !geometryUpdating &&
      !geometryError && !hierarchyErrors(w.project).length,
  );
  const activeStores: string[] = w.analysis?.stores ?? w.orders?.stores ?? [];
  const mappingValid =
    w.settings.strategy !== "abc_affinity" ||
    geometry?.summary.workstation_count === 1 ||
    Boolean(
      activeStores.length &&
        activeStores.every(
          (store: string) =>
            Object.hasOwn(w.settings.store_workstation_mapping, store) &&
            Object.hasOwn(
              geometry?.stations ?? {},
              w.settings.store_workstation_mapping[store],
            ),
        ),
    );
  const prerequisites = [
    warehouseValid,
    w.velocity.length > 0 && !w.demandStale,
    stockValid,
    Boolean(w.result),
    Boolean(w.result),
  ];
  const canGenerate =
    warehouseValid &&
    w.velocity.length > 0 &&
    !w.demandStale &&
    !demandDateError &&
    stockValid &&
    !merge.error &&
    mappingValid &&
    (w.settings.strategy !== "abc_affinity" || Boolean(w.orders));
  const estimatedLoads = rows.reduce(
    (sum, r) =>
      sum +
      (Number(r.total_slotted_ea) > 0
        ? Math.ceil(
            Number(r.required_slots ?? 0) /
              Math.max(1, Number(r.slots_per_unit || 1)),
          )
        : 0),
    0,
  );
  const patch = (values: Partial<Workspace>) =>
    setWorkspace((current) => ({ ...current, ...values }));
  const go = (next: number) => {
    const needsReview =
      workspace.velocity.length > 0 &&
      incompleteSkus(workspace.velocity, workspace.attributes).length > 0 &&
      workspace.preparationAcknowledged !==
        preparationKey(
          workspace.velocity,
          workspace.attributes,
          workspace.settings,
        );
    if (next === 1 || needsReview) {
      if (next === 1) setError("");
      setArea("history");
      setHistoryView("prepare");
      if (needsReview && next !== 1)
        setError(
          "Review incomplete SKU data, then save corrections or choose Proceed without changes.",
        );
      setTimeout(() => titleRef.current?.focus(), 0);
      return;
    }
    setArea("planning");
    patch({ step: Math.max(0, Math.min(4, next)) });
    setError("");
    setTimeout(() => titleRef.current?.focus(), 0);
  };
  const changeSettings = (values: Partial<Settings>) =>
    setWorkspace((current) => {
      const demand = Object.keys(values).some((k) =>
          ["start_date", "end_date", "a_limit", "b_limit"].includes(k),
        ),
        stock =
          demand ||
          Object.keys(values).some((k) =>
            ["minimum_stock_days", "buffer_stock_days"].includes(k),
          );
      return {
        ...current,
        settings: { ...current.settings, ...values },
        result: null,
        demandStale: current.demandStale || demand,
        stockStale: current.stockStale || (stock && current.stock.length > 0),
      };
    });
  const changeProject = (project: Row) =>
    setWorkspace((current) => {
      const physical =
        stockGeometryKey(project) !== stockGeometryKey(current.project);
      return {
        ...current,
        project,
        name: project.grid.map_name || current.name,
        // Changing Level 1 changes which loads can share a rack.
        stockResult: physical
          ? null
          : current.stockResult && stockGroupingKey(project) !== stockGroupingKey(current.project)
            ? { ...current.stockResult, combinations: null, sizing: null }
            : current.stockResult,
        result: null,
        stockStale: current.stockStale || (physical && current.stock.length > 0),
      };
    });
  const run = async <T,>(
    label: string,
    action: (progress: (text: string, id: string) => void) => Promise<T>,
  ) => {
    setBusy({ label, text: "Starting…", id: "" });
    setError("");
    try {
      return await action((text, id) => setBusy({ label, text, id }));
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const setSkuAttributes = (attributes: Record<string, Row>, source: string) =>
    patch({
      velocity: applySkuAttributes(w.velocity, attributes, w.attributes),
      stockResult: null,
      attributes,
      project: discoverZoneAttributes(w.project, attributes, source),
      stockStale: w.stock.length > 0,
      result: null,
    });
  const sizeStock = (project: Row, progress: (text: string, id: string) => void) =>
    engine(
      {
        command: "stock",
        orders_id: w.orders!.id,
        project,
        attributes: w.attributes,
        settings: w.settings,
      },
      progress,
    );
  const importFile = (file: File, kind: string) =>
    void run(`Import ${kind}`, async (progress) => {
      const result = await upload(file, kind, progress);
      if (kind === "grid") {
        const imported = importPlanningGrid(result.data, w.project, w.attributes);
        // Recalculate only native estimates. User-supplied stock stays explicit.
        const resize =
          w.stockResult && w.orders && !w.stockStale && !w.demandStale &&
          (!w.stockResult.combinations ||
            stockGeometryKey(imported) !== stockGeometryKey(w.project) ||
            stockGroupingKey(imported) !== stockGroupingKey(w.project));
        const sized = resize ? await sizeStock(imported, progress) : null;
        changeProject(imported);
        if (sized) patch({ stock: sized.rows, stockResult: sized, stockStale: false });
        setSelected("");
      }
      if (kind === "orders")
        patch({
          orders: result,
          velocity: [],
          stock: [],
          analysis: null,
          stockResult: null,
          result: null,
          demandStale: false,
          stockStale: false,
          settings: {
            ...w.settings,
            start_date: "",
            end_date: "",
            store_workstation_mapping: {},
          },
        });
      if (kind === "velocity")
        patch({
          velocity: applySkuAttributes(result.rows, w.attributes),
          analysis: null,
          result: null,
          demandStale: false,
          stockStale: w.stock.length > 0,
        });
      if (kind === "stock")
        patch({
          stock: result.rows,
          stockResult: null,
          result: null,
          stockStale: false,
        });
      if (kind === "attributes")
        setSkuAttributes(result.attributes, file.name);
      if (kind === "mapping") {
        let mapping = result.data;
        mapping =
          mapping.store_workstation_mapping ??
          mapping.affinity_configuration?.store_workstation_mapping ??
          mapping.summary?.affinity_tuning?.store_workstation_mapping ??
          mapping;
        if (
          !mapping ||
          typeof mapping !== "object" ||
          Array.isArray(mapping) ||
          Object.values(mapping).some((v) => typeof v !== "string")
        )
          throw new Error(
            "Mapping must be an object of store IDs to workstation IDs",
          );
        changeSettings({ store_workstation_mapping: mapping });
      }
      if (kind === "reference") {
        patch({ reference: result });
        if (w.result)
          setReferenceComparison(
            await api("/api/compare", {
              method: "POST",
              body: JSON.stringify({
                layout: w.result,
                reference_id: result.id,
              }),
            }),
          );
      }
      if (kind === "session") {
        const issue = hierarchyErrors(result.data.project)[0];
        if (issue) throw new Error(issue);
        setOperationsOpened(false);
        setArea("history");
        setHistoryView("prepare");
        patch({
          ...blank(),
          ...restorePlanningAttributes(result.data),
          settings: { ...defaultSettings, ...result.data.settings },
          step: 2,
        });
        setReferenceComparison(null);
      }
    });
  const analyze = () =>
    void run("Analyze demand", async (progress) => {
      const result = await engine(
        { command: "analyze", orders_id: w.orders!.id, settings: w.settings },
        progress,
      );
      patch({
        analysis: {
          ...result,
          rows: applySkuAttributes(result.rows, w.attributes),
        },
        velocity: applySkuAttributes(result.rows, w.attributes),
        stock: [],
        stockResult: null,
        result: null,
        demandStale: false,
        stockStale: false,
      });
    });
  const calculate = () =>
    void run("Calculate stock", async (progress) => {
      const result = await sizeStock(w.project, progress);
      patch({
        stock: result.rows,
        stockResult: result,
        stockStale: false,
        result: null,
      });
    });
  const generate = () =>
    void run("Generate layout", async (progress) => {
      patch({ step: 4 });
      const result = await engine(
        {
          command: "generate",
          project: w.project,
          sku_rows: rows,
          orders_id:
            w.settings.strategy === "abc_affinity" ? w.orders?.id : undefined,
          settings: w.settings,
          reference_id: w.reference?.id,
        },
        progress,
      );
      patch({ result });
      setReferenceComparison(result.comparison ?? null);
    });
  const openExample = (kind: string) =>
    void run("Open warehouse example", async () => {
      patch(exampleWorkspace(await api(`/api/examples/${kind}`)));
      setSelected("");
      setReferenceComparison(null);
    });
  const exportWorkspace = () =>
    void run("Export workspace", async () => {
      download(
        `${w.name.replace(/[^a-z0-9_-]/gi, "_")}.layout-project.json`,
        JSON.stringify(
          await api("/api/export-workspace", {
            method: "POST",
            body: JSON.stringify(w),
          }),
        ),
      );
    });
  const inspection =
    w.result?.assignments?.filter((r: Row) => r.rack_id === selected) ?? [];
  const classes =
    w.analysis?.summary?.classes ??
    w.velocity.reduce(
      (acc: Row, r: Row) => ({
        ...acc,
        [r.velocity_class]: (acc[r.velocity_class] ?? 0) + 1,
      }),
      {},
    );
  const slotsPerRack = (w.project.storage_layout?.levels_per_rack ?? 3) *
    (w.project.storage_layout?.slots_per_level ?? 4);
  const sizing = !w.stockStale && !w.demandStale && w.stockResult?.combinations &&
    w.stockResult.sizing?.same_sku_limit === w.settings.maximum_same_sku_slots_per_rack
    ? w.stockResult.sizing : undefined;
  const comparison = referenceComparison ?? w.result?.comparison;

  if (!ready)
    return (
      <div className="boot">
        <div className="brand-mark">
          <Boxes size={23} />
        </div>
        <LoaderCircle className="spin" />
        <p>Opening your warehouse workspace…</p>
      </div>
    );
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to workspace
      </a>
      <aside className="sidebar">
        <a
          className="brand"
          aria-label="Layout Generator"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            go(2);
          }}
        >
          <span className="brand-mark">
            <Boxes size={23} />
          </span>
          <span>
            layout<span className="brand-light">generator</span>
          </span>
        </a>
        <div className="sidebar-label">YOUR WORKSPACE</div>
        <button className="workspace-switch" onClick={() => setHelp(true)}>
          <span className="warehouse-icon">
            <Grid3X3 size={19} />
          </span>
          <span>
            <strong>{w.name}</strong>
            <small>
              {w.example ? "Existing warehouse example" : "Warehouse project"}
            </small>
          </span>
          <ChevronDown size={14} />
        </button>
        <div className="sidebar-label workflow-label">
          HISTORICAL DATA & ANALYSIS
        </div>
        <nav
          aria-label="Historical data and analysis"
          className="operations-nav"
        >
          {Object.entries(historyNames).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`step-link ${area === "history" && historyView === key ? "current" : ""}`}
              aria-pressed={area === "history" && historyView === key}
              onClick={() => {
                setArea("history");
                setHistoryView(key);
                setError("");
                setTimeout(() => titleRef.current?.focus(), 0);
              }}
            >
              <span className="step-number">
                <span aria-hidden="true">
                  {key === "affinity" ? (
                    <Network size={17} />
                  ) : key === "prepare" ? (
                    <Database size={17} />
                  ) : (
                    <ChartNoAxesCombined size={17} />
                  )}
                </span>
              </span>
              <span>
                <strong>{label}</strong>
                <small>
                  {key === "prepare"
                    ? "Import, review & complete"
                    : key === "velocity"
                      ? "Demand & ABC classification"
                      : "Explore co-order groups"}
                </small>
              </span>
            </button>
          ))}
        </nav>
        <div className="sidebar-label workflow-label">GENERATION WORKFLOW</div>
        <nav aria-label="Layout generation steps">
          {generationSteps.map((i, position) => {
            const s = steps[i];
            return (
              <button
                key={s.name}
                aria-current={
                  area === "planning" && step === i ? "step" : undefined
                }
                className={`step-link ${area === "planning" && step === i ? "current" : ""}`}
                aria-label={`Step ${position + 1}: ${s.name}`}
                onClick={() => go(i)}
              >
                <span
                  className={`step-number ${prerequisites[i] ? "done" : ""}`}
                >
                  {prerequisites[i] ? (
                    <Check size={14} />
                  ) : (
                    String(position + 1).padStart(2, "0")
                  )}
                </span>
                <span>
                  <strong>{s.name}</strong>
                  <small>{s.detail}</small>
                </span>
                {area === "planning" && step === i && (
                  <span className="active-dot" />
                )}
              </button>
            );
          })}
        </nav>
        <div className="sidebar-label operations-label">
          WAREHOUSE MANAGEMENT
        </div>
        <nav
          className="operations-nav"
          aria-label="Data and inventory management"
        >
          <button
            type="button"
            aria-label="Data & inventory"
            title="Data & inventory"
            className={`step-link ${area === "management" ? "current" : ""}`}
            aria-pressed={area === "management"}
            onClick={() => {
              setArea("management");
              setError("");
              setTimeout(() => titleRef.current?.focus(), 0);
            }}
          >
            <span className="step-number">
              <Database size={17} aria-hidden="true" />
            </span>
            <span>
              <strong>Data & inventory</strong>
              <small>Records, releases & API</small>
            </span>
          </button>
          <button type="button" aria-label="Reslotting" title="Reslotting"
            className={`step-link ${area === "reslotting" ? "current" : ""}`}
            aria-pressed={area === "reslotting"} onClick={openReslotting}>
            <span className="step-number"><RefreshCw size={17} aria-hidden="true" /></span>
            <span><strong>Reslotting</strong><small>Review changes & replay</small></span>
          </button>
        </nav>
        <nav className="operations-nav" aria-label="Inventory tools">
          <button
            type="button"
            className={`step-link ${area === "amr" ? "current" : ""}`}
            aria-pressed={area === "amr"}
            onClick={() => {
              setArea("amr");
              setError("");
              setTimeout(() => titleRef.current?.focus(), 0);
            }}
          >
            <span className="step-number"><Activity size={17} aria-hidden="true" /></span>
            <span><strong>AMR simulation</strong><small>Robot and rack movement</small></span>
          </button>
          <button
            type="button"
            aria-label="ASRS simulation"
            title="ASRS simulation"
            className={`step-link ${area === "simulation" ? "current" : ""}`}
            aria-pressed={area === "simulation"}
            onClick={() => {
              setArea("simulation");
              setSimulationOpened(true);
              setError("");
              setTimeout(() => titleRef.current?.focus(), 0);
            }}
          >
            <span className="step-number">
              <Activity size={17} aria-hidden="true" />
            </span>
            <span>
              <strong>ASRS simulation</strong>
              <small>Manual & ASRS tote flow</small>
            </span>
          </button>
          <button
            type="button"
            aria-label="Layout scenarios"
            title="Layout scenarios"
            className={`step-link ${area === "operations" ? "current" : ""}`}
            aria-pressed={area === "operations"}
            onClick={() => {
              setArea("operations");
              setOperationsOpened(true);
              setError("");
              setTimeout(() => titleRef.current?.focus(), 0);
            }}
          >
            <span className="step-number">
              <PackageCheck size={17} aria-hidden="true" />
            </span>
            <span>
              <strong>Layout scenarios</strong>
              <small>Locate, rank & trial swaps</small>
            </span>
          </button>
        </nav>
        <div className="sidebar-guidance">
          <div className="guidance-icon">
            <Workflow size={19} />
          </div>
          <h3>Good inputs. Better layouts.</h3>
          <p>
            Follow the sequence to keep demand, capacity and placement rules in
            sync.
          </p>
          <button onClick={() => setHelp(true)}>
            How it works <ArrowRight size={13} />
          </button>
        </div>
        <div className="sidebar-bottom">
          <span className="status-dot" />
          <span>{saveStatus}</span>
          {lastSaved && <small>{lastSaved}</small>}
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <span>Workspace</span>
            <span>/</span>
            <strong>
              {area === "amr"
                ? "AMR simulation"
                : area === "simulation"
                ? "ASRS simulation"
                : area === "reslotting" ? "Reslotting"
                : area === "management"
                  ? "Data & inventory"
                  : area === "operations"
                    ? "Layout scenarios"
                    : area === "history"
                      ? historyNames[historyView]
                      : steps[step].name}
            </strong>
          </div>
          <div className="top-actions">
            <button
              className="button button-small"
              aria-label="New workspace"
              disabled={!!busy}
              onClick={() => {
                if (
                  window.confirm(
                    "Start a new warehouse workspace? Export the current workspace first if you want a separate copy.",
                  )
                ) {
                  setWorkspace(blank());
                  setOperationsOpened(false);
                  setArea("history");
                  setHistoryView("prepare");
                  setGeometry(null);
                  setSelected("");
                }
              }}
            >
              <Plus size={15} />
              <span>New workspace</span>
            </button>
            <UploadButton
              label="Open"
              accept=".json"
              small
              disabled={!!busy}
              onFile={(f) => importFile(f, "session")}
            />
            <button
              className="button button-small"
              aria-label="Save workspace copy"
              disabled={!!busy}
              onClick={exportWorkspace}
            >
              <Save size={15} />
              <span>Save copy</span>
            </button>
            <button
              className="icon-button"
              aria-label="Workflow help"
              onClick={() => setHelp(true)}
            >
              <CircleHelp size={19} />
            </button>
          </div>
        </header>
        <main id="main-content" className="main-content">
          {area !== "reslotting" && <WindowNotice open={system => {
            setTestSystem(system);
            openReslotting();
          }} />}
          <div
            className={`page-intro ${area === "simulation" ? "simulation-intro" : ""}`}
          >
            <div>
              {area !== "amr" && <div className="eyebrow">
                {area === "history" ? (
                  "HISTORICAL DATA & ANALYSIS"
                ) : area === "simulation" ? (
                  "ASRS SIMULATION"
                ) : area === "management" || area === "reslotting" ? (
                  "WAREHOUSE MANAGEMENT"
                ) : area === "operations" ? (
                  "LAYOUT SCENARIOS"
                ) : (
                  <>
                    STEP {String(generationIndex + 1).padStart(2, "0")}{" "}
                    <span>/ 04</span>
                  </>
                )}
              </div>}
              <h1 ref={titleRef} tabIndex={-1}>
                {area === "amr"
                  ? "AMR simulation"
                  : area === "history"
                  ? historyNames[historyView]
                  : area === "simulation"
                    ? "ASRS simulation"
                    : area === "reslotting" ? "Layout reslotting"
                    : area === "management"
                      ? "Prepare data. Publish with confidence."
                      : area === "operations"
                        ? "Inspect inventory. Test position changes."
                        : headings[step][0]}
              </h1>
              {area !== "amr" && <p>
                {area === "history"
                  ? "Prepare historical demand, explore SKU relationships and resolve missing data before warehouse generation."
                  : area === "simulation"
                    ? "Watch the warehouse and follow task progress in real time."
                    : area === "reslotting" ? "Generate suggestions from the latest order history, review the changes and approve the layout."
                    : area === "management"
                      ? "Manage warehouse records and operational stock, then provide versioned data to external systems."
                      : area === "operations"
                        ? "Locate stock, estimate handling-unit movements and try validated swaps in a separate scenario."
                        : headings[step][1]}
              </p>}
            </div>
            {area !== "amr" && area !== "simulation" && area !== "reslotting" && area !== "history" && (
              <div className="intro-right">
                <Badge tone={w.result ? "green" : ""}>
                  {w.result ? (
                    <>
                      <CircleCheck size={12} />
                      Layout generated
                    </>
                  ) : (
                    <>
                      <CircleDashed size={12} />
                      Configuration
                    </>
                  )}
                </Badge>
                <span>{w.name}</span>
              </div>
            )}
          </div>
          {area === "planning" && w.example && step === 2 && (
            <div className="example-banner">
              <FolderOpen size={17} />
              <span>
                <strong>Your existing warehouse, ready to explore.</strong>{" "}
                Using the copied{" "}
                {(w.project.storage_layout.system_type ?? "AMR") === "AMR"
                  ? "AMR"
                  : "ASRS"}{" "}
                grid, SKU attributes and saved stock inputs.
              </span>
              <select
                aria-label="Choose existing example"
                value={
                  (w.project.storage_layout.system_type ?? "AMR") === "AMR"
                    ? "amr"
                    : "asrs"
                }
                disabled={!!busy}
                onChange={(e) => openExample(e.target.value)}
              >
                <option value="amr">AMR warehouse</option>
                <option value="asrs">ASRS warehouse</option>
              </select>
            </div>
          )}
          {(error || merge.error || geometryError) && (
            <div
              role="alert"
              tabIndex={-1}
              ref={errorRef}
              className="notice error"
            >
              <TriangleAlert size={18} />
              <div>
                <strong>There is a problem to resolve</strong>
                <p>{error || merge.error || geometryError}</p>
              </div>
              {error && (
                <button
                  className="icon-button"
                  aria-label="Dismiss error"
                  onClick={() => setError("")}
                >
                  <X size={17} />
                </button>
              )}
            </div>
          )}
          {busy && (
            <div className="notice progress" role="status" aria-live="polite">
              <LoaderCircle className="spin" size={19} />
              <div>
                <strong>{busy.label}</strong>
                <p>{busy.text}</p>
              </div>
              <button
                className="button button-small"
                disabled={!busy.id}
                onClick={() => {
                  if (busy.id)
                    void api(`/api/jobs/${busy.id}`, { method: "DELETE" });
                }}
              >
                Cancel
              </button>
            </div>
          )}
          <fieldset className="workspace-fieldset" disabled={!!busy}>
            {area === "history" && (
              <HistoricalData
                key={workspaceId}
                view={historyView}
                workspace={w}
                busy={!!busy}
                onImport={importFile}
                onSettings={changeSettings}
                onAnalyze={analyze}
                onContinue={(acknowledged) => {
                  patch({ preparationAcknowledged: acknowledged, step: 2 });
                  setArea("planning");
                  setError("");
                  setTimeout(() => titleRef.current?.focus(), 0);
                }}
                onGraph={async (settings) => {
                  const value = await run("Load SKU affinity", (progress) =>
                    engine(
                      {
                        command: "analyze",
                        orders_id: w.orders!.id,
                        settings: { ...w.settings, ...settings },
                      },
                      progress,
                    ),
                  );
                  if (value)
                    patch({
                      analysis: {
                        ...w.analysis,
                        affinity_graph: value.affinity_graph,
                      },
                    });
                  return value?.affinity_graph;
                }}
                onSaveSku={async (sku, values, masterRevision) => {
                  let failure: unknown;
                  const value = await run("Save SKU details", async () => {
                    try {
                      const revision = await saveNow();
                      return await api(
                        `/api/manage/workspaces/${workspaceId}/sku-details`,
                        {
                          method: "POST",
                          body: JSON.stringify({
                            sku,
                            values,
                            master_revision: masterRevision,
                            workspace_revision: revision,
                          }),
                        },
                      );
                    } catch (e) {
                      failure = e;
                      throw e;
                    }
                  });
                  if (!value)
                    throw (
                      failure || new Error("SKU details could not be saved")
                    );
                  setSaveStatus("Saved locally");
                  saveVersion.current = value._save_revision;
                  skipInitialSave.current = true;
                  setWorkspace(restorePlanningAttributes(value as Workspace));
                  return true;
                }}
              />
            )}
            {area === "planning" && (
              <>
                {step === 0 && (
                  <WarehouseStep
                    sameSkuLimit={w.settings.maximum_same_sku_slots_per_rack}
                    sizing={sizing}
                    attributes={hierarchyAttributes}
                    stock={w.stock}
                    stockValid={stockValid}
                    missing={incompleteSkus(w.velocity,w.attributes).length}
                    profileCount={Object.keys(w.attributes).length}
                    stockStale={w.stockStale}
                    onPrepare={()=>go(1)}
                    onStock={() => go(2)}
                    updating={geometryUpdating}
                    invalid={!!geometryError}
                    project={w.project}
                    geometry={geometry}
                    onChange={changeProject}
                    onImport={importFile}
                    selected={selected}
                    onSelect={setSelected}
                    disabled={!!busy}
                    onError={setError}
                  />
                )}
                {step === 2 && (
                  <div className="step-columns">
                    <div className="primary-column">
                      <StorageSettings project={w.project} onChange={changeProject} onError={setError} />
                      <Panel
                        title="Stock coverage"
                        subtitle="Calculate the stock that needs a physical home in this layout."
                        action={
                          <UploadButton
                            small
                            label="Import stock CSV"
                            accept=".csv"
                            onFile={(f) => importFile(f, "stock")}
                          />
                        }
                      >
                        <div className="form-grid columns-3">
                          <Field
                            label="Minimum stock (days)"
                            hint="At least one day of demand."
                          >
                            <input
                              type="number"
                              min="1"
                              step="1"
                              value={w.settings.minimum_stock_days}
                              onChange={(e) =>
                                changeSettings({
                                  minimum_stock_days: Number(e.target.value),
                                })
                              }
                            />
                          </Field>
                          <Field
                            label="Buffer stock (days)"
                            hint="Additional demand coverage."
                          >
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={w.settings.buffer_stock_days}
                              onChange={(e) =>
                                changeSettings({
                                  buffer_stock_days: Number(e.target.value),
                                })
                              }
                            />
                          </Field>
                          <div className="coverage-preview">
                            <strong>
                              {w.settings.minimum_stock_days +
                                w.settings.buffer_stock_days}
                              <span>days</span>
                            </strong>
                            <small>Total coverage</small>
                          </div>
                        </div>
                        <div className="formula">
                          Required EA = ceil(average daily demand × total
                          coverage)
                          <br />
                          <span>
                            Round to complete purchasing units before
                            calculating physical loads.
                          </span>
                        </div>
                        <div className="section-row">
                          <p className="muted">
                            {geometry?.summary.rack_count
                              ? `${count(geometry.summary.capacity)} slots available in the current grid.`
                              : "You can size stock before adding any racks."}
                          </p>
                          <button
                            className="button primary"
                            disabled={
                              !w.orders ||
                              !w.velocity.length ||
                              w.demandStale ||
                              !!demandDateError
                            }
                            onClick={calculate}
                          >
                            <Boxes size={16} />
                            Calculate requirements
                          </button>
                        </div>
                        {!w.orders && (
                          <p className="muted">
                            Import order history to recalculate, or use a
                            complete stock CSV.
                          </p>
                        )}
                        {w.stockStale && (
                          <div className="inline-warning">
                            <RefreshCw size={15} />
                            Stock or physical inputs changed. Recalculate or
                            import matching stock requirements.
                          </div>
                        )}
                        {w.stock.length > 0 && (
                          <>
                            <StockSizing
                              sizing={sizing}
                              stock={w.stock}
                              slotsPerRack={slotsPerRack}
                              hasLevels={!!w.project.attribute_hierarchy?.length}
                              canCalculate={!!w.orders}
                              stale={w.stockStale || w.demandStale}
                            />
                            <Table
                              rows={stockRows}
                              searchable
                              label="Stock requirements"
                              filters={stockFilters(stockRows)}
                              sortable
                              empty="No stock requirements match your search and filters."
                              columns={[
                                { key: "sku", label: "SKU" },
                                {
                                  key: "velocity_class",
                                  label: "ABC",
                                  render: (v) =>
                                    v ? (
                                      <Badge tone={`class-${v}`}>{v}</Badge>
                                    ) : (
                                      "—"
                                    ),
                                },
                                {
                                  key: "total_required_ea",
                                  label: "Required EA",
                                },
                                {
                                  key: "total_slotted_ea",
                                  label: "Slotted EA",
                                },
                                { key: "units_per_slot", label: "EA / cell" },
                                { key: "required_slots", label: "Cells" },
                                {
                                  key: "rack_calculation_status",
                                  label: "Physical data",
                                  render: (v) => (
                                    <Badge
                                      tone={
                                        String(v).includes("UNVERIFIED")
                                          ? "amber"
                                          : String(v) === "ITEM_DOES_NOT_FIT"
                                            ? "red"
                                            : "green"
                                      }
                                    >
                                      {String(v)
                                        .replace("CALCULATED", "Sized")
                                        .replaceAll("_", " ")
                                        .toLowerCase()}
                                    </Badge>
                                  ),
                                },
                              ]}
                            />
                            <button
                              className="text-button"
                              onClick={() =>
                                download(
                                  "minimum_stock_requirements.csv",
                                  csvString(
                                    w.stock.map(
                                      ({ sku_requirements, ...row }) => row,
                                    ),
                                  ),
                                  "text/csv",
                                )
                              }
                            >
                              <Download size={13} />
                              Export stock CSV
                            </button>
                          </>
                        )}
                      </Panel>
                      {sizing && w.stockResult && w.stockResult.combinations?.length > 0 && (
                        <Panel
                          title="Attribute combination requirements"
                          subtitle="Each final branch uses separate racks here. The minimum above allows branches to share within a zone."
                        >
                          <Table
                            rows={w.stockResult.combinations}
                            label="Attribute combinations"
                            searchable
                            sortable
                            columns={[
                              {
                                key: "attribute_combination",
                                label: "Storage profile",
                              },
                              { key: "sku_count", label: "SKUs" },
                              { key: "required_slots", label: "Cells" },
                              { key: "required_racks", label: "Racks", render: (_, row) => rackTotal(row) },
                              {
                                key: "minimum_proven",
                                label: "Minimum",
                                render: (v) => (
                                  <Badge tone={v ? "green" : "amber"}>
                                    {v
                                      ? "Exact"
                                      : "Range"}
                                  </Badge>
                                ),
                              },
                            ]}
                          />
                        </Panel>
                      )}
                    </div>
                    <aside className="secondary-column">
                      <Panel
                        title="Attribute hierarchy"
                        subtitle="Review suggested levels before assigning zones."
                      >
                        <LayoutAttributes
                          project={w.project}
                          attributes={hierarchyAttributes}
                          profileCount={Object.keys(w.attributes).length}
                          stock={w.stockStale ? [] : w.stock}
                          geometry={geometry}
                          onChange={changeProject}
                          disabled={!!busy}
                          onPrepare={() => go(1)}
                        />
                      </Panel>
                      <div className="subtle-card amber">
                        <TriangleAlert size={20} />
                        <h3>Incomplete SKU measurements</h3>
                        <p>
                          The stock list includes incomplete SKUs. Attribute
                          capacity and slotting require positive length, width,
                          height and weight.
                        </p>
                      </div>
                    </aside>
                  </div>
                )}
                {step === 3 && (
                  <div className="step-columns">
                    <div className="primary-column">
                      <Panel
                        title="Placement strategy"
                        subtitle="Both strategies apply the same physical and inventory constraints."
                      >
                        <div className="strategy-grid">
                          {[
                            {
                              id: "basic",
                              name: "Basic ABC",
                              tag: "Demand priority",
                              icon: ChartNoAxesCombined,
                              description:
                                "Place high-frequency SKUs near workstations. Keep compatible racks full and consolidate copies of each SKU.",
                            },
                            {
                              id: "abc_affinity",
                              name: "Affinity",
                              tag: "Co-order grouping",
                              icon: Workflow,
                              description:
                                "Pack complete store/day orders together, then improve rack positions and feasible multi-SKU bundles.",
                            },
                          ].map((s) => (
                            <button
                              className={`strategy-card ${w.settings.strategy === s.id ? "chosen" : ""}`}
                              key={s.id}
                              onClick={() =>
                                changeSettings({
                                  strategy: s.id as Settings["strategy"],
                                })
                              }
                              aria-pressed={w.settings.strategy === s.id}
                            >
                              <div className="strategy-top">
                                <span className="strategy-icon">
                                  <s.icon size={22} />
                                </span>
                                <span className="radio-indicator">
                                  {w.settings.strategy === s.id && <span />}
                                </span>
                              </div>
                              <h3>{s.name}</h3>
                              <span className="strategy-tag">{s.tag}</span>
                              <p>{s.description}</p>
                            </button>
                          ))}
                        </div>
                      </Panel>
                      <Panel
                        title="Allocation rules"
                        subtitle="These settings apply consistently across both strategies."
                      >
                        <div className="form-grid">
                          <Field
                            label="Maximum same-SKU cells per rack"
                            hint="Counts physical occupied cells, including multi-cell footprints."
                          >
                            <input
                              type="number"
                              min="1"
                              max="256"
                              value={w.settings.maximum_same_sku_slots_per_rack}
                              onChange={(e) =>
                                changeSettings({
                                  maximum_same_sku_slots_per_rack: Number(
                                    e.target.value,
                                  ),
                                })
                              }
                            />
                          </Field>
                          <div className="rule-description">
                            <Boxes size={20} />
                            <span>
                              A maximum, rather than a target. Lower values
                              spread inventory copies across more racks.
                            </span>
                          </div>
                        </div>
                        <label className="checkbox-card">
                          <input
                            type="checkbox"
                            checked={w.settings.zone_workload_enabled}
                            onChange={(e) =>
                              changeSettings({
                                zone_workload_enabled: e.target.checked,
                              })
                            }
                          />
                          <span>
                            <strong>Balance workload across zones</strong>
                            <small>
                              Use fixed zone capacities and quantity-weighted
                              demand. Affinity refinement also checks
                              complete-order rack visits.
                            </small>
                          </span>
                        </label>
                        <label className="checkbox-card">
                          <input
                            type="checkbox"
                            checked={w.settings.ergonomic_weight_heuristic}
                            onChange={(e) =>
                              changeSettings({
                                ergonomic_weight_heuristic: e.target.checked,
                              })
                            }
                          />
                          <span>
                            <strong>
                              Prefer ergonomic levels for known item weights
                            </strong>
                            <small>
                              Middle levels are a preference. Required levels
                              for overweight inventory remain mandatory.
                            </small>
                          </span>
                        </label>
                        <div className="quiet-note">
                          <ShieldCheck size={17} />
                          <p>
                            Unique cells, known physical fit, configured
                            attributes, contiguous footprints and whole-rack
                            weight are always enforced.
                          </p>
                        </div>
                      </Panel>
                      {w.settings.strategy === "abc_affinity" && (
                        <Panel
                          title="Store-to-workstation assignments"
                          subtitle="Affinity uses fixed assignments. It never silently reallocates stores."
                          action={
                            <UploadButton
                              small
                              label="Import mapping"
                              accept=".json"
                              onFile={(f) => importFile(f, "mapping")}
                            />
                          }
                        >
                          {w.orders ? (
                            <>
                              <div className="section-row">
                                <p className="muted">
                                  {activeStores.length} stores ·{" "}
                                  {Object.keys(geometry?.stations ?? {}).length}{" "}
                                  stations
                                </p>
                                <button
                                  className="button button-small"
                                  onClick={() => {
                                    const stations = Object.keys(
                                      geometry?.stations ?? {},
                                    ).sort();
                                    if (!stations.length) return;
                                    const mapping: Record<string, string> =
                                      Object.create(null);
                                    activeStores.forEach(
                                      (store: string, i: number) =>
                                        (mapping[store] =
                                          stations[i % stations.length]),
                                    );
                                    changeSettings({
                                      store_workstation_mapping: mapping,
                                    });
                                  }}
                                >
                                  Assign stores evenly
                                </button>
                              </div>
                              <Field label="Find a store">
                                <input
                                  placeholder="Search store ID…"
                                  value={mappingQuery}
                                  onChange={(e) =>
                                    setMappingQuery(e.target.value)
                                  }
                                />
                              </Field>
                              <div className="mapping-list">
                                {activeStores
                                  .filter((s: string) =>
                                    s
                                      .toLowerCase()
                                      .includes(mappingQuery.toLowerCase()),
                                  )
                                  .map((store: string) => (
                                    <label className="mapping-row" key={store}>
                                      <span>Store {store}</span>
                                      <select
                                        value={
                                          w.settings.store_workstation_mapping[
                                            store
                                          ] ?? ""
                                        }
                                        onChange={(e) =>
                                          changeSettings({
                                            store_workstation_mapping: {
                                              ...w.settings
                                                .store_workstation_mapping,
                                              [store]: e.target.value,
                                            },
                                          })
                                        }
                                      >
                                        <option value="">
                                          Choose workstation
                                        </option>
                                        {Object.keys(geometry?.stations ?? {})
                                          .sort()
                                          .map((s) => (
                                            <option key={s}>{s}</option>
                                          ))}
                                      </select>
                                    </label>
                                  ))}
                              </div>
                              {!mappingValid && (
                                <p className="inline-warning">
                                  Assign every store to a workstation before
                                  generating.
                                </p>
                              )}
                            </>
                          ) : (
                            <Empty
                              title="Order history is required"
                              detail="Add orders in Historical data → Data preparation to build affinity relationships."
                            />
                          )}
                          <p className="muted small-print">
                            Affinity keeps a feasible stock plan while grouping
                            co-ordered SKUs. Rack and bundle refinement retain
                            full coverage and guard travel and workstation
                            workload.
                          </p>
                        </Panel>
                      )}
                    </div>
                    <aside className="secondary-column">
                      <Panel
                        title="Ready to generate"
                        subtitle="A final check of your current inputs."
                      >
                        <ul className="readiness-list">
                          {[
                            [
                              warehouseValid,
                              "Warehouse geometry",
                              `${count(geometry?.summary.rack_count)} racks · ${count(geometry?.summary.capacity)} cells`,
                            ],
                            [
                              w.velocity.length > 0 && !w.demandStale,
                              "SKU demand",
                              `${count(w.velocity.length)} classified SKUs`,
                            ],
                            [
                              stockValid,
                              "Stock requirements",
                              `${count(estimatedLoads)} loads to allocate`,
                            ],
                            [
                              mappingValid,
                              "Workstation assignments",
                              w.settings.strategy === "basic"
                                ? "Not required for Basic ABC"
                                : "Fixed store assignments",
                            ],
                          ].map(([ok, title, detail]) => (
                            <li key={String(title)}>
                              {ok ? (
                                <CheckCheck size={18} />
                              ) : (
                                <CircleDashed size={18} />
                              )}
                              <div>
                                <strong>{title}</strong>
                                <small>{detail}</small>
                              </div>
                            </li>
                          ))}
                        </ul>
                        {estimatedLoads >
                          Number(geometry?.summary.capacity ?? 0) && (
                          <div className="inline-warning">
                            <TriangleAlert size={16} />
                            Requested loads exceed cell capacity. Some stock may
                            remain unassigned.
                          </div>
                        )}
                        <button
                          className="button primary full-width generate-button"
                          disabled={!canGenerate}
                          onClick={generate}
                        >
                          Generate layout <ArrowRight size={17} />
                        </button>
                        {!canGenerate && (
                          <small className="muted">
                            Complete the missing or stale inputs first.
                          </small>
                        )}
                      </Panel>
                      <div className="subtle-card">
                        <MapPinned size={20} />
                        <h3>Map rules stay in charge.</h3>
                        <p>
                          Generation keeps your zones and rack memberships. It
                          does not create hidden storage capacity.
                        </p>
                      </div>
                    </aside>
                  </div>
                )}
                {step === 4 && (
                  <>
                    {!w.result ? (
                      <Empty
                        title={
                          busy
                            ? "Your layout is being generated"
                            : "Your generated layout will appear here"
                        }
                        detail={
                          busy
                            ? "The engine is placing inventory and checking the result. You can cancel the job above."
                            : "Complete the configuration to generate and inspect a layout."
                        }
                      >
                        {!busy && (
                          <button
                            className="button primary"
                            onClick={() => go(3)}
                          >
                            Review generation settings <ArrowRight size={16} />
                          </button>
                        )}
                      </Empty>
                    ) : (
                      <>
                        <div className="results-heading">
                          <div>
                            <Badge
                              tone={
                                w.result.validation.complete ? "green" : "amber"
                              }
                            >
                              {w.result.validation.complete ? (
                                <Check size={13} />
                              ) : (
                                <TriangleAlert size={13} />
                              )}{" "}
                              {w.result.validation.complete
                                ? "All requested inventory placed"
                                : "Partial inventory placement"}
                            </Badge>
                            <span className="muted">
                              {w.result.strategy === "basic"
                                ? "Basic ABC"
                                : "Affinity"}{" "}
                              ·{" "}
                              {Number(
                                w.result.summary.generation_ms / 1000,
                              ).toFixed(2)}{" "}
                              s engine time
                            </span>
                          </div>
                          <div className="inline-actions">
                            <button
                              className="button"
                              onClick={() =>
                                download(
                                  "layout.assignments.csv",
                                  csvString(w.result!.assignments),
                                  "text/csv",
                                )
                              }
                            >
                              <Download size={15} />
                              CSV
                            </button>
                            <button
                              className="button primary"
                              onClick={() =>
                                download("warehouse.slotting.json", w.result)
                              }
                            >
                              <Download size={15} />
                              Export layout JSON
                            </button>
                          </div>
                        </div>
                        <div className="metrics-grid four result-metrics">
                          <Metric
                            label="Assigned loads"
                            value={count(w.result.summary.assigned_count)}
                            detail={`of ${count(w.result.summary.inventory_load_count)} requested`}
                            tone="positive"
                          />
                          <Metric
                            label="Occupied rack locations"
                            value={count(
                              w.result.summary.final_occupied_rack_count,
                            )}
                            detail={`of ${count(w.result.summary.rack_count)} configured`}
                          />
                          <Metric
                            label="Cell utilization"
                            value={`${((w.result.summary.occupied_slot_count / w.result.summary.capacity) * 100).toFixed(1)}%`}
                            detail={`${count(w.result.summary.occupied_slot_count)} / ${count(w.result.summary.capacity)} cells`}
                          />
                          <Metric
                            label="Unverified physical data"
                            value={count(w.result.validation.unverified_loads)}
                            detail={
                              w.result.validation.unverified_loads
                                ? "Review before operational use"
                                : "Known physical inputs checked"
                            }
                            tone={
                              w.result.validation.unverified_loads
                                ? "caution"
                                : ""
                            }
                          />
                        </div>
                        {w.result.validation.warnings.map((message: string) => (
                          <div key={message} className="notice warning">
                            <TriangleAlert size={17} />
                            <p>{message}</p>
                          </div>
                        ))}
                        <div className="result-map-layout">
                          <LayoutViewer
                            geometry={geometry}
                            project={w.project}
                            result={w.result}
                            selected={selected}
                            onSelect={setSelected}
                            orders={w.orders}
                            settings={w.settings}
                            onCalculateMovement={(range) => {
                              if (!w.result || !w.orders) return;
                              void run(
                                "Calculate rack movement",
                                async (progress) => {
                                  const movement = await engine(
                                    {
                                      command: "movement",
                                      assignments: w.result!.assignments,
                                      handling_unit_type:
                                        w.result!.handling_unit_type,
                                      orders_id: w.orders!.id,
                                      settings: { ...w.settings, ...range },
                                    },
                                    progress,
                                  );
                                  patch({ result: { ...w.result, movement } });
                                },
                              );
                            }}
                          />
                          <Panel
                            title={selected || "Rack inspector"}
                            subtitle={
                              selected
                                ? "Inventory at this physical location."
                                : "Select a rack in the layout."
                            }
                          >
                            <div className="rack-inspector">
                              <strong>{inspection.length}</strong>
                              <span>inventory loads</span>
                            </div>
                            {inspection.length ? (
                              <div className="rack-loads">
                                {inspection.map((r: Row) => (
                                  <div key={r.inventory_load_id}>
                                    <Badge tone={`class-${r.velocity_class}`}>
                                      {r.velocity_class}
                                    </Badge>
                                    <div>
                                      <strong>{r.sku}</strong>
                                      <small>
                                        L{r.storage_level} · S{r.storage_slot} ·{" "}
                                        {count(r.quantity_ea)} EA
                                      </small>
                                    </div>
                                    <span>
                                      {r.inventory_load_weight_kg.toFixed(1)} kg
                                    </span>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <p className="muted">
                                Choose an occupied rack to see SKU quantities
                                and storage cells.
                              </p>
                            )}
                          </Panel>
                        </div>
                        <Panel
                          title="Validation report"
                          subtitle="Checks run against the requested inventory and warehouse configuration."
                        >
                          <div className="validation-checks">
                            {w.result.validation.checks.map((check: string) => (
                              <div key={check}>
                                <ShieldCheck size={16} />
                                <span>{check.replaceAll("_", " ")}</span>
                              </div>
                            ))}
                          </div>
                          <p className="muted small-print">
                            Structural validation passed. Missing physical data
                            and route reachability are reported separately
                            above; this is a static layout check.
                          </p>
                        </Panel>
                        {w.result.strategy === "abc_affinity" && (
                          <Panel
                            title="Affinity compared with its ABC starting layout"
                            subtitle="Complete store/day orders with fixed workstation assignments; no stock depletion or live traffic."
                          >
                            <div className="metrics-grid three">
                              <Metric
                                label={
                                  w.result.handling_unit_type === "AMR shelf"
                                    ? "Rack presentations"
                                    : "Tote / pallet presentations"
                                }
                                value={`${count(w.result.summary.affinity_pipeline.before.deliveries)} → ${count(w.result.summary.affinity_pipeline.after.deliveries)}`}
                              />
                              <Metric
                                label="Accepted feasible moves"
                                value={
                                  w.result.summary.affinity_pipeline
                                    .accepted_moves
                                }
                              />
                              <Metric
                                label="Uncovered order groups"
                                value={
                                  w.result.summary.affinity_pipeline.after
                                    .uncovered_groups
                                }
                              />
                              {[
                                [
                                  "Round-trip travel (m)",
                                  "round_trip_distance_m",
                                ],
                                [
                                  "Peak workstation work (s)",
                                  "peak_station_work_s",
                                ],
                                [
                                  "Peak zone work / rack (s)",
                                  "maximum_zone_work_s_per_rack",
                                ],
                              ].map(([label, key]) => (
                                <Metric
                                  key={key}
                                  label={label}
                                  value={`${count(w.result!.summary.affinity_pipeline.before[key])} → ${count(w.result!.summary.affinity_pipeline.after[key])}`}
                                />
                              ))}
                            </div>
                            {w.result.summary.affinity_pipeline.after
                              .maximum_zone_work_s_per_rack >
                              w.result.summary.affinity_pipeline.before
                                .maximum_zone_work_s_per_rack +
                                1e-6 && (
                              <p className="inline-warning">
                                Peak zone workload increased compared with the
                                Basic starting layout. Review the distribution
                                before selecting this layout.
                              </p>
                            )}
                          </Panel>
                        )}
                        <Panel
                          title="Compare with an existing layout"
                          subtitle="Import a saved slotting JSON to compare the same inventory and configuration."
                          action={
                            <UploadButton
                              label="Choose reference layout"
                              accept=".json"
                              onFile={(f) => importFile(f, "reference")}
                            />
                          }
                        >
                          {comparison ? (
                            <>
                              <div className="comparison-overview">
                                <Badge
                                  tone={
                                    comparison.parameters_match
                                      ? "green"
                                      : "amber"
                                  }
                                >
                                  {comparison.parameters_match
                                    ? "Listed parameters match"
                                    : "Some inputs differ — inspect checks"}
                                </Badge>
                                <span className="muted">
                                  {w.reference?.name}
                                </span>
                              </div>
                              <div className="metrics-grid three">
                                <Metric
                                  label="Identical load placements"
                                  value={`${count(comparison.identical_placements)} / ${count(comparison.comparable_loads)}`}
                                />
                                <Metric
                                  label="Assigned inventory quantity"
                                  value={
                                    comparison.inventory_quantities_equal
                                      ? "Matches"
                                      : "Differs"
                                  }
                                  tone={
                                    comparison.inventory_quantities_equal
                                      ? "positive"
                                      : "caution"
                                  }
                                />
                                <Metric
                                  label="Assignment status changes"
                                  value={count(
                                    comparison.assignment_status_changes,
                                  )}
                                />
                              </div>
                              <div className="parameter-checks">
                                {Object.entries(
                                  comparison.parameter_checks,
                                ).map(([key, value]) => (
                                  <span key={key}>
                                    {value ? (
                                      <Check size={13} />
                                    ) : (
                                      <TriangleAlert size={13} />
                                    )}{" "}
                                    {key.replaceAll("_", " ")}
                                  </span>
                                ))}
                              </div>
                              <p className="muted small-print">
                                Placement identity is reported separately from
                                feasibility. Historical outputs may use
                                different affinity implementations or stock
                                targets. A matching checklist does not prove
                                unrecorded historical settings are equal.
                              </p>
                              {comparison.differences.length > 0 && (
                                <Table
                                  rows={comparison.differences}
                                  label="Placement differences"
                                  columns={[
                                    { key: "load", label: "Inventory load" },
                                    {
                                      key: "reference",
                                      label: "Reference location",
                                    },
                                    { key: "current", label: "New location" },
                                  ]}
                                />
                              )}
                              <button
                                className="text-button"
                                onClick={() =>
                                  download("layout-comparison.json", comparison)
                                }
                              >
                                Download comparison report{" "}
                                <Download size={13} />
                              </button>
                            </>
                          ) : (
                            <div className="comparison-empty">
                              <FileJson size={28} />
                              <p>
                                Compare placement identities, assigned
                                quantities and configuration checks with an
                                existing result.
                              </p>
                            </div>
                          )}
                        </Panel>
                        <Panel
                          title="Inventory assignments"
                          subtitle="Filter by ABC class, assignment or physical check. Click a column heading to sort."
                        >
                          <Table
                            rows={w.result.assignments}
                            searchable
                            label="Inventory assignments"
                            filters={inventoryFilters}
                            sortable
                            empty="No assignments match your search and filters."
                            columns={[
                              { key: "sku", label: "SKU" },
                              { key: "quantity_ea", label: "EA" },
                              {
                                key: "velocity_class",
                                label: "ABC",
                                render: (v) => (
                                  <Badge tone={`class-${v}`}>{v}</Badge>
                                ),
                              },
                              {
                                key: "storage_location_address",
                                label: "Storage location",
                              },
                              {
                                key: "inventory_load_weight_kg",
                                label: "Load kg",
                              },
                              {
                                key: "assignment_status",
                                label: "Assignment",
                                render: (value, row) =>
                                  value === "ASSIGNED" ? (
                                    <Badge tone="green">Assigned</Badge>
                                  ) : (
                                    <details className="assignment-issue">
                                      <summary>Unassigned</summary>
                                      <p>
                                        {row.compatibility_issues?.join(" ")}
                                      </p>
                                    </details>
                                  ),
                              },
                              {
                                key: "compatibility_status",
                                label: "Physical check",
                                render: (v) => (
                                  <Badge
                                    tone={
                                      v === "UNVERIFIED"
                                        ? "amber"
                                        : v === "COMPATIBLE"
                                          ? "green"
                                          : "red"
                                    }
                                  >
                                    {v}
                                  </Badge>
                                ),
                              },
                            ]}
                          />
                        </Panel>
                      </>
                    )}
                  </>
                )}
              </>
            )}
            {area === "amr" && <AmrSimulation />}
            <div hidden={area !== "simulation"}>
              {simulationOpened && (
                <AsrsSimulation
                  visible={area === "simulation"}
                  workspaceId={workspaceId}
                  initialRunId={
                    new URLSearchParams(window.location.search).get(
                      "simulation",
                    ) || undefined
                  }
                />
              )}
            </div>
            {(area === "reslotting" || area === "management") && (
              <Reslotting system={testSystem} setSystem={setTestSystem}
                dataOnly={area === "management"} open={openReslotting} />
            )}
            {area === "management" && (
              <DataManagement
                unassignedLoads={w.result?.validation?.unassigned_loads ?? 0}
                workspaceId={workspaceId}
                workspaceName={w.name}
                save={saveNow}
                openWorkspace={openSavedWorkspace}
                useOrders={(orders) => {
                  patch({
                    orders,
                    velocity: [],
                    stock: [],
                    analysis: null,
                    stockResult: null,
                    result: null,
                    demandStale: false,
                    stockStale: false,
                    settings: {
                      ...w.settings,
                      start_date: "",
                      end_date: "",
                      store_workstation_mapping: {},
                    },
                  });
                  go(1);
                }}
                useAttributes={(attributes) => {
                  setSkuAttributes(attributes, "SKU master data");
                  go(1);
                }}
              />
            )}
            <div hidden={area !== "operations"}>
              {operationsOpened && (
                <InventoryOperations
                  key={String(
                    w.result?.generated_at ??
                      w.result?.summary?.generation_ms ??
                      "no-layout",
                  )}
                  baseline={w.result}
                  project={w.project}
                  geometry={geometry}
                  settings={w.settings}
                  orders={w.orders}
                />
              )}
            </div>
          </fieldset>
          {area === "planning" && (
            <footer className="workflow-footer">
              <div>
                <span className="footer-step">{generationIndex + 1} / 4</span>
                <span>
                  {step === 2
                    ? "Size stock before creating the warehouse grid."
                    : step === 0
                      ? "Check capacity and assign rules to storage locations."
                      : step === 3
                        ? "Review constraints before generating the layout."
                        : "Export a validated result for the next stage."}
                </span>
              </div>
              <div className="inline-actions">
                {generationIndex > 0 && (
                  <button
                    className="button"
                    disabled={!!busy}
                    onClick={() => go(generationSteps[generationIndex - 1])}
                  >
                    <ArrowLeft size={15} />
                    Back
                  </button>
                )}
                {generationIndex >= 0 && generationIndex < 2 && (
                  <button
                    className="button primary"
                    disabled={!!busy || !stockValid || (step === 0 && !warehouseValid)}
                    onClick={() => go(generationSteps[generationIndex + 1])}
                  >
                    Continue to{" "}
                    {steps[
                      generationSteps[generationIndex + 1]
                    ].name.toLowerCase()}{" "}
                    <ArrowRight size={15} />
                  </button>
                )}
                {step === 3 && (
                  <button
                    className="button primary"
                    disabled={!!busy || !canGenerate}
                    onClick={generate}
                  >
                    Generate layout <ArrowRight size={16} />
                  </button>
                )}
                {step === 4 && w.result && (
                  <button
                    className="button"
                    disabled={!!busy}
                    onClick={() => go(3)}
                  >
                    Adjust and regenerate <RefreshCw size={15} />
                  </button>
                )}
              </div>
            </footer>
          )}
        </main>
      </div>
      <dialog
        ref={helpRef}
        className="help-dialog"
        onCancel={() => setHelp(false)}
        onClick={(e) => {
          if (e.target === helpRef.current) setHelp(false);
        }}
      >
        <div className="dialog-inner">
          <button
            className="icon-button dialog-close"
            aria-label="Close workflow help"
            onClick={() => setHelp(false)}
          >
            <X size={20} />
          </button>
          <div className="eyebrow">LAYOUT GENERATOR</div>
          <h2>A clear path from inputs to layout.</h2>
          <p>
            Each step prepares the next. Changes that affect stock invalidate
            dependent results, so a stale layout is never presented as current.
          </p>
          <ol>
            {[
              {
                name: "Historical data & analysis",
                detail:
                  "Import orders and SKU attributes once, analyze demand and review missing details.",
              },
              ...generationSteps.map((i) => steps[i]),
            ].map((s) => (
              <li key={s.name}>
                <strong>{s.name}</strong>
                <span>{s.detail}</span>
              </li>
            ))}
          </ol>
          <p>
            Traffic-aware slotting is deferred. Affinity groups complete
            store/day orders and refines rack positions and multi-SKU bundles
            using your workstation mapping.
          </p>
          <div className="dialog-actions">
            <button
              className="button"
              onClick={() => {
                setHelp(false);
                openExample("amr");
              }}
            >
              Open AMR example
            </button>
            <button
              className="button"
              onClick={() => {
                setHelp(false);
                openExample("asrs");
              }}
            >
              Open ASRS example
            </button>
            <button className="button primary" onClick={() => setHelp(false)}>
              Back to workspace
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
