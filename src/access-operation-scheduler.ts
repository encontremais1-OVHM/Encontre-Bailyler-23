import { AccessOperationWorker } from "./access-operation-worker.js";

export class AccessOperationScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopping = false;
  private tickInFlight = false;

  constructor(private readonly worker: AccessOperationWorker, private readonly intervalMs: number) {}

  start() {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.schedule(0);
  }

  private schedule(delay: number) {
    if (this.stopping) return;
    this.timer = setTimeout(() => void this.tick(), delay);
  }

  private async tick() {
    if (this.stopping || this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      await this.worker.pollOnce();
    } catch (error) {
      console.error("Encontre+ access worker poll failed", error instanceof Error ? error.message : String(error));
    } finally {
      this.tickInFlight = false;
      this.schedule(this.intervalMs);
    }
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.tickInFlight) await new Promise((resolve) => setTimeout(resolve, 50));
    this.started = false;
  }

  status() {
    return { started: this.started, tick_in_flight: this.tickInFlight, interval_ms: this.intervalMs, stopping: this.stopping };
  }
}
