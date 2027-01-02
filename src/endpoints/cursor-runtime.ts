import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { AppError, observedOutcome, tagObservedOutcome } from "../core/errors.ts";
import type { QuiesceReport } from "../claude-host/protocol.ts";
import type { CursorSessionEvent } from "../cursor-host/session.ts";
import { carriesFinalAnswer, failureItemId, failureText, type CursorTerminal } from "../cursor-host/terminal.ts";
import type { PermissionBlockedEvent } from "../app-server/managed-endpoint.ts";
import type { EndpointLossKind, ManagedAppServerEndpoint } from "./types.ts";

// A Cursor endpoint, speaking the app-server surface the dispatcher above already knows.
//
// Everything specific to Cursor lives in the plugin process; this translates. The translation is
// where the two providers' differences are reconciled, and the three that matter are:
//
//   - **A thread IS a Cursor agent.** The agent id returned by `Agent.create` is used as QiYan's
//     thread id, so the durable identity is Cursor's own and QiYan stores no mapping. A resume
//     is `Agent.resume(threadId)`. (Claude can reserve its own session id; Cursor cannot.)
//   - **A turn id is the caller's `clientUserMessageId`.** Cursor's run ids are its own, and
//     QiYan's turn ids for this provider are whatever this file says they are — so choosing the
//     caller's id makes correlation exact instead of inferred.
//   - **There is no native queue.** The Claude host accepts a second send and runs it in order;
//     Cursor's SDK has one live run per agent. A `turn/start` while a turn is running is refused
//     rather than silently queued, and the dispatcher's own steer path covers the live case.

export interface CursorPluginClient {
  start(): Promise<{ contentDigest: string }>;
  stop(): Promise<void>;
  request<T>(method: string, params?: readonly unknown[], options?: { readonly timeoutMs?: number | null }): Promise<T>;
  readonly running: boolean;
}

interface HistoryTurn {
  id: string;
  // The turn's own terminal, not a blanket "completed": a turn is recorded the moment it starts,
  // so the live one is in progress and an interrupted one must not read as having finished.
  status: "inProgress" | "completed" | "interrupted";
  // Epoch milliseconds from the run's own record, absent only when the store omits them. The
  // panel sorts on these; absent reads as 0, which sorts a turn above every live message.
  startedAt?: number;
  completedAt?: number;
  // `content` is present on a user message only; see the note where one is built. `atMs` is the
  // item's OWN moment, which the panel sorts on and reunites a pending message by; absent only
  // where the stored event carried no time.
  items: Array<{ type: string; id: string; text: string; phase: string; content?: unknown; atMs?: number; selfStarted?: true }>;
}

interface ThreadState {
  cwd: string;
  // The caller's creation nonce, echoed on every view. `thread/start` always carries one and
  // `requireFreshThread` rejects a thread that does not return it, so a runtime that ignored it
  // could not create a session at all. Held in memory: the SDK has nowhere to persist caller
  // metadata on an agent.
  threadSource?: string;
  // The last turn to settle, so a compaction that happens BETWEEN turns still has an item to
  // hang off. Without it an automatic compaction on an idle thread is unreportable.
  lastTurnId?: string;
  // The plugin's handle for this thread's loaded session. A per-process detail: the durable
  // identity is the thread id itself.
  sessionId: string;
  running: string[];
  // The running turn, when the host started it to report finished background commands.
  selfTurn?: string | undefined;
  // The send such a turn overtook. The host refuses that send, and the plugin wire does not
  // carry the code it refuses with.
  overtaken?: string | undefined;
  // Subagents of the running turn, and background commands, which outlive it.
  tasks?: Array<{ description?: string; model?: string }>;
  shells?: Array<{ description?: string }>;
  shellsHeld?: boolean;
  items: Map<string, Array<{ type: string; id: string; text: string; phase: string }>>;
  // The message currently being streamed, per turn. Absent once a tool call closes it, which is
  // what makes the NEXT run of text a new message instead of more of the old one.
  openItem: Map<string, string>;
  // Tool call ids already used as a message boundary, so a repeat frame of one call closes
  // nothing. Keyed by TURN and dropped when the turn settles: a long turn can make hundreds of
  // calls and a worker thread lives as long as the process, so a per-thread set would grow for
  // days. Per-turn is also the scope the stored side uses -- `answerTexts` keeps its set local
  // to one run -- and the two splitters agreeing is the whole point of the boundary.
  boundaries: Map<string, Set<string>>;
  // Cursor's run id for each turn THIS process ran, against the turn id QiYan gave that turn.
  //
  // The two views of one turn are keyed differently -- the live stream by the id the caller
  // allocated (`clientUserMessageId`), the store by `run.runId` -- so without this map the panel
  // merges them as two turns and shows every answer twice. A run from an earlier process is not
  // in here and cannot be: it has no live twin to collide with either, so it needs no entry.
  //
  // That the two ARE the same string was measured, not assumed, because nothing in this file
  // could tell the difference if they were not -- a mismatched key just misses, the row is
  // served unrewritten, and the duplicate comes back with every test still green. Against a real
  // local agent: `run.id` was "run-db21a45f-f4d9-45f5-894e-20180f244e11" and the store's only
  // `runId` for that agent was the same string.
  //
  // NOT durable, deliberately: it dies with the thread state, so endpoint loss and a
  // `thread/unsubscribe` both empty it. Turns that ran before such a boundary fall back to store
  // ids in history while their live twins may still be on screen, so a duplicate can reappear
  // for those until the panel is reopened. The durable fix is a relay keyed on what the store
  // owns, which is a change of its own.
  runTurnIds: Map<string, string>;
  // The send ids of the messages QiYan put into a turn after its prompt, in order, keyed by turn
  // id: history numbers them `turn:request:n` and stamps the nth with the nth id, so the panel pairs
  // its pending bubble with the stored row by id, not by text. And for a steer Cursor queued as a
  // follow-up run, that run's id to the steer's send id. Same lifetime and bound as `runTurnIds`.
  steerIds: Map<string, string[]>;
  followUpIds: Map<string, string>;
  // Numbers the notices for steers Cursor answered too late and did not take; see `lateSteerFailed`.
  lateSteerNotices: number;
  // Bumped whenever anything that could change this thread's transcript happens. The cache
  // below is keyed on it, so a stale page is impossible by construction rather than by TTL.
  generation: number;
  // One store read serves a whole page WALK. The reader walks up to its page budget with an RPC
  // between pages, and reading the store costs one query for the run list plus one per run --
  // so re-reading per page meant (pages x runs) sqlite round trips to show one transcript.
  // `node:sqlite` is synchronous on the main thread and this project has already had the web UI
  // stalled by lock latency on NFS-backed storage, so a hundred-turn worker opening its
  // transcript is a shape worth not repeating.
  // `at` is when the read was made: while a turn runs, the cache is good for moments, not for
  // the generation -- see `RUNNING_HISTORY_REUSE_MS`.
  historyCache?: { generation: number; at: number; turns: HistoryTurn[] };
  // What this process last told the panel about the goal: `undefined` until the first read, then
  // the goal's identity-and-status key, or null for none. See `watchGoal`.
  goalSeen?: string | null | undefined;
  goalCheckedAt?: number;
  goalReading?: boolean;
  // A forced look asked for while one was in flight. That read may have started before the
  // change it was asked to see, so it is run again rather than dropped.
  goalRecheck?: boolean;
}

export interface CursorRuntimeOptions {
  readonly id: string;
  readonly model: string;
  // Built per activation, so a restart gets a new process rather than a revived one.
  readonly createPlugin: (handlers: {
    onEvent(event: CursorSessionEvent): void;
    onExit(reason: string): void;
  }) => CursorPluginClient;
  readonly now?: () => number;
  // How long a goal command waits to see its effect in the agent's checkpoint. Overridable so
  // tests do not sit out the production budget.
  readonly goalConfirmMs?: number;
  readonly goalConfirmPollMs?: number;
  readonly goalSettleLookMs?: number;
  readonly goalEndedGraceMs?: number;
  readonly steerConfirmMs?: number;
}

// A goal command is an ordinary prompt the MODEL acts on, so its effect lands when the model gets
// to it: early in the run, but behind the model's own first response. Measured on a scratch agent,
// a `/goal` turn created its goal inside the first step. The budget bounds how long a set_goal
// blocks its caller -- and, since the tool runs under the worker's mutation lease, how long other
// changes to that worker wait behind it; an effect that has not landed by then is reported as not
// landed yet (`pending` / `clearing`), never as done.
// How long a steer waits for Cursor's answer before it is reported as taken and still on its way.
// See `turnSteer`.
const STEER_CONFIRM_MS = 15_000;

type SteerAnswer = { outcome: "delivered" | "queued" | "resend"; followUpTurnId?: string };

const GOAL_CONFIRM_MS = 30_000;
const GOAL_CONFIRM_POLL_MS = 1_000;
// How long after a goal command on an IDLE worker its own follow-up look waits. See
// `afterGoalCommand`.
const GOAL_SETTLE_LOOK_MS = 2_000;
// How long after a goal command's turn is seen to end its checkpoint is given before the read that
// decides. See `confirmGoal`.
const GOAL_ENDED_GRACE_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
// How often a RUNNING turn's goal is re-read. The model can create, finish or re-scope a goal at
// any step, and nothing tells the panel: the SDK publishes no goal event. Each read is one agent
// row and one blob, against a run that is itself making model calls, so this is a cost bounded
// well below the work it reports on.
const GOAL_WATCH_MS = 20_000;
// The words `/goal` takes as a command rather than as an objective: the two measured ones, and
// the verbs a model may plausibly read the same way. Not "set" or "complete": "set up CI" and
// "complete the migration" are objectives, and refusing them would cost more than it saves.
// The turn a goal command rode on, when its end can be observed. See `deliverGoalCommand`.
interface GoalDelivery { turnId?: string; state?: ThreadState }

