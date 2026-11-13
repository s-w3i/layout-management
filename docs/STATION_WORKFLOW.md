# Automatic warehouse execution and station APIs

The automatic ASRS demonstration runs at **1×**. Simulated equipment and stations read instructions and submit authenticated HTTP confirmations through the same integration API available to external clients. Stock belongs to the run in `asrs.sqlite`; operational warehouse stock in `app.sqlite` is unaffected.

## Prepare and start

Use the existing local `POST /api/asrs/runs` preparation endpoint with the warehouse, historical dataset, selection and motion settings. Optional fields:

```json
{
  "execution_mode": "simulated",
  "supply_stock": { "001234": "100", "005678": "50.25" }
}
```

`simulated` is the default. `external` disables automatic device confirmations and lets an external station/WCS client complete work. Preparation and start/pause/stop remain trusted local management operations, not public integration commands.

If `supply_stock` is omitted, preparation generates finite opening sample supply equal to selected positive demand for each SKU. The UI displays its synthetic origin and current quantity before Start. Supplying an object replaces that default: omitted SKU quantities are zero, and `{}` starts with no supply. All opening supply is accounted for in the ledger.

All selected historical rows queue at Start. Dates, times, store/order references and source rows remain unchanged for traceability. Run elapsed time is independent of those original dates; there are no simulated calendar gaps or speed controls. Pause freezes the clock and automatic work. The server continues without an open browser.

## Picking and refilling

Picking follows **reserve → retrieve → arrive → verify → confirm pick → return**. Reservations reduce availability, not physical quantity. Movement confirmations update location. Verified pre-pick stock must reconcile with actual picked quantities and the reported remaining count. Only pick confirmation deducts quantity and updates order fulfillment, atomically. This system treats that confirmation as the outbound boundary: there is no staging stock or later second deduction. Transport completion occurs separately when the tote returns.

Refilling follows **request → reserve supply → prepare → retrieve → arrive → verify → confirm refill → return**. The SKU-wide buffer and emergency stockout rules trigger requests, coalesced per tote. Preparation consumes real elapsed time. A refill deducts its reserved receiving supply and adds the same quantity to the tote, up to its initial assigned quantity. It never creates stock. A partial refill leaves further refill work pending; absent supply produces `waiting_for_supply` while other executable work continues.

Negative source rows become verified return receipts through the same API. Positive receipts can add further referenced supply. Returns and receipts are distinct from internal refill transfers.

## API access

Prefix all routes below with `/api/v1/asrs/runs/{runId}`. Use `Authorization: Bearer YOUR_API_KEY`. Existing `read` keys retrieve data; `operate` keys can also mutate it. Actor identity comes from the authenticated integration key. Use the existing protected deployment/SSH connection model; these APIs do not introduce a user login system.

| Method / route | Result |
| --- | --- |
| `GET /snapshot` | Committed run state, tote/supply balances, task/action history and matching event cursor |
| `GET /tasks?after=0&limit=100` | Task instructions/history with sequence cursor; optional `station_id`, `state` filters |
| `GET /stations/{stationId}/task` | Current task, or `task: null` |
| `GET /stock?sku=001234` | `{totes,supply}` including quantities, reservations, availability and revisions |
| `GET /orders?after=0` | Source lines, processed quantity, remaining demand and status |
| `GET /events?after=0` | Immutable events in sequence order, including `WORK_INSTRUCTION` events with `instruction_json` |
| `POST /tasks/{taskId}/confirm-movement` | Confirm `pickup`, `station_arrival` or `return` |
| `POST /tasks/{taskId}/verify-stock` | Submit observed tote quantity; mismatches block work |
| `POST /tasks/{taskId}/confirm-pick` | Deduct actual picked quantities and fulfill source lines |
| `POST /tasks/{taskId}/confirm-refill` | Transfer receiving supply into a verified tote |
| `POST /tasks/{taskId}/report-exception` | Block affected work and retain its stock locks |
| `POST /tasks/{taskId}/resolve-exception` | Retry work or record a count adjustment and require fresh verification |
| `POST /receipts` | Add referenced incoming supply or a verified negative source return |

