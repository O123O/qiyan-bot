import assert from "node:assert/strict";
import test from "node:test";
import { NativeSessionState } from "../../src/sessions/native-session-state.ts";
import { RestartResumeTracker, RuntimeRestartRecovery } from "../../src/sessions/runtime-restart-recovery.ts";
import { createTestDatabase } from "../../src/storage/database.ts";
import { WorkingSessionStore } from "../../src/storage/working-session-store.ts";

const session = {
  endpoint: "prenyx",
  thread_id: "thread-1",
  project_dir: "/workspace",
  mapping_id: "mapping-1",
  lifecycle_state: "managed" as const,
};

function harness() {
  let current = { ...session };
  let nickname = "worker";
  let live: { availability: "ready" | "unavailable"; status: "unknown" | "idle" | "active" | "error" } = {
    availability: "ready",
    status: "active",
  };
  let goalOwnsRecovery = false;
  const resumed: string[] = [];
  const resumedGoals: string[] = [];
  const recovery = new RuntimeRestartRecovery({
    listManaged: (endpointId) => endpointId === current.endpoint ? [{ nickname, session: current }] : [],
    resolve: (endpointId, threadId) => endpointId === current.endpoint && threadId === current.thread_id
      ? { nickname, session: current }
      : undefined,
    native: () => live,
    enqueueResume: ({ nickname }) => { resumed.push(nickname); },
  });
  return {
    recovery,
    resumed,
    resumedGoals,
    setLive: (value: typeof live) => { live = value; },
    setGoalOwnsRecovery: (value: boolean) => { goalOwnsRecovery = value; },
    replaceMapping: () => { current = { ...current, mapping_id: "mapping-2" }; },
    rename: (value: string) => { nickname = value; },
  };
}

test("a confirmed runtime loss resumes an observed active worker once it reconnects idle", () => {
  const value = harness();
  value.recovery.endpointUnavailable("prenyx", "runtime-lost");
  value.setLive({ availability: "ready", status: "idle" });

  value.recovery.endpointReady("prenyx");
  value.recovery.endpointReady("prenyx");

  assert.deepEqual(value.resumed, ["worker"]);
  assert.deepEqual(value.resumedGoals, []);
});

test("connection-only loss, idle workers, and still-active turns never receive a resume message", () => {
  const connection = harness();
  connection.recovery.endpointUnavailable("prenyx", "connection-lost");
  connection.setLive({ availability: "ready", status: "idle" });
  connection.recovery.endpointReady("prenyx");

  const idle = harness();
  idle.setLive({ availability: "ready", status: "idle" });
  idle.recovery.endpointUnavailable("prenyx", "runtime-lost");
  idle.recovery.endpointReady("prenyx");

  const running = harness();
  running.recovery.endpointUnavailable("prenyx", "runtime-lost");
  running.recovery.endpointReady("prenyx");

  assert.deepEqual(connection.resumed, []);
  assert.deepEqual(idle.resumed, []);
  assert.deepEqual(running.resumed, []);
});

test("every interrupted worker gets the resume prompt, and an unavailable mapping waits for recovery", () => {
  // Goals are Claude's own now, so restart continuation has no goal-driver branch to take.
  const goal = harness();
  goal.recovery.endpointUnavailable("prenyx", "runtime-lost");
  goal.setLive({ availability: "ready", status: "idle" });
  goal.recovery.endpointReady("prenyx");
  assert.deepEqual(goal.resumed, ["worker"]);

  const delayed = harness();
  delayed.recovery.endpointUnavailable("prenyx", "runtime-lost");
  delayed.setLive({ availability: "unavailable", status: "unknown" });
  delayed.recovery.endpointReady("prenyx");
  delayed.setLive({ availability: "ready", status: "idle" });
  delayed.recovery.endpointReady("prenyx");
  assert.deepEqual(delayed.resumed, ["worker"]);
});

test("a replaced managed mapping cannot inherit an interrupted turn", () => {
  const value = harness();
  value.recovery.endpointUnavailable("prenyx", "runtime-lost");
  value.replaceMapping();
  value.setLive({ availability: "ready", status: "idle" });
  value.recovery.endpointReady("prenyx");
  assert.deepEqual(value.resumed, []);
});

