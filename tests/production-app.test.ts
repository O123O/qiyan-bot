import assert from "node:assert/strict";
import test from "node:test";
import { READ_ONLY_TOOLS } from "../src/assistant/tools.ts";
import { hasUnresolvedGoalCancel,
  assistantEventIsActionable,
  createOperationReconciliationLoop,
  createAttachmentCleanupOwner,
  createManagedSessionRecoveryOwner,
  createEndpointReadyBuffer,
  EndpointRecoveryIncidents,
  completeEndpointRecoveryIncident,
  createDurableEventWakeBoundary,
  createDurableEventSourceCallbacks,
  createChatHistoryAction,
  createSlackSearchAction,
  hasEarlierEndpointOperation,
  hasEarlierSessionCreation,
  isMissingUnmaterializedThread,
  isUncertainAssistantTransportFailure,
  managedRecoveryDisposition,
  managedRetryKey,
  parkReasonToken,
  routeWorkerNativeRefresh,
  settleDeferredWorkerNativeRefreshes,
  lifecycleRecoveryExhausted,
  lifecycleIdentityWatch,
  lifecycleFailureDisposition,
  decideLifecycleFailure,
  settledLifecycleFailure,
  operationUnsettled,
  settleRecoveryPassVerdict,
  settleEarlierEndpointOperations,
  settleSessionRecovery,
  managedSessionNeedsRecovery,
  markEndpointOwnersUnavailable,
  operationRecoveryAction,
  OperationRecoveryPendingError,
  operationRecoveryFailureDisposition,
  operationRecoveryPreflight,
  interruptRecoveryStep,
  recoverableOperationHasNoDispatch,
  projectReadyRecoveryDisposition,
  parseEndpointLifecycleCheckpoint,
  recoverablePhase,
  prepareAssistantWebCommentary,
  provenPendingSetting,
  provenPendingOption,
  delegatedSettingOperation,
  modelChangeNotice,
  routeLifecycleNotification,
  processWorkerTerminalNotification,
  stopOperationRecoveryBeforeTools,
  reconcileLifecycleTransitions,
  reconcileAbsentRecoveredSendStart,
  reconcileRecoveredAdoptionFromRegistry,
  recoverManagedEndpointReady,
  recoverStartupManagedEndpoint,
  requireManagedRecoveryAcknowledged,
  recoverCancelGoalInterrupt,
  interruptCancelledGoalTurn,
  restoredGoalControlIsActive,
  priorGoalReceipt,
  restatedGoalOperationVerdict,
  recoverReadyEndpointOwners,
  recoverRemovalOperation,
  recoverableLifecycleEndpointReferences,
  recoverableOperationActivationReferences,
  recoverableOperationEndpointReferences,
  recoverableOperationTarget,
  removalRecoveryDecision,
  reportAssistantTerminalFailure,
  reportOperationalSafely,
  requestOperationRecoveryForAttempt,
  assistantPostTurnActionMatches,
  assistantStartupCanDrainPostTurnActions,
  finalizeAssistantStartup,
  recoveryTurnSuffix,
  selectRecoveredSendTurn,
  commitAssistantTerminalFinals,
  resolveAssistantTerminalTurn,
  settleAssistantTerminalTools,
  settleStartupCapacityBootstrap,
  startupProjectEndpointReferences,
  throwAssistantNativeRecoveryFailure,
  runOperationRecoveryTarget,
  runOperationRecoveryChains,
  routePendingAssistantEvents,
  hydrateSelectedThreadTurns,
  stopRelayRecovery,
  stopRecoveryOwnerSet,
  wakeRestoredSessionOwners,
  withRelayEndpointWorkLease,
  type ManagedRetryKey,
  type OperationReconciliationPass,
  type OperationRecoveryTarget,
} from "../src/production-app.ts";
import { AppError, observedOutcome } from "../src/core/errors.ts";
import type { ManagementState } from "../src/core/types.ts";
import { ChatAdapterRegistry } from "../src/chat-apps/shared/adapter-registry.ts";
import type { EndpointWorkLease, RuntimeIdentity } from "../src/endpoints/types.ts";
import { composeApp } from "../src/app.ts";
import { JsonRpcResponseError, RpcRequestTimeoutError } from "../src/app-server/rpc-client.ts";
import { HistoryScanBudgetExhaustedError } from "../src/app-server/thread-history.ts";
import { createTestDatabase } from "../src/storage/database.ts";
import { OperationStore } from "../src/storage/operation-store.ts";
import { EndpointManager } from "../src/endpoints/manager.ts";
import { NativeSessionState } from "../src/sessions/native-session-state.ts";

test("delivery receipts cannot schedule assistant turns", () => {
  assert.equal(assistantEventIsActionable("delivery_status"), false);
  assert.equal(assistantEventIsActionable("turn_terminal"), true);
});

test("an adopting completion defers native refresh until the mapping is managed", () => {
  const native = new NativeSessionState();
  const identity = { endpointId: "local", threadId: "thread-1", mappingId: "mapping-1" };
  native.register(identity, 7);
  const initial = native.captureRefresh(identity, 7);
  native.applyRefresh(initial, { status: "active", activeTurnId: null });
  const refreshRequired = native.observe("local", 7, "turn/completed", {
    threadId: "thread-1", turn: { id: "completed-without-start" },
  });
  const expectedLifecycleRevision = native.view(identity)!.lifecycleRevision;
  const pending = new Map();
  const refreshes: string[] = [];
  const adopting = {
    endpoint: "local", thread_id: "thread-1", project_dir: "/project", mapping_id: "mapping-1", lifecycle_state: "adopting" as const,
  };

  routeWorkerNativeRefresh(
    pending,
    { nickname: "worker", session: adopting },
    refreshRequired,
    expectedLifecycleRevision,
    (nickname, revision) => refreshes.push(`${nickname}:${revision}`),
  );
  assert.equal(refreshes.length, 0, "adoption must not indirectly issue a native read");
  assert.equal(pending.size, 1);

  settleDeferredWorkerNativeRefreshes(
    pending,
    () => adopting,
    (nickname, revision) => refreshes.push(`${nickname}:${revision}`),
  );
  assert.equal(refreshes.length, 0);
  assert.equal(pending.size, 1);

  const managed = { ...adopting, lifecycle_state: "managed" as const };
  settleDeferredWorkerNativeRefreshes(
    pending,
    () => managed,
    (nickname, revision) => refreshes.push(`${nickname}:${revision}`),
  );
  assert.deepEqual(refreshes, [`worker:${expectedLifecycleRevision}`]);
  assert.equal(pending.size, 0);
});

test("legacy delivery receipts are coalesced without parsing or scheduling them", () => {
  const db = createTestDatabase();
  db.prepare(`INSERT INTO events(id, endpoint_id, thread_id, kind, payload_json, state, created_at)
    VALUES ('legacy-receipt', 'local', 'assistant', 'delivery_status', '{not-json', 'pending', 1)`).run();
  const scheduled: unknown[] = [];

  routePendingAssistantEvents(db, (event) => scheduled.push(event));

  assert.deepEqual(scheduled, []);
  assert.equal(db.prepare("SELECT state FROM events WHERE id = 'legacy-receipt'").get()!.state, "coalesced");
});

test("startup routes only terminal events for exact QiYan-delegated turns", () => {
  const db = createTestDatabase();
  db.prepare(`INSERT INTO events(id, endpoint_id, thread_id, turn_id, kind, payload_json, state, created_at)
    VALUES ('direct-terminal', 'local', 'worker', 'direct-turn', 'turn_terminal', '{not-json', 'pending', 1),
           ('delegated-terminal', 'local', 'worker', 'delegated-turn', 'turn_terminal', '{"final":true}', 'pending', 2)`).run();
  db.prepare(`INSERT INTO assistant_delegated_turns(endpoint_id, thread_id, turn_id, mapping_id, operation_id, created_at)
    VALUES ('local', 'worker', 'delegated-turn', 'mapping', 'operation', 1)`).run();
  const scheduled: Array<{ id: string }> = [];

  routePendingAssistantEvents(db, (event) => scheduled.push(event));

  assert.deepEqual(scheduled.map((event) => event.id), ["delegated-terminal"]);
  assert.equal(db.prepare("SELECT state FROM events WHERE id = 'direct-terminal'").get()!.state, "coalesced");
});

test("assistant recovery keeps bounded turn metadata when exact item hydration exceeds its budget", async () => {
  const turn = { id: "large-terminal", status: "completed", itemsView: "notLoaded", items: [] };
  const reader = {
    exactTurnItems: async () => { throw new HistoryScanBudgetExhaustedError(); },
  };

  const recovered = await hydrateSelectedThreadTurns(
    "assistant",
    { status: "idle", turns: [turn] },
    [turn.id],
    reader,
    { retainPartialOnBudgetExhaustion: true },
  );

  assert.deepEqual(recovered, { status: "idle", turns: [turn] });
  await assert.rejects(
    hydrateSelectedThreadTurns("assistant", { turns: [turn] }, [turn.id], reader),
    HistoryScanBudgetExhaustedError,
  );
});

test("startup capacity bootstrap settles every referenced endpoint before ingress can continue", async () => {
  let releaseA!: () => void;
  let releaseB!: () => void;
  const a = new Promise<void>((resolve) => { releaseA = resolve; });
  const b = new Promise<void>((resolve) => { releaseB = resolve; });
  const failures: string[] = [];
  let settled = false;
  const bootstrap = settleStartupCapacityBootstrap(["a", "b"], async (endpointId) => {
    await (endpointId === "a" ? a : b);
    if (endpointId === "b") throw new Error("unavailable");
  }, (endpointId) => { failures.push(endpointId); }).then((value) => {
    settled = true;
    return value;
  });

  releaseA();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  releaseB();
  assert.deepEqual([...await bootstrap].sort(), ["a", "b"]);
  assert.deepEqual(failures, ["b"]);
});

test("completed cutover does not drain assistant post-turn actions while the resumed thread is active", () => {
  assert.equal(assistantStartupCanDrainPostTurnActions("active", []), false);
  assert.equal(assistantStartupCanDrainPostTurnActions("idle", []), true);
  assert.equal(assistantStartupCanDrainPostTurnActions("idle", [{ status: "inProgress" }]), false);
  assert.equal(assistantStartupCanDrainPostTurnActions("idle", [{ status: "completed" }]), true);
});

test("assistant startup wiring always finalizes cutover but drains only an idle terminal thread", async () => {
  const active: string[] = [];
  await finalizeAssistantStartup("active", [], () => { active.push("finalize"); }, () => { active.push("drain"); });
  assert.deepEqual(active, ["finalize"]);

  const idle: string[] = [];
  await finalizeAssistantStartup("idle", [{ status: "completed" }], () => { idle.push("finalize"); }, () => { idle.push("drain"); });
  assert.deepEqual(idle, ["finalize", "drain"]);
});

test("assistant commentary from an active web turn is durably queued while terminal and final items stay excluded", () => {
  const prepared: unknown[] = [];
  const binding = { adapterId: "web", conversationKey: "web:owner", destination: { surface: "web" } };
  const deliveries = { prepare: (delivery: unknown) => { prepared.push(delivery); } };

  assert.equal(prepareAssistantWebCommentary(
    { bindingForTurn: () => binding },
    deliveries,
    "assistant-thread",
    (turnId) => turnId === "turn-1",
    "item/completed",
    { threadId: "assistant-thread", turnId: "turn-1", item: { type: "agentMessage", id: "update-1", text: "Still working", phase: "commentary" } },
  ), true);
  assert.deepEqual(prepared, [{
    id: "assistant-commentary:turn-1:update-1",
    kind: "assistant_commentary",
    binding,
    body: "Still working",
    mandatory: true,
  }]);

  assert.equal(prepareAssistantWebCommentary(
    { bindingForTurn: () => binding },
    deliveries,
    "assistant-thread",
    () => true,
    "item/completed",
    { threadId: "assistant-thread", turnId: "turn-1", item: { type: "agentMessage", id: "final-1", text: "Done", phase: "final_answer" } },
  ), false);
  assert.equal(prepareAssistantWebCommentary(
    { bindingForTurn: () => ({ ...binding, adapterId: "slack" }) },
    deliveries,
    "assistant-thread",
    () => true,
    "item/completed",
    { threadId: "assistant-thread", turnId: "turn-1", item: { type: "agentMessage", id: "update-2", text: "Still working", phase: "commentary" } },
  ), false);
  assert.equal(prepareAssistantWebCommentary(
    { bindingForTurn: () => binding },
    deliveries,
    "assistant-thread",
    () => false,
    "item/completed",
    { threadId: "assistant-thread", turnId: "turn-1", item: { type: "agentMessage", id: "update-3", text: "Stale update", phase: "commentary" } },
  ), false);
  assert.equal(prepared.length, 1);
});

test("lifecycle routing ignores assistant child threads without suppressing assistant or worker completions", async () => {
  const assistant = { endpoint: "assistant-local", thread_id: "assistant-thread" };
  const routed: string[] = [];
  const handlers = {
    assistant: async (notification: { params: { threadId: string } }) => { routed.push(`assistant:${notification.params.threadId}`); },
    worker: async (endpointId: string, _method: string, params: unknown) => {
      routed.push(`worker:${endpointId}:${(params as { threadId: string }).threadId}`);
    },
  };

  assert.equal(await routeLifecycleNotification(handlers,
    "assistant-local", assistant, "turn/completed",
    { threadId: "child-thread", turn: { id: "child-turn" } }), true);
  assert.deepEqual(routed, []);

  assert.equal(await routeLifecycleNotification(handlers,
    "assistant-local", assistant, "turn/completed",
    { threadId: "assistant-thread", turn: { id: "assistant-turn" } }), true);
  assert.deepEqual(routed, ["assistant:assistant-thread"]);

  assert.equal(await routeLifecycleNotification(handlers,
    "local", assistant, "turn/completed",
    { threadId: "worker-thread", turn: { id: "worker-turn" } }), true);
  assert.deepEqual(routed, ["assistant:assistant-thread", "worker:local:worker-thread"]);

  assert.equal(await routeLifecycleNotification(handlers,
    "local", assistant, "thread/compacted",
    { threadId: "worker-thread", turnId: "compact-turn" }), true);
  assert.deepEqual(routed, [
    "assistant:assistant-thread",
    "worker:local:worker-thread",
    "worker:local:worker-thread",
  ]);
});

test("every production durable event source forwards only successful inserts to one wake boundary", async () => {
  let accepting = false;
  let stopping = false;
  let enqueues = 0;
  let restarts = 0;
  const boundary = createDurableEventWakeBoundary({
    schedulerAccepting: () => accepting,
    stopping: () => stopping,
    enqueuePendingEvents: async () => { enqueues += 1; },
    requestRestart: () => { restarts += 1; },
  });
  const next = <T>(values: T[]) => (): T => {
    const value = values.shift();
    assert.notEqual(value, undefined);
    return value!;
  };
  const nextLifecycle = next([1, 0]);
  const sources = createDurableEventSourceCallbacks({
    wakeAfterDurableCommit: boundary.wakeAfterDurableCommit,
    persistDeliveryState: next([true, true, false]),
    reconcileDeliveryStates: next([1, 0]),
    persistEndpointUnavailable: next([true, false]),
    recordBackgroundFailure: () => undefined,
    reconcileLifecycle: async () => nextLifecycle(),
  });
  const delivery = { id: "delivery" } as never;
  const endpointEvent = { id: "endpoint:1", endpointId: "project", threadId: "assistant", incident: 1, createdAt: 1 };

  await sources.deliveryState(delivery);
  assert.equal(enqueues, 0, "startup enqueue owns commits made before scheduler acceptance");
  assert.equal(restarts, 0);

  accepting = true;
  const awaitedSources: Array<() => Promise<unknown>> = [
    () => sources.relayCommitted(),
    () => sources.deliveryState(delivery),
    () => sources.deliveryState(delivery),
    () => sources.reconcileDeliveryStates(),
    () => sources.reconcileDeliveryStates(),
    () => sources.endpointUnavailable(endpointEvent),
    () => sources.endpointUnavailable(endpointEvent),
    () => sources.reconcileLifecycle({ endpointId: "project" }),
    () => sources.reconcileLifecycle({ endpointId: "project" }),
  ];
  const expectedEnqueues = [1, 2, 2, 3, 3, 4, 4, 5, 5];
  for (const [index, invoke] of awaitedSources.entries()) {
    await invoke();
    assert.equal(enqueues, expectedEnqueues[index], `source ${index} forwards its exact insertion result`);
  }
  sources.backgroundFailure({ id: "background:1", label: "fixed", incident: 1 });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(enqueues, 6);
  stopping = true;
  await sources.relayCommitted();
  assert.equal(enqueues, 6);
  assert.equal(restarts, 0);
});

test("all production event sources share one restart after asynchronous wake loss", async () => {
  let restarts = 0;
  let dispatcherCalls = 0;
  const dispatcher = {
    enqueueInternal: async (kind: string): Promise<void> => {
      assert.equal(kind, "events");
      dispatcherCalls += 1;
      await Promise.resolve();
      throw new Error("asynchronous dispatcher rejection");
    },
  };
  const boundary = createDurableEventWakeBoundary({
    schedulerAccepting: () => true,
    stopping: () => false,
    enqueuePendingEvents: () => dispatcher.enqueueInternal("events"),
    requestRestart: () => { restarts += 1; },
  });
  const sources = createDurableEventSourceCallbacks({
    wakeAfterDurableCommit: boundary.wakeAfterDurableCommit,
    persistDeliveryState: () => true,
    reconcileDeliveryStates: () => 1,
    persistEndpointUnavailable: () => true,
    recordBackgroundFailure: () => undefined,
    reconcileLifecycle: async () => 1,
  });
  const delivery = { id: "delivery" } as never;
  const endpointEvent = { id: "endpoint:1", endpointId: "project", threadId: "assistant", incident: 1, createdAt: 1 };

  await sources.relayCommitted();
  assert.equal(restarts, 1, "the first lost wake requests restart without later traffic");
  await sources.deliveryState(delivery);
  await sources.reconcileDeliveryStates();
  await sources.endpointUnavailable(endpointEvent);
  await sources.reconcileLifecycle({ endpointId: "project" });
  sources.backgroundFailure({ id: "background:1", label: "fixed", incident: 1 });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(dispatcherCalls, 6);
  assert.equal(restarts, 1);
});

test("successful durable event wake settles only after enqueueInternal settles", async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let settled = false;
  const boundary = createDurableEventWakeBoundary({
    schedulerAccepting: () => true,
    stopping: () => false,
    enqueuePendingEvents: async () => { await barrier; },
    requestRestart: () => { throw new Error("unexpected restart"); },
  });

  const waking = boundary.wakeAfterDurableCommit(true).then(() => { settled = true; });
  try {
    await Promise.resolve();
    assert.equal(settled, false);
  } finally {
    release();
  }
  await waking;
  assert.equal(settled, true);
});

test("operation recovery waits only for the exact in-process tool handler", () => {
  assert.equal(operationRecoveryAction({ state: "dispatched", activeHandler: true }), "wait_for_tool");
  assert.equal(operationRecoveryAction({ state: "uncertain", activeHandler: true }), "wait_for_tool");
  assert.equal(operationRecoveryAction({ state: "dispatched", activeHandler: true, recoveryOwned: true }), "wait_for_tool");
  assert.equal(operationRecoveryAction({ state: "uncertain", activeHandler: true, recoveryOwned: true }), "attempt");
  assert.equal(operationRecoveryAction({
    kind: "adopt_session", state: "uncertain", activeHandler: true, recoveryOwned: true,
  }), "wait_for_tool", "adoption recovery cannot outrun its still-active pre-reservation handler");
  assert.equal(operationRecoveryAction({ state: "uncertain", activeHandler: false }), "attempt");
  assert.equal(operationRecoveryAction({ state: "dispatched", activeHandler: false }), "attempt");
});

test("shutdown closes Web goal admission and drains Web and MCP handlers with operation recovery", async () => {
  const events: string[] = [];
  let releaseRecovery!: () => void;
  const recoveryStopped = new Promise<void>((resolve) => { releaseRecovery = resolve; });
  const stopping = stopOperationRecoveryBeforeTools({
    closeGoalAdmission: () => { events.push("web:close"); },
    stopOperationRecovery: () => { events.push("operation:stop"); return recoveryStopped; },
    waitForTools: async () => { events.push("tools:wait"); releaseRecovery(); },
    waitForGoalControls: async () => { events.push("web:wait"); },
  });
  await stopping;
  assert.deepEqual(events, ["web:close", "operation:stop", "tools:wait", "web:wait"]);

  let releaseTools!: () => void;
  const toolsFinished = new Promise<void>((resolve) => { releaseTools = resolve; });
  const rejected = stopOperationRecoveryBeforeTools({
    closeGoalAdmission: () => {},
    stopOperationRecovery: async () => { throw new Error("recovery stop failed"); },
    waitForTools: () => toolsFinished,
    waitForGoalControls: async () => {},
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseTools();
  await assert.rejects(rejected, /recovery stop failed/u);
});

// An interrupt that died while still resolving its target -- reading the session's native status
// is the usual place -- checkpointed nothing, so it has no turn to prove terminal and no stop to
// re-issue. Recovery used to return on that shape and leave it uncertain forever, which fenced
// every later restart of its endpoint: the one action that could clear what the interrupt died on.
test("an interrupt that never dispatched is retired instead of fencing its endpoint forever", () => {
  // The exact ledger shape of a status-read failure: no turn id anywhere, no receipt at all.
  assert.equal(interruptRecoveryStep("uncertain", undefined, undefined, 1), "retire_no_effect");

  // Only an uncertain row is settled. A dispatched one is in flight — in the other instance of a
  // shared ledger, where this process cannot see its active tools.
  assert.equal(interruptRecoveryStep("dispatched", undefined, undefined, 1), "wait");
  // A pre-protocol row carries no such guarantee, so absence proves nothing and it must wait.
  assert.equal(interruptRecoveryStep("uncertain", undefined, undefined, 0), "wait");
  // A receipt that exists but records neither dispatch is not the protocol's no-dispatch proof.
  assert.equal(interruptRecoveryStep("uncertain", undefined, {}, 1), "wait");

  // Both dispatch paths checkpoint first, so a receipt still routes to its own proof. The stop
  // path is reached from either state and regardless of protocol: the receipt itself is the proof.
  assert.equal(interruptRecoveryStep("uncertain", undefined, { backgroundStop: true }, 1), "stop_background_work");
  assert.equal(interruptRecoveryStep("dispatched", undefined, { backgroundStop: true }, 0), "stop_background_work");
  assert.equal(interruptRecoveryStep("uncertain", "turn-1", undefined, 1), "prove_turn");
  // A turn id outranks a background stop: the turn is the more exact proof of the two.
  assert.equal(interruptRecoveryStep("uncertain", "turn-1", { backgroundStop: true }, 1), "prove_turn");
});

// The incident this fixes, at the level where it hurt. An interrupt died in the native status
// read, so it checkpointed nothing: no turn to prove terminal, no stop to re-issue. It stayed
// uncertain forever and fenced every later restart of its endpoint — the one action that could
// clear what it died on. The effect asserted here is "the restart is no longer refused", not
// "a method ran": the fence is the thing the owner actually hit.
function wedgedFence(row: Record<string, unknown>) {
  let recoverable = [{ id: "wedged", sequence: 1, kind: "interrupt_session",
    args: { nickname: "sparse-att-scale" }, ...row }];
  return {
    stillFencing: (): string[] => recoverable.map((operation) => operation.id as string),
    run: () => settleEarlierEndpointOperations({
      operations: {
        listRecoverable: () => recoverable as any,
        get: () => ({ ...recoverable[0] }) as any,
        fail: (id: string, _error: unknown, uncertain = false) => {
          if (!uncertain) recoverable = recoverable.filter((operation) => operation.id !== id);
        },
      },
      currentSequence: 2, endpointId: "prenyx", currentKind: "restart_endpoint",
      resolver: { defaultProjectEndpointId: "local", session: () => ({ endpoint: "prenyx" }) },
      reconcile: async () => {}, isEndpointReady: () => true, isAwaitingAuthentication: () => false,
      // A stuck operation never reaches terminal, which is exactly why the join used to time out
      // and become the refusal the owner saw. Honours the abort signal like the real one, or the
      // join would hang here instead of failing.
      waitForTerminal: (_id: string, signal?: AbortSignal) => new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
      }),
      waitTimeoutMs: 20,
    } as any),
  };
}

