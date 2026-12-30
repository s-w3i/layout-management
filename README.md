# Layout Generator

A web application for warehouse layout planning, inventory management and ASRS simulation. Generate and publish warehouse layouts, then run an automatic 3D warehouse demonstration with authenticated stock-confirmation APIs.

## AMR and ASRS reslotting

The `web-based` branch includes both initial layouts and 982,992 historical order lines. After installing the [build prerequisites](#local-setup-prerequisites), run `./scripts/run.sh` from the checkout. Open [AMR](http://127.0.0.1:4317/?reslotting=amr) or [ASRS](http://127.0.0.1:4317/?reslotting=asrs) under **Warehouse Management → Reslotting**. You can generate suggestions immediately without importing a workbook, copying a database or rebuilding the layouts.

To test a month, choose **Open CSV test → Load August 2023 → Mock completion → Review now**. After the decision, load September for a second review. The buttons read the existing files in `resources/data/`. Each system has its own history and reset. See the [reslotting guide](docs/RESLOTTING.md) for full simulations and performance comparisons.

## Local setup prerequisites

Install these on the machine that will run the application:

- Node.js 22.23.4 or later, with npm and its built-in SQLite module. The bundled SQLite library must be 3.51.3 or later.
- CMake 3.16 or later.
- A C++20 compiler, such as GCC 11 or later.
- Git, Git LFS and internet access for dependency and dataset downloads.
- Python 3.10 or newer on `PATH` as `python3` for full AMR CSV replay. Manual review, CSV mock completion and ASRS replay use the standard application build.

On Ubuntu/Debian, install the build tools:

```bash
sudo apt-get update
sudo apt-get install -y build-essential cmake git git-lfs
git lfs install
```

Install Node.js separately if necessary, then check its version:

```bash
node --version
npm --version
node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(":memory:"); console.log(db.prepare("SELECT sqlite_version() AS version").get()); db.close();'
```

## Checkout and build

```bash
git clone --branch web-based --single-branch https://github.com/s-w3i/layout-management.git layout_generator
cd layout_generator
git lfs pull
sha256sum --check resources/SHA256SUMS
npm ci --include=dev
npm run build
```

Run these commands from the project directory.

## Start and stop

```bash
npm start
```

Open **http://127.0.0.1:4317**. Keep the terminal open; press **Ctrl+C** to stop the server.

Alternatively, the launcher installs missing dependencies, builds and starts the application:

```bash
./scripts/run.sh
```

To use another port:

```bash
PORT=4318 ./scripts/run.sh
```

Open **http://127.0.0.1:4318** when using that port. If a port is already occupied, stop the existing server in its terminal or choose a different port before starting another instance.

Use a browser with WebGL 2 support for the 3D view.

## Load the supplied data

1. In **Data preparation**, import `resources/data/Sample Data.xlsx` and import `resources/data/medicine_sku_attributes.csv` once under **SKU data completeness**. Choose **Analyze demand**. Review missing details and complete them or choose **Proceed without changes**. Use **Replace CSV** only when the source data changes.
2. In **Stock requirements**, choose the storage system, rack and slot specifications, carrying limits and coverage days. Review the hierarchy below and choose **Calculate requirements**. You can size stock before adding racks or workstations.
3. In **Warehouse grid**, create a grid or import a `.grid.json` from `resources/map/amr/` or `resources/map/asrs/`. A grid with its own equipment settings updates calculated stock automatically when the inputs are current. A grid without equipment settings uses the specifications from step 1. If you supplied a stock CSV, review any changes to capacity and provide matching stock quantities. The workspace keeps its SKU profiles and confirmed levels.
4. Use **Assign attributes** to set zone and child rules, then **Validate** to check capacity and missing assignments. Choose **Generate layout** and check placement results in **Review & export**.

## Read the stock calculation

Choose **Stock requirements → Calculate requirements** after setting the equipment, coverage days and hierarchy. The stock list includes all demand. **Required slots** counts verified SKU loads after purchasing-unit rounding, including every cell in each calculated multi-slot footprint. SKUs with incomplete physical measurements remain visible and unassigned. Missing branch values or loads that cannot fit block a complete total.

**Minimum racks** allows child branches to share a rack within each Level 1 group. **Dedicated racks** reserves separate racks for each final combination, including the physical class. These are alternative counts for the same stock. Both assume full racks, fixed load footprints, suitable local storage limits and the configured maximum slots per SKU per rack. The model checks AMR rack weight and the starting shelf for overweight loads.

An exact count requires a feasible packing and proof that fewer racks cannot work. When the search cannot close the gap, the page shows a range from the proven lower bound to a feasible packing. Grid gaps, fixed locations and local restrictions can require more racks. Generate a layout to verify placement on a specific map.

## Configure the attribute hierarchy

1. In **Stock requirements → Attribute hierarchy**, open **Review hierarchy**. The editor uses saved levels when available. **Auto suggest** looks for relationships among enabled Boolean columns without relying on their names. Review these patterns against your storage rules.
2. Drag attributes between levels or use the dropdowns. Use the arrows to move a whole level. Moving a rule to **Unassigned** disables it while preserving its saved location values. Dimensions, weight and oversize handling stay separate.
3. Check the branch preview. Parent totals include their children. Capacity counts physical slots matching the selected levels before weight, footprint and rack constraints. The slot-based rack estimate is a lower bound. Recalculate stock to check the minimum for each combination.
4. To enter only positive child flags, enable **Save only Yes for child levels**. Applying this option removes previously saved No entries for active child levels. For example, with Chilled → Flammable → Tablet, set Chilled to Yes or No on each zone. On a tablet rack, mark Tablet as Yes and leave Flammable blank. Matching treats the blank as No after checking for inherited values. Choosing No clears a local child flag. Auto Suggest also writes only Yes for child flags. SKU requirements and physical limits stay unchanged.
5. Choose **Apply hierarchy** to save the rules and invalidate the old placement result. Review conflicts before applying. Earlier grids keep their previous behavior until you apply a hierarchy.
6. In **Warehouse grid → Assign attributes**, select one or more zones and apply all Level 1 values. Select one or more aisles, racks, rack levels or slots. Set the required child flags and click **Apply** once. Inherited values remain locked. With the Yes-only option off, earlier levels must be inherited or set at that same location before saving.

### Detect and review rack aisles

1. After drawing zones, open **Warehouse grid → Design → Aisles**. The first preview suggests rack lines. A previously confirmed map opens with its saved assignments. Choose **Auto detect aisles** to recalculate them.
2. Each aisle belongs to one zone. Automatic detection follows one grid row or column at a time. A gap can be empty, deleted or part of a crossing. Racks on either side can still share an address prefix. Racks facing each other across a corridor form separate lines. Aisle edits never add travel lanes.
3. **Automatic direction** uses nearby rack runs and parallel access lanes to infer orientation, then joins aligned racks across gaps. When at least 90% of racks follow one direction and there is only one perpendicular line, it uses the dominant direction throughout. Choose **Mixed directions** to keep the perpendicular line, or choose **Vertical only** or **Horizontal only** to use a single direction. Each change creates a new draft and **Undo edit** restores the previous draft.
4. Filter by **Needs review** to check ambiguous lines and individual racks. Click a rack on the map, drag across several, or click a whole line in the list. Ctrl/Command-click adds or removes racks.
5. Under **Assign to aisle**, choose an aligned aisle, select **Other aisles in this zone**, or use **Create new aisle** for a straight selection. To select a destination visually, choose **Pick on map** and click a rack or an entry in the aisle list. The map shows the destination in orange and keeps your selected racks in blue.
6. If the destination would span multiple rows and columns, review the warning and check **Allow a custom aisle**. Choose **Apply** to update the draft. The racks keep their physical positions and travel lanes. **Undo edit** reverses the change. **Make one aisle** groups aligned racks. **Separate racks** gives each selected rack its own aisle.
7. **Confirm aisles** updates addresses in one undoable edit. Shared rules stay on the aisle. Where previous aisle rules differ, those values follow the individual racks. Shelf and slot rules keep their original rack. **Cancel** leaves all addresses unchanged. A saved custom aisle reopens as **Custom**. Running automatic detection again proposes straight lines and can replace custom groups if confirmed. After adding racks to a reviewed grid, review the new racks and join them manually or run detection again.

### Suggest child assignments (optional)

1. In **Warehouse grid → Assign attributes**, confirm the Level 1 values for each zone before using Auto Suggest. Use the actual facility boundaries for values such as Chilled and Ambient. Storage matching uses **No** for unset flags. Auto Suggest still needs explicit zone rules before it can write child assignments.
2. Choose an **Allocation mode**. **Minimum racks** lets child combinations share a rack using shelf and slot rules. **Dedicated racks** keeps each final combination on separate racks. The numbers beside each mode are targets for full racks. A shortage of suitable positions or existing assignments may change the number needed.
3. Check **Replan existing child rules** for a fresh allocation. Leave it unchecked to retain existing assignments and fill gaps. Both modes preserve zone rules, local storage limits and oversize capability.
4. Choose **Auto suggest allocation**. Review the assigned, unassigned and shared rack counts and the number of mixed aisles. Select one or more aisles, racks, rack levels or slots. Each local attribute level has its own controls. For example, if a rack inherits Chilled and stores both Flammable and Tablet, you can change Tablet directly. Inherited values stay locked. For a selection of multiple locations, the panel shows choices shared by all of them. Complete earlier levels first on an empty location. Use **View capacity** to check for shortages and **Undo draft edit** to reverse a change.
5. **Reset child attributes** clears the selected locations’ local child rules in the draft. It preserves inherited rules, physical limits and oversize capability. Check **Include lower locations** to also reset assignments stored below the selection. The count shows how many locations will change. Use **Undo draft edit** to restore them together.
6. **Cancel** discards the draft. **Confirm allocation** applies it as one undoable warehouse edit. Run **Validate** and check actual placements after generation.

Auto Suggest uses two steps within each Level 1 group.

- **Open racks by travel distance.** Prefer the shortest return trip to a single workstation using the directed lanes and their lengths in metres. Loaded AMRs cannot pass through another rack. At equal distances, prefer an aisle already holding the same attributes when compatible racks are available. Use address order for remaining ties and when there are no workstations. Saved assignments and physical eligibility take priority. Only actual ASRS buffers count.
- **Group attributes by aisle.** Group matching child combinations within each zone and aisle while keeping the same number of racks at each travel distance. Extend saved assignments first. If an aisle must contain different combinations, prefer those with the most inherited levels in common. A mixed aisle contains more than one assigned child combination. Unassigned racks do not count toward that total.

The draft stops assigning child rules once demand is covered. Surplus racks in each group remain gray and retain their zone membership and Level 1 values. They can receive compatible stock with **No** for the remaining unset flags. Auto Suggest does not move racks between temperature groups or change the travel scoring used by layout generation.

### Work with the warehouse grid

In **Design → Zone** or **Assign attributes**, start a drag in empty space and sweep over the edges of the racks you want. The blue outline and live count preview which racks the rectangle touches. Release to apply the zone or select locations at the current attribute scope. In aisle mode, touching one rack selects its entire aisle.

- **Design** creates or imports a floor plan. Draw racks and stations, use the Zone tool to change rack membership, and edit lanes or coordinates through the point inspector. Changing a zone membership changes the inherited rules. Edited grids keep aisle IDs in `aisle_assignments` so a new column does not renumber existing aisles. Legacy maps still load using their original column order.
- In **Design → Zone**, choose **Erase zone** and click a rack or drag over several. This clears their assignments and removes local rules on those racks and any emptied aisles or zones. **Reset zone allocation** clears all assignments and location rules after confirmation and returns to **Assign zone** with `Z01` ready. Both edits keep the physical grid and support Undo. Assign each white rack a zone before auto allocation or layout generation. Grid JSON stores a cleared assignment as `null` because a missing entry defaults to `Z01` on older grids.
- **Assign attributes** uses the same map. Click a rack to select its whole zone, aisle or rack according to the active selection mode. Drag a rectangle or use Ctrl/Command-click to toggle multiple targets. For keyboard access, use the arrow keys and Enter on the map or the searchable **Find** list with checkboxes. For rack levels and slots, choose the numbers before selecting racks. Only real ASRS buffers count.
- Choose a branch or set individual attributes. Check the affected locations and apply once. A conflict rejects the entire edit. To remove a local rule, open **Local limits and overrides** on its source location. Undo and redo treat a bulk edit as one action.
- **Design → View attribute capacity** shows the minimum rack count beside the number drawn. The minimum rounds demand up to full racks separately for each Level 1 branch. Without a hierarchy it uses total slot demand. Both estimates also account for overweight loads sharing a single starting shelf per rack. Choose a level to see the total if every branch through that level needs separate racks. Each level covers the same stock, so use one total at a time. For example, two child branches needing 13 slots each require four dedicated 12-slot racks, or three if they can share within the parent.
- **Attribute capacity** includes SKUs with positive length, width, height and weight. Incomplete measurements appear in a separate warning and those SKUs stay unassigned. Expand a parent to see its children or click a branch to highlight matching racks. **Find space** selects unfinished racks compatible with the last user-defined branch.
- **Physical storage** is a locked final level, including when there are no custom attributes. Each branch splits into **Standard** and **Oversize / Overweight**. The system checks rotated dimensions and weight against the standard slot and applicable machine limits. A SKU exceeding both limits counts once. Set **Oversize-capable storage** and appropriate local limits on eligible locations under **Assign attributes → Local limits and overrides**.
- Parent rows count assigned positions, including only actual ASRS buffers. Physical rows estimate usable positions. They check contiguous spaces, local limits and the required starting shelf for overweight stock (level 2, or level 1 for a single-level rack). Standard demand can use spare capable slots without counting them twice. A shortage can appear even when a parent has enough total slots. Generation checks the final arrangement and total rack weight.
- **Validate** links to missing inputs and highlights issues on the grid. Invalid geometry, missing workstations or racks and stale stock prevent generation. Shortages and missing profiles can produce a partial layout. Review actual placements and unassigned loads after generation.
- In **Validate**, click a rack to inspect its address. Select a rack level and slot to see the rules at the zone, aisle, rack, rack level and slot. Blue values are set on that row. Plain values are inherited. **No (default)** means the flag has no saved value at this location or its parents. Expand **Storage limits and other attributes** to see the selected slot’s limits and their sources. The inspector is read-only.

For the supplied medicine data, a chilled tablet branch can use `chilled=Yes` at a zone and `tablet=Yes` at a bay. An unset `flammable` flag defaults to No. If all three flags are unset, the location matches the general ambient branch. A SKU requiring Yes needs an explicit or inherited Yes on the location. Loads missing a required SKU value stay unassigned. Step 4 shows the reason.

Grid exports store ordered key groups in `attribute_hierarchy` and mirror level numbers in `attribute_catalog`. Importing another CSV keeps confirmed levels and leaves new rules unassigned for review.

In a **SKU attributes CSV**, an empty or whitespace-only Boolean cell means **No**, even when replacing a previous Yes. Blank dimensions and weights stay missing. An omitted column supplies no value. On the **warehouse grid**, capacity, slotting and replenishment apply the default No after inheritance. The grid keeps the flag editable until a value is explicitly saved.

## Initialize the database and integration access

The first start creates `.data/app.sqlite` and migrates existing workspace and asset JSON files. Keep the original `.data/` directory in place during this first start. Migration preserves the original files.

1. Open **Data & inventory → Overview**, set the warehouse time zone and register the warehouse.
2. On **Master data**, check SKU attributes and UOM conversions.
3. On **Inventory**, enter verified opening counts or import an opening-stock CSV. Calculated stock requirements are planning targets.
4. Finish layout generation, synchronize the warehouse, then open **Publish** to validate and publish a release.
5. On **Integration**, create a read or operate API key and copy it once. Use the [integration setup and API reference](docs/API.md) to connect the consuming system.

Use **Overview → Create backup** to create a consistent SQLite snapshot. Include original upload files in your backups too.

## Set up manual and ASRS simulation

1. Choose a warehouse grid and set its physical zones and attributes. Use a mini-load ASRS layout for automated zones. AMR shelf layouts support manual handling.
2. Calculate stock, generate the layout, register the warehouse and publish a release. Each usable load must fit a single verified storage slot. If validation passes with unassigned loads, check the warning on **Publish** to route affected order lines to human review. Import original order lines if the dataset contains only aggregates.
3. Open **ASRS simulation → New simulation → Connect**. Choose a published warehouse and order history. Choose one **Replenishment strategy** for every zone in this run. **Item 1 · Dynamic** allows any compatible free slot in the original zone. **Item 2 · Fixed** (default) limits each SKU to its published set of slots in that zone. To compare strategies, start another simulation using the same published layout.
4. Select dates and an order flow. **One wave** finishes after all work clears. **Continuous · accept live orders** stays open between orders. **Continuous · repeat selected orders** queues a new wave after the previous work clears.
5. Select an opening reserve and automatic or operator confirmation. Choose **Prepare simulation**, review balances in **Open run data**, then press **Start**.
6. Use **Tote operations** to monitor replacement queues, enter new orders and receive stock. In operator mode, confirm the scans and counts shown for each task. Pause before closing the browser if you want to freeze the clock.
7. Select **Open run data → Human review** to inspect order lines with no eligible slot. Export the list or record the person or work reference handling each line. [Recording a handoff](docs/ASRS.md#human-review) leaves stock and fulfillment unchanged.

New runs default to **1×**. Use **Starting speed** during setup or **Speed** beside the run controls to choose 1×, 2×, 5×, 10×, 50×, 100× or **MAX**. MAX runs through scheduled events as quickly as possible. External confirmations are still required in operator mode. A confirmed empty tote leaves the slot and returns to the reusable pool. A different tote carrying the same SKU becomes available after confirmed putaway. The [station APIs](docs/STATION_WORKFLOW.md) record these changes against a separate simulation ledger. Operational balances stay unchanged.

Follow the [ASRS setup and operation instructions](docs/ASRS.md) for source connections, playback controls and stock-flow exports. Stop the server and back up the complete `.data/` directory to preserve both warehouse and simulation databases.

To keep runtime data in another directory, set its absolute path when starting:

```bash
DATA_DIR=/absolute/path/to/warehouse-data npm start
```

Use separate data directories for concurrently running application instances.

## Back up and update

Stop the server with **Ctrl+C**. After the first run, back up the runtime data before updating:

```bash
tar -czf ../layout-generator-data-backup.tar.gz .data
```

Update, rebuild and restart:

```bash
git pull --ff-only origin web-based
git lfs pull
npm ci --include=dev
npm run build
npm start
```

Keep `.data/` when updating or moving the application. To restore the backup while the server is stopped, run this from the project directory:

```bash
tar -xzf ../layout-generator-data-backup.tar.gz
```

## Utilization in ASRS and AMR simulations

Open **Monitor** during a run or open a saved result. Select **Workstation**, **Machine** or **Inventory** to see the individual stations, machines or zones. **History** shows the readings on the simulation clock. Use **Export CSV** for warehouse and individual records, including the original counts, capacity, running minimum, maximum, first timestamps and weighted average. In AMR, choose the saved layout first and use the run selector beside Utilization to reopen an earlier result.

| Measurement | Numerator | Denominator |
| --- | --- | --- |
| Workstation | Seconds spent serving picks or refills, including confirmation waits in service | Station count × interval seconds |
| Machine | Seconds committed to a crane cycle or robot assignment, including travel and waits until release | Crane or robot count × interval seconds |
| Inventory | Occupied slots at the end of the interval | All usable storage slots, occupied and empty |

ASRS counts physically stored totes and excludes blocked or inactive positions from capacity. An empty reservation is vacant. AMR counts stocked shelf slots even while their rack travels. The transport-only reference map has no shelf inventory, so its inventory rate is unavailable. Manual operators in a mixed ASRS run have station readings only.

Readings cover simulated minutes. Pausing preserves the open interval, and stopping or completing saves its remaining seconds. The minimum and maximum use the recorded intervals, including the last partial one. The average weights each reading by its interval duration. A resumed run created before this feature starts recording when resumed. Earlier finished runs have no utilization history.

Local endpoints are `GET /api/asrs/runs/{id}/utilization`, `GET /api/amr/utilization?id={id}` and `GET /api/amr/utilization/runs?workspaceId={id}`. Append `.csv` to the utilization path before the query to download all recorded intervals. JSON includes the resource order, latest summary and raw samples. Supply `after` in simulated seconds for the next page. ASRS returns up to 2,048 intervals per response. Each sample lists station seconds, machine seconds and occupied slots by zone in that order.

### Delete a finished simulation

Select the run on the ASRS monitor or **Simulation data** page, or beside **Utilization** in AMR. Choose **Delete run**, check the run details and select **Delete permanently**. Export any records you need first. This removes the selected simulation and its results, including utilization history, ASRS ledger entries or AMR run files. Warehouse layouts, imported orders, operational stock and other runs stay intact.

The local routes `DELETE /api/asrs/runs/{id}` and `DELETE /api/amr/runs/{id}` accept completed, stopped and failed runs. This includes ASRS runs completed with shortages. A run that can still start or resume must finish or be stopped first.

## Run the AMR simulation

On Ubuntu 22.04 (x86-64), install the simulator's build dependencies and build
it from this repository:

```bash
sudo apt install build-essential cmake curl python3-dev python3-venv \
  libboost-all-dev libspdlog-dev qtbase5-dev libqt5opengl5-dev liblua5.3-0
npm run setup:amr
```

The setup installs Python dependencies and downloads the checksum-verified
ARGoS beta59 package and supporting libraries. It builds the centralized
DRAM planner, execution server and ARGoS plugins under `amr-simulation/`.
The web application does not require a separate DRAM checkout or service.

Open [AMR simulation](http://127.0.0.1:4317/?amr) and select a saved
326-rack AMR layout. WS1 through WS5 pick and WS6 replenishes. The
Warehouse 53 benchmark remains available separately with seeded timed jobs.
Both use centralized DRAM and ARGoS. One run can be active at a time.
Leaving the page does not stop the clock.

### AMR worker mode and speed

The 326-rack layout defaults to **Manual confirmation** at **1× real time**.
For automatic processing, select **Simulated worker** before starting the run.
Choose 1×, 2×, 5× or 10× and enter **Pick time (s)** and **Refill time (s)**.
These times apply once per rack visit, including visits with multiple SKU lines.
The defaults are 5 simulated seconds for picking and 10 for replenishment.
Both accept values from 0.02 to 3600 seconds, including decimals.

The timer starts when the robot stops at the station with its rack.
At the end of the timer, the simulator updates stock and releases the rack
for its next task. For example, a 10-second refill takes about two real
seconds at 5×. The physics step stays at 0.02 simulated seconds. The achieved
speed depends on machine load and appears after the run. Warehouse 53 stays
at 1×.

### Method 1A with worker confirmations

1. Generate and save the layout after changing Stock requirements. Each
   new run reads the saved per-SKU minimum and pack-rounded target and
   the original fixed quantities on each slot. Unassigned SKUs are excluded.
2. For a walkthrough leave the five example orders enabled. The WS5 order
   reduces a single-location SKU to one unit below its own minimum. To
   start empty, clear that option, then add orders by SKU and quantity.
   Orders are simulated inputs. This mode does not replay historical orders.
3. Wait for the AMR to arrive and stop. Check the SKU, shelf address and
   quantity. Click **Confirm pick** after picking. A station holds its rack
   until confirmed or the simulation ends. A pick updates only this run.
4. When total stock on all assigned racks falls strictly below the SKU
   minimum, one request stays open until the total reaches the saved target.
   The robot can take the same rack directly to WS6. Check all listed lines
   and click **Confirm replenishment** to restore the listed slots.
   WS6 has unlimited simulated supply. Each fixed slot remains capped at
   its saved target. Use **Check stock** for the current rack quantities.
   The station panel counts refill requests separately from WS6 visits.
   A single request can require multiple visits, and several SKUs can
   share the same visit.
5. One robot owns a rack through its visits and return. Normal picks precede
   a refill; a refill takes priority at dispatch when open demand exceeds
   stock or the request has waited 120 simulated seconds. No in-progress
   service is interrupted. Multiple outstanding refill lines on the same
   rack can share a visit. The original storage addresses never change.

The local API lists layouts at `GET /api/amr/layouts`. Include `workspaceId`,
`seconds`, `agents` (1–6) and optional `sample` in `POST /api/amr/run`.
For automatic service, also send `"workerMode": "simulated"` with optional
`speed`, `pickSeconds` and `refillSeconds`. Manual mode accepts only speed 1.
Poll `GET /api/amr/run` for poses, robot phases, timing settings and either
manual tickets or simulated completion times (`finishAt`). Send
`runId` and `action` to `POST /api/amr/command`. Actions are `lookup` (sku),
`order` (sku and integer quantity), and `confirm` (the unique
ticket issued at arrival in manual mode). The AMR simulation rejects
reserve receipts and stale tickets. The `work` object reports
`reserveMode` as `unlimited`, the cumulative `refillRequests` count,
the current `pendingRefills` count and completed `refillVisits`. Use
`POST /api/amr/run/stop` to end the run early.

Run artifacts are written to `.data/amr/<run-id>/results` (or under your configured
`DATA_DIR`). To audit a completed run from the repository root:

```bash
RUN_ID=replace-with-your-run-id
(cd amr-simulation && .venv/bin/python -m warehouse.audit "../.data/amr/$RUN_ID/results")
```
