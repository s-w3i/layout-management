import { HierarchyEditor, type HierarchyData } from "./HierarchyEditor";
import { Trash2 } from "lucide-react";
import { oversizeStorage, removeZoneAttribute } from "../../shared/editor";
import type { Row } from "../../shared/model";
import { count } from "./components";

export function LayoutAttributes({
  project,
  onChange,
  onPrepare,
  disabled,
  attributes,
  geometry,
  stock,
  profileCount,
}: HierarchyData & {
  project: Row;
  profileCount: number;
  onChange: (project: Row) => void;
  onPrepare: () => void;
  disabled: boolean;
}) {
  const definitions: Row[] = (project.attribute_catalog ?? []).filter(
    (rule: Row) => rule.value_type === "boolean" && rule.key !== "oversize",
  );
  const locationValues = Object.entries<Row>(project.location_attributes ?? {});
  const zoneValues = locationValues.filter(([path]) => !path.includes("/"));

  return (
    <div className="stock-attributes">
      <p className="profile-source">
        <strong>{count(profileCount)} SKU profiles</strong>
        {profileCount > 0 && (
          <span>
            {project.sku_attribute_source?.split(/[\\/]/).pop() ||
              "Data preparation"}
          </span>
        )}
      </p>
      <button className="text-button" type="button" onClick={onPrepare}>
        {profileCount
          ? "Manage in data preparation"
          : "Load profiles in data preparation"}
      </button>
      <HierarchyEditor
        project={project}
        attributes={attributes}
        geometry={geometry}
        stock={stock}
        onChange={onChange}
        disabled={disabled}
      />
      {!definitions.length && (
        <p className="muted">No custom attributes yet.</p>
      )}
      {definitions.map((attribute) => {
        const system = attribute.key === oversizeStorage.key;
        const enabled = attribute.enabled !== false;
        const label = attribute.label || attribute.key;
        const configured = zoneValues.some(
          ([, values]) => values[attribute.key] != null,
        );
        const savedValue = locationValues.some(
          ([, values]) => values[attribute.key] != null,
        );
        return (
          <div className="zone-attribute-row" key={attribute.key}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label={`Use attribute ${label}`}
                checked={enabled}
                disabled={system || Boolean(project.attribute_hierarchy)}
                onChange={(event) =>
                  onChange({
                    ...project,
                    attribute_catalog: (project.attribute_catalog ?? []).map(
                      (definition: Row) =>
                        definition.key === attribute.key
                          ? { ...definition, enabled: event.target.checked }
                          : definition,
                    ),
                  })
                }
              />
              <span>
                {label}
                <small>
                  {attribute.hierarchy_level &&
                  enabled &&
                  project.attribute_hierarchy
                    ? `Level ${attribute.hierarchy_level}`
                    : attribute.key}{" "}
                  ·{" "}
                  {system
                    ? "System rule"
                    : !enabled
                      ? "Disabled"
                      : configured
                        ? "Zone values set"
                        : savedValue
                          ? "Child values set"
                          : "No location value set"}
                </small>
              </span>
            </label>
            {!system &&
              !project.attribute_hierarchy &&
              (enabled || savedValue || attribute.source !== "sku_csv") && (
                <button
                  className="icon-button text-danger"
                  type="button"
                  aria-label={`Delete attribute ${label}`}
                  title={`Delete attribute ${label}`}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Clear "${label}" from every location in this warehouse?`,
                      )
                    )
                      onChange(removeZoneAttribute(project, attribute.key));
                  }}
                >
                  <Trash2 size={15} aria-hidden="true" />
                </button>
              )}
          </div>
        );
      })}
    </div>
  );
}