test("an interrupt that never dispatched stops fencing the restart that would clear it", async () => {
  // The exact ledger shape of the incident row: uncertain, protocol 1, no receipt at all.
  assert.equal(await wedgedFence({ state: "uncertain", recoveryProtocol: 1 }).run(), "proceed");
});

test("an interrupt that may have dispatched still fences", async () => {
  // Dispatched: genuinely in flight, and with two instances sharing one ledger the live call may
  // belong to the other one. Retiring it would make "never dispatched" true by making it so.
  const inFlight = wedgedFence({ state: "dispatched", recoveryProtocol: 1 });
  await assert.rejects(inFlight.run(), (error: any) => error.code === "OPERATION_CONFLICT");
  assert.deepEqual(inFlight.stillFencing(), ["wedged"]);

  // A receipt proves it reached the endpoint, so its outcome is unknown and it must be proven.
  const dispatched = wedgedFence({ state: "uncertain", recoveryProtocol: 1, receipt: { turnId: "turn-1" } });
  await assert.rejects(dispatched.run(), (error: any) => error.code === "OPERATION_CONFLICT");

  // A pre-protocol row carries no checkpoint-before-dispatch guarantee, so absence proves nothing.
  const legacy = wedgedFence({ state: "uncertain", recoveryProtocol: 0 });
  await assert.rejects(legacy.run(), (error: any) => error.code === "OPERATION_CONFLICT");
});

// A steer checkpoints only at the dispatch point, so one that died before it — an unreachable
// endpoint is enough — left no receipt, nothing in history to reconcile against, and no proof it
// could ever acquire. It stayed uncertain forever and fenced every later restart of its endpoint,
// exactly as the interrupt did. send_to_session is the most-used tool in the system.
test("a send that never dispatched stops fencing the restart that would clear it", async () => {
  const send = (mode: string) => wedgedFence({
    kind: "send_to_session", state: "uncertain", recoveryProtocol: 1, args: { nickname: "worker", mode },
  });
  // A steer's only dispatch is preceded by its checkpoint, so no receipt means nothing was sent.
  assert.equal(await send("steer").run(), "proceed");
  // A start checkpoints ahead of everything, but the row is already dispatched when the handler
  // begins: terminalize the attempt while it is still resolving the worker and the checkpoint
  // throws on the moved fence, leaving exactly this shape. The proof is stronger here, not weaker.
  assert.equal(await send("start").run(), "proceed");
});

// The commoner start failure: the top-of-handler checkpoint landed, then the endpoint went away
// before the dispatch point. capacityHint is written unconditionally at that point and a receipt
// can only gain it, so its absence proves no dispatch -- the same predicate that already retires
// this row. It was still endpoint-routed though, so with the endpoint down it parked on
// wait_for_endpoint and fenced the restart that was the only way back.
test("a start that checkpointed but never dispatched stops fencing too", async () => {
  const start = (receipt: unknown) => wedgedFence({
    kind: "send_to_session", state: "uncertain", recoveryProtocol: 1,
    args: { nickname: "worker", mode: "start" }, receipt,
  });
  assert.equal(await start({}).run(), "proceed");
  assert.equal(await start({ pendingSettings: { model: "opus" } }).run(), "proceed");
  // A baseline was captured, so the dispatch point was reached; history has to settle it.
  await assert.rejects(start({ baselineTurnId: null }).run(), (error: any) => error.code === "OPERATION_CONFLICT");
  // capacityHint is written at the dispatch point itself.
  await assert.rejects(start({ capacityHint: { phase: "provisional-start" } }).run(),
    (error: any) => error.code === "OPERATION_CONFLICT");
});

test("a send that may have dispatched still fences", async () => {
  const fence = (row: Record<string, unknown>) =>
    wedgedFence({ kind: "send_to_session", state: "uncertain", recoveryProtocol: 1, ...row });
  // A receipt means the steer reached the endpoint; its outcome must be proven against history.
  await assert.rejects(fence({ args: { nickname: "worker", mode: "steer" }, receipt: { turnId: "turn-1" } }).run(),
    (error: any) => error.code === "OPERATION_CONFLICT");
  // In flight, possibly in the other instance sharing this ledger.
  await assert.rejects(fence({ args: { nickname: "worker", mode: "steer" }, state: "dispatched" }).run(),
    (error: any) => error.code === "OPERATION_CONFLICT");
  // Pre-protocol rows carry no checkpoint-before-dispatch guarantee.
  await assert.rejects(fence({ args: { nickname: "worker", mode: "steer" }, recoveryProtocol: 0 }).run(),
    (error: any) => error.code === "OPERATION_CONFLICT");
  // Allowlist: a mode added later must fail safe into the endpoint proof rather than inherit a
  // no-dispatch claim its own dispatch path may not honour. Retiring a queued message would tell
  // the assistant the send failed while the worker went on to run it.
  await assert.rejects(fence({ args: { nickname: "worker", mode: "queue" } }).run(),
    (error: any) => error.code === "OPERATION_CONFLICT");
});

test("create recovery terminalizes only exact no-dispatch and lost-empty-thread proofs", () => {
  assert.equal(recoverableOperationHasNoDispatch(undefined, 1), true);
  assert.equal(recoverableOperationHasNoDispatch(undefined, 0), false);
  assert.equal(recoverableOperationHasNoDispatch({ dispatchStarted: false }, 0), true);
  assert.equal(recoverableOperationHasNoDispatch({ dispatchStarted: true }, 1), false);
  assert.equal(recoverableOperationHasNoDispatch({}, 1), false);
  assert.equal(recoverableOperationHasNoDispatch(null, 1), false);

  const exact = new AppError("THREAD_NOT_FOUND", "thread is no longer restorable", {
    recovery: "thread_not_durable", threadId: "thread-1",
  });
  assert.equal(isMissingUnmaterializedThread(exact, "thread-1"), true);
  assert.equal(isMissingUnmaterializedThread(exact, "thread-2"), false);
  assert.equal(isMissingUnmaterializedThread(new AppError("THREAD_NOT_FOUND", "other absence"), "thread-1"), false);
  assert.equal(isMissingUnmaterializedThread(new Error("thread_not_durable: thread-1"), "thread-1"), false);
});

test("recoverable operation targets are exhaustive and fail closed", () => {
  const sessionEndpoints = new Map([
    ["worker-a", "endpoint-a"],
    ["worker-b", "endpoint-b"],
  ]);
  const resolve = {
    defaultProjectEndpointId: "local",
    assistantEndpointId: "assistant-local",
    session: (nickname: string) => {
      const endpoint = sessionEndpoints.get(nickname);
      return endpoint ? { endpoint, thread_id: `thread-${nickname}`, project_dir: "/project", mapping_id: `mapping-${nickname}`, lifecycle_state: "managed" as const } : undefined;
    },
  };
  const target = (kind: string, args: Record<string, unknown> = {}, receipt?: unknown) => recoverableOperationTarget({ kind, args, ...(receipt === undefined ? {} : { receipt }) }, resolve);
  const localKinds = [
    "update_session_notes", "send_chat_message", "send_chat_attachment", "collect_messages",
    "set_session_model", "set_reasoning_effort", "rename_session",
  ];
  for (const kind of localKinds) assert.deepEqual(target(kind), { policy: "local" }, kind);
  assert.deepEqual(target("prepare_chat_attachment", { owner: "assistant" }), { policy: "local" });
  assert.deepEqual(target("prepare_chat_attachment", { owner: "worker-a" }), { policy: "ready_endpoint", endpointId: "endpoint-a" });
  assert.deepEqual(target("create_session", { endpoint: "endpoint-a" }), { policy: "ready_endpoint", endpointId: "endpoint-a" });
  assert.deepEqual(target("create_session", { endpoint: "endpoint-a" }, { endpoint: "endpoint-b" }), { policy: "ready_endpoint", endpointId: "endpoint-b" }, "create_session checkpoint");
  assert.deepEqual(target("adopt_session", { nickname: "worker-a", endpoint: "endpoint-a" }), { policy: "ready_endpoint", endpointId: "endpoint-a" });
  assert.deepEqual(target("adopt_session", { nickname: "worker-a", endpoint: "endpoint-a" }, { endpoint: "endpoint-b" }), { policy: "ready_endpoint", endpointId: "endpoint-b" }, "adopt_session checkpoint");
  assert.deepEqual(target("create_session", { endpoint: "endpoint-a" }, { endpoint: "endpoint-a", dispatchStarted: false }), { policy: "local" });
  assert.deepEqual(target("create_session", { endpoint: "endpoint-a" }, { endpoint: "endpoint-b", dispatchStarted: true }), { policy: "ready_endpoint", endpointId: "endpoint-b" });
  assert.deepEqual(target("create_session", { endpoint: "" }), { policy: "ready_endpoint", endpointId: "local" });
  assert.deepEqual(target("send_to_session", { nickname: "worker-a" }), { policy: "ready_endpoint", endpointId: "endpoint-a" });
  assert.deepEqual(target("compact_session", { nickname: "worker-a" }), { policy: "ready_endpoint", endpointId: "endpoint-a" });
  assert.deepEqual(target("compact_session", { nickname: "worker-a" }, { endpointId: "endpoint-b" }), { policy: "ready_endpoint", endpointId: "endpoint-b" });
  assert.deepEqual(target("compact_session", { nickname: "assistant" }), { policy: "local" });
  for (const kind of ["set_goal", "pause_goal", "resume_goal", "cancel_goal", "interrupt_session"]) {
    assert.deepEqual(target(kind, { nickname: "worker-b" }), { policy: "ready_endpoint", endpointId: "endpoint-b" }, kind);
  }
  for (const kind of ["unadopt_session", "archive_session"]) {
    assert.deepEqual(target(kind, { nickname: "worker-a" }, { endpoint: "endpoint-b" }), { policy: "local" }, kind);
  }
  // recover_endpoint stops nothing, so it is not an endpoint_lifecycle operation and is not
  // fenced by one. It must still be classified: the default is "unknown", which recovery maps to
  // "sleep", so the tool meant to unwedge a stuck endpoint would itself leave an unresolved row.
  assert.deepEqual(target("recover_endpoint", { endpoint: "endpoint-a" }), { policy: "local" },
    "recover_endpoint retires locally rather than sleeping forever");
  for (const kind of ["disconnect_endpoint", "restart_endpoint"]) {
    assert.deepEqual(target(kind, { endpoint: "endpoint-a" }), { policy: "endpoint_lifecycle", endpointId: "endpoint-a" }, kind);
    assert.deepEqual(target(kind, { endpoint: "endpoint-a" }, { endpoint: "endpoint-b" }), { policy: "endpoint_lifecycle", endpointId: "endpoint-b" }, `${kind} checkpoint`);
  }
  assert.deepEqual(target("restart_endpoint", { endpoint: "assistant-local" }), { policy: "local" });
  assert.deepEqual(target("future_operation", { endpoint: "endpoint-a" }), { policy: "unknown" });
  assert.deepEqual(target("send_to_session", { nickname: "missing" }), { policy: "unknown" });
  assert.deepEqual(recoverableOperationEndpointReferences([
    { kind: "create_session", args: { endpoint: "endpoint-a" }, receipt: { endpoint: "endpoint-a", dispatchStarted: false } },
    { kind: "create_session", args: {}, receipt: undefined },
    { kind: "restart_endpoint", args: { endpoint: "endpoint-b" }, receipt: undefined },
    { kind: "future_operation", args: { endpoint: "endpoint-a" }, receipt: undefined },
    { kind: "adopt_session", args: { endpoint: "endpoint-b" }, receipt: undefined },
  ], resolve), ["endpoint-b"]);
  assert.deepEqual(recoverableOperationActivationReferences([
    { kind: "create_session", args: { endpoint: "endpoint-a" }, receipt: { endpoint: "endpoint-a", dispatchStarted: false } },
    { kind: "restart_endpoint", args: { endpoint: "endpoint-b" }, receipt: undefined },
    { kind: "disconnect_endpoint", args: { endpoint: "endpoint-a" }, receipt: undefined },
    { kind: "future_operation", args: { endpoint: "endpoint-a" }, receipt: undefined },
  ], resolve), []);
  assert.deepEqual(recoverableOperationEndpointReferences([
    { kind: "restart_endpoint", args: { endpoint: "endpoint-a" }, receipt: undefined },
  ], resolve), ["endpoint-a"], "lifecycle targets pin identity without eager activation");
  assert.deepEqual(recoverableLifecycleEndpointReferences([
    { kind: "create_session", args: { endpoint: "endpoint-a" }, receipt: { endpoint: "endpoint-a", dispatchStarted: false } },
    { kind: "disconnect_endpoint", args: {}, receipt: undefined },
    { kind: "restart_endpoint", args: { endpoint: "endpoint-a" }, receipt: undefined },
  ], resolve), ["endpoint-a", "local"]);
});

test("assistant post-turn operation recovery requires the exact durable target payload", () => {
  const localIdentity = { kind: "local" as const, pid: 10, startTime: "10" };
  assert.equal(assistantPostTurnActionMatches({
    id: "op", kind: "compact", state: "pending", payload: { endpointId: "assistant-local", threadId: "thread" },
  }, { kind: "compact", endpointId: "assistant-local", threadId: "thread" }), true);
  assert.equal(assistantPostTurnActionMatches({
    id: "op", kind: "compact", state: "pending", payload: { endpointId: "assistant-local", threadId: "other" },
  }, { kind: "compact", endpointId: "assistant-local", threadId: "thread" }), false);
  assert.equal(assistantPostTurnActionMatches({
    id: "op", kind: "restart", state: "pending", payload: { endpointId: "assistant-local", runtimeIdentity: localIdentity },
  }, { kind: "restart", endpointId: "assistant-local" }), true);
  assert.equal(assistantPostTurnActionMatches({
    id: "op", kind: "restart", state: "pending", payload: { endpointId: "assistant-local", runtimeIdentity: { kind: "local", pid: -1, startTime: "bad" } },
  }, { kind: "restart", endpointId: "assistant-local" }), false);
});

test("a proven no-dispatch create recovery terminalizes without an endpoint lease", async () => {
  const store = new OperationStore(createTestDatabase());
  const operation = store.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call", kind: "create_session",
    args: { nickname: "worker", endpoint: "devbox", project_dir: "/project" },
  });
  store.markDispatched(operation.id);
  store.checkpoint(operation.id, { endpoint: "devbox", mappingId: "mapping", dispatchStarted: false });
  const recovered = store.listRecoverable()[0]!;
  const target = recoverableOperationTarget(recovered, { defaultProjectEndpointId: "local", session: () => undefined });
  let endpointCalls = 0;

  await runOperationRecoveryTarget(target, {
    withReadyWorkLease: async () => { endpointCalls += 1; throw new Error("endpoint must not be touched"); },
  } as never, async () => {
    store.failAndUnbind(operation.id, { message: "worker dispatch was never started" });
  });

  assert.equal(endpointCalls, 0);
  assert.equal(store.get(operation.id)?.state, "failed");
});

// The tool exists to break a wedge, so it must not be able to create one. Classifying it
// ready_endpoint would have: an unresolved ready_endpoint row is "earlier" for
// settleEarlierEndpointOperations, and subsumedByLifecycle refuses to supersede a non-lifecycle
// kind, so one failed recovery would block every later restart and disconnect on that endpoint.
test("an unresolved recover_endpoint does not fence a later endpoint restart", () => {
  const store = new OperationStore(createTestDatabase());
  store.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/recover", attachmentIds: [] });
  const recovery = store.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "recover",
    kind: "recover_endpoint", args: { endpoint: "devbox" },
  });
  store.markDispatched(recovery.id);
  store.fail(recovery.id, { message: "endpoint recovery failed" }, true);
  assert.equal(store.listRecoverable().some(({ id }) => id === recovery.id), true,
    "the failed recovery is genuinely unresolved, so the fencing question is real");

  const restart = store.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "restart",
    kind: "restart_endpoint", args: { endpoint: "devbox" },
  });
  assert.equal(hasEarlierEndpointOperation(store.listRecoverable(), restart.sequence, "devbox", {
    defaultProjectEndpointId: "local", session: () => undefined,
  }), false, "a stuck recovery must not block the restart that could still repair the endpoint");
});

// The give-up for a wedged endpoint-lifecycle row was unreachable: the streak was cleared at the
// TOP of every pass, so the increment always computed 1 and the budget of 5 could never be spent
// -- in any process, of any lifetime. A disconnect_endpoint row for one endpoint sat uncertain
// for 97 hours because of it, fencing that endpoint the whole time. Progress is the row leaving
// the recoverable set; a pass that returns without settling it is not progress.
test("an unsettled row keeps its failure streak, a settled one drops it", () => {
  assert.equal(operationUnsettled("uncertain"), true, "still recoverable, so the streak must survive");
  assert.equal(operationUnsettled("dispatched"), true);
  assert.equal(operationUnsettled("failed"), false, "terminal, so the streak is spent and cleared");
  assert.equal(operationUnsettled("succeeded"), false);
  assert.equal(operationUnsettled(undefined), false, "a row that vanished is not still pending");

  // These are exactly the states listRecoverable selects, so the streak and the pass's own
  // return can never disagree about what "still pending" means.
  for (const state of ["dispatched", "uncertain"]) {
    assert.equal(operationUnsettled(state), true, `${state} is recoverable`);
  }
});

// The budget only means anything if repeated failures accumulate ACROSS bot restarts. The row
// that sat uncertain for 97 hours outlived several processes, so a counter held in a Map could
// never have retired it however the passes were counted -- the process that reached 5 would have
// had to stay up for five consecutive failing passes. This drives the store production
// increments, not a re-implementation of the arithmetic: a simulated counter passed happily while
// the production one was still reset every pass, which is how the original defect kept a test.
test("a lifecycle failure streak accumulates in the ledger and survives a restart", () => {
  const db = createTestDatabase();
  const store = new OperationStore(db);
  store.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/restart", attachmentIds: [] });
  const operation = store.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call", kind: "restart_endpoint",
    args: { endpoint: "devbox" },
  });
  store.markDispatched(operation.id);

  // Four failing passes, and the bot restarts between every one of them.
  // The streak begins on the FIRST failed attempt and is stamped once. The row's own `created_at`
  // cannot serve: it is when the operation was created, so a row that outlived a restart is
  // already past any age budget and the budget would collapse back to counting passes -- which is
  // exactly the class of row a durable count exists for.
  const firstAttemptAt = Date.now() - 60 * 60 * 1000;
  const first = store.recordRecoveryAttempt(operation.id, firstAttemptAt);
  assert.deepEqual(first, { failures: 1, startedAt: firstAttemptAt });

  const attempts = [2, 3, 4].map(() => new OperationStore(db).recordRecoveryAttempt(operation.id, Date.now()));
  assert.deepEqual(attempts.map((value) => value.failures), [2, 3, 4],
    "each failing pass adds to a count no restart resets");
  assert.deepEqual(new Set(attempts.map((value) => value.startedAt)), new Set([firstAttemptAt]),
    "and none of them moves the start of the streak forward");
  assert.equal(lifecycleRecoveryExhausted({
    policy: "endpoint_lifecycle", state: "uncertain", failures: 4, elapsedMs: 60 * 60 * 1000,
  }), false, "and the budget is not spent early");

  const fifth = new OperationStore(db).recordRecoveryAttempt(operation.id);
  assert.equal(lifecycleRecoveryExhausted({
    policy: "endpoint_lifecycle", state: "uncertain", failures: fifth.failures,
    elapsedMs: Date.now() - fifth.startedAt,
  }), true, "the give-up fires, which it could not while the streak lived in a per-process Map");

  // A settled row starts over: an endpoint that recovers must not carry old failures into its
  // next lifecycle action and give up on the first one. The clock restarts with the count, or a
  // row that failed an hour ago and recovered would be retired on its next first failure.
  store.clearRecoveryAttempts(operation.id);
  const restarted = store.recordRecoveryAttempt(operation.id);
  assert.equal(restarted.failures, 1, "the count was cleared, not merely ignored");
  assert.ok(restarted.startedAt > firstAttemptAt, "and so was the streak's start");

  // A different row does not inherit another's streak.
  const other = store.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call-2", kind: "restart_endpoint",
    args: { endpoint: "other" },
  });
  assert.equal(store.recordRecoveryAttempt(other.id).failures, 1);
});

// The half of the defect that a counter alone does not fix: the give-up used to be reached only
// from the catch, so a pass that returned WITHOUT throwing and WITHOUT settling was scored as
// progress. That is the shape of the row that actually wedged -- the guard paths return, they do
// not throw -- so the endpoint stayed fenced no matter how long it was left. This drives the
// verdict production runs, with a real ledger, and asserts the row is genuinely out of the
// recoverable set at the end rather than merely marked.
test("a silent pass that settles nothing is a failed attempt, and the budget retires the row", () => {
  const db = createTestDatabase();
  const operations = new OperationStore(db);
  operations.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/disconnect", attachmentIds: [] });
  const record = operations.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call", kind: "disconnect_endpoint",
    args: { endpoint: "polyphe" },
  });
  operations.markDispatched(record.id);
  operations.fail(record.id, { message: "endpoint unreachable" }, true);
  assert.equal(operations.get(record.id)?.state, "uncertain", "the wedged row starts where the real one sat");

  const operation = { id: record.id, kind: "disconnect_endpoint" };
  const target = { policy: "endpoint_lifecycle", endpointId: "polyphe" } as const;
  // Nothing throws here: this is the guard-return path, scored once per pass at the end.
  const verdicts = [1, 2, 3, 4].map(() => settleRecoveryPassVerdict({ operations, operation, target, minElapsedMs: 0 }));
  assert.deepEqual(verdicts, [true, true, true, true], "an unsettled row keeps the pass coming back");
  assert.equal(operations.get(record.id)?.state, "uncertain", "and is not retired before the budget is spent");

  // A row created moments ago is waited out however many passes it has burnt: the count on its
  // own would retire it about fifteen seconds in, which is less than a host reboot.
  assert.equal(settleRecoveryPassVerdict({ operations, operation, target }), true,
    "a young row keeps its fence even with the count spent");
  assert.equal(operations.get(record.id)?.state, "uncertain");

  assert.equal(settleRecoveryPassVerdict({ operations, operation, target, minElapsedMs: 0 }), false,
    "once it has been failing long enough, the spent budget retires it");
  assert.equal(operations.get(record.id)?.state, "failed", "the row is terminal, with a recorded verdict");
  assert.match(String((operations.get(record.id)?.error as any)?.message), /outcome is unknown/u);
  assert.equal(operations.listRecoverable().some((row) => row.id === record.id), false,
    "and is out of the recoverable set, so it fences no later lifecycle action");
});

// The give-up is for endpoint-lifecycle rows only. Nothing else fences an endpoint, and failing a
// send or a note on a schedule would discard work that a later pass could still settle.
test("only an endpoint-lifecycle row is ever retired by the budget", () => {
  const db = createTestDatabase();
  const operations = new OperationStore(db);
  operations.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/send", attachmentIds: [] });
  const record = operations.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session",
    args: { nickname: "worker" },
  });
  operations.markDispatched(record.id);
  operations.fail(record.id, { message: "endpoint unreachable" }, true);

  const operation = { id: record.id, kind: "send_to_session" };
  const target = { policy: "ready_endpoint", endpointId: "devbox" } as const;
  for (let pass = 0; pass < 12; pass += 1) {
    assert.equal(settleRecoveryPassVerdict({ operations, operation, target, minElapsedMs: 0 }), true, `pass ${pass}`);
  }
  assert.equal(operations.get(record.id)?.state, "uncertain", "a non-lifecycle row is never given up on");
  // And nothing is written for it. The count is read only for endpoint-lifecycle rows, so
  // counting every unsettled row of every kind bought nothing and cost one durable UPDATE per row
  // per pass on a ledger that lives on NFS.
  // The next increment returning 1 is the proof: had the twelve passes each written, it would be
  // 13. `get` does not project the column, so reading it back through the record would assert
  // nothing at all.
  assert.equal(operations.recordRecoveryAttempt(record.id).failures, 1,
    "the ledger is not written for a count nothing reads");
});

