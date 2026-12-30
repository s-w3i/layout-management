// Samples are in simulation seconds. Keep only raw counts in history. Columns
// are stations, machines and zones, in the order pinned when the run started.
export type Resources = {
  start: number;
  stations: string[];
  machines: string[];
  zones: string[];
  capacities: number[];
};
export type Sample = { at: number; used: number[] };
export type Metric = {
  used: number;
  total: number;
  current: number;
  min: number;
  minAt: number;
  max: number;
  maxAt: number;
  avg: number;
};
export type UtilizationSummary = {
  at: number;
  count: number;
  // Entry zero of each group is the warehouse, followed by individual resources.
  groups: Metric[][];
};
export type Utilization = {
  resources: Resources;
  summary?: UtilizationSummary;
  samples: Sample[];
};

export const metricNames = ["Workstation", "Machine", "Inventory"];
export const resourceIds = (r: Resources) => [r.stations, r.machines, r.zones];
export const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export function readings(
  resources: Resources,
  sample: Sample,
  previous = resources.start,
) {
  const duration = sample.at - previous;
  if (
    !(duration > 0) ||
    sample.used.length !==
      resources.stations.length +
        resources.machines.length +
        resources.zones.length
  )
    throw new Error("Invalid utilization interval or resource count");
  let offset = 0;
  return resourceIds(resources).map((ids, k) => {
    const used = sample.used.slice(offset, offset + ids.length);
    offset += ids.length;
    const total = k === 2 ? resources.capacities : ids.map(() => duration);
    if (!ids.length) return [];
    return [sum(used), ...used].map((value, i) => {
      const capacity = i ? total[i - 1] : sum(total);
      if (!(capacity > 0 && value >= 0 && value <= capacity + 1e-7))
        throw new Error(
          "Invalid utilization value for " + (ids[i - 1] ?? metricNames[k]),
        );
      const current = Math.min(100, (value / capacity) * 100);
      return { used: value, total: capacity, current };
    });
  });
}

export function accumulate(
  r: Resources,
  sample: Sample,
  last?: UtilizationSummary,
): UtilizationSummary {
  const from = last?.at ?? r.start;
  const weight = (sample.at - from) / (sample.at - r.start);
  const groups = readings(r, sample, from).map((group, k) =>
    group.map((v, i) => {
      const prev = last?.groups[k][i];
      // Ignore floating-point noise when several intervals tie.
      const low = prev && prev.min <= v.current + 1e-9;
      const high = prev && prev.max >= v.current - 1e-9;
      return {
        ...v,
        min: low ? prev.min : v.current,
        minAt: low ? prev.minAt : sample.at,
        max: high ? prev.max : v.current,
        maxAt: high ? prev.maxAt : sample.at,
        avg: prev ? prev.avg + (v.current - prev.avg) * weight : v.current,
      };
    }),
  );
  return { at: sample.at, count: (last?.count ?? 0) + 1, groups };
}

export function elapsed(seconds: number) {
  const ms = Math.round(seconds * 1000);
  const time = [
    Math.floor(ms / 3600000),
    Math.floor(ms / 60000) % 60,
    Math.floor(ms / 1000) % 60,
  ]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  return ms % 1000 ? time + "." + String(ms % 1000).padStart(3, "0") : time;
}
