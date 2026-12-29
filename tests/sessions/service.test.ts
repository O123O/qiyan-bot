import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppServerEndpoint } from "../../src/app-server/pool.ts";
import { AppServerPool, TurnIdentityConflictError } from "../../src/app-server/pool.ts";
import { JsonRpcResponseError } from "../../src/app-server/rpc-client.ts";
import { SessionObservationProcessor } from "../../src/assistant/session-observer.ts";
import { AppError } from "../../src/core/errors.ts";
import { SessionRegistry } from "../../src/registry/session-registry.ts";
import { FinalMessageStore } from "../../src/sessions/final-messages.ts";
import { SessionService } from "../../src/sessions/service.ts";
import { SessionLifecycle } from "../../src/sessions/lifecycle.ts";
import { NativeSessionState } from "../../src/sessions/native-session-state.ts";
import { ThreadGate } from "../../src/sessions/thread-gate.ts";
import { createTestDatabase } from "../../src/storage/database.ts";
import { DeliveryStore } from "../../src/storage/delivery-store.ts";
import { SessionControlStore } from "../../src/storage/session-control-store.ts";
import { ManagedEpochStore } from "../../src/storage/managed-epoch-store.ts";
import { SessionDashboardStore } from "../../src/storage/session-dashboard-store.ts";
import type { EndpointManager } from "../../src/endpoints/manager.ts";
import type { EndpointWorkLease, ManagedAppServerEndpoint } from "../../src/endpoints/types.ts";

const mappingId = "mapping-1";

class ServiceEndpoint implements AppServerEndpoint {
  readonly id: string;
  state: AppServerEndpoint["state"] = "ready";
  readonly calls: Array<{ method: string; params: any }> = [];
  status = "idle";
  activeTurnId = "active-1";
  lastClientId: string | undefined;
  historyTurnStatus: string | undefined;
  threadTurns: any[] | undefined;
  failNextStart = false;
  // Thrown by the next turn/start, once: what a Pi endpoint answers when its worker began a turn of
  // its own first.
  failStartWith: Error | undefined;
  // What a Claude endpoint answers when it ACCEPTS a send but has not begun it: the turn is
  // real and behind one that is still running.
  queuedStart = false;
  goal: any = null;
  cwd = "";
  goalBarrier: Promise<void> | undefined;
  onGoalRequest: (() => void) | undefined;
  onGoalSetRequest: (() => void) | undefined;
  loseNextGoalResponse = false;
  rejectNextGoalSetBeforeEffect = false;
  rejectNextGoalGet = false;
  compactDelayMs = 0;
  // Files the compaction under the last turn instead of a turn of its own, as Pi does when idle.
  compactIntoLastTurn = false;
  failSteer: Error | undefined;
  failTurnsList = false;
  // What this endpoint answers for thread/tasks/stop. Undefined models a provider that does
  // not implement it at all — a Codex app-server, where an active turn with no id really is
  // an identity still being refreshed.
  backgroundStop: { stopped: number; remaining: number } | undefined;
  onTurnStart: (() => void) | undefined;
  constructor(id = "local") { this.id = id; }
  private historyTurns(): any[] {
    return this.threadTurns ?? (this.lastClientId ? [{
      id: "started-1",
      ...(this.historyTurnStatus ? { status: this.historyTurnStatus } : {}),
      items: [{ type: "userMessage", clientId: this.lastClientId }],
    }] : []);
  }
  private historyItems(turn: any): any[] {
    return (turn.items ?? []).map((item: any, index: number) => ({
      id: item.id ?? `${turn.id}-item-${index}`,
      ...item,
    }));
  }
  async request<T>(method: string, params: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === "turn/start") {
      if (this.failNextStart) { this.failNextStart = false; throw new Error("start failed"); }
      if (this.failStartWith) { const error = this.failStartWith; this.failStartWith = undefined; throw error; }
      this.onTurnStart?.();
      this.lastClientId = params.clientUserMessageId;
      this.status = "active";
      if (this.queuedStart) {
        return { turn: { id: "queued-1", status: "inProgress", queued: true }, runningTurnId: "running-1" } as T;
      }
      return { turn: { id: "started-1", ...(this.historyTurnStatus ? { status: this.historyTurnStatus } : {}) } } as T;
    }
    if (method === "turn/steer") {
      if (this.failSteer) throw this.failSteer;
      return { turnId: params.expectedTurnId } as T;
    }
    if (method === "thread/turns/list") {
      if (this.failTurnsList) throw new AppError("OPERATION_UNCERTAIN", "native history scan budget was exhausted");
      const source = params.sortDirection === "desc" ? [...this.historyTurns()].reverse() : this.historyTurns();
      const offset = params.cursor === undefined ? 0 : Number(params.cursor);
      const limit = Number(params.limit);
      const selected = source.slice(offset, offset + limit);
      return {
        data: selected.map((turn) => ({
          ...turn,
          status: turn.status ?? "completed",
          itemsView: params.itemsView,
          items: params.itemsView === "notLoaded" ? []
            : params.itemsView === "summary"
              ? this.historyItems(turn).filter((item) => item.type === "userMessage" || item.type === "agentMessage")
              : this.historyItems(turn),
        })),
        nextCursor: offset + selected.length < source.length ? String(offset + selected.length) : null,
        backwardsCursor: offset > 0 ? String(Math.max(0, offset - limit)) : null,
      } as T;
    }
    if (method === "thread/compact/start") {
      const complete = () => {
        const turns = this.threadTurns ?? (this.threadTurns = []);
        const last = turns.at(-1);
        if (this.compactIntoLastTurn && last) {
          last.items = [...(last.items ?? []), { type: "contextCompaction", id: `${last.id}:compaction:${(last.items ?? []).length}` }];
          return;
        }
        turns.push({
          id: `compact-turn-${turns.length + 1}`,
          status: "completed",
          itemsView: "full",
          items: [{ type: "contextCompaction", id: "compact-1" }],
        });
      };
      if (this.compactDelayMs > 0) setTimeout(complete, this.compactDelayMs);
      else complete();
      return {} as T;
    }
    if (method === "thread/goal/get") {
      this.onGoalRequest?.();
      await this.goalBarrier;
      if (this.rejectNextGoalGet) { this.rejectNextGoalGet = false; throw new Error("goal read failed"); }
      return { goal: this.goal } as T;
    }
    if (method === "model/list") return { data: [{ id: "gpt-5" }], nextCursor: null } as T;
    if (method === "thread/goal/set") {
      this.onGoalSetRequest?.();
      if (this.rejectNextGoalSetBeforeEffect) { this.rejectNextGoalSetBeforeEffect = false; throw new Error("goal set failed"); }
      this.goal = { ...(this.goal ?? {}), ...(params.objective ? { objective: params.objective } : {}), status: params.status, ...(params.tokenBudget ? { tokenBudget: params.tokenBudget } : {}) };
      if (this.loseNextGoalResponse) { this.loseNextGoalResponse = false; throw new Error("response lost"); }
      return { goal: this.goal } as T;
    }
    if (method === "thread/goal/clear") { this.goal = null; return { goal: null } as T; }
    if (method === "thread/tasks/stop") {
      if (!this.backgroundStop) throw new AppError("UNSUPPORTED_CAPABILITY", `does not implement ${method}`);
      return this.backgroundStop as T;
    }
    return { goal: { objective: params.objective, status: params.status } } as T;
  }
}