// A row that settles by any route must drop its count, or an endpoint that failed four times and
// then recovered would give up on the first failure of its next lifecycle action.
test("settling clears the count the next streak starts from", () => {
  const db = createTestDatabase();
  const operations = new OperationStore(db);
  operations.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/restart", attachmentIds: [] });
  const record = operations.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call", kind: "restart_endpoint",
    args: { endpoint: "polyphe" },
  });
  operations.markDispatched(record.id);
  operations.fail(record.id, { message: "unreachable" }, true);

  const operation = { id: record.id, kind: "restart_endpoint" };
  const target = { policy: "endpoint_lifecycle", endpointId: "polyphe" } as const;
  for (let pass = 0; pass < 4; pass += 1) settleRecoveryPassVerdict({ operations, operation, target });

  operations.succeed(record.id, { ok: true });
  assert.equal(settleRecoveryPassVerdict({ operations, operation, target }), false, "a settled row is done");
  assert.equal(operations.recordRecoveryAttempt(record.id).failures, 1, "and its next streak starts from zero");
});

test("adoption recovery resolves the checkpointed registry identity before endpoint access", async () => {
  const args = { nickname: "worker", endpoint: "devbox", thread_id: "thread" };
  const recover = async (sessions: Record<string, any>) => {
    const store = new OperationStore(createTestDatabase());
    store.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/adopt", attachmentIds: [] });
    const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "adopt_session", args });
    store.markDispatched(operation.id);
    store.checkpoint(operation.id, { endpoint: "devbox", threadId: "thread", mappingId: "mapping-old" });
    store.bindDirective("ctx", "adopt", args, operation.id);
    store.fail(operation.id, { message: "SSH process failed" }, true);
    const recovered = store.listRecoverable()[0]!;
    const target = recoverableOperationTarget(recovered, { defaultProjectEndpointId: "local", session: () => undefined });
    let endpointCalls = 0;
    const terminal = await reconcileRecoveredAdoptionFromRegistry(recovered, sessions, {
      succeed: (receipt) => store.succeed(operation.id, receipt),
      fail: (error) => store.failAndUnbindWithReconciliation(operation.id, error),
    });
    if (!terminal) {
      await runOperationRecoveryTarget(target, {
        withReadyWorkLease: async () => { endpointCalls += 1; throw new Error("endpoint unavailable"); },
      } as never, async () => undefined).catch(() => undefined);
    }
    return { store, operation, endpointCalls };
  };

  const absent = await recover({});
  assert.equal(absent.endpointCalls, 0);
  assert.equal(absent.store.get(absent.operation.id)?.state, "failed");
  assert.deepEqual(absent.store.get(absent.operation.id)?.error, {
    dispatch: { message: "SSH process failed" },
    reconciliation: { message: "checkpointed adoption mapping is no longer registered" },
  });
  assert.equal(absent.store.replayDirective("ctx", "adopt", args), undefined);
  const restart = absent.store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "restart", kind: "restart_endpoint", args: { endpoint: "devbox" } });
  assert.equal(hasEarlierEndpointOperation(absent.store.listRecoverable(), restart.sequence, "devbox", {
    defaultProjectEndpointId: "local", session: () => undefined,
  }), false, "terminal adoption no longer fences endpoint restart");

  const renamed = await recover({ renamed: {
    endpoint: "devbox", thread_id: "thread", project_dir: "/project", mapping_id: "mapping-old", lifecycle_state: "managed",
  } });
  assert.equal(renamed.endpointCalls, 0);
  assert.equal(renamed.store.get(renamed.operation.id)?.state, "succeeded");
  assert.deepEqual(renamed.store.get(renamed.operation.id)?.receipt, { nickname: "worker", mapping_id: "mapping-old" });

  const reused = await recover({ worker: {
    endpoint: "devbox", thread_id: "other-thread", project_dir: "/other", mapping_id: "mapping-new", lifecycle_state: "managed",
  } });
  assert.equal(reused.endpointCalls, 0);
  assert.equal(reused.store.get(reused.operation.id)?.state, "failed", "nickname reuse is not mistaken for the old mapping");
});

test("idle send recovery preserves its raw dispatch error when history proves no turn", () => {
  const store = new OperationStore(createTestDatabase());
  store.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "source", rawText: "/pass private", attachmentIds: [] });
  const args = { nickname: "worker", content: "private", attachment_ids: [], mode: "start" };
  const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session", args });
  store.markDispatched(operation.id);
  store.bindDirective("ctx", "pass", args, operation.id);
  store.fail(operation.id, { message: "raw turn/start timeout" }, true);
  let released = 0;

  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, {
    thread: { status: { type: "idle" }, turns: [], historyWindow: { exhausted: true } },
  }, () => { released += 1; }), true);

  assert.equal(released, 1);
  assert.equal(store.get(operation.id)?.state, "failed");
  assert.deepEqual(store.get(operation.id)?.error, {
    dispatch: { message: "raw turn/start timeout" },
    reconciliation: { message: "thread history proves the requested start did not create a turn" },
  });
  assert.equal(store.replayDirective("ctx", "pass", args), undefined);
});

test("send recovery does not terminalize history containing its correlated turn", () => {
  const store = new OperationStore(createTestDatabase());
  const args = { nickname: "worker", content: "private", attachment_ids: [], mode: "start" };
  const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session", args });
  store.markDispatched(operation.id);
  store.fail(operation.id, { message: "raw turn/start timeout" }, true);
  let released = 0;

  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, {
    thread: {
      status: { type: "idle" },
      historyWindow: { exhausted: false },
      turns: [{ itemsView: "summary", items: [{ type: "userMessage", clientId: "ctx:call" }] }],
    },
  }, () => { released += 1; }), false);

  assert.equal(released, 0);
  assert.equal(store.get(operation.id)?.state, "uncertain");
  assert.deepEqual(store.get(operation.id)?.error, { message: "raw turn/start timeout" });
});

test("bounded start recovery proves absence from a nonempty baseline suffix and accepts legacy summaries", () => {
  const turns = [
    { id: "old", itemsView: "notLoaded" as const, items: [] },
    { id: "candidate", itemsView: "summary" as const, items: [{ type: "userMessage", clientId: "someone-else" }] },
  ];
  assert.deepEqual(recoveryTurnSuffix(turns, "old").map((turn) => turn.id), ["candidate"]);
  assert.throws(() => recoveryTurnSuffix(turns, "missing"), (error: unknown) => (
    error instanceof AppError && error.code === "OPERATION_UNCERTAIN"
  ));

  const store = new OperationStore(createTestDatabase());
  const args = { nickname: "worker", content: "message", attachment_ids: [], mode: "start" };
  const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session", args });
  store.markDispatched(operation.id);
  store.fail(operation.id, { message: "timeout" }, true);
  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, {
    thread: { status: { type: "idle" }, turns: recoveryTurnSuffix(turns, "old"), historyWindow: { exhausted: true } },
  }, () => undefined), true);
});

test("Claude send recovery correlates the native turn whose id is the send's client id", () => {
  // The reconstructed user item carries no clientId (only a legacy one-shot transcript
  // did), so the turn id is the only correlation — and it is exact.
  const native = { id: "ctx:call", status: "completed", items: [{ type: "userMessage", clientId: null }] };
  const other = { id: "other", status: "completed", items: [{ type: "userMessage", clientId: null }] };
  // Neighbouring turns no longer defeat recovery the way the old cardinality rule did.
  assert.equal(selectRecoveredSendTurn([other, native], "ctx:call", { turnIdIsClientMessageId: true }), native);
  assert.equal(selectRecoveredSendTurn([other], "ctx:call", { turnIdIsClientMessageId: true }), undefined);
  assert.equal(selectRecoveredSendTurn([native], "ctx:call", { turnIdIsClientMessageId: false }), undefined);
});

test("start recovery never proves absence from a non-exhausted bounded window", () => {
  const store = new OperationStore(createTestDatabase());
  const args = { nickname: "worker", content: "message", attachment_ids: [], mode: "start" };
  const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session", args });
  store.markDispatched(operation.id);
  store.fail(operation.id, { message: "timeout" }, true);

  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, {
    thread: {
      status: { type: "idle" },
      turns: [{ itemsView: "summary", items: [{ type: "userMessage", clientId: "someone-else" }] }],
      historyWindow: { exhausted: false },
    },
  }, () => assert.fail("partial history cannot prove absence")), false);
  assert.equal(store.get(operation.id)?.state, "uncertain");
});

test("start recovery proves absence beside background work that cannot hold a start", () => {
  const store = new OperationStore(createTestDatabase());
  const args = { nickname: "worker", content: "message", attachment_ids: [], mode: "start" };
  const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session", args });
  store.markDispatched(operation.id);
  store.fail(operation.id, { message: "timeout" }, true);
  const history = { thread: { status: { type: "active" }, turns: [], historyWindow: { exhausted: true } } };
  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, history, () => assert.fail("an active turn may be the start")), false);
  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, history, () => undefined, { noTurnPending: true }), true);
  assert.equal(store.get(operation.id)?.state, "failed");
});

test("start recovery never proves absence from an unhydrated suffix", () => {
  const store = new OperationStore(createTestDatabase());
  const args = { nickname: "worker", content: "message", attachment_ids: [], mode: "start" };
  const operation = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "call", kind: "send_to_session", args });
  store.markDispatched(operation.id);
  store.fail(operation.id, { message: "timeout" }, true);
  assert.equal(reconcileAbsentRecoveredSendStart(store, store.listRecoverable()[0]!, {
    thread: { status: { type: "idle" }, turns: [{ itemsView: "notLoaded", items: [] }], historyWindow: { exhausted: true } },
  }, () => assert.fail("unhydrated history is not proof")), false);
});

test("durable operation endpoints survive restart as startup identity references", async () => {
  const db = createTestDatabase();
  const beforeRestart = new OperationStore(db);
  const operation = beforeRestart.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "call", kind: "create_session",
    args: { nickname: "worker", endpoint: "devbox", project_dir: "/project" },
  });
  beforeRestart.markDispatched(operation.id);
  beforeRestart.checkpoint(operation.id, { endpoint: "devbox", dispatchStarted: true, projectDir: "/project" });

  const afterRestart = new OperationStore(db);
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const references = recoverableOperationEndpointReferences(afterRestart.listRecoverable(), resolver);
  const activationReferences = recoverableOperationActivationReferences(afterRestart.listRecoverable(), resolver);
  assert.deepEqual(references, ["devbox"]);
  assert.deepEqual(activationReferences, ["devbox"]);

  const listeners = () => () => undefined;
  const local = {
    id: "local", state: "stopped" as const, start: async () => undefined, closeConnection: async () => undefined,
    shutdownRuntime: async () => undefined, runtimeIdentity: async () => ({ kind: "local" as const, pid: 1, startTime: "1" }),
    request: async () => ({}), onNotification: listeners, onReady: listeners, onUnavailable: listeners, onPermissionBlocked: listeners,
  };
  let remoteState: "stopped" | "ready" = "stopped";
  let remoteStarts = 0;
  const remote = {
    id: "devbox", get state() { return remoteState; },
    start: async () => { remoteStarts += 1; remoteState = "ready"; }, closeConnection: async () => undefined,
    shutdownRuntime: async () => undefined,
    runtimeIdentity: async () => ({ kind: "ssh" as const, token: "a".repeat(32), pid: 1, linuxStartTime: "1", processGroupId: 1 }),
    request: async () => ({}), onNotification: listeners, onReady: listeners, onUnavailable: listeners, onPermissionBlocked: listeners,
  };
  const identityReferenceChecks: boolean[] = [];
  const manager = new EndpointManager({
    localEndpoint: local as never,
    catalog: { reload: async () => undefined, require: (id: string) => ({ id, provider: "codex" as const, transport: "ssh" as const, host: id, projectsRoot: "~/projects" }) },
    createRemote: async (_definition, hasReferences) => { identityReferenceChecks.push(hasReferences); return { endpoint: remote as never }; },
    hasIdentityReferences: (endpointId) => references.includes(endpointId),
    managedThreadIds: () => [],
  });
  assert.deepEqual(await manager.activateReferenced(activationReferences), { unavailable: [] });
  assert.equal(remoteStarts, 1);
  assert.deepEqual(identityReferenceChecks, [true]);

  const target = recoverableOperationTarget(afterRestart.listRecoverable()[0]!, resolver);
  let recovered = false;
  await runOperationRecoveryTarget(target, manager, async (lease) => {
    assert.equal(lease?.endpointId, "devbox");
    recovered = true;
  });
  assert.equal(recovered, true);
});

test("startup requires only durably referenced project endpoints", () => {
  const db = createTestDatabase();
  const operations = new OperationStore(db);
  const localCreate = operations.prepare({
    contextId: "ctx", attemptId: "attempt", callId: "local-create", kind: "create_session",
    args: { nickname: "local-worker", project_dir: "/project" },
  });
  operations.markDispatched(localCreate.id);
  operations.checkpoint(localCreate.id, {
    endpoint: "local", dispatchStarted: true, projectDir: "/project",
  });
  const operationEndpointIds = recoverableOperationActivationReferences(operations.listRecoverable(), {
    defaultProjectEndpointId: "local",
    session: () => undefined,
  });

  assert.deepEqual(startupProjectEndpointReferences({
    sessionEndpoints: [],
    recoveredEndpointIds: [],
    operationEndpointIds,
    lifecycleOwnedEndpointIds: new Set(),
    assistantEndpointId: "assistant-local",
  }), ["local"], "an uncertain local creation is a durable startup reference");

  assert.deepEqual(startupProjectEndpointReferences({
    sessionEndpoints: ["local", "devbox", "devbox"],
    recoveredEndpointIds: ["recovery-box"],
    operationEndpointIds: ["operation-box", "assistant-local", ...operationEndpointIds],
    lifecycleOwnedEndpointIds: new Set(["recovery-box"]),
    assistantEndpointId: "assistant-local",
  }), ["local", "devbox", "operation-box"], "durable references activate once unless lifecycle recovery owns them");

  db.close();
});

test("a ready event deferred during startup drains the complete endpoint pipeline once", async () => {
  const owners: string[] = [];
  const readyBuffer = createEndpointReadyBuffer({
    recover: async (endpointId) => {
      owners.push(`lifecycle:${endpointId}`, `managed:${endpointId}`, `claims:${endpointId}`, `relay:${endpointId}`, `observations:${endpointId}`, `operations:${endpointId}`);
    },
  });
  let retry!: () => void;
  const fakeTimer = { set: (callback: () => void) => { retry = callback; } };
  fakeTimer.set(() => {
    assert.equal(readyBuffer.ready("devbox"), undefined);
    assert.equal(readyBuffer.ready("devbox"), undefined);
  });

  retry();
  assert.deepEqual(owners, []);
  await readyBuffer.acceptAndDrain();
  assert.deepEqual(owners, [
    "lifecycle:devbox", "managed:devbox", "claims:devbox", "relay:devbox", "observations:devbox", "operations:devbox",
  ]);
  await readyBuffer.ready("devbox");
  assert.equal(owners.filter((item) => item === "operations:devbox").length, 2, "accepted ready events remain live after startup");

  let fail = true;
  let attempts = 0;
  const retrying = createEndpointReadyBuffer({
    maxPendingEndpoints: 1,
    recover: async () => {
      attempts += 1;
      if (fail) throw new Error("retry ready recovery");
    },
  });
  retrying.ready("devbox");
  const overflow = retrying.ready("other");
  assert.ok(overflow);
  await assert.rejects(overflow, (error: unknown) => error instanceof AppError && error.code === "CAPACITY_EXCEEDED");
  await assert.rejects(retrying.acceptAndDrain(), /retry ready recovery/u);
  fail = false;
  await retrying.acceptAndDrain();
  assert.equal(attempts, 2, "a failed drain remains pending for the next recovery boundary");
});

test("ready recovery is single-flight per endpoint and coalesces one dirty follow-up", async () => {
  let signalStarted!: () => void;
  let releaseFirst!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let attempts = 0;
  let active = 0;
  let maxActive = 0;
  const readyBuffer = createEndpointReadyBuffer({
    recover: async () => {
      attempts += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (attempts === 1) {
        signalStarted();
        await blocked;
      }
      active -= 1;
    },
  });
  await readyBuffer.acceptAndDrain();
  const first = readyBuffer.ready("devbox");
  assert.ok(first);
  await started;
  const second = readyBuffer.ready("devbox");
  const third = readyBuffer.ready("devbox");
  assert.equal(second, first);
  assert.equal(third, first);
  releaseFirst();
  await first;
  assert.deepEqual({ attempts, maxActive }, { attempts: 2, maxActive: 1 });

  let signalPausedStarted!: () => void;
  let releasePaused!: () => void;
  const pausedStarted = new Promise<void>((resolve) => { signalPausedStarted = resolve; });
  const pausedBlock = new Promise<void>((resolve) => { releasePaused = resolve; });
  let pausedAttempts = 0;
  const pausedBuffer = createEndpointReadyBuffer({
    recover: async () => {
      pausedAttempts += 1;
      if (pausedAttempts === 1) {
        signalPausedStarted();
        await pausedBlock;
      }
    },
  });
  await pausedBuffer.acceptAndDrain();
  const pausedFirst = pausedBuffer.ready("devbox");
  assert.ok(pausedFirst);
  await pausedStarted;
  pausedBuffer.ready("devbox");
  pausedBuffer.pause();
  releasePaused();
  await pausedFirst;
  assert.equal(pausedAttempts, 1, "pause defers a dirty follow-up");
  await pausedBuffer.acceptAndDrain();
  assert.equal(pausedAttempts, 2);
});

test("ready recovery reports only the latest dirty pass and retains a latest failure", async () => {
  let signalStaleStarted!: () => void;
  let releaseStale!: () => void;
  const staleStarted = new Promise<void>((resolve) => { signalStaleStarted = resolve; });
  const staleBlock = new Promise<void>((resolve) => { releaseStale = resolve; });
  let staleAttempts = 0;
  const staleFailure = createEndpointReadyBuffer({
    recover: async () => {
      staleAttempts += 1;
      if (staleAttempts === 1) {
        signalStaleStarted();
        await staleBlock;
        throw new Error("obsolete recovery failure");
      }
    },
  });
  await staleFailure.acceptAndDrain();
  const superseded = staleFailure.ready("devbox");
  assert.ok(superseded);
  await staleStarted;
  staleFailure.ready("devbox");
  releaseStale();
  await superseded;
  staleFailure.pause();
  await staleFailure.acceptAndDrain();
  assert.equal(staleAttempts, 2, "a successful latest pass does not remain pending");

  let signalLatestStarted!: () => void;
  let releaseLatest!: () => void;
  const latestStarted = new Promise<void>((resolve) => { signalLatestStarted = resolve; });
  const latestBlock = new Promise<void>((resolve) => { releaseLatest = resolve; });
  let latestAttempts = 0;
  let failLatest = true;
  const latestFailure = createEndpointReadyBuffer({
    recover: async () => {
      latestAttempts += 1;
      if (latestAttempts === 1) {
        signalLatestStarted();
        await latestBlock;
      } else if (failLatest) {
        throw new Error("latest recovery failure");
      }
    },
  });
  await latestFailure.acceptAndDrain();
  const terminal = latestFailure.ready("devbox");
  assert.ok(terminal);
  await latestStarted;
  latestFailure.ready("devbox");
  releaseLatest();
  await assert.rejects(terminal, /latest recovery failure/u);
  failLatest = false;
  await latestFailure.acceptAndDrain();
  assert.equal(latestAttempts, 3, "a failed latest pass remains pending for the next drain");

  let retainedAttempts = 0;
  let failRetained = true;
  const retainedFailure = createEndpointReadyBuffer({
    recover: async () => {
      retainedAttempts += 1;
      if (failRetained) throw new Error("retained recovery failure");
      if (retainedAttempts > 2) throw new Error("stale pending recovery reactivated the endpoint");
    },
  });
  await retainedFailure.acceptAndDrain();
  const failedLive = retainedFailure.ready("devbox");
  assert.ok(failedLive);
  await assert.rejects(failedLive, /retained recovery failure/u);
  failRetained = false;
  const recoveredLive = retainedFailure.ready("devbox");
  assert.ok(recoveredLive);
  await recoveredLive;
  retainedFailure.pause();
  await retainedFailure.acceptAndDrain();
  assert.equal(retainedAttempts, 2, "a later live success claims the retained pending recovery");
});

test("production-style endpoint recovery starts a dirty pass after the current generation is removed", async () => {
  const owners = ["lifecycle", "managed", "claims", "relay", "observations", "operations"] as const;
  const seen: string[] = [];
  const active = new Map<string, Promise<void>>();
  let generation = 0;
  let readyBuffer!: ReturnType<typeof createEndpointReadyBuffer>;
  const recoverProjectEndpoint = (endpointId: string): Promise<void> => {
    const existing = active.get(endpointId);
    if (existing) return existing;
    const currentGeneration = ++generation;
    let recovery!: Promise<void>;
    recovery = (async () => {
      await Promise.resolve();
      for (const owner of owners) {
        seen.push(`${owner}:${currentGeneration}`);
        if (currentGeneration === 1 && owner === "managed") {
          readyBuffer.ready(endpointId);
          readyBuffer.ready(endpointId);
        }
      }
    })().finally(() => {
      if (active.get(endpointId) === recovery) active.delete(endpointId);
    });
    active.set(endpointId, recovery);
    return recovery;
  };
  readyBuffer = createEndpointReadyBuffer({ recover: recoverProjectEndpoint });
  readyBuffer.ready("devbox");
  await readyBuffer.acceptAndDrain();

  assert.equal(generation, 2);
  assert.deepEqual(seen, [...owners.map((owner) => `${owner}:1`), ...owners.map((owner) => `${owner}:2`)]);
  assert.equal(active.size, 0);
});

test("per-endpoint recovery chains preserve durable lifecycle order and unrelated progress", async () => {
  const entry = (id: string, sequence: number, policy: "endpoint_lifecycle" | "ready_endpoint" | "local", endpointId?: string) => ({
    operation: { id, sequence, createdAt: 1_000 },
    target: policy === "local" ? { policy } as const : { policy, endpointId: endpointId! } as const,
  });
  const tied = [
    entry("disconnect-a", 2, "endpoint_lifecycle", "a"),
    entry("restart-a", 1, "endpoint_lifecycle", "a"),
    entry("ordinary-a", 3, "ready_endpoint", "a"),
    entry("ordinary-b", 4, "ready_endpoint", "b"),
    entry("local", 5, "local"),
  ];
  const first: string[] = [];
  await runOperationRecoveryChains(tied, (item) => item.target, async ({ operation }) => {
    first.push(operation.id);
    return operation.id === "restart-a";
  });
  assert.deepEqual(first, ["restart-a", "ordinary-b", "local"]);

  const second: string[] = [];
  await runOperationRecoveryChains(tied, (item) => item.target, async ({ operation }) => {
    second.push(operation.id);
    return false;
  });
  assert.deepEqual(second, ["restart-a", "disconnect-a", "ordinary-a", "ordinary-b", "local"]);

  const reverse = [
    entry("restart-a", 2, "endpoint_lifecycle", "a"),
    entry("disconnect-a", 1, "endpoint_lifecycle", "a"),
  ];
  const reverseSeen: string[] = [];
  await runOperationRecoveryChains(reverse, (item) => item.target, async ({ operation }) => { reverseSeen.push(operation.id); return false; });
  assert.deepEqual(reverseSeen, ["disconnect-a", "restart-a"]);

  const uncertainCreateBeforeRestart = [
    entry("create-a", 1, "ready_endpoint", "a"),
    entry("restart-a", 2, "endpoint_lifecycle", "a"),
    entry("ordinary-b", 3, "ready_endpoint", "b"),
  ];
  const fencedSeen: string[] = [];
  await runOperationRecoveryChains(uncertainCreateBeforeRestart, (item) => item.target, async ({ operation }) => {
    fencedSeen.push(operation.id);
    return operation.id === "create-a";
  });
  assert.deepEqual(fencedSeen, ["create-a", "ordinary-b"], "a later restart cannot overtake an earlier uncertain create");

  let ordinaryTarget: OperationRecoveryTarget = { policy: "unknown" };
  const dynamic = [
    entry("restart-a", 1, "endpoint_lifecycle", "a"),
    entry("rename", 2, "local"),
    entry("ordinary-after-rename", 3, "ready_endpoint", "placeholder"),
  ];
  const dynamicSeen: string[] = [];
  await runOperationRecoveryChains(dynamic, (item) => item.operation.id === "ordinary-after-rename" ? ordinaryTarget : item.target, async ({ operation }) => {
    dynamicSeen.push(operation.id);
    if (operation.id === "restart-a") return true;
    if (operation.id === "rename") ordinaryTarget = { policy: "ready_endpoint", endpointId: "a" };
    return false;
  });
  assert.deepEqual(dynamicSeen, ["restart-a", "rename"], "later targets are resolved after earlier durable mutations");
});

