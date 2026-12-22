import { useEffect, useState, type InputHTMLAttributes } from "react";
import { numericDraft } from "../../shared/editor";
import type { Row } from "../../shared/model";
import { Field, Panel } from "./components";
import { standard, syncBuffers } from "./warehouse";

export function StorageSettings({
  project,
  onChange,
  onError,
}: {
  project: Row;
  onChange: (project: Row) => void;
  onError: (message: string) => void;
}) {
  const commit = (p: Row, refresh = false) => {
    try {
      const next = refresh
        ? syncBuffers(p)
        : {
            ...p,
            storage_layout: {
              ...p.storage_layout,
              machine_carrying_capacity:
                p.machine_carrying_capacity ??
                p.storage_layout.machine_carrying_capacity,
            },
          };
      onChange(next);
      onError("");
      return true;
    } catch (error) {
      onError((error as Error).message);
      return false;
    }
  };
  const envelope = { ...standard, ...project.warehouse_storage_defaults },
    systemType = project.storage_layout.system_type ?? "AMR";
  const machine =
    project.machine_carrying_capacity ??
    project.storage_layout.machine_carrying_capacity ??
    {};
  const changeStorage = (patch: Row) =>
    commit(
      {
        ...project,
        storage_layout: { ...project.storage_layout, ...patch },
      },
      true,
    );
  return (
    <Panel
      title="Storage specifications"
      subtitle="Size stock before drawing the warehouse. These settings carry over to new grids."
    >
      <div className="storage-settings">
        <div>
          <h3>Rack configuration</h3>
          <Field label="Storage system">
            <select
              value={systemType}
              onChange={(e) => {
                const amr = e.target.value === "AMR";
                commit(
                  {
                    ...project,
                    machine_carrying_capacity: amr
                      ? {
                          max_item_length: null,
                          max_item_width: null,
                          max_item_height: null,
                          max_item_weight: 150,
                        }
                      : {
                          max_item_length: 1,
                          max_item_width: 1,
                          max_item_height: 1.5,
                          max_item_weight: 25,
                        },
                    storage_layout: {
                      ...project.storage_layout,
                      system_type: e.target.value,
                    },
                  },
                  true,
                );
              }}
            >
              <option>AMR</option>
              <option>Mini-load ASRS</option>
              <option>Pallet ASRS</option>
            </select>
          </Field>
          <div className="form-grid">
            <Field label="Levels / rack">
              <NumberInput
                type="number"
                min="1"
                max={Math.min(
                  64,
                  Math.floor(
                    256 / (project.storage_layout.slots_per_level ?? 4),
                  ),
                )}
                integer
                value={project.storage_layout.levels_per_rack ?? 3}
                onValue={(value) =>
                  changeStorage({ levels_per_rack: Number(value) })
                }
              />
            </Field>
            <Field label="Slots / level">
              <NumberInput
                type="number"
                min="1"
                max={Math.min(
                  64,
                  Math.floor(
                    256 / (project.storage_layout.levels_per_rack ?? 3),
                  ),
                )}
                integer
                value={project.storage_layout.slots_per_level ?? 4}
                onValue={(value) =>
                  changeStorage({ slots_per_level: Number(value) })
                }
              />
            </Field>
          </div>
          <Field label="Rack height (m)">
            <NumberInput
              type="number"
              min=".1"
              step=".1"
              value={project.storage_layout.rack_height_m ?? 3.1}
              onValue={(value) =>
                changeStorage({ rack_height_m: Number(value) })
              }
            />
          </Field>
        </div>
        <div>
          <h3>Standard slot envelope</h3>
          <div className="form-grid">
            {Object.entries(envelope).map(([key, value]) => (
              <Field
                key={key}
                label={`${key.replace("max_item_", "").replace(/^./, (x) => x.toUpperCase())} (${key.endsWith("weight") ? "kg" : "m"})`}
              >
                <NumberInput
                  type="number"
                  min=".001"
                  step=".01"
                  value={Number(value)}
                  onValue={(value) =>
                    commit(
                      {
                        ...project,
                        ...(!project.markers?.length && {
                          location_attributes: {
                            ...project.location_attributes,
                            Z01: {
                              ...project.location_attributes?.Z01,
                              [key]: Number(value),
                            },
                          },
                        }),
                        warehouse_storage_defaults: {
                          ...envelope,
                          [key]: Number(value),
                        },
                      },
                      false,
                    )
                  }
                />
              </Field>
            ))}
          </div>
        </div>
        <div>
          <h3>Carrying limits</h3>
          <Field
            label={
              systemType === "AMR"
                ? "Whole-rack capacity (kg)"
                : "Machine carrying weight (kg)"
            }
          >
            <NumberInput
              type="number"
              min=".001"
              nullable
              placeholder="Unbounded"
              value={machine.max_item_weight ?? ""}
              onValue={(value) =>
                commit({
                  ...project,
                  machine_carrying_capacity: {
                    ...machine,
                    max_item_weight: value,
                  },
                })
              }
            />
          </Field>
          {systemType !== "AMR" && (
            <details>
              <summary>Machine envelope</summary>
              {["length", "width", "height"].map((k) => (
                <Field key={k} label={`${k} (m)`}>
                  <NumberInput
                    type="number"
                    min=".001"
                    step=".01"
                    nullable
                    placeholder="Unbounded"
                    value={machine[`max_item_${k}`] ?? ""}
                    onValue={(value) =>
                      commit({
                        ...project,
                        machine_carrying_capacity: {
                          ...machine,
                          [`max_item_${k}`]: value,
                        },
                      })
                    }
                  />
                </Field>
              ))}
            </details>
          )}
        </div>
      </div>
    </Panel>
  );
}

export function NumberInput({
  value,
  onValue,
  min,
  max,
  integer = false,
  nullable = false,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: number | string;
  onValue: (value: number | null) => boolean;
  integer?: boolean;
  nullable?: boolean;
}) {
  const [draft, setDraft] = useState(String(value)),
    [valid, setValid] = useState(true);
  useEffect(() => {
    setDraft(String(value));
    setValid(true);
  }, [value]);
  return (
    <input
      {...props}
      min={min}
      max={max}
      value={draft}
      aria-invalid={!valid && draft !== ""}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        const n = numericDraft(
          raw,
          min == null ? undefined : Number(min),
          max == null ? undefined : Number(max),
          integer,
        );
        if (n === null && !(nullable && raw === "")) {
          setValid(false);
          return;
        }
        setValid(onValue(n));
      }}
      onBlur={() => {
        if (!valid) {
          setDraft(String(value));
          setValid(true);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}