async function fixture(options: {
  coldEndpoint?: boolean;
  observedModel?: string;
  settingsPersistNatively?: boolean;
  goalCommandsAreTurns?: boolean;
  onTurnAccepted?(turnId: string): void;
} = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "qiyan-bot-service-")));
  const endpointId = options.coldEndpoint ? "prenyx" : "local";
  const registry = await SessionRegistry.open(join(dir, "sessions.json"), {
    version: 3, assistant: { endpoint: "local", thread_id: "coord", project_dir: dir },
    sessions: { payments: { endpoint: endpointId, thread_id: "thread", project_dir: dir, mapping_id: mappingId, lifecycle_state: "managed" } },
  });
  const db = createTestDatabase();
  const endpoint = new ServiceEndpoint(endpointId);
  endpoint.cwd = dir;
  const pool = new AppServerPool(options.coldEndpoint ? [] : [endpoint]);
  const native = new NativeSessionState();
  const nativeGeneration = options.coldEndpoint ? 0 : pool.endpointGeneration("local").generation;
  if (!options.coldEndpoint) {
    native.register({ endpointId: "local", threadId: "thread", mappingId }, nativeGeneration);
    native.applyRefresh(native.captureRefresh({ endpointId: "local", threadId: "thread", mappingId }, nativeGeneration), { status: "idle" });
  }
  const controls = new SessionControlStore(db);
  const finals = new FinalMessageStore(db);
  const deliveries = new DeliveryStore(db);
  let workspaceFailure: Error | undefined;
  let workspaceBarrier: Promise<void> | undefined;
  let onWorkspaceCheck: (() => void) | undefined;
  const workspaces = {
    prepareExisting: async (path: string) => ({ path, created: false, fallback: false, identity: { device: "1", inode: "1" } }),
    assertDispatchable: async () => { onWorkspaceCheck?.(); await workspaceBarrier; if (workspaceFailure) throw workspaceFailure; },
  };
  const gate = new ThreadGate();
  let leaseAcquisitions = 0;
  let coldGeneration: number | undefined;
  const coldLease = (): EndpointWorkLease => {
    coldGeneration ??= pool.replaceEndpoint(endpoint);
    return { endpointId, endpointGeneration: coldGeneration, lifecycleGeneration: 1, leaseId: "cold-status-lease" };
  };
  const endpoints = options.coldEndpoint ? {
    withWorkLease: async <T>(id: string, _kind: "rpc" | "session-mutation" | "file-transfer", run: (managed: ManagedAppServerEndpoint, lease: EndpointWorkLease) => Promise<T>): Promise<T> => {
      assert.equal(id, endpointId);
      leaseAcquisitions += 1;
      return run(endpoint as unknown as ManagedAppServerEndpoint, coldLease());
    },
    runWithWorkLease: async <T>(id: string, existing: EndpointWorkLease | undefined, run: (lease: EndpointWorkLease | undefined) => Promise<T>): Promise<T> => {
      assert.equal(id, endpointId);
      if (!existing) leaseAcquisitions += 1;
      else assert.equal(existing.leaseId, "cold-status-lease");
      return run(existing ?? coldLease());
    },
  } satisfies Pick<EndpointManager, "withWorkLease" | "runWithWorkLease"> : undefined;
  if (endpoints) pool.setWorkLeaseProvider((id, lease, run) => endpoints.runWithWorkLease(id, lease, run));
  const service = new SessionService(
    pool,
    registry,
    native,
    controls,
    finals,
    deliveries,
    workspaces,
    gate,
    endpoints,
    () => options.settingsPersistNatively ?? true,
    (_session, turnId) => options.onTurnAccepted?.(turnId),
    () => options.observedModel ? { model: options.observedModel } : {},
    undefined,
    undefined,
    () => options.goalCommandsAreTurns ?? false,
  );
  const setNative = (status: "unknown" | "idle" | "active" | "error", activeTurnId: string | null = null) => {
    const generation = options.coldEndpoint ? coldLease().endpointGeneration : nativeGeneration;
    const identity = { endpointId, threadId: "thread", mappingId };
    const existing = native.view(identity);
    if (!existing || existing.availability !== "ready" || existing.endpointGeneration !== generation) {
      native.register(identity, generation);
    }
    native.applyRefresh(native.captureRefresh(identity, generation), { status, activeTurnId });
  };
  const observeNative = (status: "idle" | "active", turnId?: string) => {
    endpoint.status = status;
    if (status === "active" && turnId) {
      endpoint.threadTurns = [{ id: turnId, status: "inProgress", items: [] }];
      native.observe("local", nativeGeneration, "turn/started", { threadId: "thread", turn: { id: turnId, status: "inProgress" } });
    } else {
      native.observe("local", nativeGeneration, "thread/status/changed", { threadId: "thread", status: { type: status } });
    }
  };
  return {
    db, dir, endpoint, pool, registry, native, nativeGeneration, controls, finals, deliveries, service, gate, workspaces,
    observeNative,
    setNative,
    leaseAcquisitions: () => leaseAcquisitions,
    failWorkspace: () => { workspaceFailure = new AppError("CONFIGURATION_ERROR", "project workspace changed unexpectedly"); },
    setWorkspaceBarrier: (barrier: Promise<void> | undefined, onCheck?: () => void) => { workspaceBarrier = barrier; onWorkspaceCheck = onCheck; },
  };
}

test("starts idle sessions, steers active sessions, and interrupts the exact turn", async () => {
  const { endpoint, controls, service } = await fixture();
  await service.setModel("payments", "gpt-5");
  await service.setEffort("payments", "high");
  const started = await service.send("payments", "hello", { clientUserMessageId: "msg-1" });
  assert.equal(started.turnId, "started-1");
  assert.deepEqual(endpoint.calls.find((call) => call.method === "turn/start")?.params, {
    threadId: "thread", cwd: endpoint.cwd, clientUserMessageId: "msg-1", input: [{ type: "text", text: "hello", text_elements: [] }], model: "gpt-5", effort: "high",
  });
  assert.deepEqual(started.appliedSettings, { model: "gpt-5", effort: "high" });
  assert.deepEqual(controls.settings("local", "thread", mappingId), {});

  assert.equal((await service.send("payments", "more")).mode, "steer");
  await service.interrupt("payments", "started-1");
  assert.ok(endpoint.calls.some((call) => call.method === "turn/interrupt" && call.params.turnId === "started-1"));
});