// The ptyche02 shape, and the reason the give-up could not fire even once it was reachable. An
// uncertain send on an unreachable endpoint parks at preflight, and a parked row used to hold the
// endpoint exactly as an unsettled one does -- so the uncertain restart QUEUED BEHIND IT was never
// attempted, never counted a failure, and could never reach the budget that would have released
// the fence. A restart does not need a ready endpoint; it is what makes one.
test("a row parked waiting for its endpoint does not hold back the lifecycle action that repairs it", async () => {
  const entries = [
    { operation: { id: "send", sequence: 1 }, target: { policy: "ready_endpoint", endpointId: "ptyche02" } },
    { operation: { id: "restart", sequence: 2 }, target: { policy: "endpoint_lifecycle", endpointId: "ptyche02" } },
    { operation: { id: "later-send", sequence: 3 }, target: { policy: "ready_endpoint", endpointId: "ptyche02" } },
  ] as const;
  const attempted: string[] = [];
  const blocked = await runOperationRecoveryChains(entries as never, (entry: any) => entry.target, async (entry: any) => {
    attempted.push(entry.operation.id);
    return entry.operation.id === "send" ? "waiting_for_endpoint" : true;
  });

  assert.deepEqual(attempted, ["send", "restart"],
    "the restart runs; another send behind the parked one still waits, because it needs the same endpoint ready");
  assert.deepEqual([...blocked], ["ptyche02"], "the endpoint still reports unfinished business either way");

  // Parked alone, with nothing unsettled behind it: the endpoint is still reported. The two
  // reasons differ in what they hold back, not in whether the endpoint has work outstanding.
  const parkedOnly = await runOperationRecoveryChains(
    [{ operation: { id: "send", sequence: 1 }, target: { policy: "ready_endpoint", endpointId: "ptyche02" } }] as never,
    (entry: any) => entry.target,
    async () => "waiting_for_endpoint",
  );
  assert.deepEqual([...parkedOnly], ["ptyche02"]);
});

// The other half: a row that is genuinely UNSETTLED still blocks everything behind it, lifecycle
// included. Later work must not overtake an operation whose outcome is still open.
test("an unsettled row still blocks the lifecycle action behind it", async () => {
  const entries = [
    { operation: { id: "send", sequence: 1 }, target: { policy: "ready_endpoint", endpointId: "devbox" } },
    { operation: { id: "restart", sequence: 2 }, target: { policy: "endpoint_lifecycle", endpointId: "devbox" } },
  ] as const;
  const attempted: string[] = [];
  await runOperationRecoveryChains(entries as never, (entry: any) => entry.target, async (entry: any) => {
    attempted.push(entry.operation.id);
    return true;
  });
  assert.deepEqual(attempted, ["send"], "an in-flight send is not overtaken by a restart of its endpoint");
});

test("terminalizing a proven no-effect operation lets the next same-endpoint recovery run", async () => {
  const store = new OperationStore(createTestDatabase());
  const first = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "first", kind: "create_session", args: {} });
  const second = store.prepare({ contextId: "ctx", attemptId: "attempt", callId: "second", kind: "create_session", args: {} });
  store.markDispatched(first.id);
  store.markDispatched(second.id);
  const seen: string[] = [];

  await runOperationRecoveryChains(
    store.listRecoverable().map((operation) => ({ operation })),
    () => ({ policy: "ready_endpoint", endpointId: "devbox" }),
    async ({ operation }) => {
      seen.push(operation.id);
      if (operation.id === first.id) store.failAndUnbind(operation.id, { message: "proven no effect" });
      return store.get(operation.id)?.state === "dispatched" || store.get(operation.id)?.state === "uncertain";
    },
  );

  assert.deepEqual(seen, [first.id, second.id]);
  assert.equal(store.get(first.id)?.state, "failed");
});

test("removal recovery concludes locally and leases only an actionable reconciliation", async () => {
  const saved = {
    endpoint: "devbox", thread_id: "thread", project_dir: "/project", mapping_id: "mapping",
    lifecycle_state: "archiving" as const, step: "transitioned",
  };
  const operation = { id: "op", kind: "archive_session", args: { nickname: "worker" }, receipt: saved } as const;
  let endpointCalls = 0;
  let succeeded = 0;
  let failed = 0;
  const unavailableEndpoints = {
    withReadyWorkLease: async () => { endpointCalls += 1; throw new Error("must not touch endpoint"); },
  };
  const localTarget = recoverableOperationTarget(operation as never, { defaultProjectEndpointId: "local", session: () => undefined });
  await runOperationRecoveryTarget(localTarget, unavailableEndpoints as never, (lease) => recoverRemovalOperation({
    operation: operation as never,
    registry: { get: () => undefined } as never,
    lifecycle: { reconcileRemoval: async () => { endpointCalls += 1; } } as never,
    ...(lease ? { lease } : {}),
    succeed: async () => { succeeded += 1; },
    failNoEffect: () => { failed += 1; },
  }));
  assert.deepEqual({ endpointCalls, succeeded, failed }, { endpointCalls: 0, succeeded: 1, failed: 0 });

  const prepared = { ...saved, lifecycle_state: "managed" as const, step: "prepared" };
  const preparedOperation = { ...operation, kind: "unadopt_session", receipt: prepared } as const;
  const preparedSession = { ...prepared, lifecycle_state: "managed" as const };
  const preparedTarget = recoverableOperationTarget(preparedOperation as never, {
    defaultProjectEndpointId: "local", session: () => preparedSession,
  });
  await runOperationRecoveryTarget(preparedTarget, unavailableEndpoints as never, (lease) => recoverRemovalOperation({
    operation: preparedOperation as never,
    registry: { get: () => preparedSession } as never,
    lifecycle: { reconcileRemoval: async () => { endpointCalls += 1; } } as never,
    ...(lease ? { lease } : {}),
    succeed: async () => { succeeded += 1; },
    failNoEffect: () => { failed += 1; },
  }));
  assert.deepEqual(preparedTarget, { policy: "local" });
  assert.deepEqual({ endpointCalls, succeeded, failed }, { endpointCalls: 0, succeeded: 1, failed: 1 });

  const transitioning = { ...saved, lifecycle_state: "archiving" as const };
  const reconcileOperation = { ...operation, receipt: transitioning };
  const reconcileTarget = recoverableOperationTarget(reconcileOperation as never, {
    defaultProjectEndpointId: "local",
    session: () => transitioning,
  });
  const lease = { endpointId: "devbox", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "removal" };
  await runOperationRecoveryTarget(reconcileTarget, {
    withReadyWorkLease: async (_endpointId: string | undefined, run: (lease: EndpointWorkLease) => Promise<unknown>) => { endpointCalls += 1; return run(lease); },
  } as never, (actual) => recoverRemovalOperation({
    operation: reconcileOperation as never,
    registry: { get: () => transitioning } as never,
    lifecycle: { reconcileRemoval: async (_nickname: string, _current: unknown, received: unknown) => {
      assert.equal(received, lease);
    } } as never,
    ...(actual ? { lease: actual } : {}),
    succeed: async () => undefined,
    failNoEffect: () => undefined,
  }));
  assert.equal(endpointCalls, 1);
});

test("ordinary operation recovery waits without endpoint activation while lifecycle work remains actionable", () => {
  let readinessChecks = 0;
  const ready = (endpointId: string) => { readinessChecks += 1; return endpointId === "endpoint-a"; };
  assert.equal(operationRecoveryPreflight({ policy: "ready_endpoint", endpointId: "endpoint-b" }, ready), "wait_for_endpoint");
  assert.equal(operationRecoveryPreflight({ policy: "ready_endpoint", endpointId: "endpoint-a" }, ready), "attempt");
  assert.equal(operationRecoveryPreflight({ policy: "endpoint_lifecycle", endpointId: "endpoint-b" }, ready), "attempt");
  assert.equal(operationRecoveryPreflight({ policy: "local" }, ready), "attempt");
  assert.equal(operationRecoveryPreflight({ policy: "unknown" }, ready), "sleep");
  assert.equal(readinessChecks, 2);
});

test("operation recovery retries only transport failures", () => {
  const lifecycleTarget = { policy: "endpoint_lifecycle", endpointId: "endpoint-a" } as const;
  const ordinaryTarget = { policy: "ready_endpoint", endpointId: "endpoint-a" } as const;
  assert.equal(operationRecoveryFailureDisposition(new RpcRequestTimeoutError("thread/read")), "retry");
  assert.equal(operationRecoveryFailureDisposition(new RpcRequestTimeoutError("thread/read"), ordinaryTarget, false), "wait_for_endpoint");
  assert.equal(operationRecoveryFailureDisposition(new RpcRequestTimeoutError("thread/read"), ordinaryTarget, true), "retry");
  assert.equal(operationRecoveryFailureDisposition(new AppError("OPERATION_UNCERTAIN", "temporary")), "sleep");
  assert.equal(operationRecoveryFailureDisposition(
    new AppError("OPERATION_UNCERTAIN", "temporary"), ordinaryTarget, false,
  ), "sleep");
  assert.equal(operationRecoveryFailureDisposition(new AppError("ENDPOINT_UNAVAILABLE", "offline"), lifecycleTarget), "retry");
  assert.equal(operationRecoveryFailureDisposition(
    new AppError("ENDPOINT_UNAVAILABLE", "fresh channel blocked", {
      recovery: "ssh_fresh_channel_unavailable", sshHost: "prenyx",
    }),
    lifecycleTarget,
  ), "wait_for_endpoint");
  // A master only the user can re-establish is no more retryable than a stale one.
  assert.equal(operationRecoveryFailureDisposition(
    new AppError("ENDPOINT_UNAVAILABLE", "the SSH ControlMaster configured for this host is gone", {
      recovery: "ssh_control_master_unusable", sshHost: "prenyx",
    }),
    lifecycleTarget,
  ), "wait_for_endpoint");
  assert.equal(operationRecoveryFailureDisposition(new AppError("ENDPOINT_UNAVAILABLE", "offline"), ordinaryTarget), "wait_for_endpoint");
  assert.equal(operationRecoveryFailureDisposition(new AppError("ENDPOINT_UNAVAILABLE", "helper"), ordinaryTarget, true), "retry");
  assert.equal(operationRecoveryFailureDisposition(new AppError("OPERATION_UNCERTAIN", "permanent")), "sleep");
  assert.equal(operationRecoveryFailureDisposition(new OperationRecoveryPendingError("native completion is pending")), "retry");
  assert.equal(operationRecoveryFailureDisposition(new Error("unknown")), "sleep");
});

test("project ready failures retry only the exact still-current generation and never require process restart", () => {
  const endpointFailure = new AppError("ENDPOINT_UNAVAILABLE", "workspace helper failed");
  assert.equal(projectReadyRecoveryDisposition(endpointFailure, 4, {
    generation: 4, ready: true, automatic: true,
  }), "retry");
  assert.equal(projectReadyRecoveryDisposition(endpointFailure, 4, {
    generation: 5, ready: true, automatic: true,
  }), "publication");
  assert.equal(projectReadyRecoveryDisposition(endpointFailure, 4, {
    generation: 4, ready: true, automatic: false,
  }), "publication");
  assert.equal(projectReadyRecoveryDisposition(new Error("permanent project failure"), 4, {
    generation: 4, ready: true, automatic: true,
  }), "retain");
  assert.equal(projectReadyRecoveryDisposition(new RpcRequestTimeoutError("thread/read"), 4, {
    generation: 4, ready: true, automatic: true,
  }), "retry");
});

test("durable overlap fences are endpoint-sequenced and nickname/thread exact", () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const operations = [
    {
      sequence: 1, kind: "create_session", args: { nickname: "worker", endpoint: "endpoint-a" },
      receipt: { endpoint: "endpoint-a", threadId: "thread-a" },
    },
    {
      sequence: 2, kind: "adopt_session", args: { nickname: "other", endpoint: "endpoint-a", thread_id: "thread-b" },
      receipt: { endpoint: "endpoint-a", threadId: "thread-b" },
    },
  ];

  assert.equal(hasEarlierEndpointOperation(operations, 3, "endpoint-a", resolver), true);
  assert.equal(hasEarlierEndpointOperation(operations, 3, "endpoint-b", resolver), false);
  assert.equal(hasEarlierSessionCreation(operations, 3, {
    nickname: "worker", endpointId: "endpoint-b", threadId: "new-thread",
  }, resolver), true, "nickname identity is global across endpoints");
  assert.equal(hasEarlierSessionCreation(operations, 3, {
    nickname: "third", endpointId: "endpoint-a", threadId: "thread-b",
  }, resolver), true, "native endpoint/thread identity cannot be adopted twice");
  assert.equal(hasEarlierSessionCreation(operations, 3, {
    nickname: "third", endpointId: "endpoint-b", threadId: "thread-c",
  }, resolver), false);
});

test("an explicit restart joins an earlier uncertain restart after reconnect", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const earlier = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    receipt: { endpoint: "lyris", phase: "draining" },
    state: "uncertain" as const,
  };
  let recoverable = [earlier];
  let ready = false;
  let waitedFor: string | undefined;
  const states = new Map([[earlier.id, earlier.state as string]]);

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => recoverable as any,
      get: (id) => id === earlier.id ? { ...earlier, state: states.get(id) } as any : undefined,
      fail: () => {},
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver,
    reconcile: async () => { ready = true; },
    isEndpointReady: () => ready,
    isAwaitingAuthentication: () => false,
    waitForTerminal: async (id) => {
      waitedFor = id;
      states.set(id, "succeeded");
      recoverable = [];
    },
  });

  assert.equal(waitedFor, earlier.id);
  assert.equal(result, "satisfied");
});

// The ptyche02 wedge reached by a different row kind, and the last one with a user-visible
// symptom: an uncertain SEND on an unreachable endpoint refused every later restart. The branch
// itself concedes the fence buys nothing there -- an endpoint that does not answer has nothing
// left to report the send's outcome -- so the row was not being protected, only blocking the one
// action that could repair the endpoint.
//
// Released, NOT retired. Recovery never re-dispatches a send (it proves the turn from the native
// rollout), so the only way a delivered message is sent twice is an assistant reacting to a
// `failed` row, and failing one on a timeout invites exactly that. Left uncertain it loses
// nothing: the rollout outlives the runtime and the endpoint's return still settles it.
test("an unreachable endpoint's stuck send stops refusing the restart, and is not failed for it", async () => {
  const send = {
    id: "send-stuck", sequence: 1, kind: "send_to_session",
    args: { nickname: "w3a16-mmlu" }, state: "uncertain" as const,
  };
  let recoverable: Array<Record<string, unknown>> = [send];
  const failed: Array<{ id: string; uncertain: boolean }> = [];

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => recoverable as any,
      get: () => ({ ...send }) as any,
      fail: (id: string, _error: unknown, uncertain = false) => {
        failed.push({ id, uncertain });
        if (!uncertain) recoverable = recoverable.filter((operation) => operation.id !== id);
      },
    },
    currentSequence: 2, endpointId: "ptyche02", currentKind: "restart_endpoint",
    resolver: { defaultProjectEndpointId: "local", session: () => ({ endpoint: "ptyche02" }) },
    reconcile: async () => {}, isEndpointReady: () => false, isAwaitingAuthentication: () => false,
    waitForTerminal: async () => { throw new Error("must not wait on an endpoint that cannot answer"); },
  } as any);

  assert.equal(result, "proceed", "the restart is admitted rather than refused by a row it cannot settle");
  assert.deepEqual(failed, [], "and the send is not failed — a failed send invites a re-send of a delivered message");
  assert.deepEqual(recoverable.map((operation) => operation.id), ["send-stuck"],
    "it stays recoverable, so the endpoint's return still settles it");
});

// A `dispatched` row is genuinely in flight, whatever its kind, and a second lifecycle action
// would race it. Releasing the fence for non-lifecycle rows must not reach those.
//
// The uncertain row in front of it is what makes this test about the release path at all: with
// the dispatched send alone it is the OLDEST row and gets refused before the release is reached,
// so the test would pass while proving nothing about it.
test("a dispatched send still refuses the restart behind it", async () => {
  const rows = [
    { id: "send-stuck", sequence: 1, kind: "send_to_session", args: { nickname: "a" }, state: "uncertain" as const },
    { id: "send-live", sequence: 2, kind: "send_to_session", args: { nickname: "b" }, state: "dispatched" as const },
  ];
  await assert.rejects(settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => rows as any,
      get: (id: string) => rows.find((row) => row.id === id) as any,
      fail: () => { throw new Error("nothing may be retired while a dispatched row is in flight"); },
    },
    currentSequence: 3, endpointId: "ptyche02", currentKind: "restart_endpoint",
    resolver: { defaultProjectEndpointId: "local", session: () => ({ endpoint: "ptyche02" }) },
    reconcile: async () => {}, isEndpointReady: () => false, isAwaitingAuthentication: () => false,
    waitForTerminal: async () => {},
  } as any), /earlier unresolved operation/u);
});

// The endpoint most in need of a restart is the one that is down. Refusing because an
// earlier attempt is stuck `uncertain` deadlocked the only repair — the restart was denied
// for the very condition it exists to fix — so a restart now supersedes earlier lifecycle
// work it provably subsumes, and settles it so it stops fencing everything after.
// The stub MODELS the store rather than recording calls: it must reproduce that
// `fail(id, error, uncertain=true)` leaves the operation recoverable. Asserting only that
// fail() was called let a mutation to the uncertain form pass while reproducing the very
// wedge this fixes — the effect is "the operation stops fencing", not "a method ran".
function wedgeHarness(overrides: Record<string, unknown> = {}) {
  const earlier = {
    id: "restart-wedged", sequence: 1, kind: "restart_endpoint",
    args: { endpoint: "prenyx" }, state: "uncertain" as const,
  };
  let recoverable = [earlier];
  return {
    earlier,
    stillFencing: (): string[] => recoverable.map((operation) => operation.id),
    run: () => settleEarlierEndpointOperations({
      operations: {
        listRecoverable: () => recoverable as any,
        get: () => ({ ...earlier }) as any,
        fail: (id: string, _error: unknown, uncertain = false) => {
          // Exactly the store's rule: only a terminal failure leaves listRecoverable().
          if (!uncertain) recoverable = recoverable.filter((operation) => operation.id !== id);
        },
      },
      currentSequence: 2,
      endpointId: "prenyx",
      currentKind: "restart_endpoint",
      resolver: { defaultProjectEndpointId: "local", session: () => undefined },
      reconcile: async () => {},
      isEndpointReady: () => false,
      isAwaitingAuthentication: () => false,
      waitForTerminal: async () => assert.fail("an unreachable endpoint must never be waited on"),
      ...overrides,
    } as any),
  };
}

test("a restart supersedes an earlier uncertain restart on an unreachable endpoint", async () => {
  const harness = wedgeHarness();
  assert.deepEqual(harness.stillFencing(), ["restart-wedged"]);
  assert.equal(await harness.run(), "proceed");
  assert.deepEqual(harness.stillFencing(), [],
    "the wedged operation left the recoverable set, so it fences nothing after this");
});

// Preserved guarantee: retrying into an endpoint waiting on a human only manufactures more
// unresolved operations, so that case still refuses.
test("a restart still refuses while the endpoint awaits re-authentication", async () => {
  const harness = wedgeHarness({ isAwaitingAuthentication: () => true });
  await assert.rejects(harness.run(), (error: any) => error.code === "OPERATION_CONFLICT");
  assert.deepEqual(harness.stillFencing(), ["restart-wedged"],
    "nothing is retired while the operation may still be repairable");
});

// Preserved guarantee: a dispatched operation is genuinely running, so a second lifecycle
// action would race it — endpoint health is irrelevant.
test("a restart still refuses to race an earlier dispatched operation", async () => {
  const harness = wedgeHarness();
  (harness.earlier as { state: string }).state = "dispatched";
  await assert.rejects(harness.run(), (error: any) => error.code === "OPERATION_CONFLICT");
  assert.deepEqual(harness.stillFencing(), ["restart-wedged"], "an in-flight operation is never retired");
});

// The postcondition supersede only fires when a LATER lifecycle action subsumes the stuck one,
// and a disconnect after a restart deliberately does not subsume it. So an endpoint whose host
// stays down had nothing that could ever retire its uncertain restart: it fenced every later
// lifecycle action forever, including the disconnect that would have ended the situation. An
// operation the system cannot reconcile has to stop being an obstacle on its own.
test("an unreconcilable lifecycle operation is retired rather than fencing forever", async () => {
  const exhausted = (failures: number, state = "uncertain", elapsedMs = 60_000): boolean =>
    lifecycleRecoveryExhausted({
      policy: "endpoint_lifecycle", state, failures, elapsedMs, maxFailures: 3, minElapsedMs: 30_000,
    });

  assert.equal(exhausted(2), false, "while attempts are still being spent it stays recoverable");
  assert.equal(exhausted(3), true, "once they are exhausted it stops blocking later lifecycle actions");
  assert.equal(exhausted(3, "dispatched"), false, "a dispatched operation is never retired — it is genuinely running");
  assert.equal(lifecycleRecoveryExhausted({
    policy: "ready_endpoint", state: "uncertain", failures: 99, elapsedMs: 60_000, maxFailures: 3, minElapsedMs: 0,
  }), false, "only endpoint-lifecycle operations are retired this way — a send's effect is not superseded");

  // Attempts AND elapsed time, because attempts alone do not measure what they are standing in
  // for. Failing lifecycle recoveries retry on a 1s/2s/4s/8s backoff and unrelated events request
  // passes too, so five failures can complete about fifteen seconds after the first -- less than
  // an SSH host takes to reboot. Neither half is sufficient: a young row is not retired however
  // many passes it has burnt, and an old one is not retired until it has actually tried.
  assert.equal(exhausted(3, "uncertain", 29_999), false, "a row that has barely started is waited out, not given up on");
  assert.equal(exhausted(1, "uncertain", 24 * 60 * 60 * 1000), false, "and age alone retires nothing");
  // A caller that cannot say how long the row has been failing has not established the condition.
  assert.equal(lifecycleRecoveryExhausted({
    policy: "endpoint_lifecycle", state: "uncertain", failures: 99, maxFailures: 3,
  }), false, "an unknown elapsed time is not a licence to retire");
});

// The settle retires the WHOLE list, so checking only the oldest would retire a dispatched
// straggler behind it. Two bot instances share one ledger in the deployed setup, so a newer
// dispatched operation really can sit behind an older uncertain one.
test("a restart refuses when a dispatched operation sits behind an uncertain one", async () => {
  const wedged = {
    id: "restart-wedged", sequence: 1, kind: "restart_endpoint",
    args: { endpoint: "prenyx" }, state: "uncertain" as const,
  };
  const inflight = {
    id: "restart-inflight", sequence: 2, kind: "restart_endpoint",
    args: { endpoint: "prenyx" }, state: "dispatched" as const,
  };
  let recoverable: Array<typeof wedged | typeof inflight> = [wedged, inflight];

  await assert.rejects(settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => recoverable as any,
      get: (id: string) => recoverable.find((operation) => operation.id === id) as any,
      fail: (id: string, _error: unknown, uncertain = false) => {
        if (!uncertain) recoverable = recoverable.filter((operation) => operation.id !== id);
      },
    },
    currentSequence: 3,
    endpointId: "prenyx",
    currentKind: "restart_endpoint",
    resolver: { defaultProjectEndpointId: "local", session: () => undefined },
    reconcile: async () => {},
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => false,
    waitForTerminal: async () => assert.fail("an unreachable endpoint must never be waited on"),
  } as any), (error: any) => error.code === "OPERATION_CONFLICT");

  assert.deepEqual(recoverable.map((operation) => operation.id), ["restart-wedged", "restart-inflight"],
    "neither is retired — a genuinely in-flight operation must survive");
});

