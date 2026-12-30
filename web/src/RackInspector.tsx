import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { physicalKeys, type Row } from "../../shared/model";
import { zoningDefinitions } from "../../shared/attributeHierarchy";
import {
  oversizeStorage,
  physicalAttribute,
  resolveLocationValue,
} from "../../shared/editor";
import {
  inspectRack,
  type GridPlan,
  type Scope,
} from "../../shared/gridPlanning";
import { Field } from "./components";

const names: Record<Scope, string> = {
  zone: "Zone",
  aisle: "Aisle",
  rack: "Rack",
  level: "Rack level",
  slot: "Slot",
};
const pad = (n: number) => String(n).padStart(2, "0");
const display = (value: unknown) =>
  value === true
    ? "Yes"
    : value === false
      ? "No"
      : value == null
        ? "Unset"
        : String(value);

export function RackInspector({
  rack,
  project,
  plan,
  close,
}: {
  rack: Row;
  project: Row;
  plan: GridPlan;
  close: () => void;
}) {
  const [level, setLevel] = useState<number>();
  const [slot, setSlot] = useState<number>();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    // On narrow screens the inspector sits below the map.
    if (window.matchMedia("(max-width: 1050px)").matches)
      panel.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const view = inspectRack(project, plan, rack, level, slot);
  const keys = plan.levels.length
    ? plan.levels.flat()
    : zoningDefinitions(project)
        .filter((d) => d.enabled !== false)
        .map((d) => d.key);
  const extras = new Map<string, Row>();
  for (const key of physicalKeys) extras.set(key, physicalAttribute(key));
  extras.set(oversizeStorage.key, oversizeStorage);
  for (const def of project.attribute_catalog ?? []) {
    if (!keys.includes(def.key))
      extras.set(def.key, { ...extras.get(def.key), ...def });
  }
  for (const row of view?.rows ?? []) {
    for (const key of Object.keys(row.local)) {
      if (!keys.includes(key) && !extras.has(key))
        extras.set(key, {
          key,
          label: key === "__allocation_class" ? "Dedicated storage" : key,
        });
    }
  }
  return (
    <section
      ref={panel}
      className="validation-inspector"
      aria-label="Rack inspector"
    >
      <div className="inspector-heading">
        <h3>Rack {rack.id}</h3>
        <button
          type="button"
          className="icon-button"
          aria-label="Close rack inspector"
          onClick={close}
        >
          <X size={16} />
        </button>
      </div>
      {rack.service_station ? (
        <p>
          Shortest round trip via {rack.service_station} ·{" "}
          {rack.service_round_trip_m.toFixed(1)} m
        </p>
      ) : plan.unreachable.has(rack.id) ? (
        <p className="warn">No workstation has a return route to this rack.</p>
      ) : null}
      {!view ? (
        <p className="warn">
          {rack.bay} has no zone or aisle. Assign a zone in Design to give this
          rack a storage address.
        </p>
      ) : (
        <>
          <code className="inspector-address" aria-live="polite">
            {view.address}
          </code>
          {view.slots.length ? (
            <div className="inspector-position">
              <Field label="Rack level">
                <select
                  aria-label="Rack level"
                  value={view.level}
                  onChange={(e) => setLevel(Number(e.target.value))}
                >
                  {view.levels.map((l) => (
                    <option key={l} value={l}>
                      L{pad(l)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Slot">
                <select
                  aria-label="Slot"
                  value={view.slot}
                  onChange={(e) => setSlot(Number(e.target.value))}
                >
                  {view.slots.map((s) => (
                    <option key={s} value={s}>
                      S{pad(s)}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          ) : (
            <p className="warn">No storage slots are defined for this rack.</p>
          )}
          {(plan.valuesByRack.get(rack.id)?.size ?? 0) > 1 && (
            <p className="warn">Attributes vary by slot in this rack.</p>
          )}
          {keys.length > 0 && (
            <>
              <div className="inspector-scroll">
                <table aria-label="Attributes by location">
                  <thead>
                    <tr>
                      <th scope="col">Location</th>
                      {keys.map((k) => (
                        <th key={k} scope="col">
                          {plan.labels.get(k) ?? k}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {view.rows.map((row) => (
                      <tr key={row.path}>
                        <th scope="row" title={row.path}>
                          {names[row.scope]}
                          <code>{row.id}</code>
                        </th>
                        {keys.map((key) => {
                          const { value, source } = resolveLocationValue(
                            project,
                            row.path,
                            key,
                          );
                          const local = source === row.path;
                          const origin = local
                            ? "Set here"
                            : source
                              ? "Inherited from " + source
                              : "";
                          return (
                            <td key={key}>
                              <span
                                className={
                                  local
                                    ? "local-value"
                                    : source
                                      ? ""
                                      : "unset-value"
                                }
                                title={
                                  origin || "Unset location flag defaults to No"
                                }
                              >
                                {value === undefined
                                  ? "No (default)"
                                  : display(value)}
                                {origin && (
                                  <span className="sr-only"> · {origin}</span>
                                )}
                              </span>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="inspector-legend">
                <span className="local-value">Set here</span> Plain Yes or No is
                inherited. Unset flags default to No.
              </p>
            </>
          )}
          <details className="inspector-limits" open={!keys.length}>
            <summary>Storage limits and other attributes</summary>
            <dl>
              {[...extras.values()].map((def) => {
                const { value, source } = resolveLocationValue(
                  project,
                  view.address,
                  def.key,
                );
                const origin = view.rows.find((r) => r.path === source);
                return (
                  <div key={def.key}>
                    <dt>
                      {def.label || def.key}
                      {def.enabled === false && " (disabled)"}
                    </dt>
                    <dd>
                      {display(value)}
                      {value != null && def.unit ? " " + def.unit : ""}
                      {origin && (
                        <small>
                          {names[origin.scope]} {origin.id}
                        </small>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </details>
        </>
      )}
    </section>
  );
}
