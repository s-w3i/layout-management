// Normalize uploaded test orders in the worker. No application datasets are modified.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import { validDate } from "../../shared/dates.js";
import { quantityScale } from "../../shared/inventory.js";
import type { SimulationOrder } from "../../shared/asrs.js";
import {
  dayAfter,
  nextDate,
  previousDate,
  type Frequency,
  type Upload,
  type Slice,
} from "../../shared/reslotting.js";
import { file, fingerprint, csvRange, csvBody, type Baseline } from "./data.js";

const columns = [
  "date",
  "source_row",
  "sku",
  "store",
  "quantity_ea",
  "conversion",
  "source_time",
  "uom",
  "order_reference",
  "source",
];
const aliases: Record<string, string> = {
  "item or sku": "sku",
  quantity: "quantity_ea",
  "quantity (in ea)": "quantity_ea",
  "store id": "store",
  time: "source_time",
};
function field(value: string) {
  if (/[\r\n\0]/.test(value) || /^[=+@-]/.test(value))
    throw new Error("Unsupported characters in CSV field");
  return /[",]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}

export function importCsv(
  root: string,
  b: Baseline,
  name: string,
  text: string,
  earliest: string,
): Upload {
  const eligible = new Set(b.assigned.map((a) => a.sku));
  const records: string[][] = parse(text, {
    bom: true,
    trim: true,
    skip_empty_lines: true,
    max_record_size: 16384,
  });
  const header =
    records.shift()?.map((c) => aliases[c.toLowerCase()] ?? c.toLowerCase()) ??
    [];
  if (
    new Set(header).size !== header.length ||
    !["date", "sku", "quantity_ea"].every((c) => header.includes(c))
  )
    throw new Error("Use unique headers including date, sku and quantity_ea.");
  if (!records.length) throw new Error("The CSV contains no orders.");
  const source = fingerprint(text).slice(0, 16);
  const days = new Map<string, { date: string; rows: number; units: number }>();
  const lines: string[][] = [];
  let total = 0;
  for (const [i, record] of records.entries()) {
    const get = (k: string) => record[header.indexOf(k)]?.trim() ?? "";
    const date = get("date"),
      sku = get("sku"),
      raw = get("quantity_ea"),
      qty = Number(raw);
    const time = get("source_time") || "00:00:00",
      factor = Number(get("conversion") || 1);
    const fail = (message: string): never => {
      throw new Error("CSV row " + (i + 2) + " · " + message);
    };
    if (!validDate(date) || date > "9999-12-30")
      fail("Use a valid YYYY-MM-DD date.");
    if (date < earliest)
      fail(
        "History already includes dates through " +
          previousDate(earliest) +
          ". Use later orders or reset this test.",
      );
    if (!eligible.has(sku))
      fail("SKU " + sku + " has no assigned position in this layout.");
    if (
      !/^\d+(?:\.0+)?$/.test(raw) ||
      !Number.isSafeInteger(qty) ||
      qty <= 0 ||
      !Number.isSafeInteger((total + qty) * quantityScale)
    )
      fail("Use positive whole quantities in EA within simulator precision.");
    if (!Number.isFinite(factor) || factor <= 0)
      fail("Conversion must be positive.");
    if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?$/.test(time))
      fail("Use HH:MM or HH:MM:SS for source_time.");
    total += qty;
    const day = days.get(date) ?? { date, rows: 0, units: 0 };
    day.rows++;
    day.units += qty;
    days.set(date, day);
    lines.push([
      date,
      String(i + 1),
      sku,
      get("store") || "TEST",
      String(qty),
      String(factor),
      time.length === 5 ? time + ":00" : time,
      get("uom") || "EA",
      get("order_reference"),
      "test_" + source,
    ]);
  }
  lines.sort((a, b) => a[0].localeCompare(b[0]) || a[6].localeCompare(b[6]));
  const csv =
    columns.join(",") +
    "\r\n" +
    lines.map((r) => r.map(field).join(",") + "\r\n").join("");
  const id = fingerprint(csv);
  mkdirSync(join(root, "imports"), { recursive: true });
  const path = join(root, "imports", id + ".csv");
  try {
    writeFileSync(path, csv, { flag: "wx" });
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code !== "EEXIST" ||
      fingerprint(readFileSync(path)) !== id
    )
      throw e;
  }
  return {
    id,
    name,
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export function filePeriod(upload: Upload, frequency: Frequency): Slice {
  const start = upload.days[0].date;
  const boundary = nextDate(start, frequency);
  const days = upload.days.filter((d) => d.date < boundary);
  const end = dayAfter(days.at(-1)!.date);
  return {
    id: upload.id,
    name: upload.name,
    start,
    end,
    rows: days.reduce((n, d) => n + d.rows, 0),
    units: days.reduce((n, d) => n + d.units, 0),
  };
}

export function importedBody(
  root: string,
  slice: Slice,
  start = slice.start,
  end = slice.end,
) {
  if (!/^[a-f0-9]{64}$/.test(slice.id)) throw new Error("Invalid CSV identity");
  const data = readFileSync(join(root, "imports", slice.id + ".csv"));
  if (fingerprint(data) !== slice.id)
    throw new Error("The imported CSV changed. Import a clean copy.");
  return csvBody(
    data,
    start > slice.start ? start : slice.start,
    end < slice.end ? end : slice.end,
  );
}

export type Seen = { baseEnd: string; legacyEnd?: string; completed: Slice[] };
export function* seenCsv(root: string, seen: Seen, from: string, end: string) {
  const through = seen.baseEnd < end ? seen.baseEnd : end;
  yield Buffer.from(columns.join(",") + "\r\n");
  if (from < through)
    yield csvBody(file(root, "seen_initial.csv"), from, through);
  // Pre-import attempts may already contain closed example periods, pinned to their old cutoff.
  if (seen.legacyEnd && seen.legacyEnd > from && end > seen.baseEnd) {
    const legacy = csvRange(
      root,
      from > seen.baseEnd ? from : seen.baseEnd,
      end < seen.legacyEnd ? end : seen.legacyEnd,
    );
    legacy.next(); // header
    yield* legacy;
  }
  for (const part of seen.completed) {
    if (part.start < end && part.end > from)
      yield importedBody(root, part, from, end);
  }
}

export function uploadedOrders(root: string, part: Slice): SimulationOrder[] {
  const rows: string[][] = parse(importedBody(root, part));
  if (rows.length !== part.rows) throw new Error("Imported row count changed");
  return rows.map(
    ([date, id, sku, store, qty, , source_time, uom, order_reference]) => ({
      source_row: Number(id),
      date,
      sku,
      store,
      quantity_micro: Number(qty) * quantityScale,
      source_time,
      uom,
      order_reference,
    }),
  );
}
