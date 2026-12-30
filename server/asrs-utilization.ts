import type { AsrsModel } from "../shared/asrs.js";
import {
  accumulate,
  type Resources,
  type Sample,
  type UtilizationSummary,
} from "../shared/utilization.js";

export type MeterState = {
  resources: Resources;
  summary?: UtilizationSummary;
  pending: Sample;
};

type Carrier = { cycle: { index: number; phases: { stage: string }[] } | null };

export class AsrsUtilization {
  readonly state: MeterState;
  private readonly machineIndexes: number[];
  constructor(
    model: AsrsModel,
    now: number,
    private readonly occupied: (zone: string) => number,
    private readonly record: (sample: Sample) => void,
    saved?: MeterState,
  ) {
    const capacity = new Map<string, number>();
    for (const slot of model.putaway?.slots ?? []) {
      if (!slot.blocked)
        capacity.set(slot.zone, (capacity.get(slot.zone) ?? 0) + 1);
    }
    const zones = [...capacity.keys()].sort();
    this.machineIndexes = model.cranes.flatMap((c, i) => (c.manual ? [] : [i]));
    const stations = model.cranes.map((c) => c.workstation);
    const machines = this.machineIndexes.map((i) => model.cranes[i].id);
    this.state = saved ?? {
      resources: {
        start: now,
        stations,
        machines,
        zones,
        capacities: zones.map((z) => capacity.get(z)!),
      },
      pending: {
        at: now,
        used: Array(stations.length + machines.length).fill(0),
      },
    };
  }

  // Integrate the previous state up to the next event, splitting long idle
  // gaps and service waits. Delay the snapshot until all events *at* the
  // boundary have run, so a confirmed putaway at 60.0 counts at 60.0.
  advance(at: number, cranes: Carrier[]) {
    const state = this.state;
    const n = cranes.length;
    while (state.pending.at < at) {
      const end = (state.summary?.at ?? state.resources.start) + 60;
      const dt = Math.min(end, at) - state.pending.at;
      const used = state.pending.used;
      for (let i = 0; i < n; i++) {
        const cycle = cranes[i].cycle;
        if (!cycle) continue;
        const stage = cycle.phases[cycle.index].stage;
        if (stage === "picking" || stage === "replenishing") used[i] += dt;
      }
      for (let j = 0; j < this.machineIndexes.length; j++) {
        if (cranes[this.machineIndexes[j]].cycle) used[n + j] += dt;
      }
      state.pending.at = Math.min(at, end);
      if (at <= end) break;
      const sample = this.snapshot().pending;
      state.summary = accumulate(state.resources, sample, state.summary);
      this.record(sample);
      state.pending = {
        at: end,
        used: Array(n + this.machineIndexes.length).fill(0),
      };
    }
  }

  snapshot(): MeterState {
    const { resources, summary, pending } = this.state;
    const used = pending.used.slice(
      0,
      resources.stations.length + resources.machines.length,
    );
    used.push(...resources.zones.map(this.occupied));
    return { resources, summary, pending: { at: pending.at, used } };
  }
}