// The prompt for one goal command. The `/goal` line is what the owner typed and recognises in the
// transcript; the sentence after it is what makes the command model-independent -- see `goalSet`.
function goalPrompt(command: "set" | "resume" | "continue" | "clear", objective?: string): string {
  if (command === "set") {
    return `/goal ${objective}\n\nThis is a goal command. Use your goal tool to make the objective above your goal now, `
      + "replacing any goal you already have, then work toward it.";
  }
  // An ACTIVE goal with no turn to run in. Its status needs no change, so the model is not asked
  // to touch the goal tool -- a turn is what it lacks, and the backend continues the goal inside
  // any turn it gets (measured: one ordinary message to such a worker, and continuation resumed).
  if (command === "continue") {
    return "/goal resume\n\nThis is a goal command. Your goal is still active, but no turn was working on it. "
      + "Continue working toward it now.";
  }
  if (command === "resume") {
    return "/goal resume\n\nThis is a goal command. Use your goal tool to set your paused goal active again, "
      + "then continue working toward it.";
  }
  return "/goal clear\n\nThis is a goal command. Use your goal tool to mark your current goal complete now, "
    + "then stop working on it. Do not start any other work.";
}

// How long a history read is reused while a turn is running: long enough for one panel load to
// walk its pages from one read, short enough that a refresh shows what was said since.
const RUNNING_HISTORY_REUSE_MS = 5_000;

const GOAL_COMMAND_WORDS = new Set(["clear", "resume", "pause", "cancel", "stop", "reset"]);

// The goal as the host reads it from the checkpoint. `goalId` and `continuationCount` are what
// make a Cursor goal command provable: the stored objective is the MODEL's restatement of the
// request -- measured, "each fruit name I send you" came back as "each fruit name the user
// sends" -- so equality with the requested text proves nothing.
interface CursorGoalReading {
  objective: string;
  status: "active" | "paused" | "complete";
  goalId: string;
  continuationCount: number;
}

interface CursorAgentRow {
  readonly agentId: string;
  readonly cwd?: string;
  readonly name?: string;
  readonly summary?: string;
  readonly lastModified?: number;
  readonly createdAt?: number;
  readonly archived: boolean;
}

export class CursorRuntime implements ManagedAppServerEndpoint {
  readonly id: string;
  // The plugin is a child of this process and dies with it, exactly as the local Claude host
  // does. There is no detached runtime to prove the identity of or to shut down separately.
  readonly daemonless = true;
  private endpointState: "starting" | "ready" | "unavailable" | "stopped" = "starting";
  private readonly emitter = new EventEmitter();
  private readonly threads = new Map<string, ThreadState>();
  // Background commands reported while a session opens, before it has a thread here.
  private readonly opening = new Map<string, CursorSessionEvent | undefined>();
  private plugin: CursorPluginClient | undefined;
  private digest: string | undefined;

  constructor(private readonly options: CursorRuntimeOptions) {
    this.id = options.id;
  }

  get state(): "starting" | "ready" | "unavailable" | "stopped" { return this.endpointState; }

  async start(): Promise<void> {
    if (this.plugin?.running) return;
    const plugin = this.options.createPlugin({
      onEvent: (event) => { this.project(event); },
      // runtime-lost, not connection-lost: the plugin IS this endpoint's runtime, so its exit
      // is the runtime going away rather than a transport that can be redialled.
      onExit: (reason) => { this.lose("runtime-lost", reason); },
    });
    this.plugin = plugin;
    const manifest = await plugin.start();
    this.digest = manifest.contentDigest;
    this.endpointState = "ready";
    this.emitter.emit("ready");
  }

  async closeConnection(): Promise<void> {
    this.endpointState = "stopped";
    // Every loaded thread goes with the process. Settling them here rather than letting the
    // caller discover it means a turn in flight is reported interrupted instead of simply never
    // answering.
    for (const [threadId, state] of this.threads) {
      this.dropShells(threadId, state);
      for (const turnId of state.running) this.settleTurn(threadId, turnId, "interrupted");
    }
    this.threads.clear();
    await this.plugin?.stop().catch(() => undefined);
    this.plugin = undefined;
  }

  // Daemonless: there is no runtime that outlives this process, so there is nothing to destroy
  // by identity and nothing to report having destroyed.
  async shutdownRuntime(): Promise<undefined> {
    await this.closeConnection();
    return undefined;
  }