// A restart does not subsume an in-flight send: stopping the endpoint says nothing about whether
// that message was delivered, so it must not be retired as superseded. It no longer REFUSES the
// restart either -- see "an unreachable endpoint's stuck send stops refusing the restart" -- so
// what is asserted here is the part that has not changed and must not: nothing is retired.
test("a restart does not supersede a non-lifecycle operation", async () => {
  const send = {
    id: "send-inflight", sequence: 1, kind: "send_to_session",
    args: { nickname: "sparse-att-scale" }, state: "uncertain" as const,
  };
  const failed: string[] = [];
  await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [send] as any,
      get: () => ({ ...send }) as any,
      fail: (id: string) => { failed.push(id); },
    },
    currentSequence: 2,
    endpointId: "prenyx",
    currentKind: "restart_endpoint",
    resolver: {
      defaultProjectEndpointId: "local",
      session: () => ({ endpoint: "prenyx" }) as any,
    },
    reconcile: async () => {},
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => false,
    waitForTerminal: async () => {},
  } as any);
  assert.deepEqual(failed, [], "an undelivered send is not retired by restarting its endpoint");
});

// A stalled restart still owes a replacement that a disconnect will not provide.
test("a disconnect does not supersede an earlier restart", async () => {
  const harness = wedgeHarness({ currentKind: "disconnect_endpoint" });
  await assert.rejects(harness.run(), (error: any) => error.code === "OPERATION_CONFLICT");
  assert.deepEqual(harness.stillFencing(), ["restart-wedged"]);
});

test("a recovered different lifecycle operation does not absorb a restart", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const earlier = {
    id: "disconnect-earlier",
    sequence: 1,
    kind: "disconnect_endpoint",
    args: { endpoint: "lyris" },
    state: "uncertain" as const,
  };
  let recoverable = [earlier];
  const states = new Map([[earlier.id, earlier.state as string]]);

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => recoverable as any,
      get: (id) => id === earlier.id ? { ...earlier, state: states.get(id) } as any : undefined,
      fail: () => {},
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver,
    reconcile: async () => {
      states.set(earlier.id, "succeeded");
      recoverable = [];
    },
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => true,
    waitForTerminal: async () => undefined,
  });

  assert.equal(result, "proceed");
});

test("an intervening endpoint operation prevents an older restart from absorbing the current restart", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const restart = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "uncertain" as const,
  };
  const send = {
    id: "send-after-restart",
    sequence: 2,
    kind: "send_to_session",
    args: { nickname: "worker" },
    state: "uncertain" as const,
  };
  let recoverable = [restart, send];
  const states = new Map([[restart.id, restart.state as string], [send.id, send.state as string]]);

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => recoverable as any,
      get: (id) => ({ ...recoverable.find((operation) => operation.id === id), state: states.get(id) }) as any,
      fail: () => {},
    },
    currentSequence: 3,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver: {
      ...resolver,
      session: (nickname) => nickname === "worker"
        ? { endpoint: "lyris" } as any
        : undefined,
    },
    reconcile: async () => {
      states.set(restart.id, "succeeded");
      states.set(send.id, "succeeded");
      recoverable = [];
    },
    isEndpointReady: () => true,
    isAwaitingAuthentication: () => false,
    waitForTerminal: async () => undefined,
  });

  assert.equal(result, "proceed");
});

test("joining a ready but permanently uncertain restart has a bounded wait", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const earlier = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "uncertain" as const,
  };

  await assert.rejects(settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [earlier] as any,
      get: () => earlier as any,
      fail: () => {},
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver,
    reconcile: async () => undefined,
    isEndpointReady: () => true,
    isAwaitingAuthentication: () => false,
    waitTimeoutMs: 1,
    waitForTerminal: async (_id, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }), (error: unknown) => error instanceof AppError
    && error.code === "OPERATION_CONFLICT"
    && error.message === "endpoint lyris has an earlier unresolved operation");
});

test("an explicit restart fails without creating another uncertain action when recovery still needs authentication", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const earlier = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "uncertain" as const,
  };

  await assert.rejects(settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [earlier] as any,
      get: () => earlier as any,
      fail: () => {},
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver,
    reconcile: async () => undefined,
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => true,
    waitForTerminal: async () => assert.fail("an unavailable endpoint must not wait indefinitely"),
  }), (error: unknown) => error instanceof AppError
    && error.code === "OPERATION_CONFLICT"
    && error.message === "endpoint lyris has an earlier unresolved operation");
});

// The restart is done and the endpoint is running a new runtime. Letting a failed session recovery
// escape as the restart's own result reported a completed restart as uncertain -- which leaves a row
// fencing the next restart on an endpoint that is, in fact, already fine.
test("a failed session recovery is reported beside a successful restart, not as its verdict", async () => {
  const reasons: string[] = [];
  assert.deepEqual(await settleSessionRecovery(async () => undefined, (reason) => reasons.push(reason)), { ok: true });
  assert.deepEqual(reasons, [] as string[], "a successful recovery reports nothing");

  const outcome = await settleSessionRecovery(
    async () => { throw new AppError("ENDPOINT_UNAVAILABLE", "lyris did not answer"); },
    (reason) => reasons.push(reason),
  );
  assert.deepEqual(outcome, { ok: false, reason: "lyris did not answer" });
  // The reason reaches the operational log too, not only the tool result.
  assert.deepEqual(reasons, ["lyris did not answer"]);
});

// The fence is the first thing a restart reaches, so a refusal here means the manager is never
// asked -- which is how an endpoint that needs a restart became one that cannot have one.
test("a forced restart proceeds past earlier rows without reconciling or waiting", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const earlier = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "uncertain" as const,
  };
  const failed: string[] = [];

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [earlier] as any,
      get: () => earlier as any,
      fail: (id) => { failed.push(id); },
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver,
    // Both of these talk to the endpoint a forced restart is called on precisely because it does
    // not answer. Reaching either is the hang this path exists to remove.
    reconcile: async () => assert.fail("a forced action must not reconcile"),
    isEndpointReady: () => assert.fail("a forced action must not consult endpoint health"),
    isAwaitingAuthentication: () => true,
    waitForTerminal: async () => assert.fail("a forced action must not wait"),
    force: true,
  });

  assert.equal(result, "proceed");
  assert.deepEqual(failed, ["restart-earlier"]);
});

// Two instances share one ledger on NFS here, so a peer settling the row between the listing and
// the retire is ordinary. `fail` throws OPERATION_UNCERTAIN when its update matches nothing, and
// letting that escape would kill the forced restart inside the fence -- nothing destroyed, nothing
// started, and the one word the contract forbids reported back.
test("a forced restart survives a peer settling the row it was retiring", async () => {
  const earlier = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "uncertain" as const,
  };

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [earlier] as any,
      get: () => earlier as any,
      fail: () => { throw new AppError("OPERATION_UNCERTAIN", "operation failure was fenced or already terminalized"); },
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver: { defaultProjectEndpointId: "local", session: () => undefined },
    reconcile: async () => undefined,
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => true,
    waitForTerminal: async () => undefined,
    force: true,
  });

  assert.equal(result, "proceed");
});

// A peer instance sharing this ledger is still going to settle its own dispatched row. Retiring it
// would race that and record a completed operation as superseded; leaving it costs nothing, because
// the next forced action proceeds past it too.
test("a forced restart leaves a peer's dispatched row alone and still proceeds", async () => {
  const resolver = { defaultProjectEndpointId: "local", session: () => undefined };
  const dispatched = {
    id: "restart-peer",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "dispatched" as const,
  };
  const failed: string[] = [];

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [dispatched] as any,
      get: () => dispatched as any,
      fail: (id) => { failed.push(id); },
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver,
    reconcile: async () => undefined,
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => true,
    waitForTerminal: async () => undefined,
    force: true,
  });

  assert.equal(result, "proceed");
  assert.deepEqual(failed, [], "a peer's in-flight row is not retired by a forced restart");
});

// An uncertain send is not something a restart's postcondition subsumes, so force proceeds past it
// without claiming it was settled. Retiring it would invite a re-send of a delivered message.
test("a forced restart does not retire a non-lifecycle row it proceeds past", async () => {
  const send = {
    id: "send-wedged",
    sequence: 1,
    kind: "send_to_session",
    args: { nickname: "worker" },
    state: "uncertain" as const,
  };
  const failed: string[] = [];

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [send] as any,
      get: () => send as any,
      fail: (id) => { failed.push(id); },
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver: {
      defaultProjectEndpointId: "local",
      session: (nickname) => nickname === "worker" ? { endpoint: "lyris" } as any : undefined,
    },
    reconcile: async () => undefined,
    isEndpointReady: () => false,
    isAwaitingAuthentication: () => true,
    waitForTerminal: async () => undefined,
    force: true,
  });

  assert.equal(result, "proceed");
  assert.deepEqual(failed, []);
});

// Returning "satisfied" reports a restart that this call did not perform. The owner forces exactly
// when the system's own bookkeeping is what he does not trust.
test("a forced restart never takes the satisfied short-circuit", async () => {
  const earlier = {
    id: "restart-earlier",
    sequence: 1,
    kind: "restart_endpoint",
    args: { endpoint: "lyris" },
    state: "succeeded" as const,
  };

  const result = await settleEarlierEndpointOperations({
    operations: {
      listRecoverable: () => [earlier] as any,
      get: () => ({ ...earlier, state: "succeeded" }) as any,
      fail: () => assert.fail("a succeeded row is not retired"),
    },
    currentSequence: 2,
    endpointId: "lyris",
    currentKind: "restart_endpoint",
    resolver: { defaultProjectEndpointId: "local", session: () => undefined },
    reconcile: async () => undefined,
    isEndpointReady: () => true,
    isAwaitingAuthentication: () => false,
    waitForTerminal: async () => undefined,
    force: true,
  });

  assert.equal(result, "proceed", "the forced call must restart rather than inherit an earlier success");
});

test("reconnection incidents compare-delete per endpoint and preserve a newer loss", () => {
  const incidents = new EndpointRecoveryIncidents("test-run");
  assert.equal(incidents.pending("endpoint-a"), undefined, "initial activation has no recovery incident");
  const first = incidents.record("endpoint-a");
  const other = incidents.record("endpoint-b");
  assert.deepEqual(first, { sequence: 1, episode: "test-run:1" });
  assert.deepEqual(other, { sequence: 2, episode: "test-run:2" });
  assert.deepEqual(incidents.pending("endpoint-a"), first);
  assert.deepEqual(incidents.pending("endpoint-b"), other);
  const newer = incidents.record("endpoint-a");
  assert.deepEqual(newer, { sequence: 3, episode: first.episode }, "one unresolved outage keeps one notification episode");
  assert.equal(incidents.consume("endpoint-a", first), false);
  assert.deepEqual(incidents.pending("endpoint-a"), newer);
  assert.equal(incidents.consume("endpoint-a", newer), true);
  assert.equal(incidents.pending("endpoint-a"), undefined);
  assert.deepEqual(incidents.pending("endpoint-b"), other);

  const nextEpisode = incidents.record("endpoint-a");
  assert.deepEqual(nextEpisode, { sequence: 4, episode: "test-run:4" }, "a confirmed recovery lets a later outage notify once again");
});

test("completed endpoint recovery opens a fresh notification episode for later outages", () => {
  const incidents = new EndpointRecoveryIncidents("assistant-run");
  const notices: string[] = [];
  const complete = () => completeEndpointRecoveryIncident(incidents, "assistant-local", (incident) => {
    notices.push(`endpoint-recovered:assistant-local:${incident.episode}`);
  });

  const first = incidents.record("assistant-local");
  assert.equal(complete(), true);
  assert.equal(complete(), false, "one recovery completion is emitted once");
  const second = incidents.record("assistant-local");
  assert.notEqual(second.episode, first.episode);
  assert.equal(complete(), true);
  assert.deepEqual(notices, [
    `endpoint-recovered:assistant-local:${first.episode}`,
    `endpoint-recovered:assistant-local:${second.episode}`,
  ]);
});

test("managed recovery retries only transport failures and treats other failures as permanent", () => {
  assert.equal(managedRecoveryDisposition(new RpcRequestTimeoutError("thread/read")), "retry");
  assert.equal(managedRecoveryDisposition(new AppError("ENDPOINT_UNAVAILABLE", "x")), "endpoint");
  assert.equal(managedRecoveryDisposition(new AppError("ENDPOINT_UNAVAILABLE", "x"), true), "retry");
  assert.equal(managedRecoveryDisposition(new AppError("OPERATION_UNCERTAIN", "x")), "permanent");
  assert.equal(managedRecoveryDisposition(new AppError("SESSION_BUSY", "x")), "permanent");
  assert.equal(managedRecoveryDisposition(new AppError("OPERATION_UNCERTAIN", "native recovery mismatch")), "permanent");
  assert.equal(managedRecoveryDisposition(new AppError("CWD_MISMATCH", "x")), "permanent");
  assert.equal(managedRecoveryDisposition(new Error("unknown")), "permanent");
});

test("managed endpoint-ready composition supplies any shared wake the owner has not completed", async () => {
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "ready" };
  for (const [recovery, sharedWake, expectedFallbacks, expectedSharedWake] of [
    ["none", "needed", 1, "completed"],
    ["pending", "needed", 1, "completed"],
    ["pending", "completed", 0, "completed"],
    ["completed", "completed", 0, "completed"],
    ["pending", "stale", 0, "stale"],
  ] as const) {
    let fallbacks = 0;
    const result = await recoverManagedEndpointReady({
      endpointReady: async () => ({ recovery, sharedWake }),
    }, "endpoint-a", lease, async () => { fallbacks += 1; });
    assert.deepEqual(result, { recovery, sharedWake: expectedSharedWake });
    assert.equal(fallbacks, expectedFallbacks, `${recovery}:${sharedWake}`);
  }
});

// The owner retries what has already FAILED. A session that never got a first attempt is not
// pending, so an endpoint whose first ready arrives after startup recovers nothing — and that is
// every remote host, whose ssh, tmux, and handshake outlast the startup window. Its sessions stay
// registered-but-unknown, which the manager reports as a session whose state cannot be
// established: down, and refusing work, while the worker it names is running and reachable.
//
// Unconditional, because the owner recovering SOMETHING does not mean it recovered everything: a
// walk that stops on a generation change leaves a tail never attempted, and a later ready
// reporting "pending" would skip that tail for good.
test("every endpoint ready resumes the sessions that were never attempted", async () => {
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "ready" };
  for (const recovery of ["none", "pending", "completed"] as const) {
    let resumes = 0;
    await recoverManagedEndpointReady(
      { endpointReady: async () => ({ recovery, sharedWake: "completed" }) },
      "endpoint-a",
      lease,
      async () => {},
      async () => { resumes += 1; },
    );
    assert.equal(resumes, 1, `recovery=${recovery}`);
  }
});

test("ready endpoint recovery wakes each owner once and reconciles operations after shared work", async () => {
  const calls: string[] = [];
  let readyLeaseHeld = false;
  await recoverReadyEndpointOwners({
    recoverManaged: async (wakeShared) => {
      calls.push("managed");
      readyLeaseHeld = true;
      try {
        await wakeShared();
        await wakeShared();
        return { recovery: "completed", sharedWake: "completed" };
      } finally { readyLeaseHeld = false; }
    },
    relay: async () => { calls.push("relay"); },
    observations: async () => { calls.push("observations"); },
    operations: async () => {
      assert.equal(readyLeaseHeld, false, "endpoint lifecycle recovery runs only after ready work releases");
      calls.push("operations");
    },
    onError: () => assert.fail("unexpected endpoint owner failure"),
  });
  assert.deepEqual(calls, ["managed", "relay", "observations", "operations"]);
});

test("ready endpoint recovery isolates downstream owner failures and still reaches later owners", async () => {
  const calls: string[] = [];
  await recoverReadyEndpointOwners({
    recoverManaged: async () => {
      calls.push("managed");
      return { recovery: "none", sharedWake: "needed" };
    },
    relay: async () => { calls.push("relay"); throw new Error("relay failed"); },
    observations: async () => { calls.push("observations"); throw new Error("observations failed"); },
    operations: async () => { calls.push("operations"); throw new Error("operations failed"); },
    onError: (owner) => { calls.push(`error:${owner}`); },
  });
  assert.deepEqual(calls, [
    "managed",
    "relay", "error:relay",
    "observations", "error:observations",
    "operations", "error:operations",
  ]);
});

test("ready-generation loss remains buffered without a process restart or recovered publication", async () => {
  const listeners = () => () => undefined;
  let endpointState: "stopped" | "ready" | "unavailable" = "stopped";
  const endpoint = {
    id: "local",
    get state() { return endpointState; },
    start: async () => { endpointState = "ready"; },
    closeConnection: async () => { endpointState = "stopped"; },
    shutdownRuntime: async () => { endpointState = "stopped"; },
    runtimeIdentity: async () => ({ kind: "local" as const, pid: 1, startTime: "1" }),
    request: async () => ({}),
    onNotification: listeners,
    onReady: listeners,
    onUnavailable: listeners,
    onPermissionBlocked: listeners,
  };
  const manager = new EndpointManager({
    localEndpoint: endpoint as never,
    catalog: { reload: async () => undefined, require: () => { throw new Error("unexpected remote endpoint"); } },
    createRemote: async () => { throw new Error("unexpected remote endpoint"); },
    hasIdentityReferences: () => true,
    managedThreadIds: () => [],
  });
  await manager.ensureReady("local");

  let managedAdmissions = 0;
  let recoveredPublications = 0;
  let restarts = 0;
  const readyBuffer = createEndpointReadyBuffer({
    recover: async (endpointId) => {
      try {
        await recoverReadyEndpointOwners({
          recoverManaged: (wakeShared) => manager.withReadyWorkLease(endpointId, async () => {
            managedAdmissions += 1;
            await wakeShared();
            return { recovery: "completed", sharedWake: "completed" };
          }),
          relay: async () => undefined,
          observations: async () => undefined,
          operations: async () => undefined,
          onError: () => undefined,
        });
        recoveredPublications += 1;
      } catch (error) {
        assert.equal(projectReadyRecoveryDisposition(error, 1, {
          generation: 1, ready: endpointState === "ready", automatic: true,
        }), "publication");
        throw error;
      }
    },
  });
  readyBuffer.ready("local");
  endpointState = "unavailable";

  await assert.rejects(
    readyBuffer.acceptAndDrain(),
    (error: unknown) => error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE",
  );
  assert.deepEqual({ managedAdmissions, recoveredPublications, restarts }, {
    managedAdmissions: 0,
    recoveredPublications: 0,
    restarts: 0,
  });
});

test("endpoint loss notifies only the four local recovery owners", () => {
  const calls: string[] = [];
  markEndpointOwnersUnavailable({
    relay: { endpointUnavailable: (endpointId) => { calls.push(`relay:${endpointId}`); } },
    observations: { endpointUnavailable: (endpointId) => { calls.push(`observations:${endpointId}`); } },
    managed: { endpointUnavailable: (endpointId) => { calls.push(`managed:${endpointId}`); } },
    operations: { endpointUnavailable: (endpointId) => { calls.push(`operations:${endpointId}`); } },
  }, "endpoint-a");
  assert.deepEqual(calls, [
    "relay:endpoint-a", "observations:endpoint-a", "managed:endpoint-a", "operations:endpoint-a",
  ]);
});

test("production attachment cleanup reports bounded metadata and keeps its daily retry after a throwing sink", async () => {
  type Timer = { callback: () => void; delay: number };
  const timers: Timer[] = [];
  const reports: unknown[] = [];
  const db = createTestDatabase();
  let attempts = 0;
  const cleanup = createAttachmentCleanupOwner(
    async () => { attempts += 1; throw new Error("private attachment path"); },
    (event) => { reports.push(event); throw new Error("private reporting failure"); },
    {
      setTimeout: (callback, delay) => {
        const timer = { callback, delay };
        timers.push(timer);
        return timer as never;
      },
      clearTimeout: () => undefined,
    },
  );

  await cleanup.start();
  assert.equal(attempts, 1);
  assert.deepEqual(reports, [{ level: "warn", code: "background_task_failed", component: "attachment_cleanup" }]);
  assert.equal(timers[0]?.delay, 24 * 60 * 60_000);
  timers.shift()!.callback();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(attempts, 2);
  assert.equal(reports.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM deliveries").get()!.count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events").get()!.count, 0);
  await cleanup.stop();
});

test("managed pending failures still wake unrelated shared owners exactly once per ready generation", async () => {
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "shared-independent" };
  const retryKey = managedRetryKey("endpoint-a", "thread-retry", "mapping-retry");
  const endpointKey = managedRetryKey("endpoint-a", "thread-endpoint", "mapping-endpoint");
  let recoveries = 0;
  const shared: string[] = [];
  const wakeOwners = (owner: "managed" | "unrelated"): Promise<void> => wakeRestoredSessionOwners({
    relay: { endpointReady: async () => { shared.push(`${owner}:relay`); } },
    observations: { endpointReady: async () => { shared.push(`${owner}:observations`); } },
    onError: () => assert.fail("unexpected shared owner failure"),
  }, "endpoint-a");
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => {
      recoveries += 1;
      return recoveries === 1
        ? {
            restored: false,
            restoredKeys: [],
            settledKeys: [],
            failures: [
              { key: retryKey, disposition: "retry" as const },
              { key: endpointKey, disposition: "endpoint" as const },
            ],
          }
        : { restored: true, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async () => wakeOwners("managed"),
    onSafetyFailure: () => assert.fail("unexpected safety failure"),
    onError: () => undefined,
  });
  owner.recordFailure(retryKey, "endpoint");
  owner.recordFailure(endpointKey, "endpoint");
  const wakeUnrelated = (): Promise<void> => wakeOwners("unrelated");

  assert.deepEqual(
    await recoverManagedEndpointReady(owner, "endpoint-a", lease, wakeUnrelated),
    { recovery: "pending", sharedWake: "completed" },
  );
  assert.deepEqual(shared, ["unrelated:relay", "unrelated:observations"]);

  assert.deepEqual(
    await recoverManagedEndpointReady(owner, "endpoint-a", lease, wakeUnrelated),
    { recovery: "completed", sharedWake: "completed" },
  );
  assert.deepEqual(shared, [
    "unrelated:relay", "unrelated:observations",
    "managed:relay", "managed:observations",
  ]);
  await owner.stop();
});

