# ASRS simulation

The **ASRS simulation** area ports the existing fixed-aisle mini-load crane model into the web application. It reads a deployed warehouse through its authenticated integration API, pins an immutable published release, and keeps its own inventory and stock-flow ledger. Python and Pygame are not runtime dependencies. Layout and slotting calculations continue to use the C++ engine; event scheduling runs in a dedicated TypeScript worker.

## Prepare and run

1. Set up the warehouse geometry, zones and location attributes. Use AMR shelves for manual handling or a **Mini-load ASRS** grid for automatic or manual handling. Import `resources/map/asrs/asrs_grid.grid.json` for the supplied nine-aisle map. Calculate stock requirements, generate the layout and review rejected loads.
2. In **Data & inventory**, register or synchronize the warehouse with the correct time zone and publish a release. For a layout with unassigned loads, explicitly check the warning on **Publish** to enable human review. Publication still requires successful validation and every rejected load must occupy zero slots.
3. Import the original order workbook or CSV if its dataset has only aggregates. Exact source rows, signed EA quantities and references are required for stock-flow traceability.
4. Open **ASRS simulation → New simulation → Connect** (new-run settings open automatically when there is no saved run). The current server supplies a temporary read-only integration key automatically. For another deployed warehouse, supply its origin and a read API key; use a trusted SSH tunnel or protected deployment connection. API keys are kept in memory and are never written into simulation configuration or logs.
5. Choose the published warehouse and order dataset. Choose one observed date, several observed dates, one month, several months, or the full dataset. Date/month choices come exclusively from the input calendar; month selections include only observed dates in those months.
6. Choose one **Replenishment strategy** for the entire warehouse. Review handling equipment, order flow, opening reserve, preparation lead time and motion settings. Press **Prepare simulation**. Preparation verifies the release checksum and copies selected original lines through the API. Review the pinned version, opening quantities and physical-data warnings, then press **Start**.
7. Choose **Starting speed** and start the run. Change **Speed** beside Start, Pause or Resume at any time before completion. Follow task progress beside the 3D or 2D view. Use **Open run data** for stock-flow, order-line, tote-balance, crane and task-history tables in a separate tab. **Stop** retains an explicitly incomplete ledger; use **Pause** when you intend to resume.

## Timing and scheduling

Each automated workstation owns one crane serving its adjacent automated rack rows. Each manual zone has a worker who visits the pick face, with walking time estimated at 1.3 m/s along the two grid axes from a shared receiving point. This estimate excludes pedestrian traffic and obstacle routing. Rack rows cannot be shared between cranes. The ported model supports one SKU in one single-slot tote per assignment. Unsupported multi-slot loads, missing slot geometry and unreachable rack rows fail preparation with an explanation.

Default motion assumptions match the original ASRS configuration: X 3 m/s and 1 m/s², Y 0.5 m/s and 0.5 m/s², Z 1 m/s and 0.5 m/s²; picking/refill handoff is 10 seconds. Additional extraction/replacement dwell defaults to zero. These are editable engineering assumptions. Manufacturer calibration is not supplied.

X rail travel and Z lift travel start together; their longer axis duration sets the travel time. Y forks extend/retract only while rail/lift travel is stopped. Acceleration equals deceleration. For distance `d`, speed `v`, and acceleration `a`, duration is `2√(d/a)` when `d ≤ v²/a`, otherwise `d/v + v/a`. Rendering samples the same analytical phases as event processing.

An ASRS pick reserves the original slot, retrieves the tote and presents it at the station. A partial tote returns to its reserved slot. Manual picks take place at the slot. A confirmed empty tote goes to collection. A large order can continue from another available tote, including a different aisle. The dispatcher prefers smaller remaining balances and breaks ties by revision and travel time. The model assumes a common receiving and empty-tote pool.

### Warehouse replenishment strategy

Choose the strategy once in **New simulation**. Every manual worker and ASRS crane in the run uses that choice. Layout generation determines initial SKU assignments. To compare the two strategies, start a second simulation with the same published release and order history. Both runs start from the same layout and keep independent stock records.

| Strategy | Eligible destinations for a replacement tote |
|---|---|
| Item 1 · Dynamic | Any free, compatible slot in the original zone |
| Item 2 · Fixed (default) | A free, compatible slot in the SKU’s published set in the original zone |

For example, SKU A has slots 01 and 02. After a pick empties the tote at 01, both 01 and 03 are free and compatible. Slot 02 is occupied. Fixed must choose 01. Dynamic may choose 01 or 03. Both use a different tote ID.

