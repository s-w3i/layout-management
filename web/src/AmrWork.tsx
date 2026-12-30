import { useState } from "react";
import type { AmrStatus, AmrWork } from "../../shared/amr";
import { api } from "./api";

export type Product = { sku: string; minimum: number; target: number };
type Lookup = Product & {
  available: number;
  reserveMode: "unlimited";
  slots: { rack: string; address: string; units: number; target: number }[];
};
const phases: Record<string, string> = {
  TO_RACK: "Collecting rack",
  JACK_UP: "Lifting rack",
  TO_STATION: "In transit",
  PROCESSING: "Processing",
  AWAIT_CONFIRMATION: "Awaiting worker",
  RETURN_HOME: "Returning rack",
  JACK_DOWN: "Lowering rack",
  IDLE: "Idle",
};

export function AmrWorkPanel({
  status,
  products,
  refresh,
}: {
  status: AmrStatus;
  products: Product[];
  refresh: () => Promise<void>;
}) {
  const work = status.work!;
  const [sku, setSku] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [lookup, setLookup] = useState<Lookup>();
  const live = status.state === "running";
  const product = products.find((p) => p.sku === sku);
  async function command(action: string, ticket?: number) {
    setBusy(true);
    setMessage("");
    try {
      const result = await api("/api/amr/command", {
        method: "POST",
        body: JSON.stringify({
          runId: status.id,
          action,
          ticket,
          sku,
          quantity: Number(quantity),
        }),
      });
      setLookup(action === "lookup" ? result : undefined);
      if (action === "order") setMessage("Order " + result.order + " queued for " + sku);
      await refresh();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="amr-work">
      <header>
        <strong>Worker stations</strong>
        <span>
          {work.picked} {work.picked === 1 ? "unit" : "units"} picked · {work.refilled} replenished ·{" "}
          {work.pendingOrders} open {work.pendingOrders === 1 ? "order" : "orders"} ·{" "}
          {work.refillRequests} refill {work.refillRequests === 1 ? "request" : "requests"} ·{" "}
          {work.pendingRefills} open · {work.refillVisits} completed WS6{" "}
          {work.refillVisits === 1 ? "visit" : "visits"}
        </span>
      </header>
      <div className="amr-bays">
        {work.stations.map((visit, i) => (
          <article key={i} className={(visit?.ticket || visit?.finishAt) && live ? "ready" : ""}>
            <header>
              <strong>
                WS{i + 1} · {i === 5 ? "Replenishment" : "Picking"}
              </strong>
              <span>{visit ? phases[visit.phase] : "Free"}</span>
            </header>
            {visit && (
              <>
                <div>
                  {visit.robot} · Rack <b>{visit.rack}</b>
                </div>
                {visit.lines.map((line) => (
                  <div className="amr-line" key={line.address}>
                    <strong>
                      {i === 5 ? "Add" : "Pick"} {line.quantity} × {line.sku}
                    </strong>
                    <span>{line.address}</span>
                    <span>
                      Slot {line.before} → {line.after} units
                    </span>
                    <span>
                      SKU total {line.available} · min {line.minimum} · target {line.target}
                    </span>
                  </div>
                ))}
                {visit.finishAt != null && live && (
                  <strong>
                    {Math.max(0, visit.finishAt - (status.simTime ?? 0)).toFixed(1)} sim s remaining
                  </strong>
                )}
                {visit.ticket && live && status.timing?.workerMode !== "simulated" && (
                  <button
                    className="button primary"
                    disabled={busy}
                    onClick={() => void command("confirm", visit.ticket)}
                  >
                    {i === 5 ? "Confirm replenishment" : "Confirm pick"} · WS{i + 1}
                  </button>
                )}
              </>
            )}
          </article>
        ))}
      </div>
      {live && (
        <div className="amr-order">
          <label>
            SKU
            <input
              list="amr-skus"
              value={sku}
              onChange={(e) => {
                setSku(e.target.value.trim());
                setLookup(undefined);
              }}
              placeholder="Search SKU"
            />
          </label>
          <datalist id="amr-skus">
            {products.map((p) => (
              <option value={p.sku} key={p.sku} />
            ))}
          </datalist>
          <label>
            Units
            <input
              type="number"
              min="1"
              max="1000000000"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </label>
          <button className="button" disabled={busy || !product} onClick={() => void command("lookup")}>
            Check stock
          </button>
          <button
            className="button primary"
            disabled={busy || !product || !quantity}
            onClick={() => void command("order")}
          >
            Add order
          </button>
          {product && (
            <span>
              Min {product.minimum} · Target {product.target}
            </span>
          )}
        </div>
      )}
      {message && <div role="status">{message}</div>}
      {lookup && (
        <div>
          Last check · {lookup.sku} · {lookup.available} on racks · WS6 supply is unlimited
          {lookup.slots.map((s) => (
            <div key={s.address}>
              {s.address} · {s.units}/{s.target}
            </div>
          ))}
        </div>
      )}
      <History work={work} />
    </section>
  );
}
function History({ work }: { work: AmrWork }) {
  return (
    <details>
      <summary>Robot status and recent confirmations</summary>
      {work.robots.map((robot) => (
        <div key={robot.robot}>
          {robot.robot} · {phases[robot.phase]} {robot.rack}
        </div>
      ))}
      <hr />
      {work.recent.map((event, i) => (
        <div key={i}>{event}</div>
      ))}
    </details>
  );
}
