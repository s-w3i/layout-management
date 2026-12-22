import type { Row } from "../../shared/model";
import { Metric, count } from "./components";

export function rackTotal(result: Row) {
  if (result.required_racks == null) return "—";
  if (result.minimum_proven) return count(result.required_racks);
  return count(result.rack_lower_bound) + "–" + count(result.required_racks);
}

export function StockSizing({
  sizing,
  stock,
  slotsPerRack,
  hasLevels,
  canCalculate,
  stale,
}: {
  sizing?: Row;
  stock: Row[];
  slotsPerRack: number;
  hasLevels: boolean;
  canCalculate: boolean;
  stale: boolean;
}) {
  const quantity = stock.reduce(
    (sum, r) => sum + Number(r.total_slotted_ea ?? 0),
    0,
  );
  const importedSlots = stock.every(
    (r) =>
      r.required_slots != null &&
      r.required_slots !== "" &&
      Number.isFinite(Number(r.required_slots)),
  )
    ? stock.reduce((sum, r) => sum + Number(r.required_slots), 0)
    : null;
  const slots = sizing ? sizing.required_slots : importedSlots;
  const ready = sizing && sizing.required_racks != null;
  return (
    <>
      <div className="metrics-grid four">
        <Metric
          label="Stock quantity"
          value={count(quantity)}
          detail="All EA after UOM rounding"
        />
        <Metric
          label={sizing ? "Required slots" : "Stock slots"}
          value={slots == null || stale ? "—" : count(slots)}
          detail={
            sizing
              ? count(sizing.included_skus) + " verified SKUs"
              : "From stock rows"
          }
        />
        <Metric
          label="Minimum racks"
          value={ready ? rackTotal(sizing) : "—"}
          tone={sizing?.minimum_proven ? "positive" : ""}
          detail={
            ready
              ? hasLevels
                ? "Shared within Level 1"
                : "Shared across SKUs"
              : "Awaiting calculation"
          }
        />
        <Metric
          label="Dedicated racks"
          value={ready ? rackTotal(sizing.dedicated) : "—"}
          detail="Separate final branches"
        />
      </div>
      {!stale && !sizing && (
        <p className="muted">
          {canCalculate
            ? "Choose Calculate requirements to verify the minimum with the current storage rules."
            : "Rack verification requires a stock calculation from order history."}
        </p>
      )}
      {ready && (
        <p className="muted">
          {sizing.minimum_proven && sizing.dedicated.minimum_proven
            ? "Exact minimums"
            : "Rack counts"}{" "}
          assume full racks of {count(slotsPerRack)} slots, the calculated load
          footprints and suitable storage for each SKU. The grid may need more
          racks.
          {(!sizing.minimum_proven || !sizing.dedicated.minimum_proven) &&
            " A range shows the lower bound and a feasible count where the minimum is still unknown."}
        </p>
      )}
      {!!sizing?.excluded_skus && (
        <p className="inline-warning">
          Excluded {count(sizing.excluded_skus)} SKUs with incomplete
          measurements from slot and rack totals. They remain in the stock list.
        </p>
      )}
      {!!sizing?.unresolved_skus && (
        <p className="inline-warning">
          Totals unavailable for {count(sizing.unresolved_skus)} SKUs. Check
          missing attributes, load size, rack weight and the per-SKU limit.
        </p>
      )}
    </>
  );
}