  async runtimeIdentity(): Promise<undefined> { return undefined; }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.emitter.on("notification", listener);
    return () => this.emitter.off("notification", listener);
  }
  onReady(listener: () => void): () => void {
    this.emitter.on("ready", listener);
    return () => this.emitter.off("ready", listener);
  }
  onUnavailable(listener: (kind: EndpointLossKind) => void): () => void {
    this.emitter.on("unavailable", listener);
    return () => this.emitter.off("unavailable", listener);
  }
  onPermissionBlocked(listener: (event: PermissionBlockedEvent) => void): () => void {
    this.emitter.on("permissionBlocked", listener);
    return () => this.emitter.off("permissionBlocked", listener);
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    if (this.endpointState !== "ready") throw new AppError("ENDPOINT_UNAVAILABLE", `cursor endpoint not ready: ${this.id}`);
    const args = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "thread/start": return await this.threadStart(args) as T;
      case "thread/resume": return await this.threadResume(args) as T;
      case "thread/read": return this.threadRead(args) as T;
      case "turn/start": return await this.turnStart(args) as T;
      case "turn/steer": return await this.turnSteer(args) as T;
      case "turn/interrupt": return await this.turnInterrupt(args) as T;
      case "thread/unsubscribe": return this.threadUnsubscribe(args) as T;
      case "thread/compact/start": return await this.compactStart(args) as T;
      case "model/list": return await this.modelList() as T;
      case "thread/list": return await this.threadList(args) as T;
      case "thread/turn/trace": return await this.turnTrace(args) as T;
      case "thread/archive": return await this.threadSetArchived(args, true) as T;
      case "thread/unarchive": return await this.threadSetArchived(args, false) as T;
      // A goal is read from the agent's checkpointed conversation state (`cursor-host/goal.ts`),
      // and changed by prompting the model, which owns Cursor's goal tools -- see `goalSet`.
      case "thread/goal/get": return await this.goalGet(args) as T;
      case "thread/goal/set": {
        const result = await this.goalSet(args);
        this.afterGoalCommand(requireString(args.threadId, "threadId"));
        return result as T;
      }
      case "thread/goal/clear": {
        const result = await this.goalClear(args);
        this.afterGoalCommand(requireString(args.threadId, "threadId"));
        return result as T;
      }
      case "thread/tasks/stop": return await this.stopBackgroundWork(args) as T;
      // NOT IMPLEMENTED, which is different from unsupported by Cursor. Refused by name rather
      // than answered emptily, so nothing reads a gap as a fact about the session.
      case "thread/turns/list": return await this.turnsList(args) as T;
      case "thread/name/set":
        throw new AppError("UNSUPPORTED_CAPABILITY", `cursor endpoint does not implement ${method}`);
      default:
        throw new AppError("UNSUPPORTED_CAPABILITY", `cursor endpoint does not implement ${method}`);
    }
  }

  // Whether this endpoint can be replaced right now, in the shape the drain contract expects.
  async quiesce(): Promise<QuiesceReport> {
    if (!this.plugin?.running) return { empty: true, sessions: [] };
    return await this.plugin.request<QuiesceReport>("quiesce");
  }

  get contentDigest(): string | undefined { return this.digest; }

  // Creating the agent IS the materialization: it exists from this moment and can be resumed by
  // the id returned here, which is why `requiresThreadMaterialization` is false for this
  // provider. There is no window in which the thread is nameable but not durable.
  private async threadStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cwd = requireString(params.cwd, "cwd");
    const threadSource = typeof params.threadSource === "string" ? params.threadSource : undefined;
    const sessionId = randomUUID();
    await this.pluginRequest("open", [{ sessionId, cwd, model: this.options.model }]);
    const agentId = await this.pluginRequest<string | undefined>("agentId", [sessionId]);
    if (!agentId) {
      throw new AppError("ENDPOINT_UNAVAILABLE", "cursor agent was created without an id to resume it by");
    }
    this.threads.set(agentId, {
      cwd, sessionId, running: [], items: new Map(), openItem: new Map(), boundaries: new Map(), runTurnIds: new Map(), steerIds: new Map(), followUpIds: new Map(), lateSteerNotices: 0, generation: 0,
      ...(threadSource === undefined ? {} : { threadSource }),
    });
    return this.threadView(agentId, cwd);
  }

  private async threadResume(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const cwd = requireString(params.cwd, "cwd");
    const existing = this.threads.get(threadId);
    if (existing) return this.threadView(threadId, existing.cwd);
    const sessionId = randomUUID();
    let early: CursorSessionEvent | undefined;
    this.opening.set(sessionId, undefined);
    try {
      await this.pluginRequest("open", [{ sessionId, cwd, model: this.options.model, agentId: threadId }]);
      early = this.opening.get(sessionId);
    } finally {
      this.opening.delete(sessionId);
    }
    this.threads.set(threadId, { cwd, sessionId, running: [], items: new Map(), openItem: new Map(), boundaries: new Map(), runTurnIds: new Map(), steerIds: new Map(), followUpIds: new Map(), lateSteerNotices: 0, generation: 0 });
    if (early) this.project(early);
    // A goal this agent already has -- set by its model before QiYan last restarted -- reaches the
    // panel now, rather than at the end of whatever turn runs next.
    this.watchGoal(threadId, true);
    return this.threadView(threadId, cwd);
  }

  // A live view, with no turns: this provider's history belongs to the plugin and is not served
  // yet (`historySource: "plugin"`). Reporting an empty list is not a claim that the thread is
  // empty — `historyReadable` answers false for this provider, so nothing reads it as one.
  private threadRead(params: Record<string, unknown>): Record<string, unknown> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    return this.threadView(threadId, state.cwd);
  }

  private async turnStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const turnId = requireString(params.clientUserMessageId, "clientUserMessageId");
    // A reasoning effort IS settable here, which this file refused for a while on the strength
    // of one spelling (`grok-4.7[reasoning_effort=xhigh]`). `ModelSelection.params` is the real
    // route, and the catalogue declares which parameter carries effort on each model. The
    // resolution is the host's job, because the catalogue lives there.
    const effort = typeof params.effort === "string" ? params.effort : undefined;
    // The model IS settable per turn — `send({ model })` is a documented SDK option and the
    // agent keeps the new selection afterwards. The previous version refused it, which was a
    // limitation of this file rather than of Cursor.
    const model = typeof params.model === "string" ? params.model : undefined;
    // Cursor's alone: `300k` or `1m`, per model, resolved against the catalogue by the host for
    // the same reason effort is. Every `1m` variant is `isMaxMode: true`, a pricing change.
    const contextLen = typeof params.context_len === "string" ? params.context_len : undefined;
    const input = inputToSend(params.input);
    if (state.running.length > 0) {
      if (state.selfTurn !== undefined) throw busyWith(threadId, state.selfTurn);
      // Refused rather than queued. The SDK runs one turn per agent, so a queue here would be
      // QiYan's own invention — and one the dispatcher would have no way to observe.
      throw new AppError("SESSION_BUSY", `${threadId} already has a turn in flight`);
    }
    // No in-process copy of the transcript is kept. The SDK's local store records the run and
    // the owner's words as the turn is sent, and that is the single source `thread/turns/list`
    // serves -- so an interrupted turn keeps its question because the STORE has it, not because
    // this process remembered. A second source was kept here once; it keyed turns by the
    // clientUserMessageId while the store keys them by run id, so a page walk that crossed
    // between the two produced an unresolvable cursor.
    state.running.push(turnId);
    state.overtaken = undefined;
    state.generation += 1;
    try {
      const accepted = await this.pluginRequest<boolean>("send", [
        state.sessionId, turnId, input.text,
        {
          ...(input.images.length > 0 ? { images: input.images } : {}),
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          ...(contextLen === undefined ? {} : { contextLen }),
        },
      ]);
      if (!accepted) {
        // The plugin already holds this uuid: a retry of a send that was accepted before an
        // ambiguous transport failure. Reporting it as a fresh start would double-count it.
        return { turn: { id: turnId, status: "inProgress" } };
      }
    } catch (error) {
      state.running = state.running.filter((id) => id !== turnId);
      state.generation += 1;
      // The host began a turn of its own before this send reached it, and took nothing.
      if (state.overtaken === turnId) {
        state.overtaken = undefined;
        if (state.selfTurn !== undefined) throw busyWith(threadId, state.selfTurn);
      }
      // A change in background work while this send was pending was not published.
      if (state.shells !== undefined) this.publishActivity(threadId, state);
      throw error;
    }
    this.emitter.emit("notification", "turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
    // The prompt, under the id and send id the re-keyed history gives it.
    this.publishOwnerMessage(threadId, turnId, `${turnId}:request`, turnId, input.text);
    return { turn: { id: turnId, status: "inProgress" } };
  }

  private publishOwnerMessage(threadId: string, turnId: string, itemId: string, clientId: string, text: string): void {
    if (text.length === 0) return;
    this.emitter.emit("notification", "item/completed", {
      threadId, turnId, item: { type: "userMessage", id: itemId, clientId, content: [{ type: "text", text, text_elements: [] }] },
    });
  }

  // The SDK says what the caller must do and QiYan does exactly that (see cursor-host/sdk.ts).
  //
  // "resend" becomes OPERATION_CONFLICT whose message says the text was NOT sent. Nothing in
  // QiYan resends it automatically: `turnNoLongerSteerable` serves the ASSISTANT's own
  // conversation, whose endpoint is the built-in assistant-local, so a worker steer never
  // reaches it. The owner's words reach the assistant as a failure and the assistant decides.
  // That is a real gap, recorded in §11 of the harness design — not a deliberate conservatism,
  // because the SDK states ownership stays with the caller here.
  //
  // "queued" is NOT folded into "delivered". Ownership transferred either way, so nothing is
  // resent — but a queued steer runs as a SEPARATE follow-up, and reporting it as the running
  // turn's id would durably attribute the owner's text to a turn that never contained it.
  // `confirmOnly`: a slow answer is an uncertain failure rather than a taken message. For a goal
  // command, whose caller checks the command's effect on the turn it was steered into: one that
  // Cursor later queued as a follow-up would read as having had no effect, and be sent again.
  private async turnSteer(params: Record<string, unknown>, confirmOnly = false): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const text = inputToSend(params.input).text;
    if (text.length === 0) throw new AppError("CONFIGURATION_ERROR", "turn/steer requires input text");
    const running = state.running[0];
    if (!running) throw new AppError("SESSION_IDLE", `${threadId} has no turn to steer`);
    const expected = typeof params.expectedTurnId === "string" ? params.expectedTurnId : undefined;
    if (expected !== undefined && expected !== running) {
      throw new AppError("OPERATION_CONFLICT",
        `turn ${expected} is no longer running (${running} is); send it as a new turn instead`);
    }
    const clientId = typeof params.clientUserMessageId === "string" && params.clientUserMessageId.length > 0
      ? params.clientUserMessageId : undefined;
    // Cursor answers a steer only when the turn can take the text: measured, a steer sent while
    // a `task` subagent ran was answered six minutes later, when the subagent finished. The caller
    // holds the worker's lock while it waits here, and a stop needs that lock -- so this waits a
    // short while for a quick answer and otherwise reports the message as taken and still on its
    // way, settling Cursor's answer whenever it comes (`settleLateSteer`). A fixed limit that
    // reported failure instead put a message Cursor had queued back in the owner's box, and the
    // resend arrived twice. The request itself has no limit; the plugin ends it when the turn ends.
    const request = this.pluginRequest<SteerAnswer>("steer", [state.sessionId, text], { timeoutMs: null });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      request.then((answer) => ({ answer }), (error: unknown) => ({ error })),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.options.steerConfirmMs ?? STEER_CONFIRM_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (answered === undefined) {
      // Contained: a throw in either handler would otherwise be an unhandled rejection, which
      // ends the process.
      void request.then(
        (answer) => { this.settleLateSteer(threadId, running, clientId, text, answer); },
        (error: unknown) => { this.lateSteerUnconfirmed(threadId, clientId, text, error instanceof Error ? error.message : String(error)); },
      ).catch(() => undefined);
      if (confirmOnly) {
        throw new AppError("OPERATION_UNCERTAIN",
          "Cursor has not yet confirmed the command; the turn may take it when its current step finishes");
      }
      // Known limit: a late "queued" answer means the text runs as a follow-up, after this turn,
      // while the caller has already attributed it to `running`. The follow-up's id is still
      // recorded (`settleLateSteer`), so the owner's message is stamped on the turn that ran it.
      return { turnId: running };
    }
    if ("error" in answered) throw answered.error;
    const result = answered.answer;
    if (result.outcome === "resend") {
      throw new AppError("OPERATION_CONFLICT",
        `turn ${running} did not take the steer; send it as a new turn instead`);
    }
    // A queued steer is not a steer: ownership transferred, but to a SEPARATE follow-up run,
    // not to the turn in flight. So `running` is the wrong id to report, and so is a null one --
    // the caller writes the returned id into `assistantDelegatedTurns` and `managedEpochs`, and
    // a null there is a durable row keyed on something that is not a turn.
    //
    // The SDK names the follow-up when it can ("`run` is the run that follow-up starts, absent
    // when the server does not name it"). When it does, that id is the truthful answer. When it
    // does not, QiYan cannot correlate the turn the owner's text will run as -- which is an
    // uncertain send, not a success. OPERATION_UNCERTAIN is deliberately NOT in
    // `isProvenSendNoEffect`, so attachment holds stay retained: the text IS going to run.
    if (result.outcome === "queued") {
      if (result.followUpTurnId === undefined) {
        throw new AppError("OPERATION_UNCERTAIN",
          `cursor queued the steer as a follow-up it did not name; it will run on ${threadId}, `
          + "and QiYan cannot correlate which turn it becomes");
      }
      if (clientId !== undefined) remember(state.followUpIds, result.followUpTurnId, clientId);
      return { turnId: result.followUpTurnId, queued: true };
    }
    this.recordDeliveredSteer(state, threadId, running, clientId, text);
    return { turnId: running };
  }

  // Numbered by arrival, as the stored run numbers the messages sent into it. One with no send id
  // still takes its place, or every later steer would be stamped with its neighbour's id.
  private recordDeliveredSteer(state: ThreadState, threadId: string, turnId: string, clientId: string | undefined, text: string): void {
    const steers = state.steerIds.get(turnId) ?? [];
    steers.push(clientId ?? "");
    remember(state.steerIds, turnId, steers);
    if (clientId !== undefined) this.publishOwnerMessage(threadId, turnId, `${turnId}:request:${steers.length}`, clientId, text);
  }

  // Cursor's answer to a steer already reported as taken. Delivered and queued are recorded as
  // they would have been on time; a queued one with no named follow-up still runs, so there is
  // nothing to tell. One Cursor did not take is the owner's to send again, and the only place
  // left to say so is the worker's own panel.
  private settleLateSteer(threadId: string, turnId: string, clientId: string | undefined, text: string, answer: SteerAnswer): void {
    const state = this.threads.get(threadId);
    if (!state) return;
    if (answer.outcome === "delivered") { this.recordDeliveredSteer(state, threadId, turnId, clientId, text); return; }
    if (answer.outcome === "queued") {
      if (clientId !== undefined && answer.followUpTurnId !== undefined) remember(state.followUpIds, answer.followUpTurnId, clientId);
      return;
    }
    this.lateSteerNotice(threadId, clientId, text, "was not delivered: Cursor did not take it into the turn. Please send it again.");
  }

  // No answer at all -- the turn ended first, or the plugin went away. Cursor may still have taken
  // the text, so the owner is told to look before sending it again, not simply to resend.
  private lateSteerUnconfirmed(threadId: string, clientId: string | undefined, text: string, reason: string): void {
    this.lateSteerNotice(threadId, clientId, text, `was not confirmed by Cursor (${reason}). If it does not appear in the conversation, send it again.`);
  }

  // Live only: the notice is not part of the stored conversation, so it does not survive a reload.
  private lateSteerNotice(threadId: string, clientId: string | undefined, text: string, what: string): void {
    const state = this.threads.get(threadId);
    const turnId = state?.running[0] ?? state?.lastTurnId;
    if (!state || turnId === undefined) return;
    state.lateSteerNotices += 1;
    const quoted = text.length > 80 ? `${text.slice(0, 80)}…` : text;
    this.emitter.emit("notification", "item/completed", {
      threadId, turnId,
      item: {
        type: "agentMessage", id: `${turnId}:steer-notice:${state.lateSteerNotices}`, phase: "commentary",
        ...(clientId ? { unsettledClientId: clientId } : {}),
        text: `[Your message "${quoted}" ${what}]`,
      },
    });
  }

  private async turnInterrupt(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    const turnId = requireString(params.turnId, "turnId");
    const state = this.requireThread(threadId);
    if (state.running[0] !== turnId) {
      throw new AppError("SESSION_IDLE", `turn ${turnId} is not the running turn on ${threadId}`);
    }
    await this.pluginRequest("interrupt", [state.sessionId]);
    return {};
  }

  // Ends the background commands an idle worker left running. Subagents live inside a turn and
  // end with `turn/interrupt`.
  private async stopBackgroundWork(params: Record<string, unknown>): Promise<{ stopped: number; remaining: number }> {
    const state = this.requireThread(requireString(params.threadId, "threadId"));
    return await this.pluginRequest<{ stopped: number; remaining: number }>("stopBackgroundWork", [state.sessionId]);
  }

  // Compaction, asked for. The automatic kind needs no caller and arrives as the same event.
  private async compactStart(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    // Bumped again once the run has SETTLED. The `session/compacted` bump happens from inside
    // the summarize stream, before the run is terminal in Cursor's store, so a reader that
    // landed in that window cached a page where the compaction was still in progress -- and
    // with nothing left to bump afterwards, that page stayed "fresh" forever and the thread
    // reported a turn that had already finished as permanently open. This request resolves only
    // once `run.wait()` has.
    //
    // In a `finally`, not after the await. The failure is the case that needs it most:
    // `session/compacted` can have arrived and bumped once while the run was still streaming,
    // a concurrent reader can have cached that mid-flight page, and `compact` can then throw at
    // `run.wait()` -- leaving the stale "still in progress" page pinned exactly as it was before
    // any of this.
    try {
      await this.pluginRequest("compact", [state.sessionId]);
    } finally {
      state.generation += 1;
    }
    return {};
  }

  // The thread's conversation, PAGED.
  //
  // Served from the SDK's own local store, which is what makes a worker's past survive this
  // process: the in-memory record of a turn dies with QiYan, and the store does not. The
  // in-memory record is the fallback for a host built without a store, and ONLY for that —
  // a store that exists and cannot be read is reported, because "this worker has said nothing"
  // and "QiYan could not find out" are different answers and only one of them is true.
  //
  // The reader asks for 12 turns at a time and walks older pages only while `nextCursor` is
  // non-null, so a single page would cap a readable transcript at its newest 12 turns. The
  // cursor names the last TURN of the page, never its index: an index is stable under append
  // only in ascending order, and the reader always asks descending, where appending PREPENDS to
  // the view and shifts every index by one.
  // The account's real catalogue, from Cursor. This used to answer with the endpoint's own
  // configured model, which made every configuration self-consistent: an invented model id read
  // back as "the one model this endpoint has" and was only refused later, by a real turn, at a
  // layer that reported the failure as a thread that was never created.
  // The Cursor agents this machine's store holds, in the thread shape adoption reads.
  //
  // What this DOES answer: which sessions exist, so an owner can adopt one. What it does NOT
  // answer: `sourceKinds`. The SDK records no creation source on an agent, so this endpoint
  // cannot filter by one and does not pretend to -- `threadsDiscoverableBySource` stays false,
  // and recovery refuses rather than reading an unfiltered list as proof that its thread is or
  // is not here. Returning rows while that capability is false is deliberate, not an oversight:
  // "these sessions exist" and "operation X created none" are different claims, and only the
  // first is answerable.
  //
  // `status` is idle-with-no-turns for the same reason Claude's is: a discovery row carries no
  // live state, the real status is re-read on resume, and adoption reads `status.type` on this
  // row -- so omitting it is a TypeError, and inventing one would be a lie.
  private async threadList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const page = await this.pluginRequest<{ items: CursorAgentRow[]; nextCursor?: string }>("agents", [{
      ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
      archived: params.archived === true,
      ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
      ...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
    }]);
    const data = page.items.map((item) => ({
      id: item.agentId,
      cwd: item.cwd ?? "",
      updatedAt: item.lastModified ?? item.createdAt ?? 0,
      preview: item.summary ?? item.name ?? "",
      status: { type: "idle" as const },
      turns: [],
    }));
    return { data, nextCursor: page.nextCursor ?? null };
  }

  private async threadSetArchived(params: Record<string, unknown>, archived: boolean): Promise<Record<string, unknown>> {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (threadId === undefined || threadId.length === 0) {
      throw new AppError("THREAD_NOT_FOUND", `cursor ${archived ? "archive" : "unarchive"} requires a threadId`);
    }
    const cwd = this.threads.get(threadId)?.cwd ?? (typeof params.cwd === "string" ? params.cwd : undefined);
    await this.pluginRequest("setArchived", [threadId, archived, cwd]);
    return {};
  }

  private async modelList(): Promise<Record<string, unknown>> {
    const models = await this.pluginRequest<Array<{ id: string; displayName?: string }>>("models");
    return { data: models, nextCursor: null };
  }

  private async turnsList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    // No fallback to `state.history`. There is no skew path — the plugin is built from an asset
    // in this same release, so a build whose `history` is unimplemented cannot happen — and the
    // two sources key turns differently (`run.runId` versus the clientUserMessageId), so a
    // source switch between page one and page two would make the cursor unresolvable and report
    // it as an unknown cursor, naming the wrong cause. A store that cannot be read surfaces as
    // the OPERATION_FAILED it is.
    const cached = state.historyCache;
    // The generation is captured BEFORE the read and compared against afterwards. Leases are not
    // mutually exclusive, so a panel poll's `history` RPC can still be in flight when a
    // compaction settles and bumps -- and storing the result under the generation as it reads
    // AFTER the await would file the pre-compaction snapshot under the post-compaction key,
    // where it stays "fresh" until the next turn. The tool looking for the boundary would then
    // poll that stale page and report the compaction as not yet visible. On this project's
    // NFS-backed sqlite that RPC window is exactly the latency it has been bitten by before.
    const generation = state.generation;
    const now = (this.options.now ?? Date.now)();
    // The generation moves when a turn starts or settles, never DURING one -- and the store does:
    // every reply, and every message the owner sends into the running turn, lands in it while
    // the generation stands still. A goal turn runs for hours, so the cache served one read from
    // the morning for the whole day, and each page refresh lost everything said since. While a
    // turn runs, a read is reused only for the moments a single panel load takes to walk its
    // pages, which is what the cache is for.
    const fresh = cached !== undefined && cached.generation === generation
      && (state.running.length === 0 || now - cached.at < RUNNING_HISTORY_REUSE_MS);
    const history = fresh
      ? cached.turns
      : await this.pluginRequest<HistoryTurn[]>("history", [threadId, state.cwd]);
    // Not cached when it has the shape of a transcript read that came back short: finished turns
    // with replies and not ONE owner message among them. The prompts come from a separate file,
    // and a read of it that succeeds with too little -- empty, truncated, a stale NFS view --
    // yields exactly this, which the cache then served for the rest of a turn. A worker whose
    // transcript genuinely holds nothing only costs a re-read; a short read is no longer kept.
    // Stamped when the read FINISHED: a read that took longer than the window would otherwise be
    // filed already expired, and every page of the same walk would read the whole store again.
    if (!fresh && state.generation === generation && !promptsMissing(history)) {
      state.historyCache = { generation, at: (this.options.now ?? Date.now)(), turns: history };
    }
    const ordered = params.sortDirection === "desc" ? [...history].reverse() : [...history];
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.trunc(params.limit) : ordered.length;
    const offset = decodeHistoryCursor(params.cursor, ordered);
    const page = ordered.slice(offset, offset + limit);
    const next = offset + page.length;
    const claimed = new Set<string>();
    return {
      // Re-keyed to the turn id the live stream used, where this process knows it. The cursor
      // below deliberately stays the STORE's id: it is resolved against `ordered`, which is the
      // unrewritten list, so rewriting it too would make the next page unresolvable.
      //
      // `claimed` is the guard against two runs mapped to one turn id -- which needs a reused
      // `clientUserMessageId`, so it should be impossible -- putting two same-id turns in one
      // page, where the panel's merge-by-id would silently drop one of the owner's answers.
      // Declining to rewrite the second shows both, which is the honest failure.
      //
      // Per PAGE, and first-claimant-wins in the order this page is served: two such turns in
      // different pages are both re-keyed, and `sortDirection` decides which one is "first". It
      // narrows an impossible case; it is not a total guarantee.
      data: page.map((turn) => {
        const mapped = state.runTurnIds.get(turn.id);
        // A turn named by its own first run keeps that name; a later run of it that history did
        // not fold in keeps its own.
        const taken = mapped !== undefined && mapped !== turn.id && state.runTurnIds.get(mapped) === mapped;
        if (mapped === undefined || taken || claimed.has(mapped)) {
          return rekeyTurn(turn, undefined, sendIdsOf(undefined, state.followUpIds.get(turn.id)));
        }
        claimed.add(mapped);
        return rekeyTurn(turn, mapped, sendIdsOf(state.steerIds.get(mapped), state.followUpIds.get(turn.id) ?? mapped));
      }),
      nextCursor: next < ordered.length ? (page.at(-1)?.id ?? null) : null,
    };
  }

  // One turn's reasoning trace, fetched when someone opens it and not before.
  //
  // The id this takes is the TURN id as the panel knows it, which is one of two things: the id
  // QiYan allocated, if this process ran the turn and re-keyed its history row, or the store's
  // own run id, if it did not. The map is searched for the first and the id is used as-is for
  // the second -- which is exactly the pair `rekeyTurn` swaps between, so the panel can ask
  // about any turn it can see without knowing which of the two it is holding.
  private async turnTrace(params: Record<string, unknown>): Promise<{ entries: Array<{ atMs?: number; text: string }> }> {
    const threadId = requireString(params.threadId, "threadId");
    const turnId = requireString(params.turnId, "turnId");
    const state = this.requireThread(threadId);
    let runId = turnId;
    for (const [run, turn] of state.runTurnIds) if (turn === turnId) { runId = run; break; }
    // The thread id IS the Cursor agent id, which is what makes this scoping free: the host
    // refuses a run that does not belong to it, so a turn id from another worker's panel reads
    // as a missing run rather than as that worker's reasoning.
    const entries = await this.pluginRequest<Array<{ atMs?: number; text: string }>>("trace", [threadId, runId, state.cwd]);
    return { entries: Array.isArray(entries) ? entries : [] };
  }

  private async goalGet(params: Record<string, unknown>): Promise<{ goal: CursorGoalReading | null; known: true }> {
    return { goal: await this.readGoal(requireString(params.threadId, "threadId")), known: true };
  }

  // The thread id IS the Cursor agent id, so the host reads exactly this agent's state.
  private async readGoal(threadId: string): Promise<CursorGoalReading | null> {
    const state = this.requireThread(threadId);
    const answer = await this.pluginRequest<{ goal?: Partial<Record<keyof CursorGoalReading, unknown>> | null; known?: unknown }>("goal", [threadId, state.cwd]);
    const goal = answer?.goal;
    if (answer?.known !== true || goal === undefined) {
      throw new AppError("OPERATION_FAILED", "cursor host returned no goal reading");
    }
    if (goal === null) return null;
    if (typeof goal.objective !== "string" || typeof goal.goalId !== "string"
      || (goal.status !== "active" && goal.status !== "paused" && goal.status !== "complete")) {
      throw new AppError("OPERATION_FAILED", "cursor host returned a malformed goal");
    }
    return {
      objective: goal.objective,
      status: goal.status,
      goalId: goal.goalId,
      continuationCount: typeof goal.continuationCount === "number" ? goal.continuationCount : 0,
    };
  }

  // Tells the panel when the goal changes, as Codex does natively with `thread/goal/updated`.
  //
  // Cursor publishes no goal event -- its goal tool calls are filtered out of the stream -- so
  // the only way to notice a goal the MODEL set mid-run is to look. This looks at the moments a
  // change can have become visible: a turn ending, a goal command returning, a thread opening,
  // and, while a turn runs, at most every GOAL_WATCH_MS on the back of the worker's own activity.
  // Only a CHANGE is emitted, so a long turn costs reads, not notifications.
  //
  // A failed read is dropped, not reported as "no goal": the next trigger reads again, and the
  // panel keeps showing the last thing that was actually read.
  private watchGoal(threadId: string, force: boolean): void {
    const state = this.threads.get(threadId);
    if (!state) return;
    if (state.goalReading) {
      if (force) state.goalRecheck = true;
      return;
    }
    const now = (this.options.now ?? Date.now)();
    if (!force && state.goalCheckedAt !== undefined && now - state.goalCheckedAt < GOAL_WATCH_MS) return;
    state.goalReading = true;
    state.goalRecheck = false;
    state.goalCheckedAt = now;
    void this.readGoal(threadId).then((goal) => {
      if (this.threads.get(threadId) !== state) return;
      const key = goal === null ? null : `${goal.goalId}\0${goal.status}\0${goal.objective}`;
      if (key === state.goalSeen) return;
      state.goalSeen = key;
      if (goal === null) {
        this.emitter.emit("notification", "thread/goal/cleared", { threadId });
        return;
      }
      // Stamped with when the read STARTED: a goal event the dashboard already holds that is newer
      // than this read must not be overwritten by it.
      this.emitter.emit("notification", "thread/goal/updated", {
        threadId,
        turnId: state.running[0] ?? null,
        goal: { objective: goal.objective, status: goal.status, updatedAt: now },
      });
    }, () => undefined).finally(() => {
      state.goalReading = false;
      if (state.goalRecheck && this.threads.get(threadId) === state) this.watchGoal(threadId, true);
    });
  }

  // A goal command's caller shows what the command returned (`pending`, `clearing`, or the goal
  // itself), so the watcher's memory of what it last emitted no longer describes the panel. It is
  // forgotten, and the next read is emitted even if the goal is unchanged -- otherwise a command
  // the model never acted on would leave `pending` on the panel for good. That read is not taken
  // at once, which would race the caller's own answer; it comes with the next activity window or
  // the end of the turn, both of which are moments the command can have been acted on.
  //
  // An idle worker has neither: its command turn already ended, and its end-of-turn read ran
  // before the caller wrote `pending`. So it gets one look of its own, a moment later -- late
  // enough that the read is stamped after the caller's answer and is not discarded as older.
  private afterGoalCommand(threadId: string): void {
    const state = this.threads.get(threadId);
    if (!state) return;
    state.goalSeen = undefined;
    state.goalCheckedAt = (this.options.now ?? Date.now)();
    if (state.running.length > 0) return;
    const timer = setTimeout(() => {
      if (this.threads.get(threadId) === state) this.watchGoal(threadId, true);
    }, this.options.goalSettleLookMs ?? GOAL_SETTLE_LOOK_MS);
    timer.unref?.();
  }

  // Cursor has no client call for a goal: its goal tools are the MODEL's, and it uses them when a
  // prompt explicitly asks. So every command here is a prompt, delivered like any other, and
  // judged only by what the agent's checkpoint says afterwards.
  //
  // `/goal` is NOT a command Cursor parses: it is text, and whether the model reads it as one is
  // the model's call. composer-2.5 does; gpt-6.1-sol, given `/goal <objective>` alone, did the
  // work and never created a goal. So each command keeps the `/goal` line the owner recognises
  // and then says plainly which tool call it wants (`goalPrompt`). Each wording was checked on
  // BOTH models before it was written down:
  //
  //   set     created a goal; sent while another goal existed, it REPLACED it (new goal id).
  //           The objective is stored as the model restates it.
  //   resume  re-activated a paused goal (it was continued again)
  //   clear   ended the goal: the model sets it `complete`. Cursor has no clear a prompt can
  //           reach -- CLEARED exists in the enum, not in the tools.
  //
  // There is no pause. The model's tool can set `active` or `complete` and nothing else, and the
  // backend pauses an idle goal ON ITS OWN (measured: after 3-9 continuations with nothing to
  // do), so `paused` is a state Cursor reaches, not one QiYan can ask for.
  private async goalSet(params: Record<string, unknown>): Promise<{ goal: unknown }> {
    const threadId = requireString(params.threadId, "threadId");
    const objective = typeof params.objective === "string" ? params.objective.trim() : "";
    if (params.tokenBudget !== undefined) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "cursor goals have no token budget");
    }
    if (objective.length > 0) {
      // `/goal clear the cache` would reach the model as the clear command. The wording is the
      // model's to interpret, so an objective that opens with a command word is refused rather
      // than sent in the hope it is read as an objective.
      const first = /^[a-z]+/iu.exec(objective)?.[0]?.toLowerCase();
      if (first !== undefined && GOAL_COMMAND_WORDS.has(first)) {
        throw new AppError("CONFIGURATION_ERROR",
          `a cursor goal objective cannot start with "${first}", which /goal reads as a command; reword it`);
      }
    }
    const before = await this.readGoal(threadId);
    if (objective.length > 0) {
      const delivery = await this.deliverGoalCommand(threadId, goalPrompt("set", objective), params);
      // A goal whose id is not the one that was there before: the one this command created.
      const applied = await this.confirmAfterDelivery(threadId, delivery, "set the goal",
        (goal) => goal !== null && goal.goalId !== before?.goalId);
      return { goal: applied ?? { objective, status: "pending" } };
    }
    if (params.status === "paused") {
      throw new AppError("UNSUPPORTED_CAPABILITY",
        "cursor goals cannot be paused on request: the backend pauses an idle goal by itself, and the model's goal tool can only set active or complete");
    }
    if (params.status !== "active") {
      throw new AppError("CONFIGURATION_ERROR", "thread/goal/set needs an objective, or status active to resume");
    }
    // Refusals before anything is sent carry a no-effect code, so the operation ends failed with
    // the reason instead of waiting on a recovery that has nothing to find.
    if (before === null) throw new AppError("CONFIGURATION_ERROR", "this cursor worker has no goal to resume");
    // Active and being worked on: nothing to do. Active and IDLE is the state a restart leaves
    // behind -- measured: cancelling a goal's run and reopening the agent left the goal `active`
    // with nothing running, and it stayed that way until a message gave it a turn. Answering
    // "already active" there was a resume that did nothing.
    if (before.status === "active") {
      if (this.requireThread(threadId).running.length > 0) return { goal: before };
      const delivery = await this.deliverGoalCommand(threadId, goalPrompt("continue"), params);
      const applied = await this.confirmAfterDelivery(threadId, delivery, "resume the goal",
        // Continued again, or finished: a turn that completes the goal before its lap ends sends
        // no continuation, and nothing about the goal's status was asked to change.
        (goal) => goal?.goalId === before.goalId
          && (goal.continuationCount > before.continuationCount || goal.status === "complete"));
      return { goal: applied ?? { ...before, status: "pending" } };
    }
    // Only a PAUSED goal was ever resumed by prompt. A complete one is finished work: whether the
    // model would reopen it or start another is unmeasured, so it is not asked.
    if (before.status === "complete") {
      throw new AppError("CONFIGURATION_ERROR", "this cursor worker's goal is complete; set a new goal instead of resuming it");
    }
    const delivery = await this.deliverGoalCommand(threadId, goalPrompt("resume"), params);
    // Re-activated, or already continued since: an idle goal is paused again by the backend
    // within a few continuations, so `active` alone would miss a resume that worked.
    const applied = await this.confirmAfterDelivery(threadId, delivery, "resume the goal", (goal) => goal?.goalId === before.goalId
      && (goal.status === "active" || goal.continuationCount > before.continuationCount));
    // Not seen yet: `pending`, as for a set -- the command is on its way. Answering with the goal
    // as it still is (`paused`) would read as a resume that did nothing.
    return { goal: applied ?? { ...before, status: "pending" } };
  }

  private async goalClear(params: Record<string, unknown>): Promise<{ goal: unknown }> {
    const threadId = requireString(params.threadId, "threadId");
    const before = await this.readGoal(threadId);
    // Nothing is being pursued, so there is nothing to stop -- and sending the worker a turn to
    // say so would cost a model call to change nothing.
    if (before === null || before.status === "complete") return { goal: before };
    const delivery = await this.deliverGoalCommand(threadId, goalPrompt("clear"), params);
    // Ended, and nothing else: a DIFFERENT goal in its place is the model starting new work, not
    // the cancel this asked for.
    const applied = await this.confirmAfterDelivery(threadId, delivery, "end the goal",
      (goal) => goal === null || goal.status === "complete");
    // `clearing`, as for Claude: the command is on its way and the goal is still there. Reporting
    // it gone would show the panel a stopped goal the worker is still pursuing.
    if (applied === undefined) return { goal: { ...before, status: "clearing" } };
    return { goal: applied };
  }

  // Polls the checkpoint until it agrees, or the budget runs out. `undefined` is "not yet" rather
  // than a failure: the prompt was delivered and the model will very likely act on it, and
  // throwing would invite a retry that sends it twice. A read that FAILS is not "not yet" -- it is
  // a reason, and it is thrown.
  //
  // One "not yet" IS final: the turn that carried the command has ENDED and the checkpoint still
  // disagrees. The model had the command and its whole turn to act on it, and did something else
  // -- measured: a model that read `/goal <objective>` as a task did the task and created no
  // goal. That is a failure with its reason, and the goal is observed unchanged, so it is a
  // failure with no effect on the goal. It is not "nothing happened": the model may have acted on
  // the text as an ordinary task, and the message says so, so a resend is a decision.
  //
  // The SDK's last checkpoint write and the turn's end reach QiYan by separate paths. Measured
  // over three goal-command runs, every checkpoint write landed BEFORE the run's stream ended (the
  // last 30-162ms before) and none after. The host still has to relay the end, and three runs are
  // not a guarantee, so a turn seen ended is read again after GOAL_ENDED_GRACE_MS -- a margin over
  // a measured order -- before its answer is final. A thread REPLACED since delivery (the host died and it was reopened) is
  // not a turn that ended: the command was cut off, and a resumed worker may still act on it --
  // uncertain, not no effect.
  private async confirmGoal(
    threadId: string,
    delivery: GoalDelivery,
    what: string,
    matches: (goal: CursorGoalReading | null) => boolean,
  ): Promise<CursorGoalReading | null | undefined> {
    const budget = this.options.goalConfirmMs ?? GOAL_CONFIRM_MS;
    const poll = this.options.goalConfirmPollMs ?? GOAL_CONFIRM_POLL_MS;
    const deadline = Date.now() + budget;
    for (;;) {
      const current = this.threads.get(threadId);
      if (delivery.state !== undefined && current !== delivery.state) {
        throw new AppError("OPERATION_UNCERTAIN", "the worker's session was replaced before the goal command could be confirmed");
      }
      const ended = delivery.turnId !== undefined && !(current?.running.includes(delivery.turnId) ?? false);
      if (ended) await sleep(this.options.goalEndedGraceMs ?? GOAL_ENDED_GRACE_MS);
      const goal = await this.readGoal(threadId);
      if (matches(goal)) return goal;
      if (ended && this.threads.get(threadId) === delivery.state) {
        throw tagObservedOutcome(new AppError("OPERATION_FAILED",
          `the worker ended the turn carrying the goal command and did not ${what}; it may have acted on the text `
          + "as an ordinary task, so check its output before sending the command again"), "no_effect");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await sleep(Math.min(poll, remaining));
    }
  }

  // Once the command is delivered, nothing that goes wrong may read as "no effect": the worker
  // has the prompt and may act on it, so a failure to CONFIRM it (the host dying, a read failing)
  // is uncertain. Reporting it with its own code -- THREAD_NOT_FOUND from a dead host, say --
  // would let the caller conclude nothing happened and send the command a second time.
  private async confirmAfterDelivery(
    threadId: string,
    delivery: GoalDelivery,
    what: string,
    matches: (goal: CursorGoalReading | null) => boolean,
  ): Promise<CursorGoalReading | null | undefined> {
    try {
      return await this.confirmGoal(threadId, delivery, what, matches);
    } catch (error) {
      if (observedOutcome(error) === "no_effect") throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new AppError("OPERATION_UNCERTAIN", `goal command was delivered, but its effect could not be read: ${reason}`);
    }
  }

  // An idle worker takes the command as its own turn; a working one takes it as a steer into the
  // turn it is running, which is the only way a goal that is driving a run can be reached at all.
  // Measured for `/goal clear` steered into a goal-driven run: the steer was `complete_delivered`
  // and the goal read `complete`. A steered set or resume is inferred from the same mechanism.
  // Each outcome is judged by the checkpoint afterwards either way, never by the delivery.
  // Each refusal (`SESSION_BUSY` racing a turn that just started, a steer the run would not take)
  // reaches the caller with its reason.
  //
  // A command sent as its own turn carries the worker's pending settings, as any turn does: a
  // Cursor setting applies only to the send it rides on, so without them the command ran on
  // whatever model the agent last used -- measured, a worker set to composer-2.5 took its first
  // goal command on its creation model. A steer joins a turn whose settings are already fixed.
  //
  // Returns the turn the command rode on, when it is one whose END can be observed: its own turn,
  // or the running turn a delivered steer joined. A steer queued as a follow-up is not in the
  // running set until it starts, so its absence there says nothing, and no turn is returned.
  private async deliverGoalCommand(threadId: string, command: string, settings: Record<string, unknown>): Promise<GoalDelivery> {
    const state = this.requireThread(threadId);
    const input = [{ type: "text", text: command }];
    if (state.running.length > 0) {
      const steered = await this.turnSteer({ threadId, input }, true);
      return steered.queued === true ? {} : { turnId: steered.turnId as string, state };
    }
    const turnId = randomUUID();
    await this.turnStart({
      threadId,
      clientUserMessageId: turnId,
      input,
      ...(typeof settings.model === "string" ? { model: settings.model } : {}),
      ...(typeof settings.effort === "string" ? { effort: settings.effort } : {}),
      ...(typeof settings.context_len === "string" ? { context_len: settings.context_len } : {}),
    });
    return { turnId, state };
  }

  private threadUnsubscribe(params: Record<string, unknown>): Record<string, never> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.threads.get(threadId);
    if (!state) return {};
    this.threads.delete(threadId);
    void this.pluginRequest("close", [state.sessionId]).catch(() => undefined);
    return {};
  }

  private threadView(threadId: string, cwd: string): Record<string, unknown> {
    const running = this.threads.get(threadId)?.running ?? [];
    const state = this.threads.get(threadId);
    const activity = running.length === 0 && state ? activityOf(state) : undefined;
    return {
      thread: {
        id: threadId,
        cwd,
        // Echoed, not invented: the caller compares it to the nonce it sent. A thread this
        // process did not create reports null, which says "no nonce" rather than a wrong one.
        threadSource: this.threads.get(threadId)?.threadSource ?? null,
        itemsView: "full",
        status: { type: running.length > 0 || activity ? "active" : "idle" },
        ...(activity ? { nativeActivity: activity } : {}),
        turns: [],
      },
      model: this.options.model,
    };
  }

  // Plugin events become app-server notifications. This is the only place the two vocabularies
  // meet, so a Cursor-shaped event never reaches anything above.
  private static readonly EVENT_TYPES = new Set([
    "session/init", "session/error", "session/closed", "turn/accepted", "turn/completed",
    "content/assistant", "content/tool", "content/user", "content/thinking", "session/compacted", "task/set", "shell/set",
  ]);

  // Ends the message being written, if any: the next text starts a new one.
  private closeOpenItem(threadId: string, state: ThreadState, turnId: string): void {
    const itemId = state.openItem.get(turnId);
    if (itemId === undefined) return;
    state.openItem.delete(turnId);
    const item = (state.items.get(turnId) ?? []).find((entry) => entry.id === itemId);
    // An open item always has text -- `content/assistant` returns on an empty delta before it
    // creates one -- so this is a guard against that invariant being broken elsewhere, not
    // against a case that exists today. A blank bubble in the panel is the cost if it is.
    if (!item || item.text.length === 0) return;
    this.emitter.emit("notification", "item/completed", { threadId, turnId, item });
  }

  private project(event: CursorSessionEvent): void {
    // Narrowed here rather than at the wiring: this file owns the event type, so a second caller
    // does not have to re-derive the check.
    if (typeof event?.sessionId !== "string" || !CursorRuntime.EVENT_TYPES.has(event.type)) return;
    const threadId = this.threadOf(event.sessionId);
    if (!threadId) {
      if (event.type === "shell/set" && this.opening.has(event.sessionId)) this.opening.set(event.sessionId, event);
      return;
    }
    // The live status line: what the worker is doing RIGHT NOW, replaced in place.
    //
    // Deliberately NOT an item. An item is history -- it is stored, it is re-read on reload, and
    // a `final_answer` one is delivered to chat -- and this is none of those things. A long turn
    // produces ~89 of these and only the newest is worth anything, so it goes out as a
    // notification the panel overwrites and nothing else keeps. Nothing of it is ever written to
    // QiYan's storage or sent to the owner's chat.
    if (event.type === "content/thinking" || event.type === "content/tool") this.watchGoal(threadId, false);
    if (event.type === "content/thinking") {
      const state = this.threads.get(threadId);
      const turnId = state?.running[0];
      // Scoped to the running turn. Without one there is nothing for the panel to hang it off,
      // and a status line that outlives its turn is a worker that looks busy forever.
      if (!state || !turnId) return;
      this.emitter.emit("notification", "thread/status/updated", { threadId, turnId, text: event.text, atMs: event.at });
      return;
    }
    if (event.type === "content/assistant") {
      const text = assistantText(event.message);
      if (text.length === 0) return;
      const state = this.threads.get(threadId);
      const turnId = state?.running[0];
      if (!state || !turnId) return;
      // CURSOR STREAMS TOKEN-LEVEL DELTAS, NOT MESSAGES. Measured against a real run: one short
      // answer arrived as 66 parts -- "No", " personal", " Git", "/de", "velopment". Completing
      // an item per part published 66 messages of a word or half a word each, so the owner's
      // panel showed "Hi! How can I" and "help you today?" as two separate messages of one turn.
      //
      // A delta is what the protocol already has for this: `item/agentMessage/delta` streams
      // into ONE open item, which the Web UI appends to and the relay ignores, and the single
      // `item/completed` at settle is what both of them finally keep.
      //
      // Cursor publishes no MESSAGE id to split on: what this reads is `event.message`, the
      // inner record the plugin forwards verbatim, and `SDKAssistantMessage.message` is declared
      // `{ role, content }` (`@cursor/sdk/dist/esm/messages.d.ts:25-32`), with no assistant
      // event in a real local store carrying one either. So unlike `claude-runtime`, which keys
      // its items by `messageUuid(event.message)`, there is nothing in the message itself.
      //
      // The boundary is BESIDE it. A turn that narrates between tool calls was once untested
      // here; measured since, it is three runs of text each ended by a tool call, and
      // `content/tool` below closes the open item on the first frame of one. That is what makes
      // a sentence a message.
      //
      // Still unsplit: a queued steer's follow-up run. The envelope carries a `run_id`, which
      // the plugin drops, so unless a tool call falls between them the follow-up's answer joins
      // the turn it was steered into. Narrower than it was -- any tool call now separates them
      // -- but the run boundary itself is still not honoured.
      const items = state.items.get(turnId) ?? [];
      // One item per RUN OF TEXT, not per turn. A tool call closes the open one (see
      // `content/tool`), so the next delta starts a new message -- which is what the model
      // actually said: three sentences separated by reads are three messages, not one.
      let itemId = state.openItem.get(turnId);
      let open = itemId === undefined ? undefined : items.find((item) => item.id === itemId);
      if (!open) {
        itemId = `${turnId}:${items.length}`;
        open = { type: "agentMessage", id: itemId, text: "", phase: "response" };
        items.push(open);
        state.openItem.set(turnId, itemId);
      }
      open.text += text;
      state.items.set(turnId, items);
      this.emitter.emit("notification", "item/agentMessage/delta", { threadId, turnId, itemId, delta: text });
      return;
    }
    // The boundary. Cursor publishes no message id, so a tool call is the only thing that says
    // "that sentence is finished" -- and publishing it HERE rather than at settle is the whole
    // point: the owner reads what the worker said while it is still working, instead of a wall
    // of text when the turn ends. Measured on a real worker, a turn spent thirteen minutes in
    // tool calls with nothing on screen after its first sentence.
    if (event.type === "content/tool") {
      const state = this.threads.get(threadId);
      const turnId = state?.running[0];
      if (!state || !turnId) return;
      // Gated on the CALL ID, not on the status. Measured by paging a real stored run to the
      // end: 3 distinct calls, 9 frames, each call stored as "running", "running", "completed"
      // -- so a status check alone is not "the first frame of this call". Text arriving
      // between two `running` frames of the SAME call would then be closed by the second and
      // published as a message of its own, splitting one sentence in half: the very failure
      // this gate exists to prevent. Keyed per call id, a repeat frame closes nothing, while two
      // genuinely parallel calls with distinct ids each still can.
      const seen = state.boundaries.get(turnId) ?? new Set<string>();
      if (seen.has(event.callId)) return;
      seen.add(event.callId);
      state.boundaries.set(turnId, seen);
      this.closeOpenItem(threadId, state, turnId);
      return;
    }
    // The other boundary: a user message Cursor took into the run (a steer, the goal's note).
    // What the worker writes after it answers it, so it is a message of its own, below it.
    if (event.type === "content/user") {
      const state = this.threads.get(threadId);
      const turnId = state?.running[0];
      if (!state || !turnId) return;
      this.closeOpenItem(threadId, state, turnId);
      return;
    }
    // The store files a run the moment it starts, so a history read DURING the turn returns it --
    // and returned it under the store's run id, because the tie to QiYan's turn id was only made
    // at completion. The panel then kept that read's half-written answer as a row of its own,
    // above the finished one that arrived later under the live id. Measured on a real worker: a
    // 23-second turn with no tool calls, its answer shown once cut off at "### 1. Why MoE
    // weight `w_gs` is" and once in full. Tied here instead, so both views share one id from
    // the start and the panel's merge-by-id folds the partial read into the live message.
    if (event.type === "turn/accepted" && typeof event.notice === "string" && event.uuid) {
      const state = this.threads.get(threadId);
      if (!state) return;
      // The host starts such a turn only when it has none, so a turn claimed here is a send
      // still on its way, which the host will refuse as busy.
      const pending = state.running[0];
      if (pending !== undefined && ![...state.runTurnIds.values()].includes(pending)) state.overtaken = pending;
      state.running = [event.uuid];
      state.selfTurn = event.uuid;
      state.generation += 1;
      if (event.runId) rememberRun(state, event.runId, event.uuid);
      this.emitter.emit("notification", "turn/started", { threadId, turn: { id: event.uuid, status: "inProgress" } });
      this.emitter.emit("notification", "thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
      this.emitter.emit("notification", "item/completed", {
        threadId, turnId: event.uuid,
        item: { type: "userMessage", id: `${event.uuid}:request`, selfStarted: true, content: [{ type: "text", text: event.notice, text_elements: [] }] },
      });
      return;
    }
    if (event.type === "turn/accepted" && event.runId) {
      const state = this.threads.get(threadId);
      if (state?.running.includes(event.uuid)) {
        // A second run for a turn already running is the host resuming it after its connection
        // to Cursor dropped. Its text starts a new message, as the stored view files the resumed
        // run's answers apart from the cut-off one (see `foldContinuations`).
        if ([...state.runTurnIds.values()].includes(event.uuid)) state.openItem.delete(event.uuid);
        rememberRun(state, event.runId, event.uuid);
      }
      return;
    }
    if (event.type === "turn/completed" && event.uuid) {
      // An unrecognised status is DROPPED, not collapsed into "interrupted". Collapsing would
      // report a turn that succeeded as one the owner's work was cut short in — the one terminal
      // they act on — from a frame we simply failed to understand.
      if (event.status !== "completed" && event.status !== "failed" && event.status !== "interrupted") return;
      // Recorded again before the settle, for a turn whose accept carried no run id, so the
      // history a recovery reads straight after the terminal is already re-keyed.
      const state = this.threads.get(threadId);
      if (state && event.runId) rememberRun(state, event.runId, event.uuid);
      this.settleTurn(threadId, event.uuid, event.status, event.failure);
      return;
    }
    if (event.type === "session/compacted") {
      // Published against the running turn, or the last one to settle: the tool that asked for
      // compaction is waiting for an item it can point at as evidence the command took effect.
      const state = this.threads.get(threadId);
      if (!state) return;
      // FIRST, and before the turn check below can return. Compaction writes a run of its own
      // into Cursor's store, so the stored conversation is not what the last read returned, and
      // the tool that asked for compaction reads history straight afterwards looking for its
      // evidence. An earlier version bumped this after the turn check, so a thread with no turn
      // to hang the notification off -- which is every thread QiYan has resumed and not yet sent
      // to -- kept serving the cached transcript from before the boundary and the tool polled a
      // stale page until it gave up. Reported as "compaction is still pending", forever.
      state.generation += 1;
      const turnId = state.running[0] ?? state.lastTurnId;
      // No live turn to hang a notification off. The boundary is in the stored history either
      // way, which is where the tool looks; only the open panel misses the marker.
      if (!turnId) return;
      this.emitter.emit("notification", "item/completed", {
        threadId, turnId, item: { type: "contextCompaction", id: `${turnId}:compaction:${event.at}` },
      });
      return;
    }
    if (event.type === "task/set") {
      const state = this.threads.get(threadId);
      if (!state) return;
      state.tasks = event.tasks;
      this.publishTasks(threadId, state);
      return;
    }
    if (event.type === "shell/set") {
      const state = this.threads.get(threadId);
      if (!state || !Array.isArray(event.shells)) return;
      state.shells = event.shells;
      state.shellsHeld = event.held === true;
      this.publishTasks(threadId, state);
      this.publishActivity(threadId, state);
      return;
    }
    if (event.type === "session/error") {
      this.emitter.emit("notification", "thread/status/changed", { threadId, status: { type: "idle" } });
    }
  }

  private publishTasks(threadId: string, state: ThreadState): void {
    const tasks = state.tasks ?? [];
    const shells = state.shells ?? [];
    this.emitter.emit("notification", "thread/tasks/updated", {
      threadId, background: shells.length, subagents: tasks.length,
      agents: tasks.map(({ description, model }) => ({ description, model })),
      descriptions: [...tasks, ...shells].flatMap((task) => (task.description ? [task.description] : [])),
    });
  }

  // Idle, or active with the background commands that keep it so. A running turn speaks for itself.
  private publishActivity(threadId: string, state: ThreadState): void {
    if (state.running.length > 0) return;
    const activity = activityOf(state);
    this.emitter.emit("notification", "thread/status/changed", {
      threadId, status: { type: activity ? "active" : "idle" }, ...(activity ? { nativeActivity: activity } : {}),
    });
  }

  private dropShells(threadId: string, state: ThreadState): void {
    if (!state.shells?.length) return;
    state.shells = [];
    state.tasks = [];
    this.publishTasks(threadId, state);
    this.publishActivity(threadId, state);
  }

  // `terminal` is how the turn really ended; `status` is what the contract can say about it,
  // which has no "failed". They are passed separately on purpose -- see `finalAnswer`.
  // `failure` is the SDK's run result saying the run failed, with its reason; see `failureText`.
  private settleTurn(
    threadId: string, turnId: string, terminal: CursorTerminal, failure?: { reason?: string; expired?: boolean },
  ): void {
    const state = this.threads.get(threadId);
    if (!state || !state.running.includes(turnId)) return;
    const status = terminal === "completed" ? "completed" : "interrupted";
    state.running = state.running.filter((id) => id !== turnId);
    state.generation += 1;
    state.lastTurnId = turnId;
    if (state.selfTurn === turnId) state.selfTurn = undefined;
    const items = finalAnswer(state.items.get(turnId) ?? [], terminal);
    // The same sentence, under the same id, that the stored view ends a failed run with -- so the
    // owner is told the turn failed and why, after whatever it had already said. Only when the run
    // RESULT failed: a turn settled `failed` because the host lost the stream may be a run the
    // store records as finished, and the two views must not disagree on whether it failed.
    if (terminal === "failed" && failure !== undefined) {
      items.push({
        type: "agentMessage", id: failureItemId(turnId), text: failureText(failure.reason, failure.expired === true),
        phase: "final_answer",
      });
    }
    state.items.delete(turnId);
    state.openItem.delete(turnId);
    state.boundaries.delete(turnId);
    // Completions for the whole turn. The messages a tool call already closed are re-emitted
    // unchanged -- same id, same text, so a consumer upserts and nothing doubles -- and the
    // LAST one is emitted here for the first time, carrying the `final_answer` phase that only
    // settling can assign. It has to precede the terminal below, because the terminal is what
    // stops the relay waiting for more.
    for (const item of items) this.emitter.emit("notification", "item/completed", { threadId, turnId, item });
    // The terminal carries the turn's text when this endpoint streamed it, so the relay reads
    // what Cursor actually said rather than going looking for a transcript it cannot read.
    this.emitter.emit("notification", "turn/completed", {
      threadId,
      turn: items.length > 0
        ? { id: turnId, status, itemsView: "full", items }
        : { id: turnId, status },
    });
    // A turn ending is when a goal the model finished, or a lap it paused, becomes settled.
    this.watchGoal(threadId, true);
    const activity = activityOf(state);
    this.emitter.emit("notification", "thread/status/changed", activity
      ? { threadId, status: { type: "active" }, nativeActivity: activity }
      : { threadId, status: { type: "idle" } });
  }

  private threadOf(sessionId: string): string | undefined {
    for (const [threadId, state] of this.threads) if (state.sessionId === sessionId) return threadId;
    return undefined;
  }

  private lose(kind: EndpointLossKind, reason: string): void {
    if (this.endpointState === "stopped") return;
    this.endpointState = "unavailable";
    // Every turn the dead process was running is settled as interrupted. A caller waiting on one
    // would otherwise wait for a request timeout to learn what the exit already said.
    for (const [threadId, state] of this.threads) {
      this.dropShells(threadId, state);
      for (const turnId of [...state.running]) this.settleTurn(threadId, turnId, "interrupted");
    }
    this.threads.clear();
    this.lastLossReason = reason;
    // Emitted without the reason slot: that parameter is a closed `EndpointLossReason` union of
    // transport faults, and a plugin's exit string is not one of them. It is kept here instead,
    // so the reason is still answerable rather than being forced into a type that cannot hold it.
    this.emitter.emit("unavailable", kind);
  }

  // Why the plugin went away, in its own words — `exit_1`, `signal_SIGKILL`, `spawn_failed:…`.
  get lossReason(): string | undefined { return this.lastLossReason; }
  private lastLossReason: string | undefined;

  private async pluginRequest<T>(method: string, params: readonly unknown[] = [], options?: { readonly timeoutMs?: number | null }): Promise<T> {
    const plugin = this.plugin;
    if (!plugin?.running) throw new AppError("ENDPOINT_UNAVAILABLE", `cursor plugin is not running: ${this.id}`);
    return options === undefined ? await plugin.request<T>(method, params) : await plugin.request<T>(method, params, options);
  }

  private requireThread(threadId: string): ThreadState {
    const state = this.threads.get(threadId);
    // THREAD_NOT_FOUND, not a silent create: a thread this process has not opened is one the
    // caller must resume, and resuming is a different act from starting.
    if (!state) throw new AppError("THREAD_NOT_FOUND", `cursor thread is not loaded: ${threadId}`);
    return state;
  }
}