Task responses include the next permitted `action`: its route, ready time, stable suggested request ID and example body. External clients should use their own durable request IDs. Act only on the current task state. Motion instructions become actionable at the modeled motion boundary; the 3D view waits at that boundary for confirmation.

The complete machine-readable contract is at `GET /api/openapi.json`. Shared TypeScript contracts are in `shared/asrs-workflow.ts`.

### Picking example

After station arrival and successful verification, submit:

```json
{
  "request_id": "station-01-pick-000123",
  "reason": "Worker verified and completed picking",
  "station_id": "WS-01",
  "tote_id": "TOTE-001",
  "sku": "001234",
  "expected_task_revision": 5,
  "expected_tote_revision": 12,
  "lines": [{ "source_row": 2, "picked_quantity": "4" }],
  "remaining_quantity": "96"
}
```

The committed response includes `task_id`, `state`, task/tote revisions, exact `tote_quantity`, `confirmed_quantity` and `event_sequence`. A tote with 100 EA becomes 96 EA after this confirmation, and modeled warehouse on-hand decreases by 4 EA. Quantities are decimal strings in base EA with up to six decimal places. Read balances in exact integer millionths using `quantity_micro`, `reserved_micro` and `available_micro`.

A verification submits `observed_quantity` with the common task identity/revisions. A movement submits `step`. A refill submits `source_position_id` (currently `RECEIVING:{sku}`), `expected_source_revision`, `added_quantity` and `resulting_quantity`, plus the common task identity/revisions.

### Receipt example

```json
{
  "request_id": "receipt-GR-001",
  "reason": "Confirmed incoming supply",
  "sku": "001234",
  "quantity": "20",
  "source_reference": "GR-001",
  "expected_source_revision": 1
}
```

Read the current source revision first; a new source starts at revision 1. A return additionally requires `kind: "return"`, the negative row's `source_row` and `verified: true`. SKU and quantity must match that released source row, and the row cannot be received twice.

## Reliability and exceptions

Every write requires `request_id`, `reason` and relevant revisions. Retrying the identical command with the same request ID returns the original committed response, even after task completion or run stop. Reusing the ID for another body returns `409`. Pending device requests persist so an uncertain response or restart does not duplicate stock changes.

Wrong identity, stale revision, invalid step order, over-pick, insufficient supply or over-capacity refill returns `409` without a partial update. Malformed quantity input returns `400`. An ordinary new mutation requires a running run; paused or stopped work cannot be advanced by an API call.

A mismatched count records `STOCK_DISCREPANCY` and blocks that task. Resolve it with `resolution: "adjust_count"`, `observed_quantity`, a reason and current revisions while the tote is at its station. This posts a separate adjustment, revalidates reservations and requires fresh verification. `resolution: "retry"` retries a blocked instruction. Short picks leave residual order demand pending. Blocked movements retain the last confirmed stock location and locks; they do not imply a successful delivery.

Commands serialize in the ASRS worker. Stock, reservations, order progress, task state, events, checkpoint, next instruction and stored retry response commit in one SQLite transaction. A failed transaction restores the engine's in-memory checkpoint as well. Snapshots pair committed balances with an event cursor.

The conservation rule is:

`Tote stock + supply = opening + receipts + returns + adjustments − confirmed outbound`

## Monitoring, exports and compatibility

The main simulation screen shows the 3D warehouse, run controls and task progress. **Open run data** opens the selected run in a separate tab, with finite supply, crane positions, verified/requested/confirmed quantities, count changes, exceptions, request IDs and recent device outcomes. Tables and their polling are loaded only in that data view. The data view links back to the same simulation and can be bookmarked. Task history and event exports preserve the source order/row links. Local exports include `/api/asrs/runs/{id}/tasks.csv` and `/api/asrs/runs/{id}/stock.csv` in addition to existing event/order/SKU movement exports.

New runs use engine `asrs_confirmations/v2` and checkpoint version 3. Database migration preserves existing events, quantities and saved results. Runs from the previous engine remain readable/exportable but require preparing a new run to execute the confirmation workflow. Do not reinterpret their historical timer-driven events as API confirmations.

This release provides run-scoped inventory and equipment/station integration behavior. Operational stock execution, live ERP order intake and PLC-specific protocols remain separate integrations.
