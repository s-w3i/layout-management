import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { csvString } from "../shared/model.js";
import {
  accumulate,
  elapsed,
  metricNames,
  resourceIds,
  type Utilization,
  type UtilizationSummary,
} from "../shared/utilization.js";

// Pin the last recorded interval at download time. Stream bounded chunks even
// for month-long runs, without loading the entire ledger in the browser.
export async function exportUtilization(
  res: ServerResponse,
  system: "AMR" | "ASRS",
  id: string,
  read: (after: number) => Promise<Utilization | null>,
) {
  const first = await read(0);
  if (!first?.summary) throw new Error("No recorded intervals yet");
  const { resources, summary: cutoff } = first;
  const ids = resourceIds(resources);
  const scopes = [
    "Workstations",
    system === "ASRS" ? "Cranes" : "Robots",
    "Storage zones",
  ];
  const rounded = (v: number) => Number(v.toFixed(9));
  async function* chunks(page: Utilization) {
    let stats: UtilizationSummary | undefined;
    let header = true;
    while (true) {
      for (const sample of page.samples) {
        const duration = sample.at - (stats?.at ?? resources.start);
        stats = accumulate(resources, sample, stats);
        const rows = stats.groups.flatMap((group, k) =>
          group.map((v, i) => ({
            system,
            run_id: id,
            simulated_time: elapsed(sample.at),
            simulated_seconds: sample.at,
            interval_seconds: rounded(duration),
            metric: metricNames[k],
            scope: i ? scopes[k] : "Warehouse",
            id: i ? ids[k][i - 1] : "All",
            used: rounded(v.used),
            total: rounded(v.total),
            unit: k === 2 ? "slots" : "seconds",
            current_pct: rounded(v.current),
            min_pct: rounded(v.min),
            min_time: elapsed(v.minAt),
            max_pct: rounded(v.max),
            max_time: elapsed(v.maxAt),
            avg_pct: rounded(v.avg),
          })),
        );
        const csv = csvString(rows);
        yield (header ? "\ufeff" + csv : csv.slice(csv.indexOf("\r\n") + 2)) +
          "\r\n";
        header = false;
        if (sample.at >= cutoff.at) return;
      }
      if (!stats || !page.samples.length)
        throw new Error("Missing utilization sample");
      page = (await read(stats.at))!;
    }
  }
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${system.toLowerCase()}-${id}-utilization.csv"`,
    "Cache-Control": "no-store",
  });
  await pipeline(chunks(first), res);
}
