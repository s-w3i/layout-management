"""Build an immutable test baseline using only a read-only, checkpointed source."""
import argparse
import csv
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import random
import sqlite3
import subprocess
import tempfile
from collections import Counter, defaultdict

ROOT = Path(__file__).resolve().parents[1]
WORKSPACES = {"amr": "aaaf6713-1215-43f4-ac71-3ba7ff7d2482",
              "asrs": "d27062b7-9d10-4c57-949e-2b6216b7e508"}
COLUMNS = ["date", "source_row", "sku", "store", "quantity_ea", "conversion",
           "source_time", "uom", "order_reference", "source"]
SEED = 20230801


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def write(path, data):
    path.write_text(json.dumps(data, separators=(",", ":"), allow_nan=False))


def native(command, **request):
    result = subprocess.run([ROOT / "build/layout-engine"],
                            input=json.dumps(dict(command=command, **request)).encode(),
                            stdout=subprocess.PIPE, check=False)
    data = json.loads(result.stdout)
    if result.returncode:
        raise RuntimeError(data)
    return data


def export_seen(db, dest, source):
    record = db.execute("SELECT id FROM datasets WHERE sha256=? AND raw_count=982992 "
                        "AND kind='orders' ORDER BY created_at DESC LIMIT 1", (source,)).fetchone()
    if not record:
        raise ValueError("Import the matching Sample Data.xlsx before preparing this test")
    daily, baskets, days = {}, defaultdict(set), Counter()
    with (dest / "seen_initial.csv").open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(COLUMNS)
        for row in db.execute("SELECT date,source_row,sku,store,quantity_ea,conversion,"
                              "source_time,uom,order_reference FROM order_lines "
                              "WHERE dataset_id=? ORDER BY date,source_time,source_row", record):
            day, _, sku, store, qty, factor = row[:6]
            if not ("2023-01-03" <= day <= "2023-07-31" and qty >= 0 and int(qty) == qty):
                raise ValueError("Unexpected source date or quantity")
            writer.writerow([*row, "real"])
            days[day] += 1
            d = daily.setdefault((day, sku), dict(date=day, sku=sku, frequency=0,
                                                  quantity=0, raw_quantity=0, conversion=0))
            d["frequency"] += 1
            d["conversion"] = max(d["conversion"], factor)
            d["quantity"] += qty
            d["raw_quantity"] += qty
            if store:
                baskets[day, store].add(sku)
    if sum(days.values()) != 982992:
        raise ValueError("Incomplete order rows")
    # The raw ledger stores quantities, while measured item dimensions live on the daily import.
    for (payload,) in db.execute("SELECT payload_json FROM demand_daily WHERE dataset_id=?", record):
        prior = json.loads(payload)
        d = daily[prior["date"], prior["sku"]]
        if any(d[k] != prior[k] for k in ("frequency", "quantity", "conversion")):
            raise ValueError("Source totals disagree with imported rows")
        d["requirements"] = prior["requirements"]
    if not all("requirements" in d for d in daily.values()):
        raise ValueError("Missing imported measurements")
    return dict(daily=[daily[k] for k in sorted(daily)],
                baskets=[dict(date=d, store=s, skus=sorted(items))
                         for (d, s), items in sorted(baskets.items())]), days


def generate_layout(db, dest, system, workspace, orders):
    name, inputs = db.execute("SELECT w.name,r.input_json FROM workspaces w JOIN runs r "
                              "ON r.id=w.result_id WHERE w.id=?", (workspace,)).fetchone()
    saved = json.loads(inputs)
    project, attributes = saved["project"], saved["attributes"]
    settings = dict(saved["settings"], start_date="2023-01-03", end_date="2023-07-31")
    print("Regenerating", name, flush=True)
    analysis = native("analyze", orders=orders, settings=settings)
    stock = native("stock", project=project, attributes=attributes, settings=settings,
                   orders=orders)["rows"]
    sized = {s["sku"]: s for s in stock}
    rows = analysis["rows"]
    for row in rows:
        sku = row["sku"]
        row["sku_requirements"].update(attributes.get(sku, {}))
        for key in ("total_required_ea", "total_slotted_ea", "units_per_slot", "slots_per_unit",
                    "required_slots", "required_racks", "rack_calculation_status"):
            if key in sized[sku]:
                row[key] = sized[sku][key]
    request = dict(project=project, settings=settings, sku_rows=rows)
    layout = native("generate", **request)
    check = native("validate", assignments=layout["assignments"], **request)
    if not check["passed"]:
        raise ValueError(check["errors"][:3])
    write(dest / (system + ".json"), dict(name=name, request=request, stock=stock, layout=layout,
                                         geometry=native("geometry", project=project)))
    assigned = {a["sku"] for a in layout["assignments"]
                if a["assignment_status"] == "ASSIGNED" and a["quantity_ea"] > 0}
    print(system, len(assigned), "SKUs assigned", flush=True)
    return assigned