// The other channel into the same failure the notification side already refuses. `turn/start`
// answers with a turn id for a QUEUED send too -- the send is accepted, it just has not begun --
// and adopting that as the active turn points every later interrupt at a turn the endpoint
// refuses to interrupt, which is what broke the panel's stop button. It is the quieter of the
// two routes: nothing bumps the lifecycle revision, so the wrong id applies without a murmur.
test("a start the endpoint has only queued is not adopted as the running turn", async () => {
  const { endpoint, native, service } = await fixture();
  endpoint.queuedStart = true;
  // Deliberately NOT a history fixture. History would answer this with its newest turn, and with
  // a queue the newest turn is the queued one -- so a test that leans on history could pass while
  // the tracker adopted exactly the id this refuses.
  const started = await service.send("payments", "a follow-up while it works", { clientUserMessageId: "msg-q" });

  assert.equal(started.turnId, "queued-1", "the caller still learns the id its message was given");
  const view = native.view({ endpointId: "local", threadId: "thread", mappingId });
  assert.notEqual(view?.activeTurnId, "queued-1",
    "a queued send must never become the turn a later interrupt names");
  assert.equal(view?.activeTurnId, "running-1", "the endpoint's own head is what the tracker takes");
  assert.equal(view?.status, "active", "and the session is not left reading idle while it works");
});

test("setting effort fails closed until the worker's current model is known", async () => {
  const { service } = await fixture();

  await assert.rejects(
    service.setEffort("payments", "high"),
    (error: unknown) => error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE",
  );
});

test("setting effort validates against the observed adopted model", async () => {
  const { controls, service } = await fixture({ observedModel: "gpt-5" });

  await service.setEffort("payments", "high");

  assert.deepEqual(controls.settings("local", "thread", mappingId), { effort: "high" });
});

test("an id-less active event probes one latest turn and fails closed when inconclusive", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.threadTurns = [];
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
  });

  await assert.rejects(value.service.send("payments", "must not overlap", { mode: "start" }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "ENDPOINT_UNAVAILABLE");
    return true;
  });
  assert.deepEqual(value.endpoint.calls.map((call) => call.method), ["thread/turns/list"]);
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/start"), false);
});

test("routine native refresh preserves an idle event snapshot without probing history", async () => {
  const value = await fixture();

  await value.service.refreshNativeState("payments");

  assert.deepEqual(value.endpoint.calls, []);
  assert.equal(value.native.view({
    endpointId: "local",
    threadId: "thread",
    mappingId,
  })?.status, "idle");
});

// Inverted deliberately, against a measurement. codex 0.150.1 accepts turn/start on a thread it
// has marked systemError and the new turn clears the status; a warm thread/resume does not. This
// test asserted the opposite, and that assumption is what left a worker unreachable on 2026-08-31
// after one upstream "model is at capacity": send, unadopt, and the restart idle proof all
// refused, so nothing short of restarting the endpoint -- itself refused while any thread was
// unprovable -- could repair it. An error view carries activeTurnId === null by construction, so
// there is provably no turn to collide with.
test("an errored session with no turn running admits the turn that repairs it", async () => {
  const value = await fixture();
  value.setNative("error");

  const result = await value.service.send("payments", "try again");
  assert.equal(result.mode, "start");
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/start"), true,
    "the turn that clears the error state has to actually reach the endpoint");
  // Dispatching is not the repair; leaving the error state is. A regression could keep sending
  // and still leave the worker unusable, which is what this asserts against.
  assert.equal(value.native.view({ endpointId: "local", threadId: "thread", mappingId })?.status, "active",
    "the session must leave the error state, not merely accept the turn");
});

// The fail-closed case the inversion above must not take with it: a state we could not establish
// is not proof of an idle session, and still refuses.
test("an unknown native state still refuses a new turn", async () => {
  const value = await fixture();
  value.setNative("unknown");

  await assert.rejects(value.service.send("payments", "must not start"), (error: unknown) => (
    error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE"
  ));
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/start"), false);
});

test("prepares worker input inside the verified execution fence before native dispatch", async () => {
  const { endpoint, service } = await fixture();
  let prepared = false;
  await service.send("payments", "attached", {
    prepareInput: async ({ session, projectRoot }) => {
      prepared = true;
      assert.equal(session.mapping_id, mappingId);
      assert.equal(projectRoot, endpoint.cwd);
      assert.equal(endpoint.calls.some((call) => call.method === "thread/read"), false);
      return [{ type: "mention", name: "notes.txt", path: "/remote/notes.txt" }];
    },
  });
  assert.equal(prepared, true);
  assert.deepEqual(endpoint.calls.find((call) => call.method === "turn/start")?.params.input, [
    { type: "mention", name: "notes.txt", path: "/remote/notes.txt" },
  ]);
});

test("execution revalidates the registry cwd and project before every mutation", async () => {
  const { endpoint, service, failWorkspace } = await fixture();
  await service.send("payments", "start");
  assert.deepEqual(endpoint.calls.map((call) => call.method), ["turn/start"]);
  assert.equal(endpoint.calls[0]?.params.cwd, endpoint.cwd);

  endpoint.calls.length = 0;
  failWorkspace();
  await assert.rejects(service.send("payments", "blocked"), /changed unexpectedly/);
  assert.equal(endpoint.calls.some((call) => call.method === "turn/start" || call.method === "turn/steer"), false);
});

test("an authoritative native send response records the adopted epoch's first managed turn", async () => {
  const accepted: string[] = [];
  const { service } = await fixture({ onTurnAccepted: (turnId) => { accepted.push(turnId); } });

  await service.send("payments", "start");

  assert.deepEqual(accepted, ["started-1"]);
});

test("a durable Claude start explicitly checkpoints the latest native turn before dispatch", async () => {
  const { endpoint, service } = await fixture({ settingsPersistNatively: false });
  endpoint.threadTurns = [{ id: "native-before", status: "completed", items: [] }];
  let baseline: string | null | undefined;

  await service.send("payments", "start", {
    captureBaselineTurn: true,
    onBeforeNativeDispatch: (evidence) => { baseline = evidence.baselineTurnId; },
  });

  assert.equal(baseline, "native-before");
  assert.deepEqual(endpoint.calls.slice(0, 2).map((call) => call.method), ["thread/turns/list", "turn/start"]);
});

test("a dispatch guard does not read native history unless recovery requests a baseline", async () => {
  const { endpoint, service } = await fixture({ settingsPersistNatively: false });

  await service.send("payments", "start", {
    onBeforeNativeDispatch: () => undefined,
  });

  assert.deepEqual(endpoint.calls.map((call) => call.method), ["turn/start"]);
});

test("per-send acceptance is recorded before terminal notification work can enter the thread gate", async () => {
  const { endpoint, gate, service } = await fixture();
  let accepted = false;
  let terminalSawAccepted = false;
  let terminalWork: Promise<void> | undefined;
  endpoint.onTurnStart = () => {
    terminalWork = gate.run("local", "thread", async () => { terminalSawAccepted = accepted; });
  };

  await service.send("payments", "start", {
    mode: "start",
    onTurnAccepted: ({ turnId }) => {
      assert.equal(turnId, "started-1");
      accepted = true;
    },
  });
  await terminalWork;

  assert.equal(terminalSawAccepted, true);
});

test("a poisoned persisted active turn cannot authorize interrupt", async () => {
  const value = await fixture();
  assert.equal(value.db.prepare("SELECT name FROM sqlite_master WHERE name = 'session_runtime'").get(), undefined);

  await assert.rejects(value.service.interrupt("payments", "outside"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "SESSION_IDLE");
    return true;
  });

  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/interrupt"), false);
});

