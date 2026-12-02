import { createHmac, randomUUID } from "node:crypto";

type RpcClient = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: any; error: any }>;
  from?: (table: string) => any;
};
type Coordinator = {
  readStatus(): Promise<{ paused: boolean; circuit_state: string; [key: string]: unknown }>;
  openCircuit(reason: string): Promise<void>;
};
type ClaimedOperation = {
  id: string;
  operation_type: "add" | "remove";
  group_id?: string;
  external_group_id: string;
  group_type: "community" | "subgroup";
  phone: string;
  attempts: number;
  lease_token: string;
};

export class AccessOperationWorker {
  private readonly workerId = "railway:" + process.pid + ":" + randomUUID();
  private lastPollAt: string | null = null;
  private lastOperationId: string | null = null;
  private lastError: string | null = null;
  private inFlight = false;
  private processed = 0;

  constructor(private readonly options: {
    db: RpcClient;
    coordinator: Coordinator;
    port: number;
    leaseSeconds: number;
  }) {}

  private retrySeconds(attempts: number) {
    return Math.min(3600, 30 * Math.pow(2, Math.max(0, Math.min(attempts - 1, 7))));
  }

  private async webhookSecret(): Promise<string> {
    const { data, error } = await this.options.db.rpc("get_whatsapp_webhook_secret", {});
    if (error || typeof data !== "string" || data.length < 32) {
      throw new Error("whatsapp_webhook_secret_unavailable");
    }
    return data;
  }

  private async finish(op: ClaimedOperation, outcome: "awaiting_confirmation" | "retry" | "permanent_failure", error: string | null, retrySeconds: number | null, externalOperationId: string | null = null) {
    const { error: finishError } = await this.options.db.rpc("finish_whatsapp_access_operation", {
      p_operation_id: op.id,
      p_worker_id: this.workerId,
      p_lease_token: op.lease_token,
      p_outcome: outcome,
      p_error: error,
      p_retry_seconds: retrySeconds,
      p_external_operation_id: externalOperationId,
    });
    if (finishError) {
      const message = String(finishError.message || finishError);
      if (!/stale_access_operation_lease/i.test(message)) throw finishError;
    }
  }

  async pollOnce() {
    if (this.inFlight) return;
    this.inFlight = true;
    this.lastPollAt = new Date().toISOString();
    try {
      const control = await this.options.coordinator.readStatus();
      if (control.paused || control.circuit_state === "open") {
        this.lastError = control.paused ? "worker_paused_by_superadmin" : "whatsapp_circuit_breaker_open";
        return;
      }

      // Supabase-only preflight: do not claim jobs until an administrator
      // session is selected, connected and explicitly verified.
      if (this.options.db.from) {
        const { data: connection, error: connectionError } = await this.options.db
          .from("whatsapp_connections")
          .select("id")
          .eq("is_selected", true)
          .eq("connection_status", "connected")
          .eq("is_admin_verified", true)
          .limit(1)
          .maybeSingle();
        if (connectionError) throw connectionError;
        if (!connection) {
          this.lastError = "whatsapp_admin_session_not_ready";
          return;
        }
      }

      const { data, error } = await this.options.db.rpc("claim_whatsapp_access_operation", {
        p_worker_id: this.workerId,
        p_lease_seconds: this.options.leaseSeconds,
      });
      if (error) throw error;
      if (!data) {
        this.lastError = null;
        return;
      }

      const op = data as ClaimedOperation;
      this.lastOperationId = op.id;
      const payload = {
        event_id: "railway-" + op.id + "-" + randomUUID(),
        operation_id: op.id,
        group_id: op.external_group_id,
        group_type: op.group_type,
        phone: op.phone,
      };
      const raw = JSON.stringify(payload);
      const signature = createHmac("sha256", await this.webhookSecret()).update(raw).digest("hex");
      const response = await fetch(
        "http://127.0.0.1:" + this.options.port + "/internal/whatsapp/participants/" + op.operation_type,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-encontre-signature": signature },
          body: raw,
          signal: AbortSignal.timeout(30_000),
        },
      );
      const responseText = await response.text();
      let responseBody: any = {};
      try { responseBody = responseText ? JSON.parse(responseText) : {}; } catch { responseBody = { message: responseText.slice(0, 300) }; }

      const responseMessage = String(responseBody?.message || responseBody?.error || "");
      const rateLimited = response.status === 429 || /rate.?overlimit|rate.?limit|too many requests/i.test(responseText);
      if (rateLimited) {
        await this.options.coordinator.openCircuit(responseMessage || "WhatsApp rate limit (HTTP " + response.status + ")");
        await this.finish(op, "retry", responseMessage || "WhatsApp rate limit; circuit breaker opened.", 21_600);
      } else if (response.ok) {
        // A successful HTTP response means the mutation was submitted, not that
        // WhatsApp membership has been confirmed. Park it until the signed
        // participant event arrives; never re-send or poll the participant list.
        const invitePending = responseBody?.data?.status === "invite_pending" || responseBody?.data?.status === "invite_sent";
        const externalOperationId = invitePending ? "invite-sent:" + new Date().toISOString() : responseBody?.data?.messageId || null;
        await this.finish(op, "awaiting_confirmation", invitePending ? "Pedido de convite enviado; aguarda confirmação real do WhatsApp." : "Pedido enviado; aguarda evento real de entrada do WhatsApp.", null, externalOperationId);
        this.processed += 1;
        this.lastError = null;
      } else if (response.status === 408 || response.status === 425 || response.status >= 500) {
        await this.finish(op, "retry", "Railway internal participant endpoint HTTP " + response.status + ": " + responseText.slice(0, 220), this.retrySeconds(op.attempts));
        this.lastError = "temporary_http_" + response.status;
      } else {
        await this.finish(op, "permanent_failure", "WhatsApp participant endpoint HTTP " + response.status + ": " + responseText.slice(0, 220), null);
        this.lastError = "permanent_http_" + response.status;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message.slice(0, 300);
      if (/rate.?overlimit|rate.?limit|too many requests|http\s*429/i.test(message)) {
        await this.options.coordinator.openCircuit(message).catch(() => undefined);
      }
      // If claim succeeded but dispatch failed before finish, its DB lease
      // expires automatically and another poll can recover it safely.
      throw error;
    } finally {
      this.inFlight = false;
    }
  }

  status() {
    return {
      enabled: true,
      running: this.inFlight,
      worker_id: this.workerId,
      last_poll_at: this.lastPollAt,
      last_operation_id: this.lastOperationId,
      last_error: this.lastError,
      processed_count: this.processed,
      lease_seconds: this.options.leaseSeconds,
    };
  }
}
