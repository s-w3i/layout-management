import type { ZoneModes, ZoneMode } from "../../shared/putaway";

export function ZoneEquipment({
  modes,
  onChange,
}: {
  modes: ZoneModes;
  onChange: (modes: ZoneModes) => void;
}) {
  return (
    <details className="zone-equipment">
      <summary>
        Handling equipment by zone ({Object.keys(modes).length})
      </summary>
      <p>Manual workers and ASRS cranes follow the same warehouse strategy.</p>
      <div>
        {Object.entries(modes).map(([z, mode]) => (
          <label key={z}>
            {z}
            <select
              aria-label={z + " equipment"}
              value={mode}
              onChange={(e) =>
                onChange({ ...modes, [z]: e.target.value as ZoneMode })
              }
            >
              <option value="manual">Manual</option>
              <option value="asrs">ASRS</option>
            </select>
          </label>
        ))}
      </div>
    </details>
  );
}