test("a guarded interrupt waiting for the gate cannot stop a successor turn or background work", async () => {
  for (const successor of ["turn", "background"]) {
    const value = await fixture();
    value.observeNative("active", "original");
    const transition = value.gate.run("local", "thread", async () => {
      value.observeNative("idle");
      if (successor === "turn") value.observeNative("active", "next");
      else {
        value.endpoint.backgroundStop = { stopped: 1, remaining: 0 };
        value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
          threadId: "thread", status: { type: "active" }, nativeActivity: { backgroundTasks: 1, subagents: 0 },
        });
      }
    });
    const interrupt = value.service.interrupt("payments", "original");
    await transition;
    await assert.rejects(interrupt, { code: "OPERATION_CONFLICT" });
    assert.ok(!value.endpoint.calls.some(({ method }) => method === "turn/interrupt" || method === "thread/tasks/stop"));
  }
});

// A Claude worker whose turn ended while a subagent kept running is active with no turn to
// name. Refusing here left it that way for good: nothing could interrupt it, so nothing could
// archive or restart it either.
test("background work with no turn to name is stopped so the session can be restarted", async () => {
  const value = await fixture();
  value.endpoint.backgroundStop = { stopped: 2, remaining: 0 };
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
    nativeActivity: { backgroundTasks: 1, subagents: 1 },
  });

  const outcome = await value.service.interrupt("payments");

  assert.deepEqual(outcome, { stoppedBackgroundWork: 2 }, "reported as work stopped, not as a turn interrupted");
  assert.ok(
    value.endpoint.calls.some((call) => call.method === "thread/tasks/stop" && call.params.threadId === "thread"),
    "the stop was actually dispatched to the endpoint",
  );
});

// The endpoint accepted the stop and the work is still running. Reporting that as an interrupt
// hands back a success the very next archive or restart attempt contradicts.
test("background work that did not stop is not reported as interrupted", async () => {
  const value = await fixture();
  value.endpoint.backgroundStop = { stopped: 0, remaining: 2 };
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
    nativeActivity: { backgroundTasks: 0, subagents: 2 },
  });

  await assert.rejects(value.service.interrupt("payments"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "SESSION_BUSY");
    assert.match(String((error as Error).message), /did not stop/u);
    return true;
  });
});

// A stop that took on some tasks and not others HAS applied an effect. Every "busy" code is
// classified as proving no effect, which discards the operation's checkpoint and skips its
// recovery — recording two destroyed subagents as though nothing had happened.
test("a partly applied stop is reported as uncertain, never as proving no effect", async () => {
  const value = await fixture();
  value.endpoint.backgroundStop = { stopped: 2, remaining: 1 };
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
    nativeActivity: { backgroundTasks: 1, subagents: 2 },
  });

  await assert.rejects(value.service.interrupt("payments"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "OPERATION_UNCERTAIN");
    assert.match(String((error as Error).message), /stopped 2 background task\(s\); 1 did not stop/u);
    return true;
  });
});

// The response was lost, not refused: tasks may already be dead. Reporting a code that means
// "nothing happened" would strand the ledger on a fiction.
test("a lost stop response is uncertain rather than a clean refusal", async () => {
  const value = await fixture();
  value.endpoint.backgroundStop = undefined;
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
    nativeActivity: { backgroundTasks: 1, subagents: 0 },
  });

  await assert.rejects(value.service.interrupt("payments"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "OPERATION_UNCERTAIN");
    return true;
  });
});

// Codex reports no background work, so for it an id-less active status still means an identity
// that has to be probed for. It must keep taking that path — here the probe finds no active
// turn and the state is unknown — and must never be sent a stop it does not implement.
test("a provider with no background work is probed as before and never asked to stop", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
  });

  await assert.rejects(value.service.interrupt("payments"), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "ENDPOINT_UNAVAILABLE");
    return true;
  });
  assert.equal(value.endpoint.calls.some((call) => call.method === "thread/tasks/stop"), false,
    "no stop is dispatched to a provider that never reported background work");
});

// Someone typing a message means "send this to the worker", not "append to turn X". When the
// turn chosen to steer finishes between choosing it and dispatching, the provider refuses to
// redirect into work the sender never saw — right for a caller that meant one specific turn,
// and wrong here: it drops what they wrote and hands them a turn-identity conflict to act on.
test("a send that races a turn boundary becomes its own turn instead of an error", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.failSteer = new AppError("OPERATION_CONFLICT", "turn started-1 is no longer running (other is)");
  value.native.observe("local", value.nativeGeneration, "turn/started", {
    threadId: "thread",
    turn: { id: "started-1", status: "inProgress" },
  });

  const result = await value.service.send("payments", "another thought", { clientUserMessageId: "web:1" });

  assert.equal(result.mode, "start", "the message is sent rather than refused");
  assert.ok(value.endpoint.calls.some((call) => call.method === "turn/start" && call.params.clientUserMessageId === "web:1"),
    "and carries the same id, so a steer that landed after all reconciles instead of doubling");
});

// The AppError above is Claude's in-process shape. Codex — where this was actually reported —
// refuses over JSON-RPC, and a check that only understood AppError still dropped the message on
// exactly the provider the bug came from.
test("a Codex steer refusal over JSON-RPC also becomes its own turn", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.failSteer = new JsonRpcResponseError(-32600, "turn is no longer steerable", {
    codexErrorInfo: { activeTurnNotSteerable: { turnId: "started-1" } },
  });
  value.native.observe("local", value.nativeGeneration, "turn/started", {
    threadId: "thread",
    turn: { id: "started-1", status: "inProgress" },
  });

  const result = await value.service.send("payments", "another thought", { clientUserMessageId: "web:2" });

  assert.equal(result.mode, "start", "the message is sent rather than refused");
  assert.ok(value.endpoint.calls.some((call) => call.method === "turn/start" && call.params.clientUserMessageId === "web:2"));
});

// A turn-identity conflict is a different thing wearing the same error code: it says the START
// response named a turn the caller did not claim. Retrying THAT as a new turn is the one case
// that really can produce a second turn, so it must still surface.
test("a turn-identity conflict is not mistaken for a steer refusal", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.failSteer = new TurnIdentityConflictError("returned-9", "started-1");
  value.native.observe("local", value.nativeGeneration, "turn/started", {
    threadId: "thread",
    turn: { id: "started-1", status: "inProgress" },
  });

  await assert.rejects(value.service.send("payments", "another thought", { clientUserMessageId: "web:3" }),
    (error: unknown) => error instanceof TurnIdentityConflictError);
});

// A Pi worker can begin a turn of its own (a schedule firing) between the idle check and the start.
// The endpoint names that turn and says the message was not taken, so an ordinary send steers into
// it -- what it would have done had it seen the turn start. Once, and never for a `start` caller.
test("a start refused because the worker began a turn of its own steers into that turn", async () => {
  const value = await fixture();
  value.endpoint.failStartWith = new AppError("SESSION_BUSY", "busy", { definite: true, runningTurnId: "self-1" });
  const result = await value.service.send("payments", "another thought", { clientUserMessageId: "web:7" });
  assert.deepEqual(result, { mode: "steer", turnId: "self-1" });
  const steer = value.endpoint.calls.find((call) => call.method === "turn/steer");
  assert.equal(steer?.params.expectedTurnId, "self-1");
  assert.equal(steer?.params.clientUserMessageId, "web:7");
});