test("the same stable mapping resumes under its current nickname", () => {
  const value = harness();
  value.recovery.endpointUnavailable("prenyx", "runtime-lost");
  value.rename("renamed-worker");
  value.setLive({ availability: "ready", status: "idle" });
  value.recovery.endpointReady("prenyx");
  assert.deepEqual(value.resumed, ["renamed-worker"]);
});

test("an idle worker resumes when its provider does not own goal restart", () => {
  const value = harness();
  value.recovery.endpointUnavailable("prenyx", "runtime-lost");
  value.setLive({ availability: "ready", status: "idle" });
  value.setGoalOwnsRecovery(false);
  value.recovery.endpointReady("prenyx");
  assert.deepEqual(value.resumed, ["worker"]);
  assert.deepEqual(value.resumedGoals, []);
});

// Two "processes" share one database, as a QiYan restart does. Each has its own native state and
// tracker; the views come from the real NativeSessionState the app feeds the tracker from.
function restartHarness(isLocal = (endpointId: string) => endpointId === "local") {
  const db = createTestDatabase();
  const store = new WorkingSessionStore(db);
  const writes: string[] = [];
  const counted = {
    mark: (...args: Parameters<WorkingSessionStore["mark"]>) => { writes.push("mark"); store.mark(...args); },
    take: (...args: Parameters<WorkingSessionStore["take"]>) => { writes.push("take"); return store.take(...args); },
  };
  const resumed: string[] = [];
  const startProcess = () => {
    const native = new NativeSessionState();
    const tracker = new RestartResumeTracker({ store: counted, isLocal, enqueueResume: ({ nickname }) => { resumed.push(nickname); } });
    native.onChange((view) => tracker.observe(view));
    return { native, tracker };
  };
  const rows = () => db.prepare("SELECT endpoint_id, thread_id, mapping_id FROM working_sessions").all().length;
  return { startProcess, resumed, writes, rows };
}

const localSession = { ...session, endpoint: "local" };
const identityOf = (value: typeof localSession) => ({ endpointId: value.endpoint, threadId: value.thread_id, mappingId: value.mapping_id });

function runTurn(native: NativeSessionState, value: typeof localSession, turnId: string, complete: boolean) {
  native.observe(value.endpoint, 1, "turn/started", { threadId: value.thread_id, turn: { id: turnId } });
  for (let item = 0; item < 5; item += 1) {
    native.observe(value.endpoint, 1, "item/completed", { threadId: value.thread_id, turnId, item: { id: `i${item}` } });
  }
  if (complete) native.observe(value.endpoint, 1, "turn/completed", { threadId: value.thread_id, turn: { id: turnId } });
}

function restore(process: ReturnType<ReturnType<typeof restartHarness>["startProcess"]>, value: typeof localSession, status: string) {
  const identity = identityOf(value);
  process.native.register(identity, 1);
  process.native.applyRefresh(process.native.captureRefresh(identity, 1), { status });
  process.tracker.restored({ nickname: "worker", session: value }, process.native.view(identity));
}

test("a local worker cut off mid-turn by a QiYan restart is resumed once, after it is restored idle", () => {
  const value = restartHarness();
  const before = value.startProcess();
  before.native.register(identityOf(localSession), 1);
  runTurn(before.native, localSession, "turn-1", false);

  const after = value.startProcess();
  restore(after, localSession, "idle");
  after.tracker.restored({ nickname: "worker", session: localSession }, after.native.view(identityOf(localSession)));

  assert.deepEqual(value.resumed, ["worker"]);
  assert.equal(value.rows(), 0);
});

test("a turn costs one write when it starts and one when it ends, and a finished turn is not resumed", () => {
  const value = restartHarness();
  const before = value.startProcess();
  before.native.register(identityOf(localSession), 1);
  runTurn(before.native, localSession, "turn-1", true);
  runTurn(before.native, localSession, "turn-2", true);
  assert.deepEqual(value.writes, ["mark", "take", "mark", "take"]);

  const after = value.startProcess();
  restore(after, localSession, "idle");
  assert.deepEqual(value.resumed, []);
});

test("remote workers are never written or resumed: their runtime outlives a QiYan restart", () => {
  const value = restartHarness();
  const before = value.startProcess();
  before.native.register(identityOf(session), 1);
  runTurn(before.native, session, "turn-1", false);

  const after = value.startProcess();
  restore(after, session, "idle");
  assert.deepEqual(value.writes, []);
  assert.deepEqual(value.resumed, []);
});