test("managed retry owner retries only exact endpoint mappings and wakes downstream once after restoration", async () => {
  type Timer = { callback: () => void; delayMs: number; cleared: boolean };
  const timers: Timer[] = [];
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 2, leaseId: "managed-retry" };
  const keyA = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const healthyA = managedRetryKey("endpoint-a", "thread-healthy", "mapping-healthy");
  const keyB = managedRetryKey("endpoint-b", "thread-b", "mapping-b");
  const attempts: Array<{ endpointId: string; keys: readonly string[]; lease: EndpointWorkLease }> = [];
  const restored: string[] = [];
  const recovered: string[] = [];
  let owner!: ReturnType<typeof createManagedSessionRecoveryOwner>;
  owner = createManagedSessionRecoveryOwner({
    endpoints: {
      withReadyWorkLease: async (endpointId, run) => {
        assert.equal(endpointId, "endpoint-a");
        return run(lease);
      },
    },
    isLeaseCurrent: () => true,
    recover: async (endpointId, keys, actualLease) => {
      attempts.push({ endpointId, keys, lease: actualLease });
      return { restored: keys.length > 0, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async (endpointId) => { restored.push(endpointId); },
    onRecovered: (endpointId) => { recovered.push(endpointId); },
    onSafetyFailure: () => assert.fail("unexpected managed retry safety failure"),
    onError: () => assert.fail("unexpected managed retry error"),
    timers: {
      setTimeout: (callback, delayMs) => {
        const timer = { callback, delayMs, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer: Timer) => { timer.cleared = true; },
    },
    retryMs: 50,
  });

  owner.recordFailure(keyA, "retry");
  owner.recordFailure(keyB, "endpoint");
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.delayMs, 50);
  timers[0]!.callback();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.deepEqual(attempts, [{ endpointId: "endpoint-a", keys: [keyA], lease }]);
  assert.equal(attempts[0]!.keys.includes(healthyA), false);
  assert.deepEqual(restored, ["endpoint-a"]);
  assert.deepEqual(recovered, ["endpoint-a"]);

  const leaseB: EndpointWorkLease = { ...lease, endpointId: "endpoint-b", leaseId: "ready-b" };
  await owner.endpointReady("endpoint-b", leaseB);
  assert.deepEqual(attempts[1], { endpointId: "endpoint-b", keys: [keyB], lease: leaseB });
  assert.deepEqual(restored, ["endpoint-a", "endpoint-b"]);
  assert.deepEqual(recovered, ["endpoint-a", "endpoint-b"]);
  await owner.stop();
});

test("managed retry owner cancels endpoint timers and fences endpoint loss, generation failure, and shutdown", async () => {
  type Timer = { callback: () => void; cleared: boolean };
  const timers: Timer[] = [];
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "ready-a" };
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  let downstream = 0;
  let endpointLeaseCalls = 0;
  let owner!: ReturnType<typeof createManagedSessionRecoveryOwner>;
  owner = createManagedSessionRecoveryOwner({
    endpoints: {
      withReadyWorkLease: async (_endpointId, run) => {
        endpointLeaseCalls += 1;
        return run(lease);
      },
    },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => {
      attempts += 1;
      if (attempts === 1) throw new AppError("ENDPOINT_UNAVAILABLE", "generation changed");
      await blocked;
      return { restored: true, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async () => { downstream += 1; },
    onSafetyFailure: () => assert.fail("unexpected managed retry safety failure"),
    onError: () => undefined,
    timers: {
      setTimeout: (callback) => {
        const timer = { callback, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer: Timer) => { timer.cleared = true; },
    },
  });

  owner.recordFailure(key, "retry");
  const stale = timers[0]!;
  owner.endpointUnavailable("endpoint-a");
  assert.equal(stale.cleared, true);
  stale.callback();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(attempts, 0);

  await owner.endpointReady("endpoint-a", lease);
  assert.equal(attempts, 1);
  assert.equal(downstream, 0, "a generation failure cannot publish restoration");
  assert.equal(endpointLeaseCalls, 0, "an existing ready lease is reused without reacquisition");

  const live = owner.endpointReady("endpoint-a", lease);
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  let stopped = false;
  const stopping = owner.stop().then(() => { stopped = true; });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(stopped, false);
  release();
  await Promise.all([live, stopping]);
  assert.equal(downstream, 0, "shutdown suppresses a late success publication");
});

test("managed retry owner rejects a blocked old-generation success and preserves the exact key for replacement", async () => {
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const oldLease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "old" };
  const newLease: EndpointWorkLease = { ...oldLease, endpointGeneration: 2, leaseId: "new" };
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const attempts: string[] = [];
  const downstream: string[] = [];
  let currentLeaseId = oldLease.leaseId;
  let owner!: ReturnType<typeof createManagedSessionRecoveryOwner>;
  owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(newLease) },
    isLeaseCurrent: (_endpointId, lease) => lease.leaseId === currentLeaseId,
    recover: async (_endpointId, keys, lease) => {
      attempts.push(lease.leaseId);
      if (lease.leaseId === "old") {
        signalStarted();
        await blocked;
      }
      return { restored: true, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async (_endpointId, lease) => { downstream.push(lease.leaseId); },
    onSafetyFailure: () => assert.fail("unexpected managed retry safety failure"),
    onError: () => undefined,
  });
  owner.recordFailure(key, "endpoint");

  const oldRun = owner.endpointReady("endpoint-a", oldLease);
  await started;
  currentLeaseId = "lost";
  owner.endpointUnavailable("endpoint-a");
  currentLeaseId = newLease.leaseId;
  const replacement = owner.endpointReady("endpoint-a", newLease);
  release();
  await Promise.all([oldRun, replacement]);

  assert.deepEqual(attempts, ["old", "new"]);
  assert.deepEqual(downstream, ["new"]);
  await owner.stop();
});

test("endpoint loss during a blocked downstream wake retains only the downstream target", async () => {
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const oldLease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "old-downstream" };
  const newLease: EndpointWorkLease = { ...oldLease, endpointGeneration: 2, leaseId: "new-downstream" };
  let currentLeaseId = oldLease.leaseId;
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let recoveries = 0;
  const downstream: string[] = [];
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(newLease) },
    isLeaseCurrent: (_endpointId, lease) => lease.leaseId === currentLeaseId,
    recover: async (_endpointId, keys) => {
      recoveries += 1;
      return { restored: true, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async (_endpointId, lease) => {
      downstream.push(lease.leaseId);
      if (lease.leaseId === oldLease.leaseId) {
        signalStarted();
        await blocked;
      }
    },
    onSafetyFailure: () => assert.fail("unexpected managed retry safety failure"),
    onError: () => undefined,
  });
  owner.recordFailure(key, "endpoint");

  const oldRun = owner.endpointReady("endpoint-a", oldLease);
  await started;
  currentLeaseId = "lost";
  owner.endpointUnavailable("endpoint-a");
  currentLeaseId = newLease.leaseId;
  const replacement = owner.endpointReady("endpoint-a", newLease);
  release();
  assert.deepEqual(await oldRun, { recovery: "pending", sharedWake: "stale" });
  assert.deepEqual(await replacement, { recovery: "completed", sharedWake: "completed" });
  assert.equal(recoveries, 1);
  assert.deepEqual(downstream, [oldLease.leaseId, newLease.leaseId]);
  await owner.stop();
});

test("permanent managed failure remains non-polling until the next explicit ready edge", async () => {
  type Timer = { callback: () => void };
  const timers: Timer[] = [];
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "permanent-managed" };
  let attempts = 0;
  let isolated = 0;
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => {
      attempts += 1;
      return attempts === 1
        ? { restored: false, restoredKeys: [], settledKeys: [], failures: [{ key, disposition: "permanent" as const }] }
        : { restored: true, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async () => undefined,
    onSafetyFailure: () => { isolated += 1; },
    onError: () => undefined,
    timers: {
      setTimeout: (callback) => { const timer = { callback }; timers.push(timer); return timer; },
      clearTimeout: () => undefined,
    },
  });
  owner.recordFailure(key, "endpoint");

  assert.deepEqual(await owner.endpointReady("endpoint-a", lease), { recovery: "pending", sharedWake: "needed" });
  assert.equal(attempts, 1);
  assert.equal(isolated, 1);
  assert.equal(timers.length, 0, "permanent managed failures do not poll");

  assert.deepEqual(await owner.endpointReady("endpoint-a", lease), { recovery: "completed", sharedWake: "completed" });
  assert.equal(attempts, 2);
  assert.equal(timers.length, 0);
  await owner.stop();
});

test("settled managed recovery removes the target without safety isolation or later retries", async () => {
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const lease: EndpointWorkLease = {
    endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "settled-managed",
  };
  let attempts = 0;
  let safetyFailures = 0;
  let errors = 0;
  const recovered: string[] = [];
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => {
      attempts += 1;
      return { restored: false, restoredKeys: [], settledKeys: keys, failures: [] };
    },
    wakeShared: async () => assert.fail("settled mappings have no managed shared wake"),
    onRecovered: (endpointId) => { recovered.push(endpointId); },
    onSafetyFailure: () => { safetyFailures += 1; },
    onError: () => { errors += 1; },
  });
  owner.recordFailure(key, "endpoint");

  assert.deepEqual(await owner.endpointReady("endpoint-a", lease), { recovery: "none", sharedWake: "needed" });
  assert.deepEqual(await owner.endpointReady("endpoint-a", lease), { recovery: "none", sharedWake: "needed" });
  assert.equal(attempts, 1);
  assert.equal(safetyFailures, 0);
  assert.equal(errors, 0);
  assert.deepEqual(recovered, ["endpoint-a"]);
  await owner.stop();
});

test("a timer retry that finds its mapping already ready still publishes recovery", async () => {
  type Timer = { callback: () => void };
  const timers: Timer[] = [];
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const lease: EndpointWorkLease = {
    endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "settled-timer",
  };
  const recovered: string[] = [];
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => ({ restored: false, restoredKeys: [], settledKeys: keys, failures: [] }),
    wakeShared: async () => assert.fail("an independently settled mapping has no managed shared wake"),
    onRecovered: (endpointId) => { recovered.push(endpointId); },
    onSafetyFailure: () => assert.fail("unexpected safety failure"),
    onError: () => assert.fail("unexpected recovery error"),
    timers: {
      setTimeout: (callback) => { const timer = { callback }; timers.push(timer); return timer; },
      clearTimeout: () => undefined,
    },
  });

  owner.recordFailure(key, "retry");
  timers[0]!.callback();
  await new Promise<void>((resolve) => { setImmediate(resolve); });

  assert.deepEqual(recovered, ["endpoint-a"]);
  await owner.stop();
});

test("settled endpoint-ready recovery publishes once after its shared wake", async () => {
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const lease: EndpointWorkLease = {
    endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "settled-ready",
  };
  const events: string[] = [];
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => ({ restored: false, restoredKeys: [], settledKeys: keys, failures: [] }),
    wakeShared: async () => assert.fail("settled mappings use the caller's shared wake"),
    onRecovered: () => { events.push("recovered"); },
    onSafetyFailure: () => assert.fail("unexpected safety failure"),
    onError: () => assert.fail("unexpected recovery error"),
  });
  owner.recordFailure(key, "endpoint");

  assert.deepEqual(await owner.endpointReady("endpoint-a", lease, async () => { events.push("shared"); }), {
    recovery: "none",
    sharedWake: "completed",
  });
  assert.deepEqual(events, ["shared", "recovered"]);
  await owner.stop();
});

test("a directly recorded permanent managed failure waits without polling for an explicit ready edge", async () => {
  type Timer = { callback: () => void };
  const timers: Timer[] = [];
  const key = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "recorded-permanent" };
  let attempts = 0;
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => {
      attempts += 1;
      return { restored: true, restoredKeys: keys, settledKeys: [], failures: [] };
    },
    wakeShared: async () => undefined,
    onSafetyFailure: () => undefined,
    onError: () => undefined,
    timers: {
      setTimeout: (callback) => { const timer = { callback }; timers.push(timer); return timer; },
      clearTimeout: () => undefined,
    },
  });

  owner.recordFailure(key, "permanent");
  assert.equal(timers.length, 0, "permanent startup failures never poll");
  assert.deepEqual(await owner.endpointReady("endpoint-a", lease), { recovery: "completed", sharedWake: "completed" });
  assert.equal(attempts, 1, "the next explicit ready edge retries the retained mapping");
  await owner.stop();
});

test("startup managed recovery acknowledges only the exact ready generation", async () => {
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 4, leaseId: "startup-managed" };
  let currentGeneration = 4;
  let acknowledged = 0;
  let capturedLease: EndpointWorkLease | undefined;

  assert.equal(await recoverStartupManagedEndpoint({
    endpointId: "endpoint-a",
    withReadyLease: (run) => run(lease),
    isLeaseCurrent: (candidate) => candidate.endpointGeneration === currentGeneration,
    recover: async (candidate, isCurrent) => {
      capturedLease = candidate;
      assert.equal(isCurrent(), true);
      return {
        restored: false,
        restoredKeys: [],
        settledKeys: [],
        failures: [{
          key: managedRetryKey("endpoint-a", "thread-a", "mapping-a"),
          disposition: managedRecoveryDisposition(new AppError("ENDPOINT_UNAVAILABLE", "helper failed"), isCurrent()),
        }],
      };
    },
    reconcile: async () => assert.fail("nothing was restored"),
    acknowledge: () => { acknowledged += 1; },
  }), "acknowledged");

  assert.equal(capturedLease, lease);
  assert.equal(acknowledged, 1, "the retained owner retry supersedes the buffered startup edge");

  assert.equal(await recoverStartupManagedEndpoint({
    endpointId: "endpoint-a",
    withReadyLease: (run) => run(lease),
    isLeaseCurrent: (candidate) => candidate.endpointGeneration === currentGeneration,
    recover: async () => {
      currentGeneration = 5;
      return { restored: false, restoredKeys: [], settledKeys: [], failures: [] };
    },
    reconcile: async () => assert.fail("nothing was restored"),
    acknowledge: () => { acknowledged += 1; },
  }), "publication");
  assert.equal(acknowledged, 1, "a replacement generation keeps its buffered manager publication");
  assert.throws(
    () => requireManagedRecoveryAcknowledged("publication", "endpoint-a"),
    (error: unknown) => error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE",
  );
});

// Cursor stores the MODEL's restatement of an objective, so recovery cannot prove a goal command
// by comparing text. It proves it by the goal's identity against what was there before dispatch.
test("a goal command for a restating provider is proven by goal identity, never by wording", () => {
  const before = { priorGoal: { goalId: "g-old", continuationCount: 4 } };
  const none = { priorGoal: null };
  // set: a goal that is not the one before.
  assert.equal(restatedGoalOperationVerdict("set_goal", before, { goalId: "g-new", status: "active" }), "proven");
  assert.equal(restatedGoalOperationVerdict("set_goal", none, { goalId: "g-new", status: "complete" }), "proven", "a goal finished at once still proves the set");
  assert.equal(restatedGoalOperationVerdict("set_goal", before, { goalId: "g-old", status: "active" }), "unproven", "the old goal is not proof");
  assert.equal(restatedGoalOperationVerdict("set_goal", before, null), "unproven");
  // No receipt: written right before dispatch and fail-closed, so nothing was sent.
  assert.equal(restatedGoalOperationVerdict("set_goal", undefined, { goalId: "g-new", status: "active" }), "not_dispatched");
  assert.equal(restatedGoalOperationVerdict("set_goal", { turnId: "t" }, { goalId: "g-new", status: "active" }), "not_dispatched");
  // resume: the same goal, active or continued since.
  assert.equal(restatedGoalOperationVerdict("resume_goal", before, { goalId: "g-old", status: "active", continuationCount: 4 }), "proven");
  assert.equal(restatedGoalOperationVerdict("resume_goal", before, { goalId: "g-old", status: "paused", continuationCount: 6 }), "proven", "re-paused after being continued");
  assert.equal(restatedGoalOperationVerdict("resume_goal", before, { goalId: "g-old", status: "paused", continuationCount: 4 }), "unproven");
  assert.equal(restatedGoalOperationVerdict("resume_goal", before, { goalId: "g-new", status: "active" }), "unproven", "a different goal is not this one resumed");
  assert.equal(restatedGoalOperationVerdict("resume_goal", none, { goalId: "g-new", status: "active" }), "unproven");
  // cancel: gone or ended.
  assert.equal(restatedGoalOperationVerdict("cancel_goal", before, null), "proven");
  assert.equal(restatedGoalOperationVerdict("cancel_goal", before, { goalId: "g-old", status: "complete" }), "proven");
  assert.equal(restatedGoalOperationVerdict("cancel_goal", before, { goalId: "g-old", status: "active" }), "unproven");
  // The prior goal is recorded immediately before the clear is sent; without it nothing was sent.
  assert.equal(restatedGoalOperationVerdict("cancel_goal", undefined, { goalId: "g-old", status: "active" }), "not_dispatched");
  assert.equal(restatedGoalOperationVerdict("cancel_goal", none, { goalId: "g-new", status: "active" }), "not_dispatched", "no goal then, nothing sent");
  // pause has no prompt that reaches it.
  assert.equal(restatedGoalOperationVerdict("pause_goal", before, { goalId: "g-old", status: "paused" }), "not_dispatched", "refused before dispatch");
});

test("the prior goal is recorded only from a real reading", () => {
  assert.deepEqual(priorGoalReceipt({ goal: null, known: true }), { priorGoal: null });
  assert.deepEqual(priorGoalReceipt({ goal: { goalId: "g", continuationCount: 3, objective: "x", status: "paused" } }), { priorGoal: { goalId: "g", continuationCount: 3 } });
  assert.deepEqual(priorGoalReceipt({ goal: { goalId: "g", objective: "x", status: "active" } }), { priorGoal: { goalId: "g", continuationCount: 0 } });
  // Without a reading there is nothing to prove against, so the command must not be sent.
  assert.throws(() => priorGoalReceipt({ goal: null, known: false }), /could not be read/u, "unknown is not none");
  assert.throws(() => priorGoalReceipt(undefined), /could not be read/u);
  assert.throws(() => priorGoalReceipt({ goal: { objective: "x", status: "active" } }), /no id/u);
});

test("managed restart preserves only a validated active goal marker", () => {
  assert.equal(restoredGoalControlIsActive({ goal: { status: "active" } }), true);
  for (const status of ["paused", "blocked", "usageLimited", "budgetLimited", "complete"]) {
    assert.equal(restoredGoalControlIsActive({ goal: { status } }), false);
  }
  assert.equal(restoredGoalControlIsActive({ goal: null }), false);
  for (const malformed of [{}, { goal: "active" }, { goal: {} }, { goal: { status: "unknown" } }]) {
    assert.throws(
      () => restoredGoalControlIsActive(malformed),
      (error: unknown) => error instanceof AppError && error.code === "OPERATION_UNCERTAIN",
    );
  }
});

test("cancel-goal recovery resumes a checkpointed active interrupt only after goal clear", async () => {
  const events: string[] = [];
  const active = [{ id: "goal-turn", status: "inProgress" }];
  assert.equal(await recoverCancelGoalInterrupt({
    requested: true,
    checkpoint: { turnId: "goal-turn" },
    goal: null,
    nativeStatus: "active",
    turns: active,
    checkpointTurn: (turnId) => { events.push(`checkpoint:${String(turnId)}`); },
    interrupt: async (turnId) => { events.push(`interrupt:${turnId}`); },
  }), true);
  assert.deepEqual(events, ["interrupt:goal-turn"]);

  events.length = 0;
  assert.equal(await recoverCancelGoalInterrupt({
    requested: true,
    checkpoint: { turnId: "goal-turn" },
    goal: { status: "active" },
    nativeStatus: "active",
    turns: active,
    checkpointTurn: (turnId) => { events.push(`checkpoint:${String(turnId)}`); },
    interrupt: async (turnId) => { events.push(`interrupt:${turnId}`); },
  }), false);
  assert.equal(events.length, 0);

  assert.equal(await recoverCancelGoalInterrupt({
    requested: true,
    checkpoint: { turnId: null },
    goal: null,
    nativeStatus: "active",
    turns: active,
    checkpointTurn: (turnId) => { events.push(`checkpoint:${String(turnId)}`); },
    interrupt: async (turnId) => { events.push(`interrupt:${turnId}`); },
  }), true);
  assert.deepEqual(events, ["checkpoint:goal-turn", "interrupt:goal-turn"]);
});

test("cancel goal never interrupts an active turn unless explicitly requested", async () => {
  const interrupted: string[] = [];
  const interrupt = async (turnId: string) => { interrupted.push(turnId); };

  assert.equal(await interruptCancelledGoalTurn(false, "goal-turn", interrupt), false);
  assert.deepEqual(interrupted, []);
  assert.equal(await interruptCancelledGoalTurn(true, "goal-turn", interrupt), true);
  assert.deepEqual(interrupted, ["goal-turn"]);
});

test("a partial managed restore survives another mapping entering endpoint wait", async () => {
  const keyA = managedRetryKey("endpoint-a", "thread-a", "mapping-a");
  const keyB = managedRetryKey("endpoint-a", "thread-b", "mapping-b");
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "partial" };
  const attempts: ManagedRetryKey[][] = [];
  let wakes = 0;
  let fallbacks = 0;
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => run(lease) },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => {
      attempts.push([...keys]);
      return attempts.length === 1
        ? { restored: true, restoredKeys: [keyA], settledKeys: [], failures: [{ key: keyB, disposition: "endpoint" }] }
        : { restored: true, restoredKeys: [keyB], settledKeys: [], failures: [] };
    },
    wakeShared: async () => { wakes += 1; },
    onSafetyFailure: () => assert.fail("unexpected managed retry safety failure"),
    onError: () => undefined,
  });
  owner.recordFailure(keyA, "endpoint");
  owner.recordFailure(keyB, "endpoint");

  assert.deepEqual(
    await recoverManagedEndpointReady(owner, "endpoint-a", lease, async () => { fallbacks += 1; }),
    { recovery: "pending", sharedWake: "completed" },
  );
  assert.equal(wakes, 0);
  assert.deepEqual(
    await recoverManagedEndpointReady(owner, "endpoint-a", lease, async () => { fallbacks += 1; }),
    { recovery: "completed", sharedWake: "completed" },
  );
  assert.deepEqual(attempts, [[keyA, keyB], [keyB]]);
  assert.equal(wakes, 1);
  assert.equal(fallbacks, 1, "the pending endpoint failure still wakes unrelated shared work once");
  assert.deepEqual(
    await owner.endpointReady("endpoint-a", lease),
    { recovery: "none", sharedWake: "needed" },
    "both retained keys eventually clear",
  );
  await owner.stop();
});

test("restored-session downstream owners are isolated and operational reporting cannot throw", async () => {
  const calls: string[] = [];
  await wakeRestoredSessionOwners({
    relay: { endpointReady: async (_endpointId, lease) => {
      assert.equal(lease, undefined, "detached relay work must own a fresh endpoint lease");
      calls.push("relay");
      throw new Error("relay failed");
    } },
    observations: { endpointReady: async () => { calls.push("observations"); throw new Error("observation failed"); } },
    onError: (owner) => { calls.push(`error:${owner}`); },
  }, "endpoint-a");
  assert.deepEqual(calls, ["relay", "observations", "error:relay", "error:observations"]);

  let reports = 0;
  assert.doesNotThrow(() => reportOperationalSafely(() => {
    reports += 1;
    throw new Error("sink failed");
  }, { level: "warn", code: "background_task_failed", component: "session_observation" }));
  assert.equal(reports, 1);
});

test("classified operation retry is single-flight, capped, endpoint-scoped, and stopped safely", async () => {
  type Timer = { callback: () => void; delay: number; cleared: boolean };
  const timers: Timer[] = [];
  const timerApi = {
    setTimeout: (callback: () => void, delay: number) => {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer: Timer) => { timer.cleared = true; },
  };
  const ready = new Set(["endpoint-a"]);
  let passes = 0;
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const outcomes: OperationReconciliationPass[] = [
    {
      outcome: { attempted: true, transientRetry: true, waitingForEndpoint: false },
      transientTargets: new Map<string, OperationRecoveryTarget>([
        ["local-op", { policy: "local" }],
        ["a-op", { policy: "ready_endpoint", endpointId: "endpoint-a" }],
        ["b-op", { policy: "ready_endpoint", endpointId: "endpoint-b" }],
      ]),
    },
    { outcome: { attempted: true, transientRetry: false, waitingForEndpoint: true }, transientTargets: new Map() },
  ];
  const loop = createOperationReconciliationLoop({
    reconcileOnce: async () => {
      passes += 1;
      if (passes === 1) await firstBlocked;
      return outcomes.shift()!;
    },
    isEndpointReady: (endpointId) => ready.has(endpointId),
    timers: timerApi,
  });

  const running = loop.request();
  const joined = [loop.request(), loop.request(), loop.request()];
  releaseFirst();
  await Promise.all([running, ...joined]);
  assert.equal(passes, 2, "many concurrent wakes coalesce into one follow-up pass");
  assert.equal(timers.length, 0, "the final conclusive follow-up cancels an older retry intent");

  outcomes.push({
    outcome: { attempted: true, transientRetry: true, waitingForEndpoint: false },
    transientTargets: new Map([["a-op", { policy: "ready_endpoint", endpointId: "endpoint-a" }]]),
  });
  await loop.request();
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.delay, 1_000);
  ready.delete("endpoint-a");
  loop.endpointUnavailable("endpoint-a");
  assert.equal(timers[0]!.cleared, true);

  outcomes.push({ outcome: { attempted: true, transientRetry: false, waitingForEndpoint: false }, transientTargets: new Map() });
  ready.add("endpoint-a");
  await loop.endpointReady("endpoint-a");
  assert.equal(passes, 4);

  const stale = timers[0]!.callback;
  await loop.stop();
  stale();
  await Promise.resolve();
  assert.equal(passes, 4, "a stale timer callback cannot publish work after stop");
});

test("operation terminal waiters settle after reconciliation and reject on shutdown", async () => {
  const states = new Map<string, "uncertain" | "succeeded" | "failed">([
    ["success", "uncertain"],
    ["shutdown", "uncertain"],
  ]);
  let passes = 0;
  const loop = createOperationReconciliationLoop({
    reconcileOnce: async () => {
      passes += 1;
      states.set("success", "succeeded");
      return { outcome: { attempted: true, transientRetry: false, waitingForEndpoint: false }, transientTargets: new Map() };
    },
    isEndpointReady: () => true,
    operationState: (operationId) => states.get(operationId),
  });

  await Promise.all([loop.waitForTerminal("success"), loop.waitForTerminal("success")]);
  assert.equal(passes, 1);

  states.set("already-failed", "failed");
  await loop.waitForTerminal("already-failed");
  assert.equal(passes, 1, "an already terminal operation does not start another pass");

  const shutdown = loop.waitForTerminal("shutdown");
  await loop.stop();
  await assert.rejects(shutdown, /operation reconciliation stopped/u);
});