test("a refused start is not retried as a steer for a start caller, nor without a named turn", async () => {
  const value = await fixture();
  value.endpoint.failStartWith = new AppError("SESSION_BUSY", "busy", { definite: true, runningTurnId: "self-1" });
  await assert.rejects(value.service.send("payments", "x", { mode: "start", clientUserMessageId: "web:8" }), /busy/u);
  value.endpoint.failStartWith = new AppError("SESSION_BUSY", "busy");
  await assert.rejects(value.service.send("payments", "x", { clientUserMessageId: "web:9" }), /busy/u);
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/steer"), false);
});

test("the steer after a refused start does not fall back to another start", async () => {
  const value = await fixture();
  value.endpoint.failStartWith = new AppError("SESSION_BUSY", "busy", { definite: true, runningTurnId: "self-1" });
  value.endpoint.failSteer = new AppError("OPERATION_CONFLICT", "turn self-1 is no longer running");
  await assert.rejects(value.service.send("payments", "x", { clientUserMessageId: "web:10" }),
    (error: unknown) => (error as { code?: string }).code === "OPERATION_CONFLICT");
  assert.equal(value.endpoint.calls.filter((call) => call.method === "turn/start").length, 1);
});

// An explicit steer names one turn on purpose. Redirecting THAT into a different turn is the
// silent misdelivery the refusal exists to prevent, so it still stands.
test("an explicit steer whose turn has moved on is still refused", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.failSteer = new AppError("OPERATION_CONFLICT", "turn started-1 is no longer running");
  value.native.observe("local", value.nativeGeneration, "turn/started", {
    threadId: "thread",
    turn: { id: "started-1", status: "inProgress" },
  });

  await assert.rejects(
    value.service.send("payments", "append this", { mode: "steer", clientUserMessageId: "web:1" }),
    (error: unknown) => (error as { code?: string }).code === "OPERATION_CONFLICT",
  );
});

// The steer-failure proof scans history for the turn. On a long-lived worker that scan can run
// out of budget — especially when the turn was never written. A proof that could not run proves
// nothing, and reporting its own exhaustion replaced the real error with an internal one.
test("a proof that cannot run reports the original failure, not its own", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.failSteer = new AppError("SESSION_DETACHED", "steer transport died");
  value.endpoint.failTurnsList = true;
  value.native.observe("local", value.nativeGeneration, "turn/started", {
    threadId: "thread",
    turn: { id: "started-1", status: "inProgress" },
  });

  await assert.rejects(
    value.service.send("payments", "another thought", { clientUserMessageId: "web:1" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "SESSION_DETACHED");
      assert.match(String((error as Error).message), /transport died/u);
      return true;
    },
  );
});

test("interrupt recovery resumes the exact native active turn when runtime cache is empty", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.threadTurns = [{ id: "recovered-active", status: "inProgress", items: [] }];
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
  });

  await value.service.interrupt("payments", "recovered-active", { recoverExactTurn: true });

  assert.ok(value.endpoint.calls.some((call) => call.method === "turn/interrupt"
    && call.params.turnId === "recovered-active"));
});

test("an unavailable live view cannot authorize an explicitly identified native interrupt", async () => {
  const value = await fixture();
  value.native.invalidateEndpoint("local", value.nativeGeneration);
  value.endpoint.status = "active";
  value.endpoint.threadTurns = [{ id: "remote-active", status: "inProgress", itemsView: "full", items: [] }];

  await assert.rejects(
    value.service.interrupt("payments", "remote-active", { recoverExactTurn: true }),
    (error: unknown) => error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE",
  );
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/interrupt"), false);
});

test("registry membership alone cannot authorize an interrupt without live native state", async () => {
  const value = await fixture();
  assert.equal(value.db.prepare("SELECT name FROM sqlite_master WHERE name = 'session_runtime'").get(), undefined);
  value.endpoint.status = "active";
  value.endpoint.threadTurns = [{ id: "remote-active", status: "inProgress", itemsView: "full", items: [] }];
  value.native.invalidateEndpoint("local", value.nativeGeneration);

  await assert.rejects(
    value.service.interrupt("payments", "remote-active", { recoverExactTurn: true }),
    (error: unknown) => error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE",
  );
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/interrupt"), false);
});

test("compaction requires an idle managed worker and observes a new native compaction item", async () => {
  const value = await fixture();
  value.endpoint.threadTurns = [{ id: "finished", status: "completed", itemsView: "full", items: [] }];
  let checkpoint: unknown;

  const result = await value.service.compact("payments", {
    onBeforeNativeDispatch: (evidence) => { checkpoint = evidence; },
  });

  assert.deepEqual(checkpoint, {
    endpointId: "local", threadId: "thread", mappingId, baselineCompactionItemIds: [], baselineTurnId: "finished",
  });
  assert.deepEqual(result, { compactionItemId: "compact-1", baselineCompactionItemIds: [] });
  assert.ok(value.endpoint.calls.some((call) => call.method === "thread/compact/start" && call.params.threadId === "thread"));
  const fullTurnReads = value.endpoint.calls.filter((call) => (
    call.method === "thread/turns/list" && call.params.itemsView === "full"
  ));
  assert.equal(fullTurnReads.length, 1);
  assert.deepEqual(fullTurnReads.map((call) => ({ limit: call.params.limit, cursor: call.params.cursor })), [
    { limit: 1, cursor: undefined },
  ]);

  value.endpoint.status = "active";
  value.setNative("active", "active");
  value.endpoint.threadTurns.push({ id: "active", status: "inProgress", itemsView: "full", items: [] });
  await assert.rejects(value.service.compact("payments"), (error: unknown) => (
    error instanceof AppError && error.code === "SESSION_BUSY"
  ));
});

test("a compaction filed under the baseline turn is the evidence, and the turn's earlier one is not", async () => {
  const value = await fixture();
  value.endpoint.threadTurns = [{
    id: "finished", status: "completed", itemsView: "full",
    items: [{ type: "contextCompaction", id: "finished:compaction:0" }],
  }];
  value.endpoint.compactIntoLastTurn = true;
  let checkpoint: any;

  const result = await value.service.compact("payments", {
    onBeforeNativeDispatch: (evidence) => { checkpoint = evidence; },
    compactionJoinsLastTurn: (endpointId) => endpointId === "local",
  });

  assert.deepEqual(checkpoint.baselineTurnCompactionItemIds, ["finished:compaction:0"]);
  assert.equal(result.compactionItemId, "finished:compaction:1");
  assert.deepEqual(await value.service.compactionItemIdsAfter("local", "thread", "finished", undefined, checkpoint.baselineTurnCompactionItemIds),
    ["finished:compaction:1"]);
});

test("compaction waits for native completion after the start response", async () => {
  const value = await fixture();
  value.endpoint.threadTurns = [{ id: "finished", status: "completed", itemsView: "full", items: [] }];
  value.endpoint.compactDelayMs = 20;

  assert.deepEqual(await value.service.compact("payments"), {
    compactionItemId: "compact-1", baselineCompactionItemIds: [],
  });
});

