export type AmrProfile = {
  stations?: AmrStation[];
  layout: string[];
  cell_pitch: number;
  starts: { id: string; row: number; col: number; yaw: number }[];
};

export type AmrTelemetry = {
  sim_time: number;
  robots: Record<string, { x: number; y: number; yaw: number; attached_rack: string | null }>;
};

export type AmrStatus = {
  timing?: AmrTiming;
  achievedSpeed?: number;
  profile?: AmrProfile;
  work?: AmrWork;
  workspaceId?: string;
  state: "idle" | "starting" | "running" | "stopping" | "stopped" | "completed" | "failed";
  id?: string;
  seconds?: number;
  agents?: number;
  telemetry?: AmrTelemetry;
  simTime?: number;
  completedJobs?: number;
  plannerCalls?: number;
  error?: string;
};

export type AmrStation = { id: string; row: number; col: number; role: "pick" | "refill" };
export type StationLine = {
  sku: string;
  address: string;
  quantity: number;
  before: number;
  after: number;
  minimum: number;
  target: number;
  available: number;
  reserveMode: "unlimited";
};
export type AmrWork = {
  name: string;
  minimumDays: number;
  bufferDays: number;
  excluded: string[];
  picked: number;
  refilled: number;
  completedOrders: number;
  pendingOrders: number;
  pendingRefills: number;
  reserveMode: "unlimited";
  refillRequests: number;
  refillVisits: number;
  stations: ({
    robot: string;
    rack: string;
    phase: string;
    ticket?: number;
    finishAt?: number;
    lines: StationLine[];
  } | null)[];
  robots: { robot: string; rack: string; phase: string; station: number | null }[];
  recent: string[];
};

export const amrRates = [1, 2, 5, 10] as const;
export const defaultService = { pickSeconds: 5, refillSeconds: 10 };
export type AmrTiming =
  | { workerMode: "manual"; speed: 1 }
  | { workerMode: "simulated"; speed: number; pickSeconds: number; refillSeconds: number };

export function amrTiming(input: Record<string, unknown>): AmrTiming {
  const {
    workerMode = "manual",
    speed = 1,
    pickSeconds = defaultService.pickSeconds,
    refillSeconds = defaultService.refillSeconds,
  } = input;
  if (workerMode === "manual") {
    if (speed !== 1) throw new Error("Fast-forward requires simulated workers.");
    return { workerMode, speed };
  }
  if (
    workerMode !== "simulated" ||
    typeof speed !== "number" ||
    !amrRates.some((rate) => rate === speed)
  )
    throw new Error("Choose manual at 1× or simulated workers at 1×, 2×, 5× or 10×.");
  function duration(value: unknown) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0.02 || value > 3600)
      throw new Error("Worker times must be between 0.02 and 3600 simulated seconds per visit.");
    return value;
  }
  return {
    workerMode,
    speed,
    pickSeconds: duration(pickSeconds),
    refillSeconds: duration(refillSeconds),
  };
}
