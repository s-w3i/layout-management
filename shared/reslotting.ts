// Stable load identities carry inventory. Positions are identified by their original occupants.
export type System = "amr" | "asrs";
export type Frequency = "weekly" | "monthly" | "quarterly";
export type Inventory = {
  positions: Record<string, string>;
  units: Record<string, number>;
  reserve?: Record<string, number>;
  delay?: number;
  equipment?: Record<string, number[]>;
};
export type Visit = { picks: number; refills: number; units: number };
export type Activity = Record<string, Visit>;
export type Metrics = {
  lines: number;
  fulfilled: number;
  ordered: number;
  picked: number;
  inbound: number;
  elapsed: number;
  busy: number;
  visits: number;
  refills: number;
  perMachine: Record<string, number>;
};
export type Replay = {
  stock: Inventory;
  metrics: Metrics;
  visits: Activity;
  flows: Record<string, { picked: number; inbound: number }>;
};
export type Swap = {
  first: string;
  second: string;
  gross: number;
  net: number | null;
  firstVisits: number;
  secondVisits: number;
};
export type Policy = { seconds: number; minutes: number; limit: number };
export const defaultPolicy: Policy = { seconds: 60, minutes: 30, limit: 30 };
// Keep the entered values so users can switch back to timed planning.
export function exchangeBudget({ seconds, minutes, limit }: Policy) {
  if (seconds === 0 || minutes === 0) return { seconds: 0, limit };
  return { seconds, limit: Math.floor((minutes * 60) / seconds) };
}

export function relocationAllowance(policy: Policy | undefined, pairs: number) {
  if (pairs === 0) return 0;
  const seconds = policy && exchangeBudget(policy).seconds;
  return seconds ? seconds * pairs : null;
}

export type Proposal = {
  id: string;
  manual: boolean;
  cutoff: string;
  from: string;
  observed: boolean;
  policy: Policy;
  swaps: Swap[];
  screened: number;
  candidates: number;
  screenMs: number;
  validationMs: number;
  excluded: number;
  blocked: Record<string, number>;
};
export type Decision = "approve" | "skip" | "reject";
export type Comparison = ReturnType<typeof comparePerformance>;
export type Upload = {
  id: string;
  name: string;
  days: { date: string; rows: number; units: number }[];
};
export type Slice = {
  id: string;
  name: string;
  start: string;
  end: string;
  rows: number;
  units: number;
  mock?: boolean;
};
export type Period = {
  file?: Slice;
  id: string;
  attempt: string;
  start: string;
  end: string;
  before: number;
  version: number;
  decision: Decision;
  changes: number;
  metrics: Metrics;
  comparison?: Comparison;
};
export type Cell = {
  id: string;
  sku: string;
  address: string;
  rack: string;
  level: number;
  slot: number;
  carrier: string;
  velocity: string;
  crane?: string;
  x: number;
  y: number;
  units: number;
  capacity: number;
};
export type Report = {
  system: System;
  attempt: string;
  revision: number;
  frequency: Frequency;
  start: string;
  end: string;
  history: number;
  version: number;
  policy: Policy;
  stage: "ready" | "waiting" | "review" | "running" | "complete";
  proposal?: Proposal;
  periods: Period[];
  batch?: Slice;
  remaining?: number;
  afterMock?: boolean;
  completed: Slice[];
  baseEnd: string;
  legacyEnd?: string;
  eligible: number;
  skus: number;
  name: string;
  error?: string;
  job?: string;
  queued?: string;
};
export function dayAfter(day: string) {
  return new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
}
export function lookback(end: string, frequency: Frequency) {
  const d = new Date(end);
  if (frequency === "weekly") d.setUTCDate(d.getUTCDate() - 7);
  else {
    const n = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() - (frequency === "quarterly" ? 3 : 1), 1);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    d.setUTCDate(Math.min(n, last.getUTCDate()));
  }
  return d.toISOString().slice(0, 10);
}
export function nextDate(start: string, frequency: Frequency) {
  const d = new Date(start + "T00:00:00Z");
  if (frequency === "weekly") d.setUTCDate(d.getUTCDate() + 7);
  else {
    const months = frequency === "monthly" ? 1 : 3 - (d.getUTCMonth() % 3);
    d.setUTCMonth(d.getUTCMonth() + months, 1);
  }
  return d.toISOString().slice(0, 10);
}
export function previousDate(start: string) {
  return new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10);
}
export function comparePerformance(
  old: Metrics,
  current: Metrics,
  allowance: number | null,
) {
  if (current.lines !== old.lines || current.ordered !== old.ordered)
    throw new Error("Comparison demand differs");
  const gross = old.busy - current.busy;
  const net = allowance === null ? null : gross - allowance;
  const service =
    current.fulfilled >= old.fulfilled && current.picked >= old.picked;
  const elapsed = old.elapsed - current.elapsed;
  const success = service && elapsed >= 0 && gross > 0;
  return {
    old,
    gross,
    allowance,
    net,
    elapsed,
    service,
    success,
    netBenefit: net === null ? null : success && net > 0,
  };
}
