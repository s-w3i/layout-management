# AMR and ASRS reslotting

## Run the trial

Open **Warehouse Management → Reslotting** in the running app. The main checkout serves [AMR](http://127.0.0.1:4317/?reslotting=amr) and [ASRS](http://127.0.0.1:4317/?reslotting=asrs) on port 4317 by default. Once the baseline is installed, the normal launcher (`./scripts/run.sh`) includes reslotting. Test stock, history and layout changes stay in `.data/reslotting/` and never publish a release or send commands to equipment.

For first-time preparation, stop the app and run the following from the checkout root. Preparation requires a checkpointed planning database with the matching order dataset and saved layouts described below. An optional first argument supplies a different source database.

```bash
./scripts/reslotting.sh
```

The launcher reuses an existing baseline. In a linked worktree it defaults to port 4328 and reads the main checkout’s planning database only for initial preparation. Each checkout has its own test database, CSV imports and archive. Set `RESLOTTING_PORT` to override the port.

## Generate a proposal manually

1. Select **AMR** or **ASRS**. Check **Seen through**, the history count and the active layout version. The two systems keep independent test histories. This worktree starts with 982,992 real order lines through 31 July 2023.
2. Set **Review schedule** in **Order history**. The selection is saved immediately while the system is idle. Weekly uses the last seven days, monthly the last month and quarterly the last three months. **Latest history** shows the exact dates through the last completed day. For example, the initial monthly review uses 1–31 July.
3. Click **Generate suggestions**. The preview uses only completed history. It ignores files waiting for a test, archived attempts and future orders. During a running simulation the preview is advisory and refreshes at period close.
4. Compare **Current**, **Proposed** and **Changes**. Orange outlines identify changed racks. Search a SKU to see its positions or select an exchange to inspect both racks. Quantities are in EA.
5. **Approve** applies the reviewed changes together, keeping the current quantity with each load. **Reject** keeps the current layout. Neither action on a manual proposal starts a simulation, processes CSV orders or advances the date. No spare slot or physical relocation simulation is needed.

### Planning settings

Set **Estimated seconds per exchange** or **Budget in minutes** to `0` to disable both time settings. The planner then uses **Exchange limit (pairs)**, with no relocation time deducted. A limit of 10 allows up to 10 pairs, or 20 positions. Only beneficial, compatible swaps are proposed.

Set both time fields above zero to use the time budget again. The maximum number of pairs is the budget in seconds divided by seconds per exchange, rounded down. In this mode the exchange limit field is ignored. Generate or regenerate suggestions to apply the settings.

## Test with a CSV

Click **Open CSV test** and select **Import test orders**. You can download a sample with valid dates, choose a generated example or supply your own UTF-8 CSV up to 64 MB. Include the following three columns.

```csv
date,sku,quantity_ea
2025-01-31,135075,4
2025-02-02,110227,8
```

Use dates after **Seen through**, SKUs assigned in the selected layout and positive whole units. Optional columns are `store`, `source_time` (HH:MM or HH:MM:SS), `conversion`, `uom` and `order_reference`. Uploading checks the whole file and shows the next period, row count and units. No orders enter history yet. **Remove unprocessed orders** clears the pending selection and preserves completed periods.

- **Mock completion** adds only the displayed period to test history. Stock, equipment and layout stay unchanged. Select **Review now** if a review is due, or **Generate suggestions** for a partial period. A mock records no performance measurements. For the example above, a monthly mock adds only 31 January. The next proposal uses January, and the February row stays pending until you choose another test action.
- **Start CSV simulation** pauses before running the displayed period. **Skip this round** uses the current layout. **Review now** holds the orders until you approve or reject the proposal. After that decision the selected period runs with the corresponding layout. The simulator adds the orders to history after completing all returns and refills. A remaining period waits for another decision. A browser refresh preserves the review. An interrupted simulation can restart at its saved opening.
- **Compare performance** is available on demand for completed simulations. It replays the previous layout with the same opening quantities, equipment state, orders and supply. **Inspect approved changes** shows the before and after positions. **Download run JSON** includes inventory snapshots, the proposal, activity and SKU balances.

CSV periods start at the earliest pending date. Weekly covers up to seven days, monthly stops at the next calendar month and quarterly stops at the next calendar quarter. The date advances only through the last processed order date. There is no fixed test end date. August and September 2023 are optional example downloads. Import each file explicitly to reproduce the development trial below.

Use **Data & inventory → Reslotting test history → Export seen CSV** to download the completed history with source labels. **Reset test environment** restores the selected system. **Reset both systems** restores both initial layouts, stock, supply, initial history and monthly schedules. Reset stops active test jobs, clears pending files and reviews, and retains completed simulation results in the archive.

### Delete a saved simulation

Expand **Simulation results and archive**. Beside **Download run JSON**, choose **Delete archive** for the result you want to remove. Check the system, dates and layout versions, then choose **Delete permanently** or **Cancel**. Deletion removes that result, its saved layouts and its comparison. The active layout, stock, order history, imported CSVs and other results stay unchanged. Download the JSON first if you need a copy.

## Where data comes from

The baseline lives in `.data/reslotting/baseline/`. It is ignored by Git. The preparation script verifies the SHA-256 of the bundled workbook against the original imported order ledger. It opens the checkpointed source SQLite database read-only. It reads the saved AMR 326 and ASRS planning settings and item measurements, reconstructs daily demand and store baskets, then calls the native analyze, stock, generate and validate commands. The ASRS layout has three attribute groups and four physical storage levels. The AMR layout has three physical levels. Each uses its own saved stock settings.

| File | Contents |
|---|---|
| `seen_initial.csv` | Real orders from 3 January through 31 July 2023, including 77 zero quantities |
| `unseen_august.csv` | 144,371 generated lines and 2,537,577 EA |
| `unseen_september.csv` | 132,839 generated lines and 2,396,835 EA |
| `amr.json`, `asrs.json` | Validated layouts, planning inputs, stock targets and geometry |
| `manifest.json`, `recipe.json`, `eligibility.json` | Checksums, sampling dates, controlled shifts, common SKUs and exclusions |

Both regenerated layouts assign 1,516 of 1,524 SKUs. The eight exclusions remain in real history. The generator samples complete matching weekdays, including days with no orders. Seed 20230801 selects 150 products for increases and 150 for decreases. Eligible lines in those groups have a 60% duplication probability or a 45% omission probability, respectively. It preserves quantities, store, units, conversion and time of day. The same shifts apply across both test months. These synthetic stress tests cannot establish how future customer demand will change.

The history combines the frozen real file with completed ranges of user-selected CSVs. Normalized uploads are stored locally under `.data/reslotting/imports/` by content hash so archived comparisons can replay the original orders after reset. A committed period advances the cutoff and count together. A retry cannot append a range twice. The source file and source row identify a record. The test clock uses warehouse-local dates (Asia/Kuala_Lumpur). Missed demand still enters history after the period finishes.

## How moves are selected

The planner uses measured visits when the last completed simulation covers the selected history window exactly. For the initial review, mock orders and other windows, it estimates visits by allocating each ordered unit once across load capacities. For a future forecast, supply an alternative `Workload` to `suggest` in `server/reslotting/planner.ts`. No forecast is used here.

- AMR groups compartments of the same SKU on one shelf. A shared refill contributes one visit across all its lines. Groups on other shelves compete independently. Route estimates include the five pick stations and WS6. The planner uses the smaller of the saving from recent activity and the saving implied by the duration-adjusted January–July reference. This limits one-month spikes. Shelf homes stay fixed.
- ASRS evaluates each tote separately using rail, lift and fork time. Swaps remain within one crane. Ranking gives extra credit for reducing the busiest crane’s work. The tote identity and on-hand quantity follow the load.
- The planner indexes compatible positions, screens nearby and less busy groups, and keeps up to three partners per source. It accounts for the displaced product. It excludes overlapping choices, allows at most one group per AMR rack and stops at the budget. This heuristic can miss a better combination.
- The example budget allows 30 minutes at 60 seconds per pair. These are adjustable estimates. With the estimate off, a count limit applies. The simulation clock never includes relocation or user waiting. Full simulation is unnecessary to generate suggestions.
- The native validator checks the final mapping, including dimensions, attributes, weights, unique cells and same-SKU limits. Approval rechecks the input revision and the reviewed mapping before committing. Current stock stays separate from capacity. Live tote lots or expiry records are not imported from operational inventory into this generated-stock trial.

### Examples from the recorded August trial

| System | Positions before approval | Effect of approval |
|---|---|---|
| AMR | SKU 101025 with 157 EA at G32_14 L02 S01 and SKU 121833 with 515 EA at G26_15 L03 S04 | Exchange those balances. Only one of the four positions of 121833 changed. |
| ASRS | SKU 101128 with 52 EA at G5_17 L02 S02 and SKU 110475 with 19 EA at G19_15 L01 S03 | Exchange the two totes. Across the whole proposal, 12 of the 45 positions of 110475 changed. |

## Measured results from the generated months

The acceptance runner approved 30 exchanges (60 positions) at each of four reviews in a separate test database. Each comparison used the layout just before that review. September inherits the approved August balances and equipment state. The AMR scoring rule was revised after an earlier trial exposed the cost of splitting refill groups. The same generated months were reused. Treat these as development results.

| System | Month | Fulfilled lines, both layouts | Equipment hours saved | Finish relative to prior layout | Net hours after estimate | Target met |
|---|---|---:|---:|---|---:|---|
| AMR | August | 144,371 / 144,371 | 5.44 | 3 min 23 s later | 4.94 | No |
| AMR | September | 132,839 / 132,839 | 4.19 | 20 min 57 s earlier | 3.69 | Yes |
| ASRS | August | 144,371 / 144,371 | 7.34 | 3 min 47 s earlier | 6.84 | Yes |
| ASRS | September | 132,823 / 132,839 | 6.04 | 3 min 58 s earlier | 5.54 | Yes |

A pass requires at least as many fulfilled lines and picked units, no later finish and lower summed equipment busy time. A tie in busy time yields no saving. The separate net estimate deducts the configured allowance once. Gross equipment hours are summed across all machines and differ from elapsed clock time.

The fixed-position ASRS engine releases daily store batches. Its trial reserve starts at the seven-month real unit volume for each assigned SKU. Both September layouts picked 2,395,434 units. Reserve and on-hand stock ran short by 1,401 units across SKUs 110505, 143381, 150455, 137562 and 101112. AMR uses the Method 1A dispatcher, confirmed simulated service, six robots, a 24-line dispatch window and unlimited WS6 supply. It uses directed free-flow travel estimates with acceleration and jack times. It excludes robot collision avoidance, turning delays and congestion. Compare each system to its own prior layout.

## Reproduce the validation

The preparation step requires Python 3.10 or newer, the repository build prerequisites, the workbook and the saved planning database. The normal launcher reuses the frozen baseline. To rebuild independently, use a new data directory, build the native engine and run the following commands from the worktree.

```bash
export PATH="$PWD/.tools/node/bin:$PATH"
npm test
(cd amr-simulation && python3 -m unittest warehouse.test_method1a warehouse.test_utilization)
export DATA_DIR="$(mktemp -d "$PWD/.data/rebuild-XXXXXXXX")"
python3 scripts/prepare-reslotting.py "$PWD/.data/app.sqlite"
node scripts/check-reslotting.mjs
```

The acceptance script copies the baseline into a new validation directory. It checks split orders, refills, manual approval with a staged CSV, mock completion, restart, cancellation, stale and repeated requests, two explicitly imported example periods per system, comparisons, export counts and reset. It prints the results path. No simulation from this script changes the interactive test.