test("after a restart, a worker restored busy, failed or unknown only loses its mark, and is never resumed later", () => {
  for (const status of ["active", "error", "unknown"] as const) {
    const value = restartHarness();
    const before = value.startProcess();
    before.native.register(identityOf(localSession), 1);
    runTurn(before.native, localSession, "turn-1", false);
    const after = value.startProcess();
    after.tracker.restored({ nickname: "worker", session: localSession }, { availability: "ready", status });
    assert.equal(value.rows(), 0, status);
    // A later recovery pass in the same process finds it idle: still no message.
    restore(after, localSession, "idle");
    assert.deepEqual(value.resumed, [], status);
  }
});

test("shutdown keeps the marks that closing a local runtime would clear", () => {
  const value = restartHarness();
  const before = value.startProcess();
  before.native.register(identityOf(localSession), 1);
  runTurn(before.native, localSession, "turn-1", false);
  // As closeConnections() does: the closing runtime settles its running turn as interrupted.
  before.tracker.suspend();
  before.native.observe("local", 1, "turn/completed", { threadId: localSession.thread_id, turn: { id: "turn-1", status: "interrupted" } });
  assert.equal(value.rows(), 1);

  const after = value.startProcess();
  restore(after, localSession, "idle");
  assert.deepEqual(value.resumed, ["worker"]);
});

test("restored reports whether it sent the resume, so the goal path does not send another", () => {
  const value = restartHarness();
  const before = value.startProcess();
  before.native.register(identityOf(localSession), 1);
  runTurn(before.native, localSession, "turn-1", false);
  const after = value.startProcess();
  const identity = identityOf(localSession);
  after.native.register(identity, 1);
  after.native.applyRefresh(after.native.captureRefresh(identity, 1), { status: "idle" });
  assert.equal(after.tracker.restored({ nickname: "worker", session: localSession }, after.native.view(identity)), true);
  assert.equal(after.tracker.restored({ nickname: "worker", session: localSession }, after.native.view(identity)), false);
});

test("a worker whose mapping changed across the restart is not resumed", () => {
  const value = restartHarness();
  const before = value.startProcess();
  before.native.register(identityOf(localSession), 1);
  runTurn(before.native, localSession, "turn-1", false);

  const after = value.startProcess();
  restore(after, { ...localSession, mapping_id: "mapping-2" }, "idle");
  assert.deepEqual(value.resumed, []);
});

test("a runtime loss while QiYan stays up is left to the in-process recovery, not resumed twice", () => {
  const value = restartHarness();
  const live = value.startProcess();
  const identity = identityOf(localSession);
  live.native.register(identity, 1);
  runTurn(live.native, localSession, "turn-1", false);
  live.native.invalidateEndpoint("local", 1);
  live.native.register(identity, 2);
  live.native.applyRefresh(live.native.captureRefresh(identity, 2), { status: "idle" });
  live.tracker.restored({ nickname: "worker", session: localSession }, live.native.view(identity));

  assert.deepEqual(value.resumed, []);
  assert.equal(value.rows(), 0);
});

test("background work held after a stopped turn does not resume the worker after a restart", () => {
  const value = restartHarness();
  const before = value.startProcess();
  const identity = identityOf(localSession);
  before.native.register(identity, 1);
  runTurn(before.native, localSession, "turn-1", true);
  const nativeActivity = { backgroundTasks: 1, subagents: 0, held: true };
  before.native.observe("local", 1, "thread/status/changed", { threadId: localSession.thread_id, status: { type: "active" }, nativeActivity });
  before.native.applyRefresh(before.native.captureRefresh(identity, 1), { status: "active", nativeActivity });
  assert.equal(before.native.view(identity)?.backgroundWork, true);
  assert.equal(value.rows(), 0);

  runTurn(before.native, localSession, "turn-2", true);
  before.native.observe("local", 1, "thread/status/changed", {
    threadId: localSession.thread_id, status: { type: "active" }, nativeActivity: { backgroundTasks: 1, subagents: 0 },
  });
  assert.equal(value.rows(), 1, "ordinary background work is still resumed");
  restore(value.startProcess(), localSession, "idle");
  assert.deepEqual(value.resumed, ["worker"]);
});