test("all turn-starting mutations fail closed when the authoritative native state is error", async () => {
  const value = await fixture();
  value.setNative("error");

  for (const mutate of [
    () => value.service.compact("payments"),
    () => value.service.setGoal("payments", "ship it"),
    () => value.service.resumeGoal("payments"),
  ]) {
    await assert.rejects(mutate(), (error: unknown) => (
      error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE"
    ));
  }
  assert.equal(value.endpoint.calls.some((call) => call.method === "thread/compact/start"), false);
  assert.equal(value.endpoint.calls.some((call) => call.method === "thread/goal/set"), false);
});

test("compaction reads the exact compact turn without unsupported item paging", async () => {
  const value = await fixture();
  value.endpoint.threadTurns = [{ id: "finished", status: "completed", itemsView: "full", items: [] }];

  assert.deepEqual(await value.service.compact("payments"), {
    compactionItemId: "compact-1", baselineCompactionItemIds: [],
  });
  assert.equal(value.endpoint.calls.some((call) => call.method === "thread/compact/start"), true);
  assert.equal(value.endpoint.calls.some((call) => call.method === "thread/items/list"), false);
  assert.equal(value.endpoint.calls.some((call) => (
    call.method === "thread/turns/list" && call.params.itemsView === "full" && call.params.limit === 1
  )), true);
});

test("native active state is sufficient to steer and interrupt a managed session", async () => {
  const value = await fixture();
  value.observeNative("active", "boundary-turn");

  assert.equal((await value.service.send("payments", "steer it")).mode, "steer");
  await value.service.interrupt("payments", "boundary-turn");

  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/steer"), true);
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/interrupt"), true);
});

test("an id-less active event uses one latest-turn probe and never starts a competing turn", async () => {
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.threadTurns = [{ id: "native-active", status: "inProgress", items: [] }];
  value.native.observe("local", value.nativeGeneration, "thread/status/changed", {
    threadId: "thread",
    status: { type: "active" },
  });

  await assert.rejects(value.service.send("payments", "follow up", { mode: "start" }), (error: unknown) => (
    error instanceof AppError && error.code === "SESSION_BUSY"
  ));

  assert.equal(value.endpoint.calls.filter((call) => call.method === "thread/turns/list").length, 1);
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/steer"), false);
  assert.equal(value.endpoint.calls.some((call) => call.method === "turn/start"), false);
});

test("registry cwd remains authoritative and mapping replacement blocks execution inside the gate", async () => {
  const drift = await fixture();
  drift.endpoint.cwd = join(drift.dir, "other-project");
  await drift.service.send("payments", "uses registry cwd");
  assert.equal(drift.endpoint.calls.find((call) => call.method === "turn/start")?.params.cwd, drift.dir);

  const replaced = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const checking = new Promise<void>((resolve) => { entered = resolve; });
  replaced.setWorkspaceBarrier(barrier, entered);
  const sending = replaced.service.send("payments", "blocked");
  await checking;
  const old = replaced.registry.get("payments")!;
  await replaced.registry.transition("payments", old, "unadopting");
  await replaced.registry.removeIfMatch("payments", old);
  const replacement = { ...old, mapping_id: "mapping-new", lifecycle_state: "adopting" as const };
  await replaced.registry.reserve("payments", replacement);
  await replaced.registry.promote("payments", replacement);
  release();
  await assert.rejects(sending, /mapping changed|not managed/iu);
  assert.equal(replaced.endpoint.calls.some((call) => call.method === "turn/start" || call.method === "turn/steer"), false);
});

test("unadopt waits for an in-flight execution check and cannot transition after the turn starts", async () => {
  const value = await fixture();
  const lifecycle = new SessionLifecycle(value.pool, value.registry, new ManagedEpochStore(value.db), value.native, { now: () => 10 }, value.workspaces, value.gate);
  let release!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const checking = new Promise<void>((resolve) => { entered = resolve; });
  value.setWorkspaceBarrier(barrier, entered);
  value.endpoint.onTurnStart = () => { value.endpoint.status = "active"; };

  const sending = value.service.send("payments", "start");
  await checking;
  const removing = lifecycle.unadopt("payments");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(value.registry.get("payments")?.lifecycle_state, "managed");
  release();
  await sending;
  await assert.rejects(removing, (error: unknown) => error instanceof AppError && error.code === "SESSION_BUSY");
  assert.equal(value.registry.get("payments")?.lifecycle_state, "managed");
});

test("send enforces managed state and start/steer preconditions", async () => {
  const { registry, service } = await fixture();
  await registry.transition("payments", registry.get("payments")!, "unadopting");
  await assert.rejects(service.send("payments", "x"), (error: unknown) => error instanceof AppError && error.code === "SESSION_DETACHED");
  await assert.rejects(service.setModel("payments", "gpt-5"), (error: unknown) => error instanceof AppError && error.code === "SESSION_DETACHED");
  await assert.rejects(service.setGoal("payments", "do not mutate"), (error: unknown) => error instanceof AppError && error.code === "SESSION_DETACHED");
  const idle = await fixture();
  await assert.rejects(idle.service.send("payments", "x", { mode: "steer" }), (error: unknown) => error instanceof AppError && error.code === "SESSION_IDLE");
});

test("execution is rejected for every transitional mapping lifecycle", async () => {
  for (const state of ["adopting", "unadopting", "archiving"] as const) {
    const { registry, endpoint, service } = await fixture();
    const current = registry.get("payments")!;
    if (state === "adopting") {
      await registry.transition("payments", current, "unadopting");
      await registry.removeIfMatch("payments", current);
      await registry.reserve("payments", { ...current, mapping_id: "mapping-adopting", lifecycle_state: "adopting" });
    } else {
      await registry.transition("payments", current, state);
    }
    endpoint.calls.length = 0;
    await assert.rejects(service.send("payments", "must not run"), (error: unknown) => error instanceof AppError && error.code === "SESSION_DETACHED");
    assert.equal(endpoint.calls.some((call) => call.method === "turn/start" || call.method === "turn/steer"), false);
  }
});

test("status composes registry, live native state, and goal", async () => {
  const { controls, service } = await fixture();
  controls.setModel("local", "thread", mappingId, "gpt-5");
  const status = await service.status("payments") as any;
  assert.equal(status.nickname, "payments");
  assert.equal(status.managementState, "managed");
  assert.equal(status.nativeStatus, "idle");
  assert.deepEqual(status.identity, { endpoint: "local", threadId: "thread", projectDir: status.identity.projectDir });
  assert.equal("pendingSettings" in status, false);
  assert.equal("configuredSettings" in status, false);
  assert.equal(status.goal, null);
});

test("status activates a cold endpoint but reports unknown until lifecycle recovery publishes native state", async () => {
  const { endpoint, leaseAcquisitions, service } = await fixture({ coldEndpoint: true });

  const status = await service.status("payments") as any;

  assert.equal(leaseAcquisitions(), 1);
  assert.equal(status.identity.endpoint, "prenyx");
  assert.equal(status.nativeStatus, "unknown");
  assert.deepEqual(endpoint.calls.map((call) => call.method), ["thread/goal/get"]);
});

