# AMR and ASRS reslotting

## Run the trial

Use the linked worktree on branch `reslotting`. The original `web-based` checkout stays at its own revision. All test data, generated files, caches, output and database files are local to the new worktree. The reslotting API never publishes a release or sends a command to equipment.

```bash
cd /home/usern/layout_generator-reslotting
./scripts/reslotting.sh
```

Open [AMR](http://127.0.0.1:4328/?reslotting=amr) or [ASRS](http://127.0.0.1:4328/?reslotting=asrs). The launcher sets its own data directory. Set `RESLOTTING_PORT` to use another port. The normal AMR and ASRS simulation screens retain their existing workflows. Use **Warehouse Management → Reslotting** for the period replay.

1. Choose AMR or ASRS. Check the date, layout version and history count. Each system starts at the end of July with 982,992 seen rows. The supplied worktree has an archived validation run for each system. Archived runs never populate the active test history.
2. Choose **Monthly** and **Start test**. The first decision is due before August. **Skip this round** releases August on the existing layout. **Review now** generates a preview and keeps orders on hold. A browser refresh preserves the waiting state.
3. Compare **Current**, **Proposed** and **Changes**. The orange outlines show changed racks. Search a SKU to inspect all its positions. Click a numbered exchange to isolate its two racks. The values in EA are actual units and assigned targets.
4. **Approve** commits all highlighted positions together. **Reject** continues with the existing layout. No spare slot is needed. Neither action simulates how a worker would physically rearrange stock. An interrupted run can restart at its saved period opening.
5. August uses 144,371 test lines and ends with 1,127,363 seen lines. After the last return and refill, the next decision opens for September. Its planner can use August visits. September adds 132,839 lines for a total of 1,260,202. There is no October workload.
6. Use **Compare performance** after a period finishes. It replays the previous layout on the same opening quantities, equipment state, orders and supply. The tested result is reused. **Inspect approved changes** reopens the before and after positions. **Download run JSON** includes the inventory snapshots, proposal, per-load activity and per-SKU balances.
7. **Data & inventory → Reslotting test history** exports all currently seen lines with source labels. **Reset test environment** restores the selected system. **Reset both systems** restores both initial layouts, all stock and supply, the July cutoff, the monthly schedule and pending review state. It stops active test jobs and retains completed runs separately.

Weekly means seven-day periods anchored on August 1. Quarterly spans the two available months and stops at the beginning of October. A manual review uses the latest closed history. During active work it shows an advisory preview, then refreshes after that work finishes. Only a fresh approval changes the layout.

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

The history is a view of the frozen real file plus completed ranges of the two generated files. A committed period advances the cutoff and count together. A retry cannot append a range twice. The source file and source row identify a record. The test clock uses warehouse-local dates (Asia/Kuala_Lumpur). Missed demand still enters history after the period finishes.

## How moves are selected

The planner uses actual per-load visits during the last completed interval. July has no slot event log, so it estimates visits by allocating each ordered unit once across load capacities. For a future forecast, supply an alternative `Workload` to `suggest` in `server/reslotting/planner.ts`. No forecast is used here.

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

## Reproduce or return to the original

The preparation step requires Python 3.10 or newer, the repository build prerequisites, the workbook and the saved planning database. The normal launcher reuses the frozen baseline. To rebuild independently, use a new data directory, build the native engine and run the following commands from the worktree.

```bash
export PATH="$PWD/.tools/node/bin:$PATH"
npm test
(cd amr-simulation && python3 -m unittest warehouse.test_method1a warehouse.test_utilization)
DATA_DIR="$PWD/.data/rebuild" python3 scripts/prepare-reslotting.py ../layout_generator/.data/app.sqlite
node scripts/check-reslotting.mjs
```

The acceptance script copies the baseline into a new validation directory. It runs split orders, refills, a restart, cancellation, stale and repeated requests, two approved periods per system, comparisons, export counts and reset. It prints the results path. No simulation from this script changes the interactive test.

To return to the original version, stop the test launcher and use `/home/usern/layout_generator` on `web-based`. No branch switch, merge, database restore or deletion is necessary.
