import { useState } from "react";
import type { Row } from "../../shared/model";
import { exactQuantity } from "../../shared/inventory";
import { api } from "./api";
import { Panel, Table } from "./components";

export function strategyLabel(config: Row) {
  if (config.replenishment_strategy === "fixed") return "Fixed · all zones";
  if (config.replenishment_strategy === "dynamic") return "Dynamic · all zones";
  return config.replenishment_zones
    ? "Historical · per-zone rules"
    : "Historical refill";
}

const actionName = (body: Row) => {
  if (body.command === "confirm-movement")
    return body.step === "return"
      ? "Confirm placement"
      : body.step === "pickup"
        ? "Confirm retrieval"
        : "Confirm arrival";
  return (
    (
      {
        "confirm-empty": "Remove empty tote",
        "confirm-replacement": "Pack replacement",
        "confirm-pick": "Confirm pick",
        "verify-stock": "Verify stock",
      } as Row
    )[body.command] ?? "Receive return"
  );
};

export function ToteOperations({ run }: { run: Row }) {
  const { state, config } = run;
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const [kind, setKind] = useState(
    config.run_mode === "once" ? "receipts" : "orders",
  );
  const [request, setRequest] = useState(() => crypto.randomUUID());
  const send = async (route: string, body: Row, label: string) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api("/api/asrs/runs/" + run.id + "/" + route, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setNotice(
        result.routing === "manual_review"
          ? `Sent to human review · ${result.reason}`
          : label + " recorded",
      );
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const external = config.execution_mode === "external";
  const continuous = config.run_mode !== "once";
  return (
    <Panel
      title="Tote operations"
      subtitle={`${config.run_mode === "repeat" ? "Repeat · wave " + config.wave : continuous ? "Live demand" : "One wave"} · ${state.totals.replenishments} replacements stored · ${state.empty_totes.length} empty totes available`}
    >
      <div className="tote-zones">
        <span>{strategyLabel(config)}</span>
        {Object.entries(config.zone_modes ?? {}).map(([z, mode]) => (
          <span key={z}>
            {z} · {mode === "manual" ? "Manual" : "ASRS"}
          </span>
        ))}
        {Object.entries<Row>(config.replenishment_zones ?? {}).map(([z, p]) => (
          <span key={z}>
            {z} · {p.mode === "manual" ? "Manual" : "ASRS"} ·{" "}
            {p.rule === "dynamic" ? "1 Dynamic" : "2 Fixed"}
          </span>
        ))}
      </div>
      {!!state.exchanges.length && (
        <Table
          label="Replacement queue"
          rows={state.exchanges}
          columns={[
            { key: "zone_id", label: "Zone" },
            { key: "sku", label: "SKU" },
            { key: "previous_tote_id", label: "Removed" },
            { key: "tote_id", label: "Replacement" },
            { key: "slot_id", label: "Destination" },
            {
              key: "required_micro",
              label: "Required EA",
              render: (v) => exactQuantity(v),
            },
            { key: "waiting_for", label: "Waiting for" },
          ]}
        />
      )}
      {error && (
        <p role="alert" className="notice warning">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="asrs-help">
          {notice}
        </p>
      )}
      {run.status === "running" && (
        <>
          {external &&
            state.pending_actions.map((a: Row) => {
              const b = a.body,
                label = actionName(b);
              const countKey =
                b.command === "confirm-pick"
                  ? "remaining_quantity"
                  : b.command === "confirm-replacement"
                    ? "added_quantity"
                    : b.command
                      ? "observed_quantity"
                      : "quantity";
              return (
                <form
                  className="tote-action"
                  key={a.request_id}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = Object.fromEntries(
                      new FormData(e.currentTarget),
                    );
                    const lines = b.lines?.map((line: Row) => ({
                      ...line,
                      picked_quantity: data["line" + line.source_row],
                    }));
                    for (const line of b.lines ?? [])
                      delete data["line" + line.source_row];
                    void send(
                      a.route,
                      {
                        ...b,
                        ...data,
                        lines,
                        gross_weight_kg: data.gross_weight_kg
                          ? Number(data.gross_weight_kg)
                          : undefined,
                        reason: "Operator confirmed " + label,
                      },
                      label,
                    );
                  }}
                >
                  <strong>
                    {b.station_id ?? "Receiving"} · {label} · SKU {b.sku}
                  </strong>
                  {b.previous_tote_id && (
                    <span>Empty tote {b.previous_tote_id} removed</span>
                  )}
                  {b.tote_id && (
                    <label>
                      Scan tote {b.tote_id}
                      <input required name="tote_id" autoComplete="off" />
                    </label>
                  )}
                  {b.slot_id && (
                    <label>
                      Slot {b.slot_id}
                      <input required name="slot_id" autoComplete="off" />
                    </label>
                  )}
                  {b.command === "confirm-replacement" && (
                    <>
                      <label>
                        Scan SKU {b.sku}
                        <input required name="sku" autoComplete="off" />
                      </label>
                      <label>
                        Scan lot {b.lot}
                        <input required name="lot" autoComplete="off" />
                      </label>
                      <label>
                        Gross kg · estimate{" "}
                        {Number(b.gross_weight_kg.toFixed(4))}
                        <input
                          required
                          name="gross_weight_kg"
                          inputMode="decimal"
                        />
                      </label>
                    </>
                  )}
                  {b.lines?.map((l: Row) => (
                    <label key={l.source_row}>
                      Picked EA · row {l.source_row} (max {l.picked_quantity})
                      <input
                        required
                        name={"line" + l.source_row}
                        inputMode="decimal"
                      />
                    </label>
                  ))}
                  {b[countKey] != null && (
                    <label>
                      {countKey.replaceAll("_", " ")} · expected {b[countKey]}
                      <input required name={countKey} inputMode="decimal" />
                    </label>
                  )}
                  <button disabled={busy} className="button button-primary">
                    {label}
                  </button>
                </form>
              );
            })}
          {state.tasks
            .filter((t: Row) => t.state === "blocked")
            .map((t: Row) => (
              <form
                key={t.id}
                className="tote-action"
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = Object.fromEntries(
                    new FormData(e.currentTarget),
                  );
                  void send(
                    "tasks/" + encodeURIComponent(t.id) + "/resolve-exception",
                    {
                      station_id: t.station_id,
                      tote_id: t.tote_id,
                      sku: t.sku,
                      slot_id: t.slot_id,
                      request_id: crypto.randomUUID(),
                      expected_task_revision: t.revision,
                      expected_tote_revision: t.tote_revision,
                      resolution: data.observed_quantity
                        ? "adjust_count"
                        : "retry",
                      ...data,
                    },
                    "Resolution",
                  );
                }}
              >
                <strong>
                  {t.station_id} · {t.tote_id} · {t.exception}
                </strong>
                <label>
                  Reason
                  <input required name="reason" />
                </label>
                {t.resume_state === "awaiting_verification" && (
                  <label>
                    Corrected EA (leave blank to retry)
                    <input name="observed_quantity" inputMode="decimal" />
                  </label>
                )}
                <button disabled={busy} className="button">
                  Resolve exception
                </button>
              </form>
            ))}
          <form
            className="tote-action"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const data = Object.fromEntries(new FormData(form));
              const supply = state.supply.find((r: Row) => r.sku === data.sku);
              const receipt = kind === "receipts";
              if (
                await send(
                  kind,
                  {
                    ...data,
                    request_id: request,
                    reason: "Local " + kind,
                    expected_source_revision: receipt
                      ? (supply?.revision ?? 1)
                      : undefined,
                  },
                  receipt ? "Receipt" : "Order",
                )
              ) {
                form.reset();
                setRequest(crypto.randomUUID());
              }
            }}
          >
            <label>
              New transaction
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                {continuous && <option value="orders">Order</option>}
                <option value="receipts">Supply receipt</option>
              </select>
            </label>
            <label>
              SKU
              <input name="sku" required maxLength={120} />
            </label>
            <label>
              Quantity EA
              <input name="quantity" inputMode="decimal" required />
            </label>
            {kind === "orders" && (
              <label>
                Store
                <input name="store" required maxLength={120} />
              </label>
            )}
            {kind === "receipts" && (
              <label>
                Lot
                <input
                  name="lot"
                  defaultValue="RESERVE"
                  required
                  maxLength={120}
                />
              </label>
            )}
            <label>
              Reference
              <input
                name={
                  kind === "orders" ? "order_reference" : "source_reference"
                }
                required
                maxLength={120}
              />
            </label>
            <button className="button" disabled={busy}>
              {kind === "orders" ? "Submit order" : "Receive supply"}
            </button>
          </form>
        </>
      )}
    </Panel>
  );
}
