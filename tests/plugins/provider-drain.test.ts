import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import type { QuiesceReport } from "../../src/claude-host/protocol.ts";
import { providerDrainPorts, type ProviderDrainPorts } from "../../src/plugins/provider-drain.ts";

const EMPTY: QuiesceReport = { empty: true, sessions: [] };
const WORKING: QuiesceReport = { empty: false, sessions: [], reason: "turn_in_flight" };

function harness(overrides: Partial<ProviderDrainPorts> = {}): { log: string[]; ports: ProviderDrainPorts; reopened: () => number } {
  const log: string[] = [];
  let reopens = 0;
  const base: ProviderDrainPorts = {
    beginDrain: async () => { log.push("beginDrain"); return { reopen: () => { reopens += 1; log.push("reopen"); } }; },
    quiesce: async () => { log.push("quiesce"); return EMPTY; },
    goalInstalled: async () => { log.push("goalInstalled"); return false; },
    wait: async () => undefined,
  };
  return { log, ports: { ...base, ...overrides }, reopened: () => reopens };
}

test("a quiescent unit drains: gate closed, leases gone, host empty", async () => {
  const { log, ports } = harness();
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  assert.equal(await drain.drain(new AbortController().signal), undefined);
  assert.deepEqual(log, ["beginDrain", "goalInstalled", "quiesce"]);
});

// §2: the gate closes FIRST. Reading the host while work can still arrive reads a number that
// can go up again before the stop.
test("draining before admission is closed is refused, not guessed at", async () => {
  const { ports } = harness();
  const drain = providerDrainPorts({ ports });

  await assert.rejects(() => drain.drain(new AbortController().signal), (error: AppError) => {
    assert.equal(error.code, "OPERATION_CONFLICT");
    return true;
  });
});

// §5 rule 3: a goal-driven session does not wait. Claude's goal loop is driven by its own Stop
// hook, which QiYan neither installs nor controls, so the session restarts itself after any gap.
test("a goal-driven unit defers at once, without waiting for anything", async () => {
  const { log, ports } = harness({
    goalInstalled: async () => { log.push("goalInstalled"); return true; },
    beginDrain: async () => { log.push("beginDrain"); return { reopen: () => log.push("reopen") }; },
  });
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  assert.equal(await drain.drain(new AbortController().signal), "goal_driven");
  assert.equal(log.includes("quiesce"), false, "nothing is waited on for a session that restarts itself");
});

// The failure the lease drain alone would produce: a Claude turn is accepted by `send` and
// settles later via a notification, so it outlives the lease that started it.
test("a host with a turn in flight does not drain, even with every lease released", async () => {
  const reports = [WORKING, WORKING];
  const { ports } = harness({ quiesce: async () => reports.shift() ?? EMPTY });
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  assert.equal(await drain.drain(new AbortController().signal), undefined, "it drains once the host reports empty");
  assert.equal(reports.length, 0, "and not before: every busy reading was waited through");
});

test("a host that never empties defers with the reason it last reported", async () => {
  const controller = new AbortController();
  const { ports } = harness({
    quiesce: async () => WORKING,
    wait: async () => { controller.abort(); },
  });
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  assert.equal(await drain.drain(controller.signal), "turn_in_flight");
});

test("leases that never drain defer rather than hanging", async () => {
  const controller = new AbortController();
  const { ports } = harness({ beginDrain: () => new Promise(() => undefined) });
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  setTimeout(() => controller.abort(), 10);
  assert.equal(await drain.drain(controller.signal), "lease_drain_timeout");
});

// A swap that cannot OBSERVE emptiness must not proceed as though it had. An older installed
// host does not implement quiesce, and that is a named deferral, not an assumption of idleness.
test("a host too old to answer quiesce defers by name", async () => {
  const { ports } = harness({
    quiesce: async () => { throw new AppError("UNSUPPORTED_CAPABILITY", "claude host does not implement quiesce"); },
  });
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  assert.equal(await drain.drain(new AbortController().signal), "quiesce_unsupported");
});

test("reopening restores admission through the handle the drain produced", async () => {
  const { log, ports, reopened } = harness();
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  await drain.drain(new AbortController().signal);
  await drain.reopenAdmission();

  assert.equal(reopened(), 1);
  assert.equal(log.at(-1), "reopen");
});

// The wedge: a unit whose leases never drain cannot be reopened from here. It is reported, so
// the swap can turn it into `admission_stuck` rather than waiting forever on a promise.
test("reopening a unit whose leases never drained does not silently succeed", async () => {
  const { ports } = harness({ beginDrain: () => Promise.reject(new Error("lease drain abandoned")) });
  const drain = providerDrainPorts({ ports });

  drain.closeAdmission();
  await assert.rejects(() => drain.reopenAdmission(), /lease drain abandoned/u);
});

test("reopening a unit that was never closed is a no-op", async () => {
  const { reopened, ports } = harness();
  const drain = providerDrainPorts({ ports });

  await drain.reopenAdmission();

  assert.equal(reopened(), 0);
});
