import type { Storage } from "./storage.js";
import type { Row } from "../shared/model.js";
import type { DeviceAction } from "../shared/asrs-workflow.js";

// This client deliberately uses HTTP, just like a future station or WCS client.
export class SimulatedDevices {
  private stopped = true;
  private timer?: ReturnType<typeof setTimeout>;
  private credential: Row | null = null;
  private pending: Promise<void> = Promise.resolve();
  private abort = new AbortController();
  constructor(
    private warehouse: Storage,
    private worker: Storage,
    private origin: string,
  ) {}
  async start() {
    await this.warehouse.call("simulationDeviceKey", true);
    this.stopped = false;
    this.schedule();
  }
  private schedule() {
    if (!this.stopped)
      this.timer = setTimeout(() => {
        this.pending = this.tick()
          .catch((error) => {
            if (!this.stopped)
              console.error("ASRS device client:", error.message);
          })
          .finally(() => this.schedule());
      }, 100);
  }
  private async request(path: string, body?: unknown) {
    const response = await fetch(this.origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${this.credential!.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(5000)]),
      redirect: "error",
    });
    const result = (await response.json()) as Row;
    if (!response.ok)
      throw Object.assign(
        new Error(result.error || `HTTP ${response.status}`),
        { status: response.status },
      );
    return result;
  }
  private async tick() {
    const work = await this.worker.call("deviceWork");
    if (!work) {
      if (this.credential) {
        await this.warehouse.call("simulationDeviceKey", true);
        this.credential = null;
      }
      return;
    }
    if (!this.credential)
      this.credential = await this.warehouse.call("simulationDeviceKey");
    const prefix = `/api/v1/asrs/runs/${work.run_id}`;
    const snapshot = await this.request(`${prefix}/snapshot`);
    if (snapshot.status !== "running") return;
    for (const action of (snapshot.state?.pending_actions ??
      []) as DeviceAction[]) {
      if (this.stopped || action.ready_at > snapshot.state.now) break;
      try {
        await this.worker.call(
          "actionAttempt",
          work.run_id,
          action.request_id,
          "",
        );
        await this.request(`${prefix}/${action.route}`, action.body);
      } catch (error) {
        if (this.stopped) return;
        await this.worker.call(
          "actionAttempt",
          work.run_id,
          action.request_id,
          (error as Error).message,
        );
        if ((error as any).status === 401) {
          this.credential = null;
          break;
        }
        // A competing confirmation can advance revisions. Reload persisted work.
        if ((error as any).status === 409) break;
      }
    }
  }
  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.abort.abort();
    await this.pending;
    await this.warehouse.call("simulationDeviceKey", true);
    this.credential = null;
  }
}
