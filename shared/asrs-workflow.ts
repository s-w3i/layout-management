export type ExecutionMode = "simulated" | "external";
export type MovementStep = "pickup" | "station_arrival" | "return";
export type StationCommand =
  | "confirm-movement"
  | "verify-stock"
  | "confirm-pick"
  | "confirm-refill"
  | "confirm-empty"
  | "confirm-replacement"
  | "report-exception"
  | "resolve-exception";
export interface CommandIdentity {
  request_id: string;
  reason: string;
}
export interface TaskIdentity extends CommandIdentity {
  station_id: string;
  tote_id: string;
  sku: string;
  expected_task_revision: number;
  expected_tote_revision: number;
  slot_id?: string;
}
export interface PickLine {
  source_row: number;
  picked_quantity: string;
}
export type TaskCommand = TaskIdentity &
  (
    | { command: "confirm-empty"; observed_quantity: string }
    | {
        command: "confirm-replacement";
        lot: string;
        gross_weight_kg: number;
        previous_tote_id: string;
        source_position_id: string;
        expected_source_revision: number;
        added_quantity: string;
      }
    | { command: "confirm-movement"; step: MovementStep }
    | { command: "verify-stock"; observed_quantity: string }
    | { command: "confirm-pick"; lines: PickLine[]; remaining_quantity: string }
    | {
        command: "confirm-refill";
        source_position_id: string;
        expected_source_revision: number;
        added_quantity: string;
        resulting_quantity: string;
      }
    | { command: "report-exception"; code: string }
    | {
        command: "resolve-exception";
        resolution: "retry" | "adjust_count";
        observed_quantity?: string;
      }
  );
export interface ReceiptCommand extends CommandIdentity {
  sku: string;
  quantity: string;
  source_reference: string;
  lot?: string;
  source_position_id?: string;
  expected_source_revision: number;
  kind?: "receipt" | "return";
  source_row?: number;
  verified?: boolean;
}
export interface WorkflowOptions {
  initial_last_row?: number;
  run_id: string;
  execution_mode: ExecutionMode;
  supply_stock: Record<string, number>;
}
export interface DeviceAction {
  request_id: string;
  task_id: string;
  route: string;
  ready_at: number;
  body: TaskCommand | ReceiptCommand;
}
export interface StationTask {
  tote_revision?: number;
  lot?: string;
  load_id?: string;
  previous_tote_id?: string;
  slot_id?: string;
  zone_id?: string;
  mode?: string;
  location_rule?: string;
  id: string;
  cycle_id: string;
  station_id: string;
  crane_id: string;
  tote_id: string;
  sku: string;
  kind: "pick" | "refill";
  state: string;
  revision: number;
  requested_micro: number;
  confirmed_micro: number;
  verified_micro: number | null;
  lines: {
    source_row: number;
    order_reference: string;
    source_date: string;
    requested_micro: number;
  }[];
  action: DeviceAction | null;
  exception: string;
  resume_state?: string;
  blocked_at?: number;
  last_request_id: string;
  before_micro: number;
  after_micro: number;
  supply_before_micro?: number;
  supply_after_micro?: number;
}
export class WorkflowConflict extends Error {
  readonly status = 409;
}

export interface TaskConfirmationResult {
  task_id: string;
  state: string;
  task_revision: number;
  tote_id: string;
  tote_revision: number;
  tote_quantity: string;
  confirmed_quantity: string;
  event_sequence: number;
}
export interface ReceiptResult {
  source_position_id: string;
  quantity: string;
  source_revision: number;
  event_sequence: number;
}