test("status reads event-driven active metadata without loading turn history", async () => {
  const { endpoint, observeNative, service } = await fixture();
  observeNative("active", "active-turn");

  const status = await service.status("payments") as any;
  assert.equal(status.activeTurnId, "active-turn");
  assert.equal(endpoint.calls.some((call) => call.method === "thread/read"), false);
  assert.equal(endpoint.calls.some((call) => call.method === "thread/turns/list"), false);
});

test("status binds its native snapshot before a blocked goal read so a newer notification wins", async () => {
  const { endpoint, native, nativeGeneration, service } = await fixture();
  endpoint.status = "active";
  endpoint.threadTurns = [{ id: "old-turn", status: "inProgress", items: [] }];
  let releaseGoal!: () => void;
  endpoint.goalBarrier = new Promise<void>((resolve) => { releaseGoal = resolve; });
  let goalRequested!: () => void;
  const waitingForGoal = new Promise<void>((resolve) => { goalRequested = resolve; });
  endpoint.onGoalRequest = goalRequested;
  let nativeObserved = false;

  const status = service.status("payments", {
    observeNative: ({ nativeStatus, activeTurnId }) => {
      nativeObserved = true;
    },
  });
  await waitingForGoal;
  native.observe("local", nativeGeneration, "turn/started", { threadId: "thread", turn: { id: "new-turn", startedAt: 2 } });
  releaseGoal();
  await status;

  assert.equal(nativeObserved, true);
  assert.equal(native.view({ endpointId: "local", threadId: "thread", mappingId })?.activeTurnId, "new-turn");
});

test("status never issues a native history read", async () => {
  const { endpoint, service } = await fixture();
  await service.status("payments");
  assert.deepEqual(endpoint.calls.map((call) => call.method), ["thread/goal/get"]);
});

test("a failed start retains pending settings and steer never consumes them", async () => {
  const { endpoint, controls, observeNative, service } = await fixture();
  controls.setModel("local", "thread", mappingId, "gpt-5");
  endpoint.failNextStart = true;
  await assert.rejects(service.send("payments", "first", { mode: "start" }), (error: unknown) => (
    error instanceof AppError && error.code === "OPERATION_UNCERTAIN"
  ));
  assert.deepEqual(controls.settings("local", "thread", mappingId), { model: "gpt-5" });
  observeNative("active", "active-1");
  const steered = await service.send("payments", "more", { mode: "steer", settings: { model: "ignored" } });
  assert.equal("appliedSettings" in steered, false);
  assert.deepEqual(controls.settings("local", "thread", mappingId), { model: "gpt-5" });
});

test("uses the exact supplied settings snapshot and leaves a concurrent replacement pending", async () => {
  const { endpoint, controls, service } = await fixture();
  controls.setModel("local", "thread", mappingId, "old-model");
  const dispatched = controls.settings("local", "thread", mappingId);
  controls.setModel("local", "thread", mappingId, "next-model");
  const result = await service.send("payments", "work", { mode: "start", settings: dispatched });
  assert.equal(endpoint.calls.find((call) => call.method === "turn/start")?.params.model, "old-model");
  assert.deepEqual(result.appliedSettings, { model: "old-model" });
  assert.deepEqual(controls.settings("local", "thread", mappingId), { model: "next-model" });
});

test("a turn already terminal when turn/start resolves is not recorded as active", async () => {
  const { endpoint, native, service } = await fixture();
  endpoint.historyTurnStatus = "completed";
  await service.send("payments", "fast", { clientUserMessageId: "fast-message" });
  assert.equal(native.view({ endpointId: "local", threadId: "thread", mappingId })?.activeTurnId, null);
});

test("collect returns assistant bodies or creates chronological direct deliveries", async () => {
  const { finals, deliveries, service } = await fixture();
  finals.persistTerminalTurn("local", "thread", { id: "one", status: "completed", completedAt: 1, items: [{ type: "agentMessage", id: "i1", text: "old", phase: "final_answer" }] }, 1);
  finals.persistTerminalTurn("local", "thread", { id: "two", status: "completed", completedAt: 2, items: [{ type: "agentMessage", id: "i2", text: "new", phase: "final_answer" }] }, 2);
  assert.deepEqual((await service.collect("payments", 2)).map((message) => message.body), ["old", "new"]);
  const binding = { adapterId: "telegram", conversationKey: "telegram:chat", destination: { chatId: "chat" } } as const;
  const receipt = await service.collect("payments", 2, { direct: true, binding, deliveryKey: "request-1" });
  assert.equal(receipt.length, 2);
  assert.deepEqual(deliveries.listReady().map((delivery) => delivery.body), ["[payments] old", "[payments] new"]);
  const secondRequest = await service.collect("payments", 2, { direct: true, binding, deliveryKey: "request-2" });
  assert.notDeepEqual(secondRequest, receipt);
  assert.equal(deliveries.listReady().length, 4);
  await assert.rejects(service.collect("payments", 51), RangeError);
});

test("direct collection recovery fills a frozen partial selection and accepts an empty window", async () => {
  const { finals, deliveries, service } = await fixture();
  const one = finals.persistTerminalTurn("local", "thread", { id: "one", status: "completed", completedAt: 1, items: [{ type: "agentMessage", id: "i1", text: "one", phase: "final_answer" }] }, 1)[0]!;
  const two = finals.persistTerminalTurn("local", "thread", { id: "two", status: "completed", completedAt: 2, items: [{ type: "agentMessage", id: "i2", text: "two", phase: "final_answer" }] }, 2)[0]!;
  const three = finals.persistTerminalTurn("local", "thread", { id: "three", status: "completed", completedAt: 3, items: [{ type: "agentMessage", id: "i3", text: "three", phase: "final_answer" }] }, 3)[0]!;
  const selected = [one.id, two.id, three.id];
  const binding = { adapterId: "telegram", conversationKey: "telegram:chat", destination: { chatId: "chat" } } as const;
  await service.collectSelected("payments", selected.slice(0, 1), { binding, deliveryKey: "frozen" });
  const recovered = await service.collectSelected("payments", selected, { binding, deliveryKey: "frozen" });
  assert.equal(recovered.length, 3);
  assert.equal(deliveries.listReady().filter((delivery) => delivery.kind === "collection").length, 3);
  assert.deepEqual(await service.collectSelected("payments", [], { binding, deliveryKey: "empty" }), []);
});

test("goal operations replace, pause, resume and cancel without exposing completion", async () => {
  const { endpoint, service } = await fixture();
  await service.setGoal("payments", "ship it", 1_000);
  await service.pauseGoal("payments");
  await service.resumeGoal("payments");
  await service.cancelGoal("payments");
  assert.deepEqual(endpoint.calls.filter((call) => call.method.startsWith("thread/goal")).map((call) => [call.method, call.params.status]), [
    ["thread/goal/set", "active"], ["thread/goal/set", "paused"], ["thread/goal/set", "active"], ["thread/goal/clear", undefined],
  ]);
  assert.equal("completeGoal" in service, false);
});

