import type { Row } from "./model.js";

// Preserve the planner's reason even though the rejected row will never
// become a machine load. Earlier releases may still show unverified totes
// as assigned. An occupied but unsafe address must remain unavailable.
export function rejectionReason(row: Row): string | undefined {
  const issues = Array.isArray(row.compatibility_issues)
    ? row.compatibility_issues.filter(Boolean).join(" ")
    : "";
  if (row.assignment_status !== "ASSIGNED") {
    return (
      issues ||
      String(row.assignment_status || "No slot assigned").replaceAll("_", " ")
    );
  }
  if (
    row.compatibility_status === "UNVERIFIED" ||
    (row.physical_data_status && row.physical_data_status !== "COMPLETE") ||
    row.physical_storage_class === "NON_VOLUMETRIC_DATA"
  ) {
    const missing = (row.physical_missing_fields ?? []).map((field: string) =>
      field.replace(/^max_item_/, ""),
    );
    return (
      issues ||
      (missing.length
        ? "Missing " + missing.join(", ")
        : "Physical fit has not been verified")
    );
  }
  return undefined;
}

export class SlottingReview {
  private reasons = new Map<string, Set<string>>();
  private excluded = 0;
  exclude(sku: string, reason: string) {
    this.excluded++;
    const list = this.reasons.get(sku) ?? new Set<string>();
    list.add(reason);
    this.reasons.set(sku, list);
  }
  summary(loads: { sku: string; initial: number }[]) {
    // Only eligible, actually assigned loads can serve a partially slotted SKU.
    const eligible = new Set(
      loads.filter((l) => l.initial > 0).map((l) => l.sku),
    );
    const blocked = [...this.reasons].filter(([sku]) => !eligible.has(sku));
    return {
      reviewReasons: Object.fromEntries(
        blocked.map(([sku, reasons]) => [sku, [...reasons].join(" ")]),
      ),
      warnings: this.excluded
        ? [
            `${this.excluded} loads excluded from allocation. ${blocked.length} SKUs have no eligible slot. Positive order lines for those SKUs go to human review.`,
          ]
        : [],
    };
  }
}
