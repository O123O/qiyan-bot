import assert from "node:assert/strict";
import test from "node:test";
import { parsePluginManifest, PLUGIN_PROTOCOL_VERSION } from "../../src/plugins/manifest.ts";
import { recoverLostPlugin, runPluginSwap, type SwapPorts } from "../../src/plugins/swap.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OLD_DIGEST = `sha256:${"b".repeat(64)}`;

interface Recorder {
  readonly log: string[];
  readonly ports: SwapPorts<{ digest: string }>;
}

function ports(overrides: Partial<SwapPorts<{ digest: string }>> = {}, digest = DIGEST): Recorder {
  const log: string[] = [];
  const base: SwapPorts<{ digest: string }> = {
    start: async (requested) => { log.push(`start:${requested}`); return { digest: requested }; },
    manifest: (handle) => parsePluginManifest({
      id: "cursor", protocolVersion: PLUGIN_PROTOCOL_VERSION, contentDigest: handle.digest, capabilities: { steer: true },
    }),
    stop: async () => { log.push("stop"); },
    closeAdmission: () => { log.push("closeAdmission"); },
    reopenAdmission: () => { log.push("reopenAdmission"); },
    drain: async () => { log.push("drain"); return undefined; },
    promote: () => { log.push("promote"); },
    retire: async () => { log.push("retire"); },
  };
  void digest;
  return { log, ports: { ...base, ...overrides } };
}

test("a successful swap serves the new build and retires the old one in order", async () => {
  const { log, ports: p } = ports();
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, retiredDigest: OLD_DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "serving");
  assert.deepEqual(log, [`start:${DIGEST}`, "closeAdmission", "drain", "promote", "reopenAdmission", "retire"],
    "a swap that closed admission to drain the old build must reopen it for the new one");
  assert.deepEqual(result.transitions.map((transition) => transition.to),
    ["staged", "started", "attested", "draining", "serving", "retired"]);
  if (result.outcome !== "serving") return;
  assert.equal(result.retiredDigest, OLD_DIGEST, "what a later loss rolls back to");
});

// The overwhelmingly common failure, and the one the ordering exists to make free: nothing was
// closed, nothing was drained, the old build never noticed.
test("a build that cannot start costs the unit nothing", async () => {
  const { log, ports: p } = ports({ start: async () => { throw new Error("bundle is missing"); } });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "start_failed");
  assert.match(result.detail, /bundle is missing/u);
  assert.equal(log.includes("closeAdmission"), false, "admission is never closed for a build that never ran");
});

test("a build that attests to the wrong digest is stopped before it takes traffic", async () => {
  const { log, ports: p } = ports({ start: async () => { log.push("start"); return { digest: OLD_DIGEST }; } });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "attest_failed");
  assert.deepEqual(log, ["start", "stop"]);
});

test("a build speaking an unknown protocol is refused before it takes traffic", async () => {
  const { ports: p } = ports({
    manifest: () => parsePluginManifest({ id: "cursor", protocolVersion: 99, contentDigest: DIGEST, capabilities: {} }),
  });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "attest_failed");
  assert.match(result.detail, /speaks protocol 99/u);
});

// The wedge this exists to prevent: admission closed for a swap that then does not happen. The
// unit would be alive, healthy, and unable to accept anything ever again.
test("a deferred drain reopens admission and leaves the old build serving", async () => {
  const { log, ports: p } = ports({ drain: async () => "goal_driven" });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "drain_deferred");
  if (result.outcome !== "drain_deferred") return;
  assert.equal(result.reason, "goal_driven");
  assert.deepEqual(log, [`start:${DIGEST}`, "closeAdmission", "reopenAdmission", "stop"]);
  assert.equal(log.includes("promote"), false);
  assert.equal(log.includes("retire"), false);
});

test("a drain that never finishes defers rather than failing, and stops polling", async () => {
  let aborted = false;
  const { log, ports: p } = ports({
    drain: async (signal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return new Promise<string | undefined>(() => undefined);
    },
  });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 10 });

  assert.equal(result.outcome, "drain_deferred");
  if (result.outcome !== "drain_deferred") return;
  assert.equal(result.reason, "drain_timeout");
  assert.equal(aborted, true, "the port is told to stop watching a window that was given up on");
  assert.equal(log.includes("reopenAdmission"), true);
});

// A chat adapter with no reconcileUncertain is not swappable at all, as opposed to not swappable
// right now. It is refused while refusing is still free.
test("a preflight refusal fails the swap before anything starts", async () => {
  const { log, ports: p } = ports({ preflight: () => "no_reconcile" });
  const result = await runPluginSwap({ unit: "telegram", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "no_reconcile");
  assert.deepEqual(log, []);
});

test("a promote that fails reopens admission and keeps the old build", async () => {
  const { log, ports: p } = ports({ promote: () => { throw new Error("registry rejected the handle"); } });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "promote_failed");
  assert.deepEqual(log, [`start:${DIGEST}`, "closeAdmission", "drain", "reopenAdmission", "stop"]);
});

// Retiring is the one step whose failure cannot un-happen. A stuck old build must not roll back
// a new one that is already serving.
test("a retire that fails still reports the new build as serving", async () => {
  const reasons: string[] = [];
  const { ports: p } = ports({ retire: async () => { throw new Error("tmux session will not die"); } });
  const result = await runPluginSwap({
    unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000,
    onTransition: (transition) => { if (transition.reason) reasons.push(transition.reason); },
  });

  assert.equal(result.outcome, "serving");
  assert.equal(reasons.includes("retire_failed"), true, "reported, not silent");
});

// The silent failure this ordering exists to prevent: a healthy new build serving a unit that
// can never be handed any work, because the gate closed to drain its predecessor stayed closed.
test("a successful swap that cannot reopen admission is reported as failed, not as serving", async () => {
  const { ports: p } = ports({ reopenAdmission: () => { throw new Error("gate is wedged"); } });
  const result = await runPluginSwap({ unit: "box-a", digest: DIGEST, ports: p, drainTimeoutMs: 1_000 });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "admission_stuck");
  assert.match(result.detail, /serving but accepts no work/u);
});

test("a lost plugin is recovered by starting the previous digest, not by undoing anything", async () => {
  const { log, ports: p } = ports({}, OLD_DIGEST);
  const result = await recoverLostPlugin({
    unit: "box-a", lostDigest: DIGEST, rollbackDigest: OLD_DIGEST, reason: "exit_1", ports: p,
  });

  assert.equal(result.outcome, "serving");
  if (result.outcome !== "serving") return;
  assert.equal(result.digest, OLD_DIGEST);
  assert.deepEqual(log, [`start:${OLD_DIGEST}`, "promote"]);
  assert.equal(result.transitions[0]?.to, "lost");
});

test("a lost plugin with nothing to roll back to is reported, never left unsettled", async () => {
  const { ports: p } = ports();
  const result = await recoverLostPlugin({ unit: "box-a", lostDigest: DIGEST, reason: "exit_1", ports: p });

  assert.equal(result.outcome, "failed");
  if (result.outcome !== "failed") return;
  assert.equal(result.reason, "lost_without_rollback");
  assert.match(result.detail, /exit_1/u);
});
