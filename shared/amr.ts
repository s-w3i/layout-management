export type AmrProfile = {
  layout: string[];
  cell_pitch: number;
  starts: { id: string; row: number; col: number; yaw: number }[];
};

export type AmrTelemetry = {
  sim_time: number;
  robots: Record<string, { x: number; y: number; yaw: number; attached_rack: string | null }>;
};

export type AmrStatus = {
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
