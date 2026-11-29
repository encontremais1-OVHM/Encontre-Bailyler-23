import assert from "node:assert/strict";
import test from "node:test";
import { AccessOperationWorker } from "./access-operation-worker.js";
import { AccessOperationScheduler } from "./access-operation-scheduler.js";

test("worker does not claim while the persistent session coordinator is paused", async () => {
  let claims = 0;
  const worker = new AccessOperationWorker({
    db: { rpc: async (name) => {
      if (name === "claim_whatsapp_access_operation") claims += 1;
      return { data: null, error: null };
    } },
    coordinator: { readStatus: async () => ({ paused: true, circuit_state: "closed" }), openCircuit: async () => undefined },
    port: 8080,
    leaseSeconds: 180,
  });
  await worker.pollOnce();
  assert.equal(claims, 0);
  assert.equal(worker.status().last_error, "worker_paused_by_superadmin");
});

test("concurrent pollOnce calls never create two simultaneous claims", async () => {
  let claims = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const worker = new AccessOperationWorker({
    db: { rpc: async (name) => {
      if (name === "claim_whatsapp_access_operation") {
        claims += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
      }
      return { data: null, error: null };
    } },
    coordinator: { readStatus: async () => ({ paused: false, circuit_state: "closed" }), openCircuit: async () => undefined },
    port: 8080,
    leaseSeconds: 180,
  });
  await Promise.all([worker.pollOnce(), worker.pollOnce(), worker.pollOnce()]);
  assert.equal(claims, 1);
  assert.equal(maxInFlight, 1);
});

test("scheduler never overlaps worker ticks and stops cleanly", async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const worker = {
    pollOnce: async () => {
      active += 1;
      calls += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    },
  } as unknown as AccessOperationWorker;
  const scheduler = new AccessOperationScheduler(worker, 2);
  scheduler.start();
  await new Promise((resolve) => setTimeout(resolve, 70));
  await scheduler.stop();
  assert.ok(calls >= 2);
  assert.equal(maxActive, 1);
  assert.equal(scheduler.status().started, false);
});
