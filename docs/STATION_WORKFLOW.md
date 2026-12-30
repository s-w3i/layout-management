# Automatic warehouse execution and station APIs

The automatic ASRS demonstration defaults to **1×** and uses authenticated HTTP confirmations. At 2× through MAX the simulation worker processes automatic instructions at their scheduled event times using the same station command handlers. Each confirmation and its stock movements are logged. External stations continue to supply their own confirmations at every speed. Stock belongs to the run in `asrs.sqlite`; operational warehouse stock in `app.sqlite` is unaffected.

## Prepare and start

Use the existing local `POST /api/asrs/runs` preparation endpoint with the warehouse, historical dataset, selection and motion settings. Optional fields:

```json
{
  "run_mode": "live",
  "replenishment_strategy": "dynamic",
  "zone_modes": { "Z01": "asrs", "Z02": "manual" },
  "execution_mode": "simulated",
  "supply_stock": { "001234": "100", "005678": "50.25" }
}
```

`simulated` is the default. `external` disables automatic device confirmations and lets an external station/WCS client complete work. Preparation and start/pause/stop remain trusted local management operations, not public integration commands.

If `supply_stock` is omitted, new runs generate finite sample supply equal to selected positive demand for each SKU with eligible opening stock. The UI displays its synthetic origin and current quantity before Start. Supplying an object replaces that default. Omitted SKU quantities are zero, and `{}` starts with no supply. All opening supply is accounted for in the ledger.