test("a canceled terminal waiter detaches without canceling exact durable recovery", async () => {
  const states = new Map<string, "uncertain" | "succeeded">([["create", "uncertain"]]);
  let passes = 0;
  const loop = createOperationReconciliationLoop({
    reconcileOnce: async () => {
      passes += 1;
      return {
        outcome: { attempted: false, transientRetry: false, waitingForEndpoint: true },
        transientTargets: new Map<string, OperationRecoveryTarget>([["create", { policy: "ready_endpoint", endpointId: "remote" }]]),
      };
    },
    isEndpointReady: () => false,
    operationState: (operationId) => states.get(operationId),
  });
  const abort = new AbortController();
  const waiting = loop.waitForTerminal("create", abort.signal);
  abort.abort(new Error("HTTP request closed"));
  await assert.rejects(waiting, /HTTP request closed/u);
  assert.equal(loop.recoveryOwns("create"), true, "request cancellation does not return durable ownership to an active handler");

  states.set("create", "succeeded");
  await loop.endpointReady("remote");
  assert.equal(passes >= 1, true);
  assert.equal(loop.recoveryOwns("create"), false);
  await loop.stop();
});

test("a thrown reconciliation pass retains its terminal waiter and retries", async () => {
  const scheduled: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  let state: "uncertain" | "succeeded" = "uncertain";
  let passes = 0;
  const loop = createOperationReconciliationLoop({
    reconcileOnce: async () => {
      passes += 1;
      if (passes === 1) throw new Error("temporary reconciliation failure");
      state = "succeeded";
      return { outcome: { attempted: true, transientRetry: false, waitingForEndpoint: false }, transientTargets: new Map() };
    },
    isEndpointReady: () => true,
    operationState: () => state,
    timers: {
      setTimeout: (callback, delay) => { const timer = { callback, delay, cleared: false }; scheduled.push(timer); return timer; },
      clearTimeout: (timer: { cleared: boolean }) => { timer.cleared = true; },
    },
  });

  const waiting = loop.waitForTerminal("create");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loop.recoveryOwns("create"), true);
  assert.equal(scheduled[0]?.delay, 1_000);
  loop.endpointUnavailable("remote");
  assert.equal(scheduled[0]?.cleared, false, "endpoint pruning cannot cancel the only retry after a thrown pass");
  scheduled[0]!.callback();
  await waiting;
  assert.equal(passes, 2);
  assert.equal(loop.recoveryOwns("create"), false);
  await loop.stop();
});

test("operation retry backoff is capped at thirty seconds", async () => {
  const scheduled: Array<{ callback: () => void; delay: number }> = [];
  const loop = createOperationReconciliationLoop({
    reconcileOnce: async () => ({
      outcome: { attempted: true, transientRetry: true, waitingForEndpoint: false },
      transientTargets: new Map([["local", { policy: "local" }]]),
    }),
    isEndpointReady: () => false,
    timers: {
      setTimeout: (callback, delay) => { const timer = { callback, delay }; scheduled.push(timer); return timer; },
      clearTimeout: () => undefined,
    },
  });
  await loop.request();
  const expected = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (let index = 0; index < expected.length; index += 1) {
    assert.equal(scheduled[index]!.delay, expected[index]);
    if (index + 1 < expected.length) {
      scheduled[index]!.callback();
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
  }
  await loop.stop();
});

test("worker terminal reconciliation runs outside its endpoint lease after relay projection", async () => {
  const lease: EndpointWorkLease = { endpointId: "endpoint-a", lifecycleGeneration: 1, endpointGeneration: 1, leaseId: "terminal" };
  const seen: string[] = [];
  let leaseHeld = false;
  await processWorkerTerminalNotification({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => {
      seen.push("lease:acquired");
      leaseHeld = true;
      try { return await run(lease); }
      finally { leaseHeld = false; seen.push("lease:released"); }
    } },
    relay: { handleNotification: async () => { seen.push("relay"); return "retry" as const; } },
    reconcileOperations: async () => { assert.equal(leaseHeld, false); seen.push("operations"); },
  }, "endpoint-a", "turn/completed", { threadId: "thread-a", turn: { id: "turn-a" } });
  assert.deepEqual(seen, ["lease:acquired", "relay", "lease:released", "operations"]);

  seen.length = 0;
  await assert.rejects(processWorkerTerminalNotification({
    endpoints: { withReadyWorkLease: async (_endpointId, run) => {
      seen.push("lease:acquired");
      leaseHeld = true;
      try { return await run(lease); }
      finally { leaseHeld = false; seen.push("lease:released"); }
    } },
    relay: { handleNotification: async () => { seen.push("relay"); throw new Error("retry"); } },
    reconcileOperations: async () => { assert.equal(leaseHeld, false); seen.push("operations"); },
  }, "endpoint-a", "turn/completed", { threadId: "thread-a", turn: { id: "turn-a" } }), /retry/u);
  assert.deepEqual(seen, ["lease:acquired", "relay", "lease:released", "operations"]);
});

test("tool settlement requests explicit operation recovery", async () => {
  let requests = 0;
  const requested = requestOperationRecoveryForAttempt({
    listRecoverable: () => [{ attemptId: "attempt-a" }] as never,
  }, "attempt-a", async () => { requests += 1; });
  const skipped = requestOperationRecoveryForAttempt({
    listRecoverable: () => [{ attemptId: "attempt-a" }] as never,
  }, "attempt-b", async () => { requests += 1; });
  await Promise.resolve();
  assert.equal(requested, true);
  assert.equal(skipped, false);
  assert.equal(requests, 1);
});

test("assistant terminal tool settlement restarts on timeout and reconciles only after settlement", async () => {
  const timedOut: string[] = [];
  assert.equal(await settleAssistantTerminalTools({
    fenceTools: async () => { timedOut.push("fence"); return "timed_out"; },
    reconcileOperations: async () => { timedOut.push("operations"); },
    requestRestartOnce: () => { timedOut.push("restart"); },
  }), false);
  assert.deepEqual(timedOut, ["fence", "restart"]);

  const settled: string[] = [];
  assert.equal(await settleAssistantTerminalTools({
    fenceTools: async () => { settled.push("fence"); return "settled"; },
    reconcileOperations: async () => { settled.push("operations"); },
    requestRestartOnce: () => { settled.push("restart"); },
  }), true);
  assert.deepEqual(settled, ["fence", "operations"]);
});

test("a full assistant completion is authoritative without a history read", async () => {
  const notification = {
    id: "turn",
    status: "completed",
    itemsView: "full",
    items: [{ type: "agentMessage", id: "final", text: "answer", phase: "final_answer" }],
  };
  let reads = 0;

  const resolved = await resolveAssistantTerminalTurn(notification, async () => {
    reads += 1;
    return [{ id: "turn", status: "completed", itemsView: "full", items: [] }];
  });

  assert.equal(resolved, notification);
  assert.equal(reads, 0);
});

test("assistant terminal commit resolves from history and commits once", async () => {
  const notification = {
    id: "turn-current", status: "completed", itemsView: "summary",
    items: [{ type: "agentMessage", id: "final", text: "answer", phase: "final_answer" }],
  };
  const readTurns = async () => [{ ...notification, itemsView: "full" }];

  await assert.rejects(commitAssistantTerminalFinals(notification, readTurns, () => {
    throw new Error("outbox failed");
  }), /outbox failed/u);

  let body = "";
  await commitAssistantTerminalFinals(notification, readTurns, (turn) => {
    body = String(turn.items.find((item) => item.type === "agentMessage")?.text);
  });
  assert.equal(body, "answer");
});

test("only authoritative history that retains observed items can enrich a partial assistant completion", async () => {
  const notification = { id: "turn", status: "completed", itemsView: "summary", items: [] };
  const full = {
    id: "turn",
    status: "completed",
    itemsView: "full",
    items: [{ type: "agentMessage", id: "final", text: "answer", phase: "final_answer" }],
  };
  assert.equal(await resolveAssistantTerminalTurn(notification, async () => [full]), full);

  const degraded = { id: "turn", status: "completed", itemsView: "full", items: [] };
  const richerNotification = { ...notification, items: [{ type: "agentMessage", id: "partial", text: "kept", phase: "final_answer" }] };
  assert.equal(await resolveAssistantTerminalTurn(
    richerNotification,
    async () => [degraded],
  ), richerNotification);
  assert.equal(await resolveAssistantTerminalTurn(notification, async () => [
    { id: "other", status: "completed", itemsView: "full", items: full.items },
  ]), notification);
  assert.equal(await resolveAssistantTerminalTurn(notification, async () => { throw new Error("history unavailable"); }), notification);
});

test("an authoritative legacy summary can supply a missing assistant final", async () => {
  const notification = { id: "turn", status: "completed", itemsView: "notLoaded", items: [] };
  const summary = {
    id: "turn",
    status: "completed",
    itemsView: "summary",
    items: [
      { type: "userMessage", id: "user", clientId: "qiyan:attempt:1" },
      { type: "agentMessage", id: "final", text: "answer", phase: "final_answer" },
    ],
  };

  assert.equal(await resolveAssistantTerminalTurn(notification, async () => [summary]), summary);
});

test("a legacy summary merges its final with live tool evidence", async () => {
  type Terminal = { id: string; status: string; itemsView: string; items: Array<Record<string, unknown>> };
  const tool = { type: "mcpToolCall", id: "tool", status: "completed" };
  const notification: Terminal = { id: "turn", status: "completed", itemsView: "notLoaded", items: [tool] };
  const summary: Terminal = {
    id: "turn",
    status: "completed",
    itemsView: "summary",
    items: [
      { type: "userMessage", id: "user", clientId: "qiyan:attempt:1" },
      { type: "agentMessage", id: "final", text: "answer", phase: "final_answer" },
    ],
  };

  const resolved = await resolveAssistantTerminalTurn(notification, async () => [summary]);
  assert.deepEqual(resolved.items, [...summary.items, tool]);
});

test("assistant native recovery rethrows every captured failure and synthesizes only an absent one", () => {
  const controlled = new AppError("OPERATION_UNCERTAIN", "controlled failure");
  const transport = new Error("wire closed");
  assert.throws(() => throwAssistantNativeRecoveryFailure(controlled), (error) => error === controlled);
  assert.throws(() => throwAssistantNativeRecoveryFailure(transport), (error) => error === transport);
  assert.throws(() => throwAssistantNativeRecoveryFailure(undefined), (error) =>
    error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE" && error.message === "assistant native recovery snapshot is unavailable");
});

test("assistant uncertainty is preserved even while the endpoint still reports ready", () => {
  assert.equal(isUncertainAssistantTransportFailure(new AppError("OPERATION_UNCERTAIN", "shutdown"), "ready"), true);
  assert.equal(isUncertainAssistantTransportFailure(new Error("ordinary failure"), "ready"), false);
  assert.equal(isUncertainAssistantTransportFailure(new Error("transport failed"), "unavailable"), true);
});

test("assistant terminal failure reports always request one coalesced recovery wake", async () => {
  let wakeScheduled = false;
  let recoveries = 0;
  const dispatcher = {
    requestRecovery: () => {
      if (wakeScheduled) return;
      wakeScheduled = true;
      queueMicrotask(() => { recoveries += 1; });
    },
  };
  const reports: string[] = [];

  reportAssistantTerminalFailure(dispatcher, () => { reports.push("assistant notification"); });
  assert.throws(() => reportAssistantTerminalFailure(dispatcher, () => {
    reports.push("deferred assistant terminal");
    throw new Error("reporter failed");
  }), /reporter failed/u);
  await Promise.resolve();

  assert.deepEqual(reports, ["assistant notification", "deferred assistant terminal"]);
  assert.equal(recoveries, 1);
});

test("assistant notification failure before dispatcher construction still reports safely", () => {
  const reports: string[] = [];
  assert.doesNotThrow(() => reportAssistantTerminalFailure(undefined, () => {
    reports.push("assistant notification");
  }));
  assert.deepEqual(reports, ["assistant notification"]);
});

test("endpoint lifecycle recovery checkpoints keep a known phase and identity, and tolerate new fields", () => {
  const checkpoint = { endpoint: "devbox", phase: "runtime_started", identity: { kind: "ssh", token: "a".repeat(32), pid: 10, linuxStartTime: "20", processGroupId: 10 } };
  assert.deepEqual(parseEndpointLifecycleCheckpoint(checkpoint), checkpoint);
  // A field a later build added must not make the whole receipt unparseable. The recovery branch
  // silently skips a row it cannot parse, which leaves it unresolved forever and fences every later
  // lifecycle action on that endpoint — and two instances share this ledger, so a strict allowlist
  // here is a wedge waiting for the next deploy.
  assert.deepEqual(parseEndpointLifecycleCheckpoint({ ...checkpoint, forced: true }), checkpoint);
  // `destroyed` is accepted before anything writes it, and means to an older instance exactly what
  // it means to a newer one: the runtime is gone, so recovery is a plain start.
  assert.deepEqual(
    parseEndpointLifecycleCheckpoint({ ...checkpoint, phase: "destroyed" }),
    { ...checkpoint, phase: "destroyed" },
  );
  assert.equal(recoverablePhase("destroyed"), "runtime_stopped");
  for (const phase of ["draining", "idle_proven", "runtime_stopped", "runtime_started"] as const) {
    assert.equal(recoverablePhase(phase), phase, "a phase this build understands is unchanged");
  }
  assert.equal(parseEndpointLifecycleCheckpoint({ ...checkpoint, phase: "unknown" }), undefined);
  assert.equal(parseEndpointLifecycleCheckpoint({ ...checkpoint, identity: { ...checkpoint.identity, token: "bad" } }), undefined);
  // A daemonless (Claude) endpoint checkpoints with no identity; the parse must accept it
  // (else the recovery strands the op and locks out the endpoint's lifecycle operations).
  assert.deepEqual(parseEndpointLifecycleCheckpoint({ endpoint: "claude-local", phase: "draining" }), { endpoint: "claude-local", phase: "draining" });
});

test("removal recovery follows the checkpointed mapping generation across crash windows and nickname reuse", () => {
  const saved = { endpoint: "local", thread_id: "t1", project_dir: "/project", mapping_id: "mapping-old", lifecycle_state: "managed" as const };
  assert.equal(removalRecoveryDecision("unadopt_session", { ...saved, step: "prepared" }, { ...saved, lifecycle_state: "managed" }), "no_effect");
  assert.equal(removalRecoveryDecision("unadopt_session", { ...saved, step: "prepared" }, { ...saved, lifecycle_state: "unadopting" }), "reconcile");
  assert.equal(removalRecoveryDecision("archive_session", { ...saved, step: "prepared" }, { ...saved, lifecycle_state: "unadopting" }), "no_effect");
  assert.equal(removalRecoveryDecision("archive_session", { ...saved, step: "prepared" }, undefined), "no_effect");
  const archiveIntent = { ...saved, lifecycle_state: "archiving" as const, step: "transition_intent" };
  assert.equal(removalRecoveryDecision("archive_session", archiveIntent, { ...saved, lifecycle_state: "managed" }), "no_effect");
  assert.equal(removalRecoveryDecision("archive_session", archiveIntent, undefined), "succeeded");
  const archived = { ...saved, lifecycle_state: "archiving" as const, step: "transitioned" };
  assert.equal(removalRecoveryDecision("archive_session", archived, { ...saved, lifecycle_state: "archiving" }), "reconcile");
  assert.equal(removalRecoveryDecision("archive_session", archived, undefined), "succeeded");
  assert.equal(removalRecoveryDecision("archive_session", archived, { ...saved, mapping_id: "mapping-new", lifecycle_state: "managed" }), "succeeded");
  assert.equal(removalRecoveryDecision("archive_session", undefined, undefined), "no_effect");
});

test("production chat history resolves the immutable assistant-attempt binding", async () => {
  const binding = { adapterId: "slack", conversationKey: "slack:T1:dm:D1", destination: { workspaceId: "T1", channelId: "D1" } } as const;
  const seen: unknown[] = [];
  const registry = new ChatAdapterRegistry([{
    delivery: { id: "slack", sendMessage: async () => ({ ok: true }) },
    history: { getHistory: async (actualBinding, request) => { seen.push({ actualBinding, request }); return { messages: [] }; } },
  }]);
  const action = createChatHistoryAction(
    () => registry,
    (attemptId) => { assert.equal(attemptId, "attempt-1"); return binding; },
    async () => { throw new Error("small history must stay inline"); },
  );
  assert.deepEqual(await action({ scope: "channel", count: 5 }, { attemptId: "attempt-1" }), { messages: [] });
  assert.deepEqual(seen, [{ actualBinding: binding, request: { scope: "channel", count: 5 } }]);
});

test("production chat history and Slack search spill large results before returning to QiYan", async () => {
  const large = Array.from({ length: 1_001 }, (_, index) => `word${index}`).join(" ");
  const binding = { adapterId: "slack", conversationKey: "slack:T1:dm:D1", destination: { workspaceId: "T1", channelId: "D1" } } as const;
  const registry = new ChatAdapterRegistry([{
    delivery: { id: "slack", sendMessage: async () => ({ ok: true }) },
    history: { getHistory: async () => ({ messages: [{ text: large }] }) },
  }]);
  const stored: unknown[] = [];
  const write = async (value: unknown) => { stored.push(value); return `/private/result-${stored.length}.json`; };

  const history = await createChatHistoryAction(() => registry, () => binding, write)(
    { scope: "conversation", count: 100 }, { attemptId: "attempt" },
  );
  const searchCalls: unknown[][] = [];
  const search = await createSlackSearchAction(
    () => ({ search: async (...args: unknown[]) => { searchCalls.push(args); return { order: "relevance", results: [{ kind: "message", text: large }] }; } }),
    write,
  )({ query: "project", channel_id: "C777" });

  assert.equal(stored.length, 2);
  assert.deepEqual(searchCalls, [["project", undefined, undefined, "C777"]]);
  for (const [index, result] of [history, search].entries()) {
    assert.equal((result as any).storage, "file");
    assert.equal((result as any).path, `/private/result-${index + 1}.json`);
    assert.match((result as any).warning, /large result.*saved.*read.*file/i);
    assert.doesNotMatch(JSON.stringify(result), /word1000/u);
  }
});

test("production relay work reuses the identical existing endpoint lease", async () => {
  const existing: EndpointWorkLease = { endpointId: "devbox", lifecycleGeneration: 3, endpointGeneration: 4, leaseId: "relay-existing" };
  const replacement: EndpointWorkLease = { endpointId: "devbox", lifecycleGeneration: 9, endpointGeneration: 9, leaseId: "must-not-replace" };
  const seen: unknown[] = [];
  const result = await withRelayEndpointWorkLease({
    runWithWorkLease: async (endpointId, actual, run) => {
      seen.push({ method: "existing", endpointId, actual });
      return run(actual);
    },
    withReadyWorkLease: async (endpointId, run) => {
      seen.push({ method: "ready", endpointId });
      return run(replacement);
    },
  }, "devbox", existing, async (actual) => {
    assert.equal(actual, existing);
    return "classified";
  });

  assert.equal(result, "classified");
  assert.deepEqual(seen, [{ method: "existing", endpointId: "devbox", actual: existing }]);
});

test("production shutdown drains blocked relay work before endpoint teardown", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const seen: string[] = [];
  const app = composeApp([
    {
      name: "endpoint",
      start: async () => undefined,
      stop: async () => { seen.push("endpoint"); },
    },
    {
      name: "reconciliation",
      start: async () => undefined,
      stop: () => stopRelayRecovery(
        { stop: async () => { seen.push("relay:start"); await blocked; seen.push("relay:end"); } },
        { stop: async () => { seen.push("observations"); } },
        async () => { seen.push("dashboard"); },
      ),
    },
  ]);
  await app.start();
  const stopping = app.stop();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.deepEqual(seen, ["observations", "relay:start"]);
  release();
  await stopping;
  assert.deepEqual(seen, ["observations", "relay:start", "relay:end", "dashboard", "endpoint"]);
});

test("shutdown drains idle completion recovery while the relay is still live", async () => {
  let relayStopped = false;
  const seen: string[] = [];

  await stopRecoveryOwnerSet({
    observations: { stop: async () => {
      seen.push("observations");
      assert.equal(relayStopped, false);
      seen.push("idle-terminal-recovery");
    } },
    relay: { stop: async () => { relayStopped = true; seen.push("relay"); } },
  });

  assert.deepEqual(seen, ["observations", "idle-terminal-recovery", "relay"]);
});

test("production shutdown drains live ready recovery before every owner and endpoint", async () => {
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const seen: string[] = [];
  const readyBuffer = createEndpointReadyBuffer({
    recover: async () => {
      seen.push("ready:start");
      signalStarted();
      await blocked;
      seen.push("ready:end");
    },
  });
  await readyBuffer.acceptAndDrain();
  const app = composeApp([
    { name: "endpoint", start: async () => undefined, stop: async () => { seen.push("endpoint"); } },
    {
      name: "recovery-owners",
      start: async () => undefined,
      stop: () => stopRecoveryOwnerSet({
        ready: readyBuffer,
        managed: { stop: async () => { seen.push("managed"); } },
        operations: { stop: async () => { seen.push("operations"); } },
        dispatcher: { stop: async () => { seen.push("dispatcher"); } },
        relay: { stop: async () => { seen.push("relay"); } },
        observations: { stop: async () => { seen.push("observations"); } },
      }),
    },
  ]);
  await app.start();
  const live = readyBuffer.ready("devbox");
  assert.ok(live);
  await started;
  const stopping = app.stop();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.deepEqual(seen, ["ready:start"]);
  assert.equal(readyBuffer.ready("other"), undefined, "shutdown rejects new ready work");
  release();
  await live;
  await stopping;
  assert.deepEqual(seen, ["ready:start", "ready:end", "managed", "observations", "relay", "operations", "dispatcher", "endpoint"]);
});

test("assistant startup failure drains every recovery owner before endpoint teardown", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const seen: string[] = [];
  const app = composeApp([
    { name: "endpoint", start: async () => undefined, stop: async () => { seen.push("endpoint"); } },
    {
      name: "recovery-owners",
      start: async () => undefined,
      stop: () => stopRecoveryOwnerSet({
        managed: { stop: async () => { seen.push("managed"); } },
        operations: { stop: async () => { seen.push("operations:start"); await blocked; seen.push("operations:end"); } },
        dispatcher: { stop: async () => { seen.push("dispatcher"); } },
        relay: { stop: async () => { seen.push("relay"); } },
        observations: { stop: async () => { seen.push("observations"); } },
        finishDashboard: async () => { seen.push("dashboard"); },
      }),
    },
    { name: "assistant", start: async () => { throw new Error("startup failed"); }, stop: async () => undefined },
  ]);
  const starting = app.start();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.deepEqual(seen, ["managed", "observations", "relay", "operations:start"]);
  release();
  await assert.rejects(starting);
  assert.deepEqual(seen, ["managed", "observations", "relay", "operations:start", "operations:end", "dispatcher", "dashboard", "endpoint"]);
});

test("recovery-owner cleanup settles later owners after an earlier cleanup fails", async () => {
  const seen: string[] = [];
  await assert.rejects(stopRecoveryOwnerSet({
    operations: { stop: async () => { seen.push("operations"); throw new Error("operation cleanup failed"); } },
    dispatcher: { stop: async () => { seen.push("dispatcher"); } },
    relay: { stop: async () => { seen.push("relay"); throw new Error("relay cleanup failed"); } },
    observations: { stop: async () => { seen.push("observations"); } },
    finishDashboard: async () => { seen.push("dashboard"); },
  }), /relay cleanup failed/u);
  assert.deepEqual(seen, ["observations", "relay", "operations", "dispatcher", "dashboard"]);
});

test("lifecycle reconciliation supplies per-session failure isolation to both phases", async () => {
  const seen: unknown[] = [];
  const onError = async () => undefined;
  await reconcileLifecycleTransitions({
    reconcileAdopting: async (options) => { seen.push(options); },
    reconcileRemovals: async (options) => { seen.push(options); },
  }, onError);
  assert.deepEqual(seen, [{ onError }, { onError }]);
});