// A provider that carries out a goal command as a turn gets the pending settings with it, as any
// turn does; a goal API (Codex's) has closed parameters and is never sent them.
test("goal commands carry pending settings only where they run as turns", async () => {
  const goalParams = (endpoint: { calls: Array<{ method: string; params: any }> }) => endpoint.calls
    .filter((call) => call.method.startsWith("thread/goal/") && call.method !== "thread/goal/get")
    .map((call) => call.params.model ?? null);
  const turns = await fixture({ goalCommandsAreTurns: true, settingsPersistNatively: false });
  await turns.service.setModel("payments", "gpt-5");
  await turns.service.setGoal("payments", "ship it");
  await turns.service.resumeGoal("payments");
  await turns.service.cancelGoal("payments");
  assert.deepEqual(goalParams(turns.endpoint), ["gpt-5", "gpt-5", "gpt-5"]);

  const api = await fixture();
  await api.service.setModel("payments", "gpt-5");
  await api.service.setGoal("payments", "ship it");
  await api.service.cancelGoal("payments");
  assert.deepEqual(goalParams(api.endpoint), [null, null]);
});

test("goal activation arms goal control before native dispatch", async () => {
  let controlled = false;
  const value = await fixture();
  value.endpoint.onGoalSetRequest = () => {
    assert.equal(controlled, true, "goal control must be armed before the App Server can emit turn/started");
  };

  await value.service.setGoal("payments", "ship it", undefined, () => { controlled = true; });

  assert.equal(controlled, true);
});

test("goal activation and resume are verified while pause and cancel remain available to stop unsafe work", async () => {
  const { endpoint, service, failWorkspace } = await fixture();
  failWorkspace();
  await assert.rejects(service.setGoal("payments", "blocked"), /changed unexpectedly/);
  await assert.rejects(service.resumeGoal("payments"), /changed unexpectedly/);
  endpoint.calls.length = 0;
  await service.pauseGoal("payments");
  await service.cancelGoal("payments");
  assert.deepEqual(endpoint.calls.map((call) => call.method), ["thread/goal/set", "thread/goal/clear"]);
});

test("a lost goal response is reconciled against native goal state", async () => {
  const { endpoint, service } = await fixture();
  endpoint.loseNextGoalResponse = true;
  const result = await service.setGoal("payments", "ship it", 1_000) as any;
  assert.equal(result.goal.objective, "ship it");
  assert.equal(endpoint.calls.filter((call) => call.method === "thread/goal/set").length, 1);
});

test("a proven goal activation mismatch disarms goal control while an unreadable result remains armed", async () => {
  const mismatch = await fixture();
  let controlled = false;
  mismatch.endpoint.rejectNextGoalSetBeforeEffect = true;
  await assert.rejects(mismatch.service.setGoal(
    "payments",
    "ship it",
    undefined,
    () => { controlled = true; },
    () => { controlled = false; },
  ), /goal set failed/u);
  assert.equal(controlled, false);

  const unreadable = await fixture();
  controlled = false;
  unreadable.endpoint.rejectNextGoalSetBeforeEffect = true;
  unreadable.endpoint.rejectNextGoalGet = true;
  await assert.rejects(unreadable.service.setGoal(
    "payments",
    "ship it",
    undefined,
    () => { controlled = true; },
    () => { controlled = false; },
  ), /goal set failed/u);
  assert.equal(controlled, true);
});

test("a proven goal resume mismatch disarms goal control", async () => {
  const value = await fixture();
  value.endpoint.goal = { objective: "ship it", status: "paused" };
  value.endpoint.rejectNextGoalSetBeforeEffect = true;
  let controlled = false;

  await assert.rejects(value.service.resumeGoal(
    "payments",
    () => { controlled = true; },
    () => { controlled = false; },
  ), /goal set failed/u);

  assert.equal(controlled, false);
});

// A Cursor resume of an active goal that nothing is running starts a turn. When that start fails
// the goal still reads active, as it did before the command -- which proves nothing.
test("a failed resume of a goal that was already active is not reported as done", async () => {
  const value = await fixture({ goalCommandsAreTurns: true });
  value.endpoint.goal = { objective: "ship it", status: "active", goalId: "g1" };
  value.endpoint.rejectNextGoalSetBeforeEffect = true;
  let controlled = true;

  await assert.rejects(value.service.resumeGoal(
    "payments",
    () => { controlled = true; },
    () => { controlled = false; },
  ), /goal set failed/u);
  // The goal is exactly as it was: the command did not land, and that is no reason to disarm it.
  assert.equal(controlled, true);
});

// A goal API (Codex) resumes an active goal by changing nothing, so its fallback is left as it was.
test("a goal API's resume is not read first, and keeps its fallback", async () => {
  const value = await fixture();
  value.endpoint.goal = { objective: "ship it", status: "active" };
  value.endpoint.rejectNextGoalSetBeforeEffect = true;

  const result = await value.service.resumeGoal("payments") as any;
  assert.equal(result.goal.status, "active");
  assert.deepEqual(value.endpoint.calls.filter((call) => call.method.startsWith("thread/goal")).map((call) => call.method),
    ["thread/goal/set", "thread/goal/get"]);
});

test("a resume whose answer was lost is still proven by the goal turning active", async () => {
  const value = await fixture();
  value.endpoint.goal = { objective: "ship it", status: "paused" };
  value.endpoint.loseNextGoalResponse = true;

  const result = await value.service.resumeGoal("payments") as any;
  assert.equal(result.goal.status, "active");
});

test("goal mismatch callback runs inside the existing execution gate", async () => {
  const events: string[] = [];
  const value = await fixture();
  value.endpoint.status = "active";
  value.endpoint.threadTurns = [{ id: "goal-race", status: "inProgress", items: [] }];
  value.endpoint.rejectNextGoalSetBeforeEffect = true;

  await assert.rejects(value.service.setGoal(
    "payments",
    "replacement",
    undefined,
    () => undefined,
    () => { events.push("mismatch"); },
  ), /goal set failed/u);

  assert.deepEqual(events, ["mismatch"]);
});

test("consumeSettingsIfNative clears pending settings for a native (Codex) endpoint but keeps them sticky for Claude", () => {
  // This is the single shared guard behind BOTH the live send AND the crashed-send recovery
  // path in production-app — the site the parity plan flagged as the blocking regression.
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const native = new NativeSessionState();
  for (const endpoint of ["codex-ep", "claude-local"]) {
    controls.setModel(endpoint, "thread", "m", "some-model");
    controls.setEffort(endpoint, "thread", "m", "high");
  }
  const service = new SessionService(
    undefined as never, undefined as never, native, controls, undefined as never, undefined as never,
    undefined as never, undefined as never, undefined,
    (id: string) => id !== "claude-local", // Codex persists natively; Claude does not
  );

  service.consumeSettingsIfNative("codex-ep", "thread", "m", { model: "some-model", effort: "high" });
  assert.deepEqual(controls.settings("codex-ep", "thread", "m"), {}, "Codex pending settings consumed");

  service.consumeSettingsIfNative("claude-local", "thread", "m", { model: "some-model", effort: "high" });
  assert.deepEqual(controls.settings("claude-local", "thread", "m"), { model: "some-model", effort: "high" },
    "Claude settings stay sticky (never consumed) so they re-apply every turn / survive recovery");
});
