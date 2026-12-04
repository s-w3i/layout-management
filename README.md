# Layout Generator

A web application for warehouse layout planning, inventory management and ASRS simulation. Generate and publish warehouse layouts, then run an automatic 3D warehouse demonstration with authenticated stock-confirmation APIs.

## Local setup prerequisites

Install these on the machine that will run the application:

- Node.js 22.23.4 or later, with npm and its built-in SQLite module. The bundled SQLite library must be 3.51.3 or later.
- CMake 3.16 or later.
- A C++20 compiler, such as GCC 11 or later.
- Git, Git LFS and internet access for dependency and dataset downloads.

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

During warehouse setup, import a `.grid.json` file from `resources/map/amr/` or `resources/map/asrs/`. Load the original input files from `resources/data/` and `resources/others/` for demand and stock setup.

## Initialize the database and integration access

The first start creates `.data/app.sqlite` and migrates existing workspace and asset JSON files. Keep the original `.data/` directory in place during this first start. Migration preserves the original files.

1. Open **Data & inventory → Overview**, set the warehouse time zone and register the warehouse.
2. On **Master data**, check SKU attributes and UOM conversions.
3. On **Inventory**, enter verified opening counts or import an opening-stock CSV. Calculated stock requirements are planning targets.
4. Finish layout generation, synchronize the warehouse, then open **Publish** to validate and publish a release.
5. On **Integration**, create a read or operate API key and copy it once. Use the [integration setup and API reference](docs/API.md) to connect the consuming system.

Use **Overview → Create backup** to create a consistent SQLite snapshot. Include original upload files in your backups too.

## Set up ASRS simulation

1. Import the ASRS grid, calculate stock requirements, generate the layout and publish the warehouse.
2. Import the original order file if the selected history has no retained order lines.
3. Open **ASRS simulation → New simulation → Connect**. The current server provides a temporary read key automatically. Select the published warehouse and order history.
4. Choose dates/months, replenishment lead time and **Automatic demonstration**, then press **Prepare simulation**. Review the finite opening supply in **Open run data**, then press **Start** on the main screen. Runs use real time at 1×, including travel and station work. All selected orders queue at Start; their original dates remain available for auditing.
5. Follow the 3D warehouse and task progress on the main screen. Use **Pause/Resume** to control execution and **Open run data** to open balances, tables, API history and exports in a separate tab.

The automatic device client confirms movements, stock verification, picking and finite-source refills through the authenticated [station APIs](docs/STATION_WORKFLOW.md). External mode allows integration clients to supply confirmations instead.

Picking deducts tote stock only when its confirmation commits. Refilling transfers existing supply into a tote. Simulation stock is persisted separately from operational inventory, and the server continues execution when the browser is closed. Older runs remain readable; prepare a new run to use the confirmation workflow.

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

Start Layout Generator normally, then open **AMR simulation** in the sidebar.
The bundled **Warehouse 53 · station bays** profile has 53 robot starts,
396 rack homes and seven stations. Set the fleet size and run duration, then
start the simulation. The map displays recorded ARGoS poses and rack pickups
at 1× real time. The run continues if you leave the page. One run can be
active per application server.

This profile uses seeded rack pickup, station service and return jobs. Published
warehouse layouts and order history are not inputs to this first integration.
Run artifacts are written to `.data/amr/<run-id>/results` (or under your configured
`DATA_DIR`). To audit a completed run from the repository root:

```bash
RUN_ID=replace-with-your-run-id
(cd amr-simulation && .venv/bin/python -m warehouse.audit "../.data/amr/$RUN_ID/results")
```
