# AMR and ASRS reslotting

## Start from a clean clone

Install the [application prerequisites](../README.md#local-setup-prerequisites). The repository includes the initial AMR and ASRS layouts, stock and seven months of completed orders. No previous workspace, database, workbook import or layout generation is required.

```bash
git clone --branch web-based --single-branch https://github.com/s-w3i/layout-management.git
cd layout-management
./scripts/run.sh
```

The launcher installs missing dependencies and builds the app. A normal `npm run build` followed by `npm start` also works after `npm ci`. Open **Warehouse Management → Reslotting** or go directly to [AMR](http://127.0.0.1:4317/?reslotting=amr) or [ASRS](http://127.0.0.1:4317/?reslotting=asrs). Test changes do not publish a warehouse release or send device commands.

### Try two monthly reviews

1. Choose a system and leave **Review schedule** on **Monthly**. The initial layout is v0 with 982,992 lines through 31 July 2023.
2. Click **Open CSV test → Load August 2023**. Check the preview of 144,371 pending lines. Loading leaves the current history and inventory untouched.
3. Click **Mock completion**. History reaches 1,127,363 lines. Select **Review now** and inspect the suggested changes before approving or rejecting them. **Skip this round** keeps the layout.
4. Choose **Load September 2023 → Mock completion**. History reaches 1,260,202 lines. Review the second proposal. Switch systems to repeat the trial independently.

For performance measurements, use **Start CSV simulation** in place of **Mock completion** after loading a month. Full AMR replay requires `python3` 3.10 or newer and uses only the standard library. The separate 3D robot simulator has its own dependencies.

## Generate a proposal manually

1. Select **AMR** or **ASRS**. Check **Seen through**, the history count and the active layout version. The two systems keep independent test histories. Each trial starts with 982,992 real order lines through 31 July 2023.
2. Set **Review schedule** in **Order history**. The selection is saved immediately while the system is idle. Weekly uses the last seven days, monthly the last month and quarterly the last three months. **Latest history** shows the exact dates through the last completed day. For example, the initial monthly review uses 1–31 July.
3. Click **Generate suggestions**. The preview uses only completed history. It ignores files waiting for a test, archived attempts and future orders. During a running simulation the preview is advisory and refreshes at period close.
4. Compare **Current**, **Proposed** and **Changes**. Orange outlines identify changed racks. Search a SKU to see its positions or select an exchange to inspect both racks. Quantities are in EA.
5. **Approve** applies the reviewed changes together, keeping the current quantity with each load. **Reject** keeps the current layout. Neither action on a manual proposal starts a simulation, processes CSV orders or advances the date. No spare slot or physical relocation simulation is needed.

### Planning settings

Set **Estimated seconds per exchange** or **Budget in minutes** to `0` to disable both time settings. The planner then uses **Exchange limit (pairs)**, with no relocation time deducted. A limit of 10 allows up to 10 pairs, or 20 positions. Only beneficial, compatible swaps are proposed.

Set both time fields above zero to use the time budget again. The maximum number of pairs is the budget in seconds divided by seconds per exchange, rounded down. In this mode the exchange limit field is ignored. Generate or regenerate suggestions to apply the settings.

## Test with a CSV

Click **Open CSV test** to load a built-in month or use **Import test orders** for your own UTF-8 CSV up to 64 MB. The CSV links beside the buttons download the same example files. Include the following three columns.

```csv
date,sku,quantity_ea
2025-01-31,135075,4
2025-02-02,110227,8
```

Use dates after **Seen through**, SKUs assigned in the selected layout and positive whole units. Optional columns are `store`, `source_time` (HH:MM or HH:MM:SS), `conversion`, `uom` and `order_reference`. Uploading checks the whole file and shows the next period, row count and units. No orders enter history yet. **Remove unprocessed orders** clears the pending selection and preserves completed periods.

- **Mock completion** adds only the displayed period to test history. Stock, equipment and layout stay unchanged. Select **Review now** if a review is due, or **Generate suggestions** for a partial period. A mock records no performance measurements. For the example above, a monthly mock adds only 31 January. The next proposal uses January, and the February row stays pending until you choose another test action.
- **Start CSV simulation** pauses before running the displayed period. **Skip this round** uses the current layout. **Review now** holds the orders until you approve or reject the proposal. After that decision the selected period runs with the corresponding layout. The simulator adds the orders to history after completing all returns and refills. A remaining period waits for another decision. A browser refresh preserves the review. An interrupted simulation can restart at its saved opening.
- **Compare performance** is available on demand for completed simulations. It replays the previous layout with the same opening quantities, equipment state, orders and supply. **Inspect approved changes** shows the before and after positions. **Download run JSON** includes inventory snapshots, the proposal, activity and SKU balances.

CSV periods start at the earliest pending date. Weekly covers up to seven days, monthly stops at the next calendar month and quarterly stops at the next calendar quarter. The date advances only through the last processed order date. There is no fixed test end date. The two supplied months are optional. The app processes each only after you select a test action.

Use **Data & inventory → Reslotting test history → Export seen CSV** to download the completed history with source labels. **Reset test environment** restores the selected system. **Reset both systems** restores both initial layouts, stock, supply, initial history and monthly schedules. Reset stops active test jobs, clears pending files and reviews, and retains completed simulation results in the archive.

### Delete a saved simulation

Expand **Simulation results and archive**. Beside **Download run JSON**, choose **Delete archive** for the result you want to remove. Check the system, dates and layout versions, then choose **Delete permanently** or **Cancel**. Deletion removes that result, its saved layouts and its comparison. The active layout, stock, order history, imported CSVs and other results stay unchanged. Download the JSON first if you need a copy.

## Where data comes from

A new installation reads compressed files directly from `resources/reslotting/` and verifies their uncompressed contents against the included manifest. The two example CSVs stay in their original location. The planner sees only completed history. Test state, uploaded orders and saved results live under `.data/reslotting/`, or under `reslotting/` in a custom `DATA_DIR`.

| Repository file | Contents |
|---|---|
| `resources/reslotting/seen_initial.csv.gz` | Real orders from 3 January through 31 July 2023, including 77 zero quantities |
| `resources/reslotting/amr.json.gz`, `asrs.json.gz` | Validated layouts, planning inputs, stock targets and geometry |
| `resources/reslotting/manifest.json`, `recipe.json`, `eligibility.json` | Checksums, sampling dates, controlled shifts, common SKUs and exclusions |
| `resources/data/unseen_august.csv` | 144,371 generated lines and 2,537,577 EA |
| `resources/data/unseen_september.csv` | 132,839 generated lines and 2,396,835 EA |

Existing installations with a local `.data/reslotting/baseline/` continue using that complete snapshot for their saved trials. To try the bundled version separately, use a fresh `DATA_DIR` and a free port. The optional `./scripts/reslotting.sh` launcher defaults to port 4317 in the main checkout or 4328 in a linked worktree, with an override via `RESLOTTING_PORT`.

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

Run these commands from the project root after installing dependencies. The acceptance runner uses a disposable trial with its own database. It checks manual and scheduled reviews, mock completion, both sample months, equipment replays, comparisons, export, reset and restart.

```bash
npm test
DATA_DIR="$(mktemp -d)" node scripts/check-reslotting.mjs
```

### Optional maintainer rebuild

Only maintainers replacing the bundled data need the original checkpointed planning database. The preparation script checks the source workbook against the order ledger and reads the two saved workspace IDs specified in `scripts/prepare-reslotting.py`. It runs the native analysis, stock calculation, generation and validation steps. The packaging script verifies the monthly CSVs already in `resources/data/` and writes only the initial inputs and metadata. Keep active test databases, imports and archives out of Git.

```bash
work="$(mktemp -d)"
DATA_DIR="$work" python3 scripts/prepare-reslotting.py /path/to/checkpointed/app.sqlite
python3 scripts/package-reslotting.py "$work/reslotting/baseline"
```