// EVERY message of a completed turn, not just the last. The phase is what the relay delivers
// on -- it posts one chat message per `final_answer` item and ignores the rest -- and Cursor has
// no notion of commentary: every run of text is something the worker said to the owner, and the
// owner received all of it back when a turn was one joined message. Marking only the last would
// have made splitting a silent loss, with Slack getting the closing sentence and nothing before
// it.
//
// WHICH turns carry one is `carriesFinalAnswer`, shared with the stored view in
// cursor-host/history.ts. It takes the turn's real terminal, not the one reported to the panel:
// the contract has no "failed", so a failed turn is reported `interrupted` below, and deciding
// the phase off that reported value is exactly how the two views came to disagree.
function finalAnswer(
  items: ReadonlyArray<{ type: string; id: string; text: string; phase: string }>,
  terminal: CursorTerminal,
): Array<{ type: string; id: string; text: string; phase: string }> {
  if (!carriesFinalAnswer(terminal)) return [...items];
  return items.map((item) => (item.type === "agentMessage" ? { ...item, phase: "final_answer" } : item));
}

function activityOf(state: ThreadState): { backgroundTasks: number; subagents: number; held?: true } | undefined {
  const backgroundTasks = state.shells?.length ?? 0;
  return backgroundTasks > 0 ? { backgroundTasks, subagents: 0, ...(state.shellsHeld ? { held: true as const } : {}) } : undefined;
}