**Handling equipment by zone** changes who performs the work on a mini-load grid. Manual workers rank available destinations by walking distance. ASRS cranes rank reachable destinations by travel time. Equipment selection leaves the warehouse strategy unchanged.

A slot remains unavailable during retrieval, partial return and inbound reservation. A fixed set never expands automatically when all its slots are busy. Re-slot and publish a new release to change the set. A run pins the release and settings it started with. For a single fixed slot, each replacement goes back to that slot. Dynamic placement can also choose the original slot when it ranks first.

For both manual and ASRS zones, Boolean location flags inherit their parent values. A flag left unset throughout the address defaults to **No** for opening stock and replacement totes. A SKU requiring **Yes** still needs a matching location. Missing required SKU attributes, dimensions and weights stay missing.

The simulation verifies the SKU profile, physical dimensions, weight, special storage class, level, rack limits and equipment reach. It excludes unverified opening loads and blocks their occupied addresses from new putaway. Correct the underlying profile or location, regenerate, republish and start a new run to use those loads. AMR shelf cells receive simulated individual bin barcodes. Manual mode models worker tasks and scans. The separate AMR robot simulator is unchanged.

## Human review

Before **Start**, a warning shows how many selected order lines will need human review. The allocator checks each positive order line before creating work in either manual or ASRS zones. It uses the layout pinned to the run. If an SKU has some rejected loads and some eligible loads, only the eligible ones can serve demand. A temporary stockout of an eligible SKU still follows replenishment.

For example, order 421 includes 5 EA of A with a verified slot and 2 EA of B with three rejected loads. A proceeds through picking. B produces one review for 2 EA, even though three loads failed placement. The allocator records `MANUAL_REVIEW_REQUIRED` and creates no equipment task, stock reservation or replenishment for that line.

1. Click **Review orders** on the warning or go to **Open run data → Human review**.
2. Check the original order, source row, store, SKU, quantity and reason. Filter by SKU or handoff status. **Export human review** downloads every matching row.
3. Arrange processing outside the simulation. Enter the person's name or external work reference and choose **Record handoff**. Select **Handed off** to see the saved note, actor and time.

The handoff stays on record even after the run ends. Stock remains unchanged and the line stays unfulfilled. A one-wave run with these lines finishes with shortages. Existing completed runs keep their original history.

## Continuous operation

**One wave** ends after the selected orders and exchanges settle. **Live** stays running and accepts orders while busy or idle. **Repeat** creates a fresh copy of the selected rows one second after a wave drains. When the selection has no eligible picks, the first wave runs once and the simulation switches to **Live** to avoid repeating the same review work. Otherwise each wave has its own order lines and reviews. The simulation keeps the current slot occupancy, balances, pending stock history and clock. New orders are accepted once and do not become part of the repeating template. Supply is finite. With automatic repeat and sample stock, each supplier delivery is logged as a receipt. These restore consumed reserve between waves and cover a shortfall when a partially depleted tote needs replacement. Choose an empty or configured reserve to require explicit receipts. Monitor available disk space during long runs because order, confirmation and movement histories are retained.

All selected historical orders queue at **Start**. Original source dates/times remain in the audit log but do not delay arrivals. Stock and reservations are continuous across the selected input. The run clock measures elapsed execution from the first selected date's display origin; it does not replay calendar gaps. Wall-clock UTC audit timestamps are recorded separately.

### Playback speed

New runs default to **1×**. The speed selector is available before starting, while running and while paused. Changing speed keeps the current simulated time and the same pending work. Pause freezes the clock. Resume and server recovery retain the selected speed and checkpoint.

| Speed | Clock behavior |
| --- | --- |
| 1× | One second of simulation per running second. |
| 2×, 5×, 10×, 50×, 100× | Target the selected multiple of elapsed running time. A 60-second replenishment lead takes about six running seconds at 10× when the machine can keep up. |
| MAX | Advance to the next scheduled event as soon as the worker can process it. Throughput depends on the workload and storage. If only external confirmations, new demand or supply can unblock work, the clock waits. |

Every speed retains motion durations, preparation lead times, reservations, stock verification and confirmation checks. At MAX the browser displays sampled positions from committed updates. Faster events can finish between frames. Use the event log to inspect each move. Speed changes do not alter crane axis limits or the historical date selection.

In automatic mode at 1×, the simulated device client submits authenticated HTTP requests. At faster settings the worker applies each simulated device instruction through the same station command handlers at its scheduled simulation time. The worker commits device actions, confirmations, inventory events and a recovery checkpoint together in batches. External mode always waits for actual operator or API confirmations. See the [station workflow](STATION_WORKFLOW.md).

