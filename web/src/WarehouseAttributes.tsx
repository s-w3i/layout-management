import { useState } from "react";
import { Trash2 } from "lucide-react";
import {
  numericDraft,
  oversizeStorage,
  physicalAttribute,
  removeZoneAttribute,
  resolveLocationValue,
  writeLocationValue,
} from "../../shared/editor";
import { physicalKeys, type Row } from "../../shared/model";
import { Field, UploadButton } from "./components";

export function LayoutAttributes({
  project, definitions, onChange, onImport, onConfigure, disabled,
}: {
  project: Row;
  definitions: Row[];
  onChange: (project: Row) => void;
  onImport: (file: File) => void;
  onConfigure: () => void;
  disabled: boolean;
}) {
  const locationValues = Object.entries<Row>(project.location_attributes ?? {});
  const zoneValues = locationValues.filter(([path]) => !path.includes("/"));

  return (
    <section className="zone-custom-attributes" aria-labelledby="layout-attributes-title">
      <h3 id="layout-attributes-title">Layout attributes</h3>
      <p className="muted">
        Import a SKU attributes CSV, choose the rules to use for slotting,
        then configure what each zone provides.
      </p>
      <div className="zone-attribute-actions">
        <UploadButton
          label="Import SKU attributes CSV"
          accept=".csv"
          disabled={disabled}
          onFile={onImport}
        />
        <a href="/api/examples/sku-attributes.csv" download>Download sample CSV</a>
      </div>
      {project.sku_attribute_source && (
        <p className="muted">Loaded file: <strong>{project.sku_attribute_source}</strong></p>
      )}
      {!definitions.length && <p className="muted">No custom attributes yet.</p>}
      {definitions.map((attribute) => {
        const system = attribute.key === oversizeStorage.key;
        const enabled = attribute.enabled !== false;
        const label = attribute.label || attribute.key;
        const configured = zoneValues.some(([, values]) => values[attribute.key] != null);
        const savedValue = locationValues.some(([, values]) => values[attribute.key] != null);
        return (
          <div className="zone-attribute-row" key={attribute.key}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label={`Use attribute ${label}`}
                checked={enabled}
                disabled={system}
                onChange={(event) =>
                  onChange({
                    ...project,
                    attribute_catalog: (project.attribute_catalog ?? []).map((definition: Row) =>
                      definition.key === attribute.key
                        ? { ...definition, enabled: event.target.checked }
                        : definition,
                    ),
                  })
                }
              />
              <span>
                {label}
                <small>{attribute.key} · {system ? "System rule" : !enabled
                  ? "Disabled" : configured ? "Zone values set" : "No zone value set"}</small>
              </span>
            </label>
            {!system && (enabled || savedValue || attribute.source !== "sku_csv") && (
              <button
                className="icon-button text-danger"
                type="button"
                aria-label={`Delete attribute ${label}`}
                title={`Delete attribute ${label}`}
                onClick={() => {
                  if (window.confirm(`Clear "${label}" from every location in this warehouse?`))
                    onChange(removeZoneAttribute(project, attribute.key));
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}
      <button className="button full-width" type="button" onClick={onConfigure}>
        Configure zones
      </button>
    </section>
  );
}

export function LocationAttributeValues({
  project, geometry, zones, definitions, onChange,
}: {
  project: Row;
  geometry: Row | null;
  zones: string[];
  definitions: Row[];
  onChange: (project: Row) => void;
}) {
  const [scope, setScope] = useState("zone");
  const [selectedZones, setSelectedZones] = useState<string[]>([]);
  const [rackId, setRackId] = useState("");
  const [level, setLevel] = useState(1);
  const [slot, setSlot] = useState(1);
  const [attributeKey, setAttributeKey] = useState(physicalKeys[0]);
  const [value, setValue] = useState("");
  const racks = (geometry?.racks ?? []) as Row[];
  const rack = racks.find((item) => item.id === rackId);
  const levels = Number(geometry?.summary?.levels ?? 1);
  const slots = Number(geometry?.summary?.slots ?? 1);
  const rackPath = rack ? [rack.zone, rack.aisle, rack.bay].join("/") : "";
  const levelPath = `${rackPath}/L${String(Math.min(level, levels)).padStart(2, "0")}`;
  const paths = scope === "zone" ? selectedZones.filter((zone) => zones.includes(zone))
    : !rack ? []
    : scope === "aisle" ? [`${rack.zone}/${rack.aisle}`]
    : scope === "bay" ? [rackPath]
    : scope === "level" ? [levelPath]
    : [`${levelPath}/S${String(Math.min(slot, slots)).padStart(2, "0")}`];
  const options = [
    ...physicalKeys.map(physicalAttribute),
    ...definitions.filter((attribute) => attribute.enabled !== false),
  ];
  const attribute = options.find(({ key }) => key === attributeKey) ?? options[0];
  const boolean = attribute.value_type === "boolean";
  const parsed = boolean ? (value ? value === "true" : null)
    : numericDraft(value, Number.MIN_VALUE);
  const effective = paths.map((path) => resolveLocationValue(project, path, attribute.key));
  const activeValues = new Set(effective.map(({ value }) => value));
  const display = (v: unknown) => v === true ? "Yes" : v === false ? "No"
    : v === null && !boolean ? "Unbounded" : v === undefined || v === null ? "Unset" : String(v);

  return (
    <details className="zone-custom-attributes">
      <summary>Bulk edits and hierarchy overrides</summary>
      <p className="muted">
        Select multiple zones, or set a local value for an aisle, bay, level or slot.
        Clearing a local value restores inheritance.
      </p>
      <Field label="Location level">
        <select value={scope} onChange={(event) => setScope(event.target.value)}>
          <option value="zone">Zone</option>
          <option value="aisle">Aisle</option>
          <option value="bay">Bay</option>
          <option value="level">Level</option>
          <option value="slot">Slot</option>
        </select>
      </Field>
      {scope === "zone" ? (
        <Field label="Zones to edit">
          <select multiple size={Math.max(2, Math.min(5, zones.length))}
            value={selectedZones} onChange={(event) =>
              setSelectedZones([...event.target.selectedOptions].map((option) => option.value))
            }>
            {zones.map((zone) => <option key={zone}>{zone}</option>)}
          </select>
        </Field>
      ) : (
        <>
          <Field label="Rack address">
            <select value={rackId} onChange={(event) => {
              setRackId(event.target.value);
              setLevel(1);
              setSlot(1);
            }}>
              <option value="">Choose a rack</option>
              {racks.map((item) =>
                <option key={item.id} value={item.id}>
                  {item.zone}/{item.aisle}/{item.bay}
                </option>
              )}
            </select>
          </Field>
          {(scope === "level" || scope === "slot") && (
            <Field label="Level">
              <select value={Math.min(level, levels)} onChange={(event) => setLevel(Number(event.target.value))}>
                {Array.from({ length: levels }, (_, i) => <option key={i}>{i + 1}</option>)}
              </select>
            </Field>
          )}
          {scope === "slot" && (
            <Field label="Slot">
              <select value={Math.min(slot, slots)} onChange={(event) => setSlot(Number(event.target.value))}>
                {Array.from({ length: slots }, (_, i) => <option key={i}>{i + 1}</option>)}
              </select>
            </Field>
          )}
          {paths.length > 0 && <p className="muted">{paths[0]}</p>}
        </>
      )}
      <Field label="Attribute">
        <select value={attribute.key} onChange={(event) => {
          setAttributeKey(event.target.value);
          setValue("");
        }}>
          {options.map((option) =>
            <option key={option.key} value={option.key}>{option.label || option.key}</option>
          )}
        </select>
      </Field>
      {paths.length > 0 && (
        <p className="muted">
          Effective value: {activeValues.size > 1 ? "Mixed values" : display(effective[0]?.value)}
          {paths.length === 1 && effective[0]?.source && ` · from ${effective[0].source}`}
        </p>
      )}
      <Field label="Local value">
        {boolean ? (
          <select value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">Choose a value</option>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : (
          <input type="number" min="0" step="any" value={value}
            onChange={(event) => setValue(event.target.value)} />
        )}
      </Field>
      <div className="zone-attribute-actions">
        <button className="button" type="button" disabled={!paths.length || parsed === null}
          onClick={() => {
            if (parsed !== null) onChange(writeLocationValue(project, paths, attribute.key, parsed));
          }}>
          Apply local value
        </button>
        <button className="button" type="button" disabled={!paths.length}
          onClick={() => onChange(writeLocationValue(project, paths, attribute.key, undefined))}>
          Clear local value
        </button>
      </div>
    </details>
  );
}