def synthetic(dest, eligible):
    # Sample whole days to keep store baskets, times, quantities and units together.
    rng = random.Random(SEED)
    dates = defaultdict(list)
    day = dt.date(2023, 1, 3)
    while day <= dt.date(2023, 7, 31):
        dates[day.weekday()].append(str(day))
        day += dt.timedelta(days=1)
    skus = sorted(eligible)
    rng.shuffle(skus)
    up, down = set(skus[:150]), set(skus[150:300])
    recipe = dict(seed=SEED, increased=sorted(up), decreased=sorted(down), months={})
    totals = {}
    for month, name, n in [(8, "august", 31), (9, "september", 30)]:
        sample = {str(dt.date(2023, month, i)): rng.choice(dates[dt.date(2023, month, i).weekday()])
                  for i in range(1, n + 1)}
        recipe["months"][name] = sample
        selected = {d: [] for d in sample.values()}
        with (dest / "seen_initial.csv").open(newline="") as seen:
            for row in csv.reader(seen):
                if row[0] in selected and row[2] in eligible and float(row[4]) > 0:
                    selected[row[0]].append(row)
        line, units = 0, 0
        with (dest / ("unseen_" + name + ".csv")).open("w", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(COLUMNS)
            for date, original in sample.items():
                for row in selected[original]:
                    if row[2] in down and rng.random() < .45:
                        continue
                    for _ in range(2 if row[2] in up and rng.random() < .6 else 1):
                        line += 1
                        units += int(float(row[4]))
                        writer.writerow([date, line, *row[2:-1], "generated_" + name])
        totals[name] = dict(lines=line, units=units)
    write(dest / "recipe.json", recipe)
    return totals


def prepare(source, root):
    root.mkdir(parents=True, exist_ok=True)
    if (root / "baseline").exists():
        raise ValueError("A baseline already exists. Use a fresh DATA_DIR to rebuild.")
    wal = Path(str(source) + "-wal")
    if wal.exists() and wal.stat().st_size:
        raise ValueError("Use a checkpointed snapshot of the planning database")
    checksum = digest(ROOT / "resources/data/Sample Data.xlsx")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        dest = Path(tmp) / "baseline"
        dest.mkdir()
        db = sqlite3.connect(source.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
        orders, days = export_seen(db, dest, checksum)
        assigned = {k: generate_layout(db, dest, k, w, orders) for k, w in WORKSPACES.items()}
        db.close()
        eligible = set.intersection(*assigned.values())
        all_skus = {d["sku"] for d in orders["daily"]}
        write(dest / "eligibility.json", dict(eligible=sorted(eligible),
              excluded={k: sorted(all_skus - v) for k, v in assigned.items()}))
        files = synthetic(dest, eligible)
        meta = dict(source=checksum, rows=sum(days.values()), eligible=len(eligible),
                    skus=len(all_skus), workspaces=WORKSPACES, timezone="Asia/Kuala_Lumpur",
                    months=files, hashes={p.name: digest(p) for p in sorted(dest.iterdir())})
        write(dest / "manifest.json", meta)
        dest.rename(root / "baseline")
        print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path, help="Read-only original app.sqlite")
    args = parser.parse_args()
    prepare(args.source, Path(os.environ.get("DATA_DIR", ROOT / ".data")) / "reslotting")