## Stock and replenishment

Opening quantities come from eligible **ASSIGNED** rows of the pinned slotting release, one opening entry per tote. They are simulated quantities, independent of actual warehouse counts. The SKU target is the sum of eligible opening loads. The threshold comes directly from `planning_inputs.stock[].minimum_buffer_stock_ea`. Missing thresholds require recalculating stock and republishing.

A planned last pick requests preparation early. Once a complete lot is reserved, preparation takes the configured lead time (default 60 seconds). The exchange still requires a confirmed zero count and empty removal, even if the SKU is above its buffer. A partial pick cancels any unnecessary supply reservation. A late delivery leaves the station free for other work.

A new tote and a suitable destination are held together before packing. Packing moves stock from receiving to the inbound tote exactly once. Only a confirmed deposit releases it for picking. Totes in transit count toward on-hand stock but have zero available stock. A separate task and movement history links each outgoing and incoming barcode to its load and slot.

For example, three totes of 10 EA and a reserve of 100 EA start with 130 EA. A 23 EA pick empties two totes and leaves 7 EA in the third. Two replacements of 10 EA give 27 EA available and 80 EA in reserve, totaling 107 EA.

Positive source quantities are outbound demand. Negative quantities are modeled as returns into receiving; zero quantities are recorded as no movement. Return receipts require simulated or external stock verification. Returned stock is put away only within existing assigned capacity, with excess retained in receiving. Demand without an accessible assigned tote is recorded as unfulfilled and produces **completed with shortages**, rather than fabricated stock or a false successful fulfillment. Positive lines are fulfilled when their actual picked quantity is confirmed; transport completes separately after tote return. Partial picks retain pending demand.

Quantities use exact integer millionths of EA. Each persisted batch checks `on hand = opening + receipts + returns + count adjustments − confirmed outbound`. Opening includes finite sample supply. Receiving-to-tote putaway and tote transport have zero overall on-hand delta. No simulator request posts to the real warehouse inventory API.

## Trace stock flow

The immutable ledger records opening stock, outbound picks, replenishment requests and receipts, returns, internal putaway, tote pickup/workstation/departure/return, zero lines and unfulfilled demand. It retains sequence, simulated local timestamp, source date/time and original file row, order reference, store, SKU, tote load, crane/cycle, quantity, exact inventory deltas, load/SKU balances and origin/destination.

An order line can appear in several outbound movements when split; summing its outbound quantities gives its fulfilled amount. Internal movements report transported quantity with zero global stock delta. Replenishment events retain the source line that triggered the request. Transport for a consolidated presentation can span several lines; its cycle ID joins it to the corresponding outbound events. Source references and source times can be blank if the original file did not provide them.

Filter by exact SKU, source row and movement kind. Follow the latest movements, or browse the complete ledger from the beginning. CSV exports include **all matching records**, beyond the current page, plus run/release/dataset IDs and time zone. The order-line view separately records fulfilled/returned quantities, status and unmet quantities. Tote balances include SKU buffer/initial-target summaries.

### SKU in / out

Simulation crane work has stable task IDs: `DEL-{run_id}-{cycle_id}` for delivery/picking and `RPL-{run_id}-{cycle_id}` for replenishment. A cycle’s transport and stock movements share its task ID, including receiving and external portions of one refill. Task IDs and purposes appear in stock flow, SKU in/out and their CSV exports. IDs include the run ID to distinguish simulations. Existing saved runs receive the same deterministic IDs when read; stored events and original cycle references are preserved.

Use **Stock-flow audit → SKU in / out** for the quantity ledger. It includes actual consumption (`ORDER_OUT`), packed replacements (`REPLACEMENT_PACKED`) and legacy refill events and returns (`RETURN_IN`). Opening stock is shown as the **Initial assigned EA** column. Consumption, replenishment and returned quantities have separate columns and named movement badges.

Each row shows the SKU balance before and after that event, order reference, original source row, and the affected tote’s before/after quantities. A split order line has several consumption rows; their consumed quantities sum to its fulfilled quantity. On replenishment rows, the linked order line caused the refill and does not represent additional consumption.

SKU balances include receiving plus all assigned totes, including totes in transit. Packing increases tote stock while leaving total SKU stock unchanged. Look for `PUTAWAY_CONFIRMED` to verify that stock became available. External receipts increase total SKU stock. Filters and pagination preserve the original event-time balances. This view also works for existing saved runs without rewriting their events. Its CSV uses exact EA quantities and exports all matching rows.

