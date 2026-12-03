import fs from "node:fs/promises";
import path from "node:path";

type CircuitState = "closed" | "open" | "half_open";
type PersistedState = {
  paused: boolean;
  pauseReason: string | null;
  circuitState: CircuitState;
  circuitReason: string | null;
  cooldownUntil: number | null;
  lastMutationAt: number | null;
};

export class SessionMutationCoordinator {
  private tail: Promise<void> = Promise.resolve();
  private ready: Promise<void>;
  private pending = 0;
  private inFlight = false;
  private state: PersistedState = {
    paused: false,
    pauseReason: null,
    circuitState: "closed",
    circuitReason: null,
    cooldownUntil: null,
    lastMutationAt: null,
  };

  constructor(
    private readonly options: {
      stateFile: string;
      minIntervalMs: number;
      rateLimitCooldownMs: number;
      maxQueueSize: number;
    },
  ) {
    this.ready = this.load();
  }

  private async load() {
    await fs.mkdir(path.dirname(this.options.stateFile), { recursive: true });
    try {
      const raw = await fs.readFile(this.options.stateFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      this.state = {
        paused: parsed.paused === true,
        pauseReason: typeof parsed.pauseReason === "string" ? parsed.pauseReason : null,
        circuitState: parsed.circuitState === "open" || parsed.circuitState === "half_open" ? parsed.circuitState : "closed",
        circuitReason: typeof parsed.circuitReason === "string" ? parsed.circuitReason : null,
        cooldownUntil: Number.isFinite(parsed.cooldownUntil) ? Number(parsed.cooldownUntil) : null,
        lastMutationAt: Number.isFinite(parsed.lastMutationAt) ? Number(parsed.lastMutationAt) : null,
      };
      if (this.state.circuitState === "open" && this.state.cooldownUntil !== null && this.state.cooldownUntil <= Date.now()) {
        this.state.circuitState = "half_open";
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("Could not restore WhatsApp access coordinator state", error);
      }
      await this.persist();
    }
  }

  private async persist() {
    const temporary = this.options.stateFile + ".tmp";
    await fs.writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(temporary, this.options.stateFile);
  }

  private isRateLimit(error: unknown) {
    const candidate = error as { statusCode?: number; output?: { statusCode?: number } } | null;
    if (candidate?.statusCode === 429 || candidate?.output?.statusCode === 429) return true;
    const message = error instanceof Error ? error.message : String(error);
    return /rate.?overlimit|rate.?limit|too many requests|http\s*429|status.?code.?429/i.test(message);
  }

  isRateLimitPayload(payload: unknown) {
    const message = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
    return /rate.?overlimit|rate.?limit|too many requests|http\s*429|status.?code.?429/i.test(message);
  }

  async openCircuit(reason: string) {
    await this.ready;
    this.state.circuitState = "open";
    this.state.circuitReason = reason.slice(0, 300);
    this.state.cooldownUntil = Math.max(
      this.state.cooldownUntil ?? 0,
      Date.now() + this.options.rateLimitCooldownMs,
    );
    await this.persist();
  }

  async setPaused(paused: boolean, reason?: string | null) {
    await this.ready;
    this.state.paused = paused;
    this.state.pauseReason = paused ? String(reason || "Pausa manual do Superadmin").slice(0, 300) : null;
    await this.persist();
    return this.snapshot();
  }

  private async assertRunnable() {
    await this.ready;
    if (this.state.paused) {
      throw new Error("whatsapp_access_paused:" + (this.state.pauseReason || "Pausa manual activa"));
    }
    if (this.state.circuitState === "open") {
      if (this.state.cooldownUntil !== null && this.state.cooldownUntil <= Date.now()) {
        this.state.circuitState = "half_open";
        await this.persist();
      } else {
        const until = this.state.cooldownUntil ? new Date(this.state.cooldownUntil).toISOString() : "indefinido";
        throw new Error("whatsapp_circuit_open:" + (this.state.circuitReason || "A sessão está em arrefecimento") + "; retoma prevista: " + until);
      }
    }
  }

  async run<T>(label: string, task: () => Promise<T>): Promise<T> {
    await this.assertRunnable();
    if (this.pending >= this.options.maxQueueSize) {
      throw new Error("whatsapp_mutation_queue_full: limite de operações simultâneas atingido");
    }
    this.pending += 1;
    const execution = this.tail.then(async () => {
      this.pending = Math.max(0, this.pending - 1);
      await this.assertRunnable();
      const eligibleAt = (this.state.lastMutationAt ?? 0) + this.options.minIntervalMs;
      const waitMs = Math.max(0, eligibleAt - Date.now());
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      await this.assertRunnable();
      this.inFlight = true;
      try {
        // Persist the start timestamp before touching WhatsApp. If Railway
        // restarts mid-operation, the next process still observes the cooldown.
        this.state.lastMutationAt = Date.now();
        await this.persist();
        const result = await task();
        if (this.state.circuitState === "half_open") {
          this.state.circuitState = "closed";
          this.state.circuitReason = null;
          this.state.cooldownUntil = null;
        }
        await this.persist();
        return result;
      } catch (error) {
        if (this.isRateLimit(error) || this.state.circuitState === "half_open") {
          await this.openCircuit(error instanceof Error ? error.message : String(error));
        }
        throw error;
      } finally {
        this.inFlight = false;
        this.state.lastMutationAt = Date.now();
        await this.persist();
      }
    });
    this.tail = execution.then(() => undefined, () => undefined);
    return execution;
  }

  /**
   * Recovery actions (logout and a fresh pairing attempt) must remain available
   * when access mutations are paused or the rate-limit circuit is open.
   * They still share the same FIFO tail, so they never overlap WhatsApp writes.
   */
  async runRecovery<T>(label: string, task: () => Promise<T>): Promise<T> {
    await this.ready;
    // Recovery is the escape hatch for a rejected session or an accidentally
    // paused coordinator. It is deliberately not rejected by the normal queue cap.
    this.pending += 1;
    const execution = this.tail.then(async () => {
      this.pending = Math.max(0, this.pending - 1);
      this.inFlight = true;
      try {
        this.state.lastMutationAt = Date.now();
        await this.persist();
        return await task();
      } finally {
        this.inFlight = false;
        this.state.lastMutationAt = Date.now();
        await this.persist();
      }
    });
    this.tail = execution.then(() => undefined, () => undefined);
    return execution;
  }

  /**
   * Read-only WhatsApp inspections share the FIFO socket lane but must not
   * consume the participant-mutation cooldown. Admin verification otherwise
   * waits 30s and outlives the Netlify request timeout.
   */
  async runInspection<T>(label: string, task: () => Promise<T>): Promise<T> {
    await this.ready;
    this.pending += 1;
    const execution = this.tail.then(async () => {
      this.pending = Math.max(0, this.pending - 1);
      this.inFlight = true;
      try {
        return await task();
      } finally {
        this.inFlight = false;
      }
    });
    this.tail = execution.then(() => undefined, () => undefined);
    return execution;
  }

  async readStatus() {
    await this.ready;
    return this.snapshot();
  }

  snapshot() {
    return {
      paused: this.state.paused,
      pause_reason: this.state.pauseReason,
      circuit_state: this.state.circuitState,
      circuit_reason: this.state.circuitReason,
      cooldown_until: this.state.cooldownUntil ? new Date(this.state.cooldownUntil).toISOString() : null,
      last_mutation_at: this.state.lastMutationAt ? new Date(this.state.lastMutationAt).toISOString() : null,
      queue_depth: this.pending,
      mutation_in_flight: this.inFlight,
      max_queue_size: this.options.maxQueueSize,
      minimum_interval_ms: this.options.minIntervalMs,
      rate_limit_cooldown_ms: this.options.rateLimitCooldownMs,
    };
  }
}