// `definite` says nothing was sent, so the caller may steer the message into `runningTurnId`.
function busyWith(threadId: string, runningTurnId: string): AppError {
  return new AppError("SESSION_BUSY", `${threadId} already has a turn in flight`, { definite: true, runningTurnId });
}

function promptsMissing(history: readonly HistoryTurn[]): boolean {
  const answered = history.some((turn) => turn.status === "completed" && turn.items.some((item) => item.type === "agentMessage"));
  return answered && !history.some((turn) => turn.items.some((item) => item.type === "userMessage"));
}

// Insertion-ordered, so the oldest entry is the one dropped.
const MAX_REKEYED_TURNS = 500;

// Bounded: a thread that ran thousands of turns in one process keeps only the recent ones, and
// an entry that falls off simply stops being re-keyed.
function rememberRun(state: { runTurnIds: Map<string, string> }, runId: string, turnId: string): void {
  state.runTurnIds.set(runId, turnId);
  if (state.runTurnIds.size > MAX_REKEYED_TURNS) state.runTurnIds.delete(state.runTurnIds.keys().next().value!);
}

// One stored turn under the id its live twin used, items included: the panel's row id is
// `a:<turnId>:<itemId>` and the item ids are themselves prefixed with the turn's id, so
// rewriting only the turn would still leave two distinct rows.
//
// The two row ids land on each other only because BOTH sides split a turn the same way, on the
// same boundaries: `answerTexts` in cursor-host/history.ts closes a message on a stored
// `tool_call` or `user` event, and `project()` above closes it on the live `content/tool` or
// `content/user`. They were once
// one item each, which was the same agreement by a weaker route; they are N items each now, and
// if either side ever changes its rule alone the ids diverge, the delivery id and the
// final-message key diverge with them, and the same answer is posted to chat twice under two
// keys with two different bodies.
//
// `tests/cursor-host/split-agreement.test.ts` is what holds this. It drives ONE sequence of SDK
// messages through both splitters and compares the items, so changing either rule alone turns
// it red -- which two fixtures, one per side, could never do.
function rekeyTurn(turn: HistoryTurn, turnId: string | undefined, sendIds: (suffix: string) => string | undefined): Record<string, unknown> {
  const base = {
    status: turn.status, itemsView: "full",
    ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
    ...(turn.completedAt === undefined ? {} : { completedAt: turn.completedAt }),
  };
  const id = turnId ?? turn.id;
  return {
    id, ...base,
    items: turn.items.map((item) => {
      if (!item.id.startsWith(`${turn.id}:`)) return item;
      const suffix = item.id.slice(turn.id.length + 1);
      const clientId = item.type === "userMessage" && item.selfStarted !== true ? sendIds(suffix) : undefined;
      return { ...item, id: `${id}:${suffix}`, ...(clientId ? { clientId } : {}) };
    }),
  };
}