## Persistence and local endpoints

Runtime simulation data lives in **`.data/asrs.sqlite`** (or `DATA_DIR/asrs.sqlite`) alongside the warehouse’s `app.sqlite`. Inputs, pinned release, stock, events, completed cycles and checkpoints persist. A checkpoint and its stock-flow writes commit in one SQLite transaction. After a crash, an interrupted running simulation becomes paused and resumes from its last committed event without posting twice. Interrupted preparations become failed and must be prepared again. One simulation runs/prepares at a time; previously prepared or paused runs remain available.

Run provenance also records the simulation engine version. A run from a different algorithm version requires preparing a new run; saved results remain readable.

One application process may own a simulation database. Another server using the same `DATA_DIR` is refused before recovery can disturb an active run; use separate data directories for concurrent deployments. A stale owner left by a terminated process is reclaimed on startup.

These endpoints belong to the trusted local management application and use the same host/origin protection as its UI:

| Endpoint                             | Purpose                                                                                               |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `POST /api/asrs/connect`             | Connect using `{base_url,token}`; local source needs no pasted key                                    |
| `POST /api/asrs/calendar`            | Read a dataset calendar using source connection and `dataset_id`                                      |
| `GET /api/asrs/runs`                 | Most recent 100 saved run headers                                                                     |
| `POST /api/asrs/runs`                | Prepare with source, warehouse/dataset IDs, name, selection and settings                              |
| `POST /api/asrs/zones` | Read equipment defaults in `zone_modes` for the published warehouse |
| `GET /api/asrs/runs/{id}`            | Status, provenance, progress, current crane/stock metrics                                             |
| `DELETE /api/asrs/runs/{id}`         | Permanently remove one finished simulation and its ledger and utilization history. Active and resumable runs return 409. |
| `GET /api/asrs/runs/{id}/model`      | Pinned release and validated crane/tote model                                                         |
| `POST /api/asrs/runs/{id}/control`   | `{"action":"resume"}`, `{"action":"pause"}`, `{"action":"stop"}` or `{"action":"speed","speed":"max"}`                     |
| `GET /api/asrs/runs/{id}/events`     | Stock-flow cursor feed: `after,limit,sku,source_row,kind`; `latest=1` samples latest matching records |
| `GET /api/asrs/runs/{id}/orders`     | Source-line cursor feed: `after,limit,sku,status,date`                                                |
| `GET /api/asrs/runs/{id}/manual-review` | Human review queue filtered by `after,limit,sku,status` |
| `POST /api/asrs/runs/{id}/manual-review` | Record a handoff with `source_row,request_id,reason` |
| `GET /api/asrs/runs/{id}/manual-review.csv` | Export matching review lines and handoffs |
| `GET /api/asrs/runs/{id}/sku-movements` | SKU quantity ledger: `after,limit,sku,source_row,movement`; movement is `consume`, `replenish` or `return`; `latest=1` samples the latest matches |
| `GET /api/asrs/runs/{id}/stock`      | Current tote balances; optional exact `sku`                                                           |
| `GET /api/asrs/runs/{id}/events.csv` | Stream every matching stock-flow record                                                               |
| `GET /api/asrs/runs/{id}/orders.csv` | Stream every matching source order line and fulfillment status                                        |
| `GET /api/asrs/runs/{id}/sku-movements.csv` | Export all matching SKU quantity movements in EA, with the same SKU/source-row/movement filters |

Selections use `{mode:"one_date",dates:["2023-01-03"]}`, `multiple_dates`, `{mode:"one_month",months:["2023-01"]}`, `multiple_months`, or `{mode:"full"}`. The settings contract and defaults are in `shared/asrs.ts`. Set `replenishment_strategy` to `"dynamic"` or `"fixed"` (default) at the top level of the run request. Preparation also accepts `execution_mode: "simulated" | "external"` and optional `supply_stock` quantities; see [station workflow](STATION_WORKFLOW.md). Set `settings.speed` to 1 (default), 2, 5, 10, 50, 100 or the string `"max"`. Use the same values in the speed control request. Leave `skip_idle` omitted or false. Selected input dates filter demand; all selected work queues together at Start. The deployed warehouse’s authenticated calendar and cursor APIs are documented in [API.md](API.md).

For a complete backup, stop the server and archive the entire runtime data directory, including **both SQLite databases** and original uploads. The warehouse Overview database-only backup covers `app.sqlite`; it does not include the separate simulation ledger. Simulation results are runtime data and are not uploaded to Git.