All selected historical rows queue at Start. Dates, times, store/order references and source rows remain unchanged for traceability. The clock measures execution time independently of the original dates. Choose [playback speed](ASRS.md#playback-speed) at setup or during a run. Pause freezes the clock and automatic work. The server continues without an open browser.

Choose `once`, `live` or `repeat` as the run mode. Every new run tracks tote exchanges. The run’s `replenishment_strategy` applies to the entire warehouse. Use `"dynamic"` for any compatible free slot in the original zone or `"fixed"` (default) for the SKU’s published slot set in that zone. Start a new run to change strategies. Generation and publication require no strategy.

The optional `zone_modes` map controls equipment only. Mini-load grids default to `"asrs"` and allow `"manual"`. Manual and AMR shelf grids use `"manual"`. In the example both Z01 and Z02 use Dynamic. The server rejects the old `replenishment_zones` run parameter. New runs ignore any such fields on older releases. Already prepared runs retain their original settings when resumed.

Automatic repeat with sample supply logs simulated receipts to restore reserve balances between waves and cover full replacement quantities. Set `supply_stock` explicitly, including an empty object, to disable simulated deliveries. External mode requires operator or integration receipts. Each replacement must come from a single lot. The sample or default supply lot is `RESERVE`. Opening stored totes use `OPENING`. Supply lot balances and locks are in `state.supply_lots`, in integer millionths. Use the same lot on subsequent receipts to consolidate a short lot.

## Tracked picks and exchanges

1. Use the current task action and revisions. Scan the expected physical `tote_id` and `slot_id`. The stable `load_id` identifies the replenishment target. The published release identifies the original SKU set and static addresses.
2. Confirm the movement and verify the observed stock. ASRS performs pickup and station arrival. Manual mode confirms arrival at the pick face. The pick deducts stock only when the order lines and remaining count reconcile. A partially picked tote stays in service. Only ASRS needs a return trip for a partial tote.
3. When the confirmed remaining quantity is zero, issue `confirm-empty` with `observed_quantity: "0"`. The stock record releases the physical tote and slot. The station is free while reserve stock or a compatible destination is unavailable.
4. A predicted last pick may reserve finite supply in advance. The dispatcher holds a different barcode and an eligible empty slot for the inbound task. Verify the reserved lot, SKU, receiving revision, exact quantity and gross weight in kg. The simulator estimates weight from unit weight and quantity with zero tare. An operator can enter the measured gross weight. The configured ASRS limit is enforced.
5. `confirm-replacement` transfers reserved stock once. The task then moves the tote to its destination. Send `confirm-movement` with `step: "return"` using that inbound task’s slot and barcode to confirm deposit. Only this final confirmation increases pickable stock and completed replacement count.

A confirmed empty tote can later serve another SKU. Within a run the simulated pool starts with the opening barcodes and one spare per handling resource. The model assumes interchangeable single-slot totes. Each physical barcode can be held by only one load at a time.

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
| `GET /manual-review?status=open` | Lines with no eligible slot. Filter by `sku` and `status` (`open` or `handed_off`), paginate with `after` and `limit` |
| `POST /manual-review` | Record who will handle an open line or its external work reference |
| `GET /events?after=0` | Immutable events in sequence order, including `WORK_INSTRUCTION` events with `instruction_json` |
| `POST /tasks/{taskId}/confirm-movement` | Confirm `pickup`, `station_arrival` or `return` |
| `POST /tasks/{taskId}/verify-stock` | Submit observed tote quantity; mismatches block work |
| `POST /tasks/{taskId}/confirm-pick` | Deduct actual picked quantities and fulfill source lines |
| `POST /tasks/{taskId}/confirm-empty` | Verify zero and clear the old tote |
| `POST /tasks/{taskId}/confirm-replacement` | Verify replacement identity and move reserved units into the inbound tote |
| `POST /tasks/{taskId}/confirm-refill` | Complete a legacy same-tote refill |
| `POST /orders` | Append one new positive order to an active live or repeat run |
| `POST /tasks/{taskId}/report-exception` | Block affected work and retain its stock locks |
| `POST /tasks/{taskId}/resolve-exception` | Retry work or record a count adjustment and require fresh verification |
| `POST /receipts` | Add referenced incoming supply or a verified negative source return |

For live orders, POST the following fields to `/api/v1/asrs/runs/{runId}/orders`. Reuse the same request ID on retries. A successful response contains a durable `source_row` for the new order. The order reference is a customer label and can repeat across lines.

```json
{
  "request_id": "demand-421-line-1",
  "reason": "Customer order",
  "store": "STORE-01",
  "order_reference": "421",
  "sku": "001234",
  "quantity": "7"
}
```

### Orders without an eligible slot

If the live order response includes `routing: "manual_review"`, retain its `review_id`, `source_row` and `reason` for the human operator. Historical lines with the same problem appear in the same queue. These lines never reach the station task feed. The run shows total and open counts under `manual_review`. A repeat template with no eligible picks runs once and then accepts live orders.

After arranging manual processing, send a handoff to `POST /manual-review` using the source row returned by this run.

```json
{
  "request_id": "handoff-421-line-1",
  "source_row": 4,
  "reason": "Assigned to receiving desk under ticket H-42"
}
```

The handoff can be recorded while paused or after the run ends. An identical retry returns the saved response. A competing handoff returns `409`. The order stays unfulfilled and stock stays unchanged. Use the local `/api/asrs/runs/{id}/manual-review.csv` export to share the list with staff.

### Station instructions

Task responses include the next permitted `action`, its route, ready time, stable suggested request ID and example body. External clients should use their own durable request IDs. Act only on the current task state. Motion instructions become actionable at the modeled motion boundary for confirmation.

The complete machine-readable contract is at `GET /api/openapi.json`. Shared TypeScript contracts are in `shared/asrs-workflow.ts`.

### Picking example

After station arrival and successful verification, submit:

```json
{
  "request_id": "station-01-pick-000123",
  "reason": "Worker verified and completed picking",
  "station_id": "WS-01",
  "tote_id": "TOTE-001",
  "slot_id": "G20_2:L2:S1",
  "sku": "001234",
  "expected_task_revision": 5,
  "expected_tote_revision": 12,
  "lines": [{ "source_row": 2, "picked_quantity": "4" }],
  "remaining_quantity": "96"
}
```

The committed response includes `task_id`, `state`, task/tote revisions, exact `tote_quantity`, `confirmed_quantity` and `event_sequence`. A tote with 100 EA becomes 96 EA after this confirmation, and modeled warehouse on-hand decreases by 4 EA. Quantities are decimal strings in base EA with up to six decimal places. Read balances in exact integer millionths using `quantity_micro`, `reserved_micro` and `available_micro`.

A verification submits `observed_quantity` with the common task identity/revisions. A movement submits `step`. A replacement submits `previous_tote_id`, `lot`, numeric `gross_weight_kg`, `source_position_id`, `expected_source_revision` and `added_quantity`. A legacy refill submits `source_position_id` (currently `RECEIVING:{sku}`), `expected_source_revision`, `added_quantity` and `resulting_quantity`, plus the common task identity/revisions.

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