// The send id of an owner message, by its place in the turn: the prompt's is the turn's own (or a
// follow-up's steer id), the nth message sent into it is the nth recorded steer. Unknown -- a turn
// this process did not run, a steer sent without an id -- stays unstamped.
function sendIdsOf(steers: readonly string[] | undefined, promptId: string | undefined): (suffix: string) => string | undefined {
  return (suffix) => {
    if (suffix === "request") return promptId;
    const match = /^request:(\d+)$/u.exec(suffix);
    const id = match ? steers?.[Number(match[1]) - 1] : undefined;
    return id ? id : undefined;
  };
}

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REKEYED_TURNS) map.delete(map.keys().next().value!);
}

function assistantText(message: Record<string, unknown>): string {
  const content = message.content ?? message.text;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : ""))
    .join("");
}

// What the SDK's `send` takes: `SDKUserMessage { text, images? }`. Attachments are CARRIED,
// not dropped — the previous version joined every non-text item into the empty string, so a
// photo the owner sent reached the agent as nothing while the turn still looked healthy, which
// is the worst available failure because the answer still reads fine.
//
// An item this provider has no representation for is REFUSED rather than silently omitted.
function inputToSend(input: unknown): { text: string; images: Array<Record<string, unknown>> } {
  if (typeof input === "string") return { text: input, images: [] };
  if (!Array.isArray(input)) return { text: "", images: [] };
  const parts: string[] = [];
  const images: Array<Record<string, unknown>> = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.text === "string") { parts.push(record.text); continue; }
    if (record.type === "localImage" && typeof record.path === "string") {
      images.push({ path: record.path });
      continue;
    }
    if (record.type === "image" && typeof record.data === "string") {
      images.push({ data: record.data, ...(record.mimeType ? { mimeType: record.mimeType } : {}) });
      continue;
    }
    if (record.type === "mention" && typeof record.path === "string") {
      // A file the agent can open itself: named in the text, since the SDK's user message
      // carries images and text and nothing else.
      parts.push(`@${record.path}`);
      continue;
    }
    throw new AppError("UNSUPPORTED_CAPABILITY",
      `cursor endpoint cannot send an input item of type ${String(record.type ?? "unknown")}`);
  }
  return { text: parts.join(""), images };
}

// Where to resume, given the id of the last turn of the previous page. Resolved against the
// CURRENT ordering, which is what makes it survive a turn arriving mid-read. An id this thread
// does not have is refused rather than read as position zero: a cursor from elsewhere would
// otherwise re-read page one forever, with nothing saying why.
function decodeHistoryCursor(value: unknown, ordered: readonly HistoryTurn[]): number {
  if (value === undefined || value === null || value === "") return 0;
  if (typeof value !== "string") {
    throw new AppError("CONFIGURATION_ERROR", `cursor endpoint: invalid history cursor ${String(value)}`);
  }
  const index = ordered.findIndex((turn) => turn.id === value);
  if (index < 0) throw new AppError("CONFIGURATION_ERROR", `cursor endpoint: unknown history cursor ${value}`);
  return index + 1;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError("CONFIGURATION_ERROR", `cursor endpoint: missing ${field}`);
  }
  return value;
}