test("managed recovery selects unavailable sessions when requested", () => {
  assert.equal(managedSessionNeedsRecovery({ managementState: "unavailable" }, true), true);
  assert.equal(managedSessionNeedsRecovery({ managementState: "managed" }, true), false);
  assert.equal(managedSessionNeedsRecovery(undefined, true), false);
  assert.equal(managedSessionNeedsRecovery({ managementState: "managed" }, false), true);
});

// The ledger half of releasing a session whose host is gone. The reported symptom was the operation
// settling as "durable removal transition was not committed" while the session stayed registered,
// so what matters is that a completed local release settles SUCCEEDED, and an interrupted one is
// retired as no-effect rather than left to fence the endpoint it could not reach.
test("a release performed without the endpoint settles from its own checkpoints", async () => {
  const identity = { nickname: "worker", endpoint: "ptyche02", thread_id: "thread-1", project_dir: "/p", mapping_id: "mapping-1" };
  const decide = async (receipt: Record<string, unknown>, current: unknown) => {
    let succeeded = 0, failed = 0, endpointCalls = 0;
    const operation = { id: "op", kind: "unadopt_session", args: { nickname: "worker" }, receipt } as const;
    const decision = await recoverRemovalOperation({
      operation: operation as never,
      registry: { get: () => current } as never,
      lifecycle: { reconcileRemoval: async () => { endpointCalls += 1; } } as never,
      succeed: async () => { succeeded += 1; },
      failNoEffect: () => { failed += 1; },
    });
    return { decision, succeeded, failed, endpointCalls };
  };

  // Completed: the mapping is gone, and the release wrote `removed` without ever reaching the host.
  assert.deepEqual(
    await decide({ ...identity, lifecycle_state: "unadopting", step: "removed" }, undefined),
    { decision: "succeeded", succeeded: 1, failed: 0, endpointCalls: 0 },
  );

  // Interrupted mid-release. Removal is a single durable write, so the session is still `managed`
  // with only the intent checkpoint -- retired as no-effect, which is what keeps it from fencing
  // every later restart of an endpoint that is already unreachable.
  assert.deepEqual(
    await decide({ ...identity, lifecycle_state: "managed", step: "transition_intent" },
      { ...identity, lifecycle_state: "managed" }),
    { decision: "no_effect", succeeded: 0, failed: 1, endpointCalls: 0 },
  );
});

// Two sessions parking together on one endpoint is the ordinary shape -- it is what 2026-08-22
// looked like -- and the report was emitted from inside the loop over failures, so it named
// whichever session happened to fail first and nothing at all about the other.
test("a batch that parks two sessions reports both, with the reason behind them", async () => {
  const lease = { endpointId: "prenyx", endpointGeneration: 1 } as never;
  const first = managedRetryKey("prenyx", "thread-1", "mapping-1");
  const second = managedRetryKey("prenyx", "thread-2", "mapping-2");
  const seen: Array<{ endpointId: string; keys: readonly string[]; reason: string }> = [];
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId: string, run: (lease: never) => unknown) => run(lease) } as never,
    isLeaseCurrent: () => true,
    recover: async (_endpointId: string, keys: readonly ManagedRetryKey[]) => ({
      restored: false,
      restoredKeys: [],
      settledKeys: [],
      failures: keys.map((key) => ({ key, disposition: "permanent" as const, reason: "session_busy" })),
    }),
    wakeShared: async () => undefined,
    onSafetyFailure: ({ endpointId, keys, reason }) => {
      seen.push({ endpointId, keys: [...keys], reason });
    },
    onError: () => undefined,
  });

  owner.recordFailure(first, "endpoint");
  owner.recordFailure(second, "endpoint");
  await owner.endpointReady("prenyx", lease);
  await owner.stop();

  assert.equal(seen.length, 1, "the park is reported once per endpoint per episode");
  assert.equal(seen[0]?.endpointId, "prenyx", "the report names the endpoint");
  assert.deepEqual([...(seen[0]?.keys ?? [])].sort(), [first, second].sort(),
    "and every session that stopped recovering, not just the first one to fail");
  assert.equal(seen[0]?.reason, "session_busy",
    "and why -- the owner classifies dispositions but never sees the error behind them");
});

// Everything the remote app-server rejects arrives as JsonRpcResponseError with code -32600, so
// the class alone would make every remote park read identically -- which is the state this ends.
test("a park reason distinguishes the remote failures that actually park sessions", () => {
  const rpc = (message: string): unknown => new JsonRpcResponseError(-32600, message);
  assert.equal(parkReasonToken(rpc("thread-store conflict: already has an active writer")), "thread_writer_locked");
  assert.equal(parkReasonToken(rpc("no rollout found for thread id 0199")), "thread_no_rollout");
  assert.equal(parkReasonToken(rpc("thread not loaded: 0199")), "thread_not_loaded");
  assert.equal(parkReasonToken(rpc("something new upstream")), "rpc_error_32600",
    "an unrecognized rejection still says more than the class name");
  assert.equal(parkReasonToken(new AppError("SESSION_BUSY", "busy")), "session_busy");
  assert.equal(parkReasonToken(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), "econnreset",
    "node system errors carry name \"Error\" and would otherwise be indistinguishable");
});

// The operational log replaces anything outside [a-z0-9_-] with "unknown", and `name` is a
// writable string, so the alphabet is checked rather than assumed.
test("a park reason that is not a renderable token degrades to unknown_error", () => {
  assert.equal(parkReasonToken(Object.assign(new Error("x"), { name: "Weird Name!" })), "unknown_error");
  assert.equal(parkReasonToken(Object.assign(new Error("x"), { name: "" })), "unknown_error");
  assert.equal(parkReasonToken(Object.assign(new Error("x"), { name: `E${"x".repeat(80)}` })), "unknown_error");
  assert.equal(parkReasonToken("not an error"), "unknown_error");
});

// A lease failure parks every pending session, but the caller applies it one stage at a time and
// the report is deduplicated per endpoint -- so counting the first stage alone understates the
// park on the one path where no per-session notice is issued and the event is all there is.
// Driven through the retry timer because that is the only production caller that arrives without
// a lease, and so the only one that reaches the two-stage catch.
test("one failure split across stages reports every session it parked", async () => {
  type Timer = { callback: () => void; cleared: boolean };
  const timers: Timer[] = [];
  const lease: EndpointWorkLease = {
    endpointId: "prenyx", lifecycleGeneration: 1, endpointGeneration: 2, leaseId: "park-split",
  };
  const first = managedRetryKey("prenyx", "thread-1", "mapping-1");
  const second = managedRetryKey("prenyx", "thread-2", "mapping-2");
  const seen: Array<readonly string[]> = [];
  let leaseAvailable = true;
  const owner = createManagedSessionRecoveryOwner({
    endpoints: {
      withReadyWorkLease: async (_endpointId, run) => {
        if (!leaseAvailable) throw new AppError("SESSION_BUSY", "endpoint lease refused");
        return run(lease);
      },
    },
    isLeaseCurrent: () => true,
    recover: async (_endpointId, keys) => ({
      restored: true,
      restoredKeys: keys.filter((key) => key === first),
      settledKeys: [],
      failures: keys.filter((key) => key !== first).map((key) => ({ key, disposition: "retry" as const })),
    }),
    // Timing out leaves `first` pending at stage "shared" instead of settling it, which is what
    // splits this failure across two stages.
    wakeShared: async () => { throw new RpcRequestTimeoutError("thread/read"); },
    onSafetyFailure: ({ keys }) => { seen.push([...keys]); },
    onError: () => undefined,
    timers: {
      setTimeout: (callback) => {
        const timer = { callback, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer: Timer) => { timer.cleared = true; },
    },
    retryMs: 50,
  });

  owner.recordFailure(first, "endpoint");
  owner.recordFailure(second, "endpoint");
  await owner.endpointReady("prenyx", lease);

  leaseAvailable = false;
  const scheduled = timers.find((timer) => !timer.cleared);
  assert.ok(scheduled, "the sessions left pending are scheduled for retry");
  scheduled.callback();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  await owner.stop();

  assert.equal(seen.length, 1, "the park is reported once");
  assert.deepEqual([...(seen[0] ?? [])].sort(), [first, second].sort(),
    "covering both stages, not just the one that happened to be applied first");
});

// One reason attributed to several sessions is a claim about sessions that may have parked for a
// different reason entirely.
test("a batch parking sessions for different reasons does not attribute one reason to all", async () => {
  const lease = { endpointId: "prenyx", endpointGeneration: 1 } as never;
  const first = managedRetryKey("prenyx", "thread-1", "mapping-1");
  const second = managedRetryKey("prenyx", "thread-2", "mapping-2");
  const reasons: string[] = [];
  const owner = createManagedSessionRecoveryOwner({
    endpoints: { withReadyWorkLease: async (_endpointId: string, run: (lease: never) => unknown) => run(lease) } as never,
    isLeaseCurrent: () => true,
    recover: async (_endpointId: string, keys: readonly ManagedRetryKey[]) => ({
      restored: false,
      restoredKeys: [],
      settledKeys: [],
      failures: keys.map((key, index) => ({
        key,
        disposition: "permanent" as const,
        reason: index === 0 ? "thread_writer_locked" : "session_busy",
      })),
    }),
    wakeShared: async () => undefined,
    onSafetyFailure: ({ reason }) => { reasons.push(reason); },
    onError: () => undefined,
  });

  owner.recordFailure(first, "endpoint");
  owner.recordFailure(second, "endpoint");
  await owner.endpointReady("prenyx", lease);
  await owner.stop();

  assert.deepEqual(reasons, ["mixed"], "two different reasons cannot be reported as either one");
});

// The identity a failed lifecycle action is compared against must be the one it set out to STOP.
// A restart's last checkpoint carries the replacement instead, and comparing against that one
// would report "the runtime was not stopped" about a runtime that had just been replaced.
test("a lifecycle identity watch keeps the runtime the action set out to stop", () => {
  const stopping = { kind: "ssh" as const, token: "a".repeat(32), pid: 10, linuxStartTime: "20", processGroupId: 10 };
  const replacement = { ...stopping, token: "b".repeat(32) };
  const watch = lifecycleIdentityWatch();
  assert.equal(watch.identity(), undefined);
  assert.equal(watch.stopped(), false);
  watch.observe({ phase: "draining", identity: stopping });
  watch.observe({ phase: "runtime_stopped", identity: stopping });
  watch.observe({ phase: "runtime_started", identity: replacement });
  assert.deepEqual(watch.identity(), stopping);
  assert.equal(watch.stopped(), true);

  // Selected by phase, not by arrival: the restart branch that runs on an endpoint already
  // disconnected writes `runtime_started` and NOTHING else, so a watch that merely took the first
  // identity it was handed would adopt the replacement and then report that the replacement had
  // not been stopped.
  const onlyStarted = lifecycleIdentityWatch();
  assert.equal(onlyStarted.checkpointed(), false);
  onlyStarted.observe({ phase: "runtime_started", identity: replacement });
  assert.equal(onlyStarted.identity(), undefined, "a replacement is never the stop target");
  assert.equal(onlyStarted.stopped(), false);
  // Counted all the same. A checkpoint that named no stop target is still a checkpoint, and it is
  // the ABSENCE of one that proves nothing was stopped -- a forced action on an unreachable host
  // writes `draining` with no identity, and must not be mistaken for having written nothing.
  assert.equal(onlyStarted.checkpointed(), true);

  // A forced teardown destroys by location; `destroyed` means the old runtime is gone too.
  const forced = lifecycleIdentityWatch();
  forced.observe({ phase: "destroyed", identity: stopping });
  assert.deepEqual(forced.identity(), stopping);
  assert.equal(forced.stopped(), true);

  // Nothing to compare against is left empty rather than guessed: a daemonless endpoint
  // checkpoints without an identity, and a value that will not parse is not a comparison.
  const empty = lifecycleIdentityWatch();
  empty.observe({ phase: "draining" });
  empty.observe({ phase: "draining", identity: { kind: "ssh", pid: "ten" } });
  empty.observe(undefined);
  assert.equal(empty.identity(), undefined);
});

test("a failed lifecycle action settles on what was observed, never on uncertainty", () => {
  const identity = { kind: "ssh" as const, token: "a".repeat(32), pid: 4103736, linuxStartTime: "20", processGroupId: 10 };
  const cause = new AppError("ENDPOINT_UNAVAILABLE", "ssh exited 255");

  const intact = settledLifecycleFailure("restart", "polyphe", { outcome: "intact", identity }, cause);
  assert.equal(intact.code, "ENDPOINT_UNAVAILABLE");
  assert.match(intact.message, /was not stopped \(pid 4103736 is still serving\): ssh exited 255/u);
  assert.equal(observedOutcome(intact), "no_effect");
  assert.equal(intact.cause, cause, "the original throw site must survive the rebuild");

  const blind = settledLifecycleFailure("disconnect", "polyphe",
    { outcome: "unobservable", reason: "the endpoint holds no runtime to ask" }, cause);
  assert.match(blind.message, /could not be observed \(the endpoint holds no runtime to ask\), so retry it or check the host/u);
  assert.equal(observedOutcome(blind), "unknown_on_host",
    "an unreachable endpoint is told what is unknown, and is still given a terminal answer");
  // Neither verdict is OPERATION_UNCERTAIN: that code is what the ledger says when nothing looked.
  assert.notEqual(blind.code, "OPERATION_UNCERTAIN");
});

// The decision the handlers take on a thrown lifecycle action. Settling is the point of the
// change, but settling everything would be a different bug: a row that still owes work is what
// keeps the reconciliation pass coming back to finish it.
test("a lifecycle failure settles only when nothing is still owed on the host", () => {
  const identity = { kind: "ssh" as const, token: "a".repeat(32), pid: 10, linuxStartTime: "20", processGroupId: 10 };
  const other = { ...identity, token: "b".repeat(32) };

  // The host was reached and reported no runtime: the stop landed and the start did not. Settling
  // that would strand the endpoint runtime-less, because recovery is the only thing that finishes
  // it and recovery only sees unsettled rows.
  assert.deepEqual(lifecycleFailureDisposition("restart", { outcome: "stopped" }, true), { disposition: "recoverable" });
  assert.deepEqual(lifecycleFailureDisposition("disconnect", { outcome: "stopped" }, true), { disposition: "recoverable" });

  // A different live runtime is this call's doing only if this call stopped the old one. Several
  // bot instances share these endpoints, so without that the restart refused at its own idle
  // proof would claim a peer's success.
  assert.deepEqual(lifecycleFailureDisposition("restart", { outcome: "replaced", identity: other }, true), { disposition: "completed" });
  assert.deepEqual(lifecycleFailureDisposition("restart", { outcome: "replaced", identity: other }, false), { disposition: "recoverable" });
  // For a disconnect a live runtime is the opposite of the postcondition, whoever started it.
  assert.deepEqual(lifecycleFailureDisposition("disconnect", { outcome: "replaced", identity: other }, true), { disposition: "recoverable" });

  for (const kind of ["restart", "disconnect"] as const) {
    assert.deepEqual(lifecycleFailureDisposition(kind, { outcome: "intact", identity }, false),
      { disposition: "settled", observation: { outcome: "intact", identity } });
    assert.deepEqual(lifecycleFailureDisposition(kind, { outcome: "unobservable", reason: "gone" }, true),
      { disposition: "settled", observation: { outcome: "unobservable", reason: "gone" } });
  }
});

// The gate in front of the observation. It exists to protect ONE proof -- an action that wrote no
// checkpoint stopped nothing -- and must not be widened into "no identity", because a forced
// action on an unreachable host legitimately holds no identity and is the case the whole
// observation path was built for.
test("only an action that checkpointed nothing is left to the ledger's own proof", async () => {
  const looks: Array<RuntimeIdentity | undefined> = [];
  const manager = {
    observeLifecycleOutcome: async (_id: string, stopping?: RuntimeIdentity) => {
      looks.push(stopping);
      return { outcome: "unobservable" as const, reason: "the ssh channel is gone" };
    },
  };
  const cause = new AppError("ENDPOINT_UNAVAILABLE", "ssh exited 255");

  const nothing = lifecycleIdentityWatch();
  assert.equal(await decideLifecycleFailure(manager, "restart", "polyphe", nothing, cause), undefined);
  assert.deepEqual(looks, [], "a no-receipt proof is stronger than a look, so do not spend one");

  // A forced restart against an unreachable host: shutdownTarget reads no identity, so `draining`
  // is checkpointed without one. That used to fall through the gate and back into the fence.
  const forced = lifecycleIdentityWatch();
  forced.observe({ phase: "draining" });
  const settled = await decideLifecycleFailure(manager, "restart", "polyphe", forced, cause);
  assert.equal(looks.length, 1, "an action that checkpointed must be looked at");
  assert.equal(looks[0], undefined, "with no stop target to offer");
  assert.ok(settled instanceof AppError);
  assert.equal(observedOutcome(settled as AppError), "unknown_on_host");
  assert.match((settled as AppError).message, /the ssh channel is gone/u);
});

// A daemonless endpoint reports `intact` with no identity to name. The verdict is the same one,
// and the message has to survive the absence rather than print "pid undefined".
test("an intact verdict without a pid still says the runtime is up", () => {
  const settled = settledLifecycleFailure("restart", "claude-local", { outcome: "intact" },
    new AppError("ENDPOINT_UNAVAILABLE", "adapter refused"));
  assert.match(settled.message, /was not stopped \(it is still serving\): adapter refused/u);
  assert.equal(observedOutcome(settled), "no_effect");
});

// The legacy effort tool's recovery proof, as a named predicate rather than a comparison buried
// in the recovery switch.
//
// WHY THIS EXISTS. `set_reasoning_effort` takes QiYan's ladder and now stores the value the
// PROVIDER declares: `medium` on a model offering only low|high|max is stored as `low`. The
// proof used to compare the store against `args.effort` -- the UNRESOLVED word -- so the moment
// resolution moved to set time, a setting that committed and that the next turn will run at
// would have read as `failRecoveredNoEffect`: a false claim of NO EFFECT about a write that
// happened. That is the same class of false proof this codebase refuses elsewhere.
//
// The fallback is not cosmetic. An operation WRITTEN by the previous binary and RECOVERED by
// this one has no `resolved` in its receipt and a canonical value in the store, so the proof
// must still pass for it.
test("the legacy effort proof reads what was stored, not the word the caller used", () => {
  const proven = (settings: { model?: string; effort?: string }, args: Record<string, unknown>, receipt?: unknown) =>
    provenPendingSetting("set_reasoning_effort", settings, args, receipt);

  // Resolved at set time: the store holds `low`, the caller said `medium`. Proven.
  assert.equal(proven({ effort: "low" }, { effort: "medium" }, { resolved: "low" }), true,
    "a resolved effort that committed must not be reported as having had no effect");

  // Written by the previous binary: no `resolved`, canonical value in the store. Still proven.
  assert.equal(proven({ effort: "medium" }, { effort: "medium" }), true,
    "an operation recovered across the upgrade has no receipt to read");

  // Nothing committed. Not proven -- the branch that reports no effect must still be reachable.
  assert.equal(proven({}, { effort: "medium" }, { resolved: "low" }), false);
  assert.equal(proven({ effort: "high" }, { effort: "medium" }, { resolved: "low" }), false,
    "a DIFFERENT value in the store is not this operation's effect");

  // A model is never resolved, so the model branch reads its argument and ignores any receipt.
  assert.equal(provenPendingSetting("set_session_model", { model: "opus" }, { model: "opus" }), true);
  assert.equal(provenPendingSetting("set_session_model", { model: "opus" }, { model: "sonnet" }), false);
});

// A read must be classified as a read. Missing READ_ONLY_TOOLS would make `get_options`
// side_effecting, and a crash would then leave an operation row no branch can settle --
// uncertain forever, for a question that changed nothing.
test("get_options is a read, and set_option is not", () => {
  assert.equal(READ_ONLY_TOOLS.has("get_options"), true);
  assert.equal(READ_ONLY_TOOLS.has("set_option"), false);
});

// The notice a model change produces, live and after recovery, built from ONE record.
//
// The drop is destructive: once `effort` is cleared, the store cannot say it was ever there. A
// recovered notice rebuilt from the store would name nothing while the live one named `effort`.
// So both are built from the receipt, and this asserts the text they share.
test("a model change names what it dropped, in the live notice and the recovered one", () => {
  assert.equal(modelChangeNotice("payments", "gemini-3.1-pro", []),
    "payments will use model gemini-3.1-pro on its next turn");
  const dropped = modelChangeNotice("payments", "gemini-3.1-pro", ["effort", "context_len"]);
  assert.match(dropped, /cleared effort, context_len, which gemini-3\.1-pro does not offer/u);
});

// `set_option` carries the option's NAME, so its proof has to look in the slot the write used.
// Only options with their OWN slot reach this: `model` and `effort` are delegated, and settle
// through the kind that actually performed the write (see the test below).
test("the set_option proof reads the slot its write used", () => {
  assert.equal(provenPendingOption({ options: { context_len: "1m" } }, "context_len", "1m"), true);
  assert.equal(provenPendingOption({ options: { context_len: "300k" } }, "context_len", "1m"), false);
  assert.equal(provenPendingOption({}, "context_len", "1m"), false);
});

// `set_option` is a front door: `model` and `effort` are performed by the tools that own them,
// so recovery has to settle them as THOSE kinds.
//
// The defect this closes: `set_option('effort','medium')` on a model offering only low|high|max
// stores `low` and checkpoints `{resolved:'low'}`. Settling it as `set_option` would compare the
// store against the caller's unresolved `medium`, find them different, and report
// `failRecoveredNoEffect` -- a false claim of no effect about a setting that committed and that
// the next turn runs at. The same door dropped the dropped-option list from a model change's
// recovered notice, which reaches Claude and Codex too.
test("a delegated set_option settles as the kind that performed the write", () => {
  assert.deepEqual(delegatedSettingOperation("set_option", { option: "effort", value: "medium" }),
    { kind: "set_reasoning_effort", args: { effort: "medium" } });
  assert.deepEqual(delegatedSettingOperation("set_option", { option: "model", value: "opus" }),
    { kind: "set_session_model", args: { model: "opus" } });
  // An option with its own slot is nobody else's write.
  assert.deepEqual(delegatedSettingOperation("set_option", { option: "context_len", value: "1m" }),
    { kind: "set_option", args: { option: "context_len", value: "1m" } });
  // The two tools called directly are untouched.
  assert.deepEqual(delegatedSettingOperation("set_reasoning_effort", { effort: "high" }),
    { kind: "set_reasoning_effort", args: { effort: "high" } });

  // And the proof that then runs is the receipt-reading one, so the resolved value proves it.
  const { kind, args } = delegatedSettingOperation("set_option", { option: "effort", value: "medium" });
  assert.equal(provenPendingSetting(kind, { effort: "low" }, args, { resolved: "low" }), true,
    "a delegated effort that resolved and committed must not be reported as having had no effect");
});

// A cancel whose `/goal clear` died with the host leaves the goal reading active; the restart
// resume must not start that goal's loop again while the cancel is unresolved.
test("an unresolved cancel for the session holds back the restart resume", () => {
  const cancel = (nickname: string, goalId?: string) => ({
    kind: "cancel_goal", args: { nickname }, ...(goalId ? { receipt: { priorGoal: { goalId, continuationCount: 0 } } } : {}),
  });
  assert.equal(hasUnresolvedGoalCancel([cancel("w1", "g1")], "w1", "g1"), true);
  assert.equal(hasUnresolvedGoalCancel([cancel("w1", "g1")], "w1", "g2"), false, "a later goal the owner set is not the cancelled one");
  assert.equal(hasUnresolvedGoalCancel([cancel("w2", "g1")], "w1", "g1"), false, "another session's cancel");
  assert.equal(hasUnresolvedGoalCancel([cancel("w1")], "w1", "g1"), false, "a cancel that recorded no goal holds nothing back");
  assert.equal(hasUnresolvedGoalCancel([{ kind: "set_goal", args: { nickname: "w1" }, receipt: { priorGoal: { goalId: "g1", continuationCount: 0 } } }], "w1", "g1"), false);
  assert.equal(hasUnresolvedGoalCancel([cancel("w1", "g1")], "w1", undefined), false);
});
