import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { AppError, tagObservedOutcome } from "../core/errors.ts";
import type { PermissionBlockedEvent } from "../app-server/managed-endpoint.ts";
import { PiProcess, type PiEvent, type PiProcessOptions } from "../pi/rpc-process.ts";
import {
  agentItemId, compactionItemId, customItemId, findSessionFile, GOAL_ENTRY, goalOf, hasLiveSchedule, listSessions, messageText, parseGoal,
  readSessionEntries, requestItemId, saysSomething, sessionDir, terminalOf, TURN_MARKER, traceOf, turnsOf,
  type PiEntry, type PiGoal, type PiHistoryTurn, type PiMessage, type PiSessionSummary, visibleCustomText,
} from "../pi/session-file.ts";
import { assertPiRulesReadable } from "../sessions/project-rules.ts";
import { carriesFinalAnswer, failureItemId, failureText, type TurnTerminal } from "./turn-terminal.ts";
import type { EndpointLossKind, ManagedAppServerEndpoint } from "./types.ts";

// A Pi endpoint, speaking the app-server surface the dispatcher above already knows.
// Design: docs/development/pi-provider-design.md.
//
// Each worker is one `pi --mode rpc` child, started when it is first needed and closed when idle.
// Three choices carry most of the weight:
//
//   - **A thread IS a Pi session**, under an id QiYan chooses (`--session-id`). QiYan stores no
//     mapping, and the owner's own `pi --resume` in that project lists the same session.
//   - **A turn id is the caller's `clientUserMessageId`**, written into the session by QiYan's
//     extension (`/qiyan-turn`) before the prompt, so the stored turn carries the id its live twin used.
//   - **History, goals and the session list are read from Pi's file**, never from a process: an idle
//     worker whose `pi` was reaped, or one QiYan has just restarted beside, still answers.
//
// Workers run mypi, the owner's Pi harness (design §0): its goals, schedules and background work start
// runs by themselves. Each such run is reported as a turn of its own (§4.1), and a worker's `pi` keeps
// running while mypi says it has schedules or background work (§5).

export interface PiProcessLike {
  start(): Promise<void>;
  request<T = unknown>(command: Record<string, unknown> & { type: string }, options?: { timeoutMs?: number }): Promise<T>;
  close(graceMs?: number): Promise<void>;
  readonly running: boolean;
}

export interface PiRuntimeOptions {
  readonly id: string;
  // The `pi` executable.
  readonly command: string;
  // Arguments before Pi's own, for a `command` that is an interpreter (tests run a script with node).
  readonly commandArgs?: readonly string[];
  // assets/qiyan-pi-extension.mjs: loaded into every worker.
  readonly extensionPath: string;
  // Pi's agent directory (`PI_CODING_AGENT_DIR` or ~/.pi/agent); sessions live under it.
  readonly agentDir: string;
  // `<provider>/<modelId>` for a new worker; Pi's own default when absent.
  readonly model?: string;
  // The owner's standing instructions, appended to every worker's system prompt.
  readonly rulesFile?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly createProcess?: (options: PiProcessOptions) => PiProcessLike;
  readonly onStderr?: (line: string) => void;
  readonly onDialogDeclined?: (threadId: string, method: string) => void;
  // A worker's `pi` died while it was running a turn. Wired to the same runtime-recovery message an
  // endpoint loss sends: a per-worker crash is not an endpoint loss, so nothing else would notice.
  readonly onThreadRuntimeLost?: (threadId: string) => void;
  // A notice mypi raised for the user (a schedule the model created, one that was missed or expired),
  // to be delivered to the owner. Not called for the answers to QiYan's own `/goal` commands.
  readonly onWorkerNotice?: (threadId: string, text: string, level: string) => void;
  // Emulated archive (Pi has none): an archived thread is tombstoned here and hidden from discovery,
  // as for Claude. A turn or a resume revives it.
  readonly archives?: {
    add(endpointId: string, threadId: string, now?: number): void;
    has(endpointId: string, threadId: string): boolean;
    remove(endpointId: string, threadId: string): void;
  };
  readonly now?: () => number;
  readonly idleReapMs?: number;
  readonly catalogTtlMs?: number;
  readonly requestTimeoutMs?: number;
  // How long a start refused because mypi began a run first waits for that run to show itself.
  readonly busyWaitMs?: number;
}

type Item = { type: string; id: string; text: string; phase: string; content?: unknown; clientId?: string; atMs?: number };

interface ThreadState {
  cwd: string;
  // The caller's creation nonce, echoed on every view; held in memory (Pi has nowhere to put it).
  threadSource?: string | undefined;
  process?: PiProcessLike | undefined;
  starting?: Promise<PiProcessLike> | undefined;
  // Calls in flight against the process; it is not reaped while any are.
  busy: number;
  reapTimer?: NodeJS.Timeout | undefined;
  // The running turn, if any. One run per session.
  running?: string | undefined;
  // The process the running turn runs in. Not always `process`: a dying pi is replaced as soon as it
  // exits, before its last records drain and its loss is reported.
  runProcess?: PiProcessLike | undefined;
  // The last turn the owner's interrupt ended: a steer still in flight for it is not rescued.
  abortedTurn?: string | undefined;
  // A turn being started and not yet announced: settles when `startRun` finishes either way.
  runStart?: Promise<void> | undefined;
  // Events that arrived before `turn/started` was announced, replayed after it.
  buffered?: PiEvent[] | undefined;
  items: Item[];
  openItemId?: string | undefined;
  ordinal: number;
  // User messages seen in the running turn; the first is its prompt, the rest are steers.
  userMessages: number;
  // Visible custom messages (mypi's own) seen in the running turn, numbered as the file numbers them.
  customs: number;
  lastAssistant?: PiMessage | undefined;
  lastTurnId?: string | undefined;
  compactions: Map<string, number>;
  // Steers sent and not yet seen land, oldest first: their text and id.
  // `answered` once Pi accepted it: only those can be in its queue.
  steers: Array<{ text: string; clientId: string; answered?: boolean }>;
  // The one rescue of queued steers in progress; every path that finds a stranded steer joins it.
  rescue?: Promise<void> | undefined;
  // Where each rescued steer went, by its id: the turn it now runs in. Bounded.
  placed: Map<string, string>;
  // Bumped by every live goal change, so a slower read of the file cannot overwrite a newer one.
  goalVersion: number;
  // Pi's steering queue as last reported.
  steeringQueued: number;
  thinking: string;
  statusAt: number;
  usage: { input: number; output: number; cacheRead: number; reasoning: number; total: number };
  model?: { provider: string; id: string; contextWindow?: number | undefined } | undefined;
  thinkingLevel?: string | undefined;
  liveGoal?: PiGoal | null | undefined;
  goalKey?: string | null | undefined;
  // When this thread's `pi` last died mid-turn: recovery is asked for at most 3 times in 30 minutes.
  losses: number[];
  // The id mypi's extension marked the next run with, before that run's `agent_start` (§4.1).
  pendingSelf?: string | undefined;
  // The running turn is one mypi started by itself: every user message in it is a steer.
  selfTurn: boolean;
  // The running turn's `agent_start` has been seen: a compaction before it belongs to the last turn.
  agentStarted: boolean;
  // mypi's status lines (`schedule`, `tasks`), as last set: non-empty ones keep the process running.
  statuses: Map<string, string>;
  agents: Map<string, { description?: string; model?: string }>;
  // QiYan `/goal` commands in flight: what mypi notifies meanwhile is their answer, not news.
  ownCommands: number;
  // Whether this process has mypi (its `/goal` command), learned when it starts.
  mypi?: boolean | undefined;
}

const IDLE_REAP_MS = 15 * 60_000;
const CATALOG_TTL_MS = 10 * 60_000;
const STATUS_THROTTLE_MS = 1_500;
const MAX_STATUS_CHARS = 300;
const LOSS_WINDOW_MS = 30 * 60_000;
// Pi answers a `prompt` only after its pre-run compaction check, and a `compact` only after the whole
// summary: both legitimately take longer than an ordinary command.
const PROMPT_TIMEOUT_MS = 10 * 60_000;
const COMPACT_TIMEOUT_MS = 30 * 60_000;
const MAX_LOSSES = 3;
const BUSY_WAIT_MS = 120_000;
const BUSY_POLL_MS = 250;
// How long a stop of background work waits for mypi to report it ended.
const STOP_DRAIN_MS = 15_000;
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export class PiRuntime implements ManagedAppServerEndpoint {
  readonly id: string;
  // Every worker's `pi` is a child of this process and dies with it.
  readonly daemonless = true;
  private endpointState: "starting" | "ready" | "unavailable" | "stopped" = "starting";
  private readonly emitter = new EventEmitter();
  private readonly threads = new Map<string, ThreadState>();
  private catalog: { at: number; models: Array<Record<string, unknown>> } | undefined;
  private catalogLoading: Promise<Array<Record<string, unknown>>> | undefined;
  // Workers being started again after a restart, one at a time.
  private warming: Promise<void> = Promise.resolve();

  constructor(private readonly options: PiRuntimeOptions) {
    this.id = options.id;
  }

  get state(): "starting" | "ready" | "unavailable" | "stopped" { return this.endpointState; }

  // Nothing to start: each worker's process starts on first need. The endpoint is ready at once.
  async start(): Promise<void> {
    if (this.endpointState === "ready") return;
    this.endpointState = "ready";
    this.emitter.emit("ready");
  }

  async closeConnection(): Promise<void> {
    this.endpointState = "stopped";
    const closing: Array<Promise<void>> = [];
    for (const [threadId, state] of this.threads) {
      if (state.running) this.settle(threadId, state, "interrupted");
      if (state.reapTimer) clearTimeout(state.reapTimer);
      if (state.process) closing.push(state.process.close(3_000).catch(() => undefined));
    }
    this.threads.clear();
    await Promise.all(closing);
  }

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
    if (this.endpointState !== "ready") throw new AppError("ENDPOINT_UNAVAILABLE", `pi endpoint not ready: ${this.id}`);
    const args = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "thread/start": return await this.threadStart(args) as T;
      case "thread/resume": return await this.threadResume(args) as T;
      case "thread/read": return this.threadView(requireString(args.threadId, "threadId")) as T;
      case "turn/start": return await this.turnStart(args) as T;
      case "turn/steer": return await this.turnSteer(args) as T;
      case "turn/interrupt": return await this.turnInterrupt(args) as T;
      case "thread/unsubscribe": return await this.threadUnsubscribe(args) as T;
      case "thread/compact/start": return await this.compactStart(args) as T;
      case "thread/name/set": return await this.nameSet(args) as T;
      case "model/list": return await this.modelList() as T;
      case "thread/list": return await this.threadList(args) as T;
      case "thread/turns/list": return await this.turnsList(args) as T;
      case "thread/turn/trace": return await this.turnTrace(args) as T;
      case "thread/goal/get": return { goal: wireGoal(await this.readGoal(requireString(args.threadId, "threadId"))), known: true } as T;
      case "thread/goal/set": return await this.goalSet(args) as T;
      case "thread/goal/clear": return await this.goalClear(args) as T;
      case "thread/archive": return await this.threadArchive(args) as T;
      case "thread/unarchive": {
        this.options.archives?.remove(this.id, requireString(args.threadId, "threadId"));
        return {} as T;
      }
      case "thread/tasks/stop": return await this.stopBackgroundWork(requireString(args.threadId, "threadId")) as T;
      default:
        throw new AppError("UNSUPPORTED_CAPABILITY", `pi endpoint does not implement ${method}`);
    }
  }

  // ---- Threads ---------------------------------------------------------------------------------

  // The process starts now, not lazily: creating a worker is a deliberate act, and Pi's answer is the
  // model and thinking level the session REALLY has -- which is what QiYan observes as current.
  private async threadStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cwd = requireString(params.cwd, "cwd");
    const threadSource = typeof params.threadSource === "string" ? params.threadSource : undefined;
    const threadId = randomUUID();
    const state = this.newState(cwd, threadSource);
    this.threads.set(threadId, state);
    try {
      await this.withProcess(threadId, state, async (pi) => {
        if (this.options.model) await this.applyModel(pi, state, this.options.model);
      });
    } catch (error) {
      this.threads.delete(threadId);
      await state.process?.close().catch(() => undefined);
      throw error;
    }
    return this.threadView(threadId);
  }

  // No process: the file says which model and thinking level the session last used. A worker that
  // never wrote a file is the empty session it was, and reopens under the same id (design §3).
  private async threadResume(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const cwd = requireString(params.cwd, "cwd");
    // Resuming an archived thread revives it (Codex parity).
    this.options.archives?.remove(this.id, threadId);
    if (this.threads.has(threadId)) return this.threadView(threadId);
    const state = this.newState(cwd, undefined);
    this.threads.set(threadId, state);
    const entries = await this.readEntries(threadId, state).catch(() => [] as PiEntry[]);
    const settings = lastSettings(entries);
    if (settings.model) state.model = settings.model;
    else if (this.options.model) state.model = splitModel(this.options.model);
    if (settings.thinkingLevel) state.thinkingLevel = settings.thinkingLevel;
    // A goal set before QiYan last stopped reaches the panel now, not at the end of the next turn.
    this.noteGoal(threadId, state, goalOf(entries));
    // Schedules only fire in a live process: one that has any is started again, in the background and
    // one at a time, so restoring many workers is not slowed (design §5).
    if (hasLiveSchedule(entries, threadId, this.now())) this.warm(threadId, state);
    return this.threadView(threadId);
  }

  // Pi has no archive: the thread's process is closed and the thread tombstoned, so discovery lists it
  // as archived. Its session file stays, as Codex's rollout does.
  private async threadArchive(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    if (this.threads.get(threadId)?.running) throw busy(threadId, this.threads.get(threadId)!.running);
    await this.threadUnsubscribe({ threadId });
    this.options.archives?.add(this.id, threadId, this.now());
    return {};
  }

  private async threadUnsubscribe(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.threads.get(threadId);
    if (!state) return {};
    this.threads.delete(threadId);
    if (state.reapTimer) clearTimeout(state.reapTimer);
    if (state.running) this.settle(threadId, state, "interrupted");
    await state.process?.close().catch(() => undefined);
    return {};
  }

  private threadView(threadId: string): Record<string, unknown> {
    const state = this.requireThread(threadId);
    // Activity only when no turn owns the session, as Claude's view: beside a running turn it would
    // read as activity instead of one.
    const activity = state.running ? undefined : activityOf(state);
    return {
      thread: {
        id: threadId,
        cwd: state.cwd,
        threadSource: state.threadSource ?? null,
        itemsView: "full",
        status: { type: state.running || activity ? "active" : "idle" },
        ...(activity ? { nativeActivity: activity } : {}),
        turns: [],
      },
      ...(state.model ? { model: joinModel(state.model) } : {}),
      ...(state.thinkingLevel ? { reasoningEffort: state.thinkingLevel } : {}),
    };
  }

  // ---- Turns -----------------------------------------------------------------------------------

  private async turnStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const turnId = requireString(params.clientUserMessageId, "clientUserMessageId");
    const input = await inputToSend(params.input);
    // A retry of a send whose message is already running as this turn -- a steer that was rescued
    // into a turn of its own under its id -- is that turn, not a second one.
    if (state.running === turnId) return { turn: { id: turnId, status: "inProgress" } };
    if (state.running) throw busy(threadId, state.running);
    // A turn revives an archived thread (Codex parity).
    this.options.archives?.remove(this.id, threadId);
    const settings = {
      ...(typeof params.model === "string" ? { model: params.model } : {}),
      ...(typeof params.effort === "string" ? { effort: params.effort } : {}),
    };
    try {
      await this.startRun(threadId, state, turnId, input, settings);
    } catch (error) {
      if (!(error instanceof RunRefused)) throw error;
      // mypi started a run (or Pi a compaction) between QiYan's check and its prompt. Pi did nothing
      // with the prompt. The run that won is named to the caller, who steers into it; a compaction
      // that ends with no run lets this start go ahead after all, once.
      const running = await this.waitForRun(threadId, state);
      if (running !== undefined) throw busy(threadId, running);
      try {
        await this.startRun(threadId, state, turnId, input, settings);
      } catch (again) {
        if (again instanceof RunRefused) {
          if (state.running) throw busy(threadId, state.running);
          throw new AppError("SESSION_BUSY", `${threadId} is busy (pi refused the message twice); send it again in a moment`);
        }
        throw again;
      }
    }
    return { turn: { id: turnId, status: "inProgress" } };
  }

  // Claimed synchronously so a second start cannot slip in while this one awaits. Settings first,
  // then the marker, then the prompt: settings write entries of their own, and the reader groups a
  // turn by its marker, so nothing a setting writes may land inside the turn before its prompt.
  private async startRun(
    threadId: string, state: ThreadState, turnId: string,
    input: { text: string; images: Array<Record<string, unknown>> },
    settings: { model?: string; effort?: string },
  ): Promise<void> {
    state.running = turnId;
    state.selfTurn = false;
    state.agentStarted = false;
    state.buffered = [];
    this.resetTurn(state);
    let started!: () => void;
    const runStart = new Promise<void>((resolve) => { started = resolve; });
    state.runStart = runStart;
    try {
      await this.withProcess(threadId, state, async (pi) => {
        if (settings.model !== undefined) await this.applyModel(pi, state, settings.model);
        if (settings.effort !== undefined) {
          await pi.request({ type: "set_thinking_level", level: settings.effort });
          state.thinkingLevel = settings.effort;
        }
        await pi.request({ type: "prompt", message: `/qiyan-turn ${turnId}` });
        const accepted = await pi.request<{ disposition?: string }>({
          type: "prompt", message: input.text, ...(input.images.length > 0 ? { images: input.images } : {}),
        }, { timeoutMs: PROMPT_TIMEOUT_MS });
        if (accepted?.disposition !== "started") {
          // An extension command the owner typed (`/something`), handled without a run. Nothing will
          // settle it, so it is refused rather than reported as a turn that never ends.
          throw new AppError("UNSUPPORTED_CAPABILITY",
            `pi handled the message without starting a turn (${accepted?.disposition ?? "no disposition"})`);
        }
      });
    } catch (error) {
      const refused = isRunRefusal(error);
      if (state.running === turnId) {
        state.running = undefined;
        state.agentStarted = false;
        const buffered = state.buffered ?? [];
        state.buffered = undefined;
        // A run mypi started meanwhile is in these events (its marker, its start): reported, not lost.
        if (refused) for (const event of buffered) this.project(threadId, state, event);
      }
      if (refused) {
        // The prompt never became a run, so its id must not wait for the next one.
        await state.process?.request({ type: "prompt", message: "/qiyan-turn" }).catch(() => undefined);
        throw new RunRefused(error);
      }
      // Unanswered, Pi may be running the turn QiYan has just released -- untracked, under an id the
      // live view would invent. Its process is stopped instead; the file says how far it got.
      if (error instanceof AppError && error.code === "OPERATION_UNCERTAIN") await this.stopProcess(state);
      throw error;
    } finally {
      if (state.runStart === runStart) state.runStart = undefined;
      started();
    }
    state.runProcess = state.process;
    this.emit("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
    const buffered = state.buffered ?? [];
    state.buffered = undefined;
    for (const event of buffered) this.project(threadId, state, event);
  }

  // A steer lands in the running run at its next step boundary. Its id is recorded first, so the
  // steered message can be found again by it (recovery, the steer-failure check).
  private async turnSteer(params: Record<string, unknown>, fromRescue = false): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const input = await inputToSend(params.input);
    if (input.text.length === 0) throw new AppError("CONFIGURATION_ERROR", "turn/steer requires input text");
    // A turn claimed but not yet started in Pi has no marker in the file yet; a steer record written
    // now would precede it and be dropped by the reader's reset at the marker.
    while (state.running && state.runStart) await state.runStart;
    const running = state.running;
    if (!running) throw new AppError("SESSION_IDLE", `${threadId} has no turn to steer`);
    const expected = typeof params.expectedTurnId === "string" ? params.expectedTurnId : undefined;
    if (expected !== undefined && expected !== running) {
      throw new AppError("OPERATION_CONFLICT", `turn ${expected} is no longer running (${running} is); send it as a new turn instead`);
    }
    // Always recorded, under a made-up id when the caller gave none: a steer with no record would take
    // the next steer's id.
    const clientId = typeof params.clientUserMessageId === "string" && params.clientUserMessageId.length > 0
      ? params.clientUserMessageId : randomUUID();
    const steer: { text: string; clientId: string; answered?: boolean } = { text: input.text, clientId };
    return await this.withProcess(threadId, state, async (pi) => {
      await pi.request({ type: "prompt", message: `/qiyan-steer ${clientId}` });
      if (state.running !== running) {
        await this.withdrawSteer(pi, clientId);
        throw new AppError("OPERATION_CONFLICT", `turn ${running} ended before the steer was sent; send it as a new turn instead`);
      }
      state.steers.push(steer);
      try {
        await pi.request({ type: "steer", message: input.text, ...(input.images.length > 0 ? { images: input.images } : {}) });
        steer.answered = true;
      } catch (error) {
        removeSteer(state, steer);
        await this.withdrawSteer(pi, clientId);
        throw error;
      }
      if (state.running === running || fromRescue) return { turnId: running };
      if (state.abortedTurn === running) {
        // The owner stopped the turn this was for while it was in flight. The interrupt's own
        // `clear_queue` (`discardSteers`) was written after this steer, so Pi no longer holds it --
        // even if the owner has started a new turn since; it is never claimed for that turn. The
        // queue is cleared again only when no turn runs, or a new turn's own steers would go too.
        if (state.running === undefined) {
          await pi.request({ type: "clear_queue" }).catch(() => undefined);
          state.steeringQueued = 0;
        }
        removeSteer(state, steer);
        await this.withdrawSteer(pi, clientId);
        throw new AppError("OPERATION_CONFLICT", `turn ${running} was interrupted before the steer landed; send it as a new turn instead`);
      }
      // The run settled while the steer was in flight, and Pi queued it for no run. It is run now as a
      // turn of its own under its id -- the one rescue path, shared with a settle that found it too.
      await this.rescueSteers(threadId, state);
      const placed = state.placed.get(clientId);
      if (placed === undefined) throw new AppError("OPERATION_UNCERTAIN", `the steer ${clientId} reached pi after turn ${running} ended and could not be run`);
      return { turnId: placed };
    });
  }

  private async withdrawSteer(pi: PiProcessLike, clientId: string): Promise<void> {
    await pi.request({ type: "prompt", message: `/qiyan-steer cancel ${clientId}` }).catch(() => undefined);
  }

  // The owner's interrupt: the run is aborted, then an active goal paused (the owner said stop). mypi
  // does not read an RPC abort as a pause, because Pi aborts on its own shutdown. Abort first: paused
  // mid-run, mypi tells the model with a steer, which Pi would deliver in a new run after the abort.
  private async turnInterrupt(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    const turnId = requireString(params.turnId, "turnId");
    const state = this.requireThread(threadId);
    if (state.running !== turnId) throw new AppError("SESSION_IDLE", `turn ${turnId} is not the running turn on ${threadId}`);
    await this.withProcess(threadId, state, async (pi) => { await pi.request({ type: "abort" }); });
    const goal = await this.readGoal(threadId).catch(() => null);
    if (goal?.status === "active" && state.mypi) {
      // The run is stopped either way; a goal that would not pause is the owner's to know about.
      await this.goalCommand(threadId, state, "pause interrupted by the owner").catch((error: unknown) => {
        this.options.onWorkerNotice?.(threadId,
          `the turn was interrupted, but its goal could not be paused (${error instanceof Error ? error.message : String(error)}); it may continue`, "warning");
      });
    }
    return {};
  }

  private async compactStart(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    await this.withProcess(threadId, state, async (pi) => {
      // Pi's refusals write no entry: the session is as it was, so the call failed outright. Any
      // other error may follow the entry's write, and is left for reconciliation to settle.
      await pi.request({ type: "compact" }, { timeoutMs: COMPACT_TIMEOUT_MS }).catch((error: unknown) => {
        throw error instanceof AppError && error.code === "OPERATION_FAILED" && COMPACT_REFUSAL.test(error.message)
          ? tagObservedOutcome(error, "no_effect") : error;
      });
    });
    return {};
  }

  private async nameSet(params: Record<string, unknown>): Promise<Record<string, never>> {
    const threadId = requireString(params.threadId, "threadId");
    const name = requireString(params.name, "name");
    const state = this.requireThread(threadId);
    await this.withProcess(threadId, state, async (pi) => { await pi.request({ type: "set_session_name", name }); });
    return {};
  }

  // ---- Reads from the file ---------------------------------------------------------------------

  private async readEntries(threadId: string, state: ThreadState): Promise<PiEntry[]> {
    const path = await findSessionFile(sessionDir(this.options.agentDir, state.cwd), threadId);
    return path === undefined ? [] : await readSessionEntries(path);
  }

  private async turnsList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const history = turnsOf(await this.readEntries(threadId, state), state.running ? { runningTurnId: state.running } : {});
    const ordered = params.sortDirection === "desc" ? [...history].reverse() : history;
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.trunc(params.limit) : ordered.length;
    const offset = decodeHistoryCursor(params.cursor, ordered);
    const page = ordered.slice(offset, offset + limit);
    const next = offset + page.length;
    return {
      data: page.map((turn) => ({ ...turn, itemsView: "full" })),
      nextCursor: next < ordered.length ? (page.at(-1)?.id ?? null) : null,
    };
  }

  private async turnTrace(params: Record<string, unknown>): Promise<{ entries: Array<{ atMs?: number; text: string }> }> {
    const threadId = requireString(params.threadId, "threadId");
    const turnId = requireString(params.turnId, "turnId");
    const state = this.requireThread(threadId);
    return { entries: traceOf(await this.readEntries(threadId, state), turnId) };
  }

  // The sessions Pi holds, for adoption: one project's when a cwd is given, every project's otherwise.
  private async threadList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const wantArchived = params.archived === true;
    let rows: PiSessionSummary[];
    if (typeof params.cwd === "string" && params.cwd.length > 0) {
      rows = await listSessions(sessionDir(this.options.agentDir, params.cwd));
    } else {
      const root = join(this.options.agentDir, "sessions");
      const dirs = await readdir(root).catch(() => [] as string[]);
      rows = (await Promise.all(dirs.map((dir) => listSessions(join(root, dir))))).flat()
        .sort((left, right) => right.updatedAt - left.updatedAt);
    }
    rows = rows.filter((row) => (this.options.archives?.has(this.id, row.sessionId) ?? false) === wantArchived);
    const offset = typeof params.cursor === "string" && params.cursor.length > 0 ? Number.parseInt(params.cursor, 10) || 0 : 0;
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.trunc(params.limit) : rows.length;
    const page = rows.slice(offset, offset + limit);
    return {
      // `status` idle with no turns, as Cursor's and Claude's discovery rows: a row carries no live
      // state, the real status is read on resume, and adoption reads `status.type` here.
      data: page.map((row) => ({
        id: row.sessionId, cwd: row.cwd ?? "", updatedAt: row.updatedAt, preview: row.preview,
        status: { type: "idle" as const }, turns: [],
      })),
      nextCursor: offset + page.length < rows.length ? String(offset + page.length) : null,
    };
  }

  // The account's real catalogue, from a short-lived `pi` with no session, cached: listing models
  // needs a process, and every worker's option view asks.
  private async modelList(): Promise<Record<string, unknown>> {
    const now = this.now();
    if (this.catalog && now - this.catalog.at < (this.options.catalogTtlMs ?? CATALOG_TTL_MS)) {
      return { data: this.catalog.models, nextCursor: null };
    }
    this.catalogLoading ??= this.loadCatalog().finally(() => { this.catalogLoading = undefined; });
    return { data: await this.catalogLoading, nextCursor: null };
  }

  private async loadCatalog(): Promise<Array<Record<string, unknown>>> {
    const pi = this.spawn(process.cwd(), ["--no-session"], () => undefined, () => undefined);
    await pi.start();
    try {
      const state = await pi.request<{ model?: PiModel }>({ type: "get_state" });
      const listed = await pi.request<{ models?: PiModel[] }>({ type: "get_available_models" });
      const configured = this.options.model ?? (state?.model ? joinModel(state.model) : undefined);
      const models = (listed?.models ?? []).map((model) => modelRow(model, joinModel(model) === configured));
      this.catalog = { at: this.now(), models };
      return models;
    } finally {
      await pi.close().catch(() => undefined);
    }
  }

  // ---- Goals -----------------------------------------------------------------------------------

  private async readGoal(threadId: string): Promise<PiGoal | null> {
    const state = this.requireThread(threadId);
    // The live record when this process has seen one: the file can trail it (Pi writes the file at
    // the first message, so a goal set on a brand-new worker exists only in memory until then).
    if (state.liveGoal !== undefined) return state.liveGoal;
    return goalOf(await this.readEntries(threadId, state));
  }

  // Goal commands are extension commands -- deterministic, not prompts the model interprets. An idle
  // set or resume then starts a turn to work in, carrying the pending settings, like any turn.
  private async goalSet(params: Record<string, unknown>): Promise<{ goal: unknown }> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    if (params.tokenBudget !== undefined && params.tokenBudget !== null) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "pi goals have no token budget");
    }
    const objective = typeof params.objective === "string" ? params.objective.trim() : "";
    const settings = {
      ...(typeof params.model === "string" ? { model: params.model } : {}),
      ...(typeof params.effort === "string" ? { effort: params.effort } : {}),
    };
    if (objective.length > 0) {
      // mypi reads `/goal set up …` as the objective "set up …", so an objective that itself starts
      // with "up" goes without the verb (a first word that is no verb is an objective too).
      await this.goalCommand(threadId, state, /^up(\s|$)/u.test(objective) ? objective : `set ${objective}`);
      if (!state.running) await this.startGoalRun(threadId, state, `Work toward your goal:\n\n${objective}`, settings);
      return { goal: wireGoal(await this.readGoal(threadId)) };
    }
    const before = await this.readGoal(threadId);
    if (params.status === "paused") {
      if (before === null) throw new AppError("CONFIGURATION_ERROR", "this pi worker has no goal to pause");
      if (before.status !== "active") return { goal: wireGoal(before) };
      await this.goalCommand(threadId, state, "pause");
      return { goal: wireGoal(await this.readGoal(threadId)) };
    }
    if (params.status !== "active") throw new AppError("CONFIGURATION_ERROR", "thread/goal/set needs an objective, or status active or paused");
    if (before === null) throw new AppError("CONFIGURATION_ERROR", "this pi worker has no goal to resume");
    if (before.status === "complete") {
      throw new AppError("CONFIGURATION_ERROR", "this pi worker's goal is complete; set a new goal instead of resuming it");
    }
    if (before.status === "paused" || before.status === "blocked") await this.goalCommand(threadId, state, "resume");
    // Active and idle is the state a crash or restart leaves: the goal needs a turn to run in.
    if (!state.running) await this.startGoalRun(threadId, state, `Continue working toward your goal:\n\n${before.objective}`, settings);
    return { goal: wireGoal(await this.readGoal(threadId)) };
  }

  // A goal that is active with nothing running is the state this exists to prevent: if its run cannot
  // start, the goal is paused, with the reason, before the failure is reported -- or the caller's
  // read-back would find it active and call the set a success.
  private async startGoalRun(threadId: string, state: ThreadState, text: string, settings: { model?: string; effort?: string }): Promise<void> {
    try {
      await this.startRun(threadId, state, randomUUID(), { text, images: [] }, settings);
    } catch (error) {
      // A run mypi started took the worker first; mypi carries the active goal on at that run's end.
      if (error instanceof RunRefused) return;
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").slice(0, 200);
      await this.goalCommand(threadId, state, `pause the goal's run could not start: ${reason}`).catch(() => undefined);
      throw error;
    }
  }

  private async goalClear(params: Record<string, unknown>): Promise<{ goal: null }> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    if ((await this.readGoal(threadId)) !== null) await this.goalCommand(threadId, state, "clear");
    return { goal: null };
  }

  // mypi's `/goal`. The command's own `entry_appended` arrives before its response, so the live goal
  // is current by the time this returns. Without mypi, `/goal …` is no command and Pi would hand it to
  // the model as a prompt, so it is refused before it is sent.
  private async goalCommand(threadId: string, state: ThreadState, command: string): Promise<void> {
    await this.withProcess(threadId, state, async (pi) => { await this.mypiCommand(pi, state, `/goal ${command}`); });
  }

  // One of mypi's commands, sent for QiYan. What it answers with a notice is QiYan's, not the owner's.
  private async mypiCommand(pi: PiProcessLike, state: ThreadState, message: string): Promise<void> {
    if (!state.mypi) throw new AppError("UNSUPPORTED_CAPABILITY", "this pi worker does not have mypi installed (its /goal command is missing)");
    state.ownCommands += 1;
    try {
      const answer = await pi.request<{ disposition?: string }>({ type: "prompt", message });
      if (answer?.disposition !== "handled") throw new AppError("OPERATION_FAILED", `pi did not run mypi's ${message.split(" ")[0]} command`);
    } finally {
      state.ownCommands -= 1;
    }
  }

  // Background commands and subagents still running with no turn: the worker is not idle (it will
  // speak again unprompted), and this is the owner's way to stop them -- mypi's `/tasks stop all`,
  // whose ends the model is shown with its next message rather than in runs of their own. Proven by
  // mypi's `tasks` status line emptying, as Claude's stop is by its task set draining.
  private async stopBackgroundWork(threadId: string): Promise<{ stopped: number; remaining: number }> {
    const state = this.requireThread(threadId);
    const before = activityTotal(state);
    if (before === 0 || !state.process?.running) return { stopped: 0, remaining: 0 };
    await this.withProcess(threadId, state, async (pi) => { await this.mypiCommand(pi, state, "/tasks stop all"); });
    const deadline = this.now() + STOP_DRAIN_MS;
    while (activityTotal(state) > 0 && this.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    const remaining = activityTotal(state);
    // A goal waiting on that work has nothing left to wake it: the owner's stop pauses it, as an
    // interrupt does, rather than leaving it to resume silently at the next message.
    const goal = await this.readGoal(threadId).catch(() => null);
    if (goal?.status === "active") {
      await this.goalCommand(threadId, state, "pause stopped by the owner").catch((error: unknown) => {
        this.options.onWorkerNotice?.(threadId,
          `background work was stopped, but its goal could not be paused (${error instanceof Error ? error.message : String(error)}); it may continue`, "warning");
      });
    }
    return { stopped: Math.max(0, before - remaining), remaining };
  }

  // The panel's task counter, as Claude and Cursor feed it: sent on every change, during a turn
  // too, and with zeros once mypi's `tasks` line clears.
  // mypi's scheduled prompts ride along: a worker waiting on one is idle, not dead, and the panel
  // says when it will next wake.
  private publishTasks(threadId: string, state: ThreadState): void {
    const activity = activityOf(state);
    const schedule = scheduleOf(state);
    this.emit("thread/tasks/updated", {
      threadId, background: activity?.backgroundTasks ?? 0, subagents: activity?.subagents ?? 0, descriptions: [],
      // The status count and the child entry can arrive in either order. Never
      // guess which child ended when the two snapshots are out of step.
      ...(activity?.subagents && state.agents.size === activity.subagents ? { agents: [...state.agents.values()] } : {}),
      ...(schedule ? { schedules: schedule.count, ...(schedule.nextAt === undefined ? {} : { nextScheduledAt: schedule.nextAt }) } : {}),
    });
  }

  // Idle, or active with the background work that keeps it so; a running turn says it itself.
  private publishActivity(threadId: string, state: ThreadState): void {
    if (state.running) return;
    const activity = activityOf(state);
    this.emit("thread/status/changed", { threadId, status: { type: activity ? "active" : "idle" }, ...(activity ? { nativeActivity: activity } : {}) });
  }

  private noteGoal(threadId: string, state: ThreadState, goal: PiGoal | null): void {
    const key = goal === null ? null : `${goal.goalId}\0${goal.status}\0${goal.objective}\0${goal.reason ?? ""}`;
    if (state.goalKey === key) return;
    const first = state.goalKey === undefined;
    state.goalKey = key;
    if (goal === null) {
      if (!first) this.emit("thread/goal/cleared", { threadId });
      return;
    }
    this.emit("thread/goal/updated", {
      threadId,
      turnId: state.running ?? null,
      goal: { objective: goal.objective, status: goal.status, updatedAt: goal.updatedAt ?? this.now() },
    });
  }

  // A backstop read of the file when a run settles. Changes the extension makes at a run's boundary
  // are reported live too (Pi emits `entry_appended` for committed boundary drafts), so this only
  // matters when an event was missed -- and it must not replace a live change newer than the read.
  private refreshGoal(threadId: string, state: ThreadState): void {
    const version = state.goalVersion;
    void this.readEntries(threadId, state).then((entries) => {
      if (this.threads.get(threadId) !== state || state.goalVersion !== version) return;
      const goal = goalOf(entries);
      state.liveGoal = goal;
      this.noteGoal(threadId, state, goal);
    }, () => undefined);
  }

  // ---- Processes -------------------------------------------------------------------------------

  private async withProcess<T>(threadId: string, state: ThreadState, run: (pi: PiProcessLike) => Promise<T>): Promise<T> {
    state.busy += 1;
    if (state.reapTimer) { clearTimeout(state.reapTimer); state.reapTimer = undefined; }
    try {
      return await run(await this.ensureProcess(threadId, state));
    } finally {
      state.busy -= 1;
      this.scheduleReap(threadId, state);
    }
  }

  private warm(threadId: string, state: ThreadState): void {
    this.warming = this.warming.then(async () => {
      if (this.threads.get(threadId) !== state || this.endpointState !== "ready") return;
      await this.ensureProcess(threadId, state);
      this.scheduleReap(threadId, state);
    }).catch(() => undefined);
  }

  // After a refused start: the run that took the worker, once it shows itself, or undefined when the
  // worker went idle without one (a compaction that ended). Bounded: a worker that stays busy with no
  // run to name is reported busy without one.
  private async waitForRun(threadId: string, state: ThreadState): Promise<string | undefined> {
    const deadline = this.now() + (this.options.busyWaitMs ?? BUSY_WAIT_MS);
    for (;;) {
      if (state.running) return state.running;
      const pi = state.process;
      if (!pi?.running) return undefined;
      const current = await pi.request<{ isStreaming?: boolean; isCompacting?: boolean }>({ type: "get_state" }).catch(() => undefined);
      if (state.running) return state.running;
      if (current && current.isStreaming !== true && current.isCompacting !== true) return undefined;
      if (this.now() >= deadline) throw busy(threadId, undefined);
      await new Promise((resolve) => setTimeout(resolve, BUSY_POLL_MS));
    }
  }

  private async ensureProcess(threadId: string, state: ThreadState): Promise<PiProcessLike> {
    if (state.process?.running) return state.process;
    state.starting ??= this.startProcess(threadId, state).finally(() => { state.starting = undefined; });
    return await state.starting;
  }

  private async startProcess(threadId: string, state: ThreadState): Promise<PiProcessLike> {
    if (this.options.rulesFile) await assertPiRulesReadable(this.options.rulesFile);
    const args = [
      "--approve",
      "--session-dir", sessionDir(this.options.agentDir, state.cwd),
      "--session-id", threadId,
      "-e", this.options.extensionPath,
      ...(this.options.rulesFile ? ["--append-system-prompt", this.options.rulesFile] : []),
    ];
    const pi = this.spawn(state.cwd, args,
      (event) => {
        // The turn's own process too: a replacement may have started while its last records drained,
        // and those records (its settle, its last message) are how a finished turn reads as finished.
        if (this.threads.get(threadId) !== state || (state.process !== pi && state.runProcess !== pi)) return;
        if (event.type === "agent_start" && !state.running) state.runProcess = pi;
        // Status lines and notices belong to no turn: handled as they come, never held with a claim's
        // buffer (which a failed start discards).
        if (event.type === "extension_ui_request") { this.project(threadId, state, event); return; }
        if (state.buffered) state.buffered.push(event); else this.project(threadId, state, event);
      },
      (reason) => this.processLost(threadId, state, pi, reason),
      (method) => this.options.onDialogDeclined?.(threadId, method));
    // What QiYan last applied or reported. Pi writes nothing until a session's first message, so a
    // setting applied to a process that was reaped (or outlived by QiYan) before then is not in the
    // file, and the new process would silently start on Pi's default instead.
    const wanted = { model: state.model, thinkingLevel: state.thinkingLevel };
    await pi.start();
    state.process = pi;
    // mypi sets its status lines again as the session starts.
    state.statuses.clear();
    state.agents.clear();
    try {
      // Several steers sent during one tool call arrive together rather than one per step.
      await pi.request({ type: "set_steering_mode", mode: "all" });
      const commands = await pi.request<{ commands?: Array<{ name?: unknown; source?: unknown }> }>({ type: "get_commands" });
      state.mypi = (commands?.commands ?? []).some((command) => command?.name === "goal" && command.source === "extension");
      const current = await pi.request<{ model?: PiModel; thinkingLevel?: string }>({ type: "get_state" });
      if (current?.model) state.model = { provider: current.model.provider, id: current.model.id, contextWindow: current.model.contextWindow };
      if (typeof current?.thinkingLevel === "string") state.thinkingLevel = current.thinkingLevel;
      const recorded = lastSettings(await this.readEntries(threadId, state).catch(() => [] as PiEntry[]));
      if (!recorded.model && wanted.model) await this.applyModel(pi, state, joinModel(wanted.model));
      if (!recorded.thinkingLevel && wanted.thinkingLevel && wanted.thinkingLevel !== state.thinkingLevel) {
        await pi.request({ type: "set_thinking_level", level: wanted.thinkingLevel });
        state.thinkingLevel = wanted.thinkingLevel;
      }
    } catch (error) {
      state.process = undefined;
      await pi.close().catch(() => undefined);
      throw error;
    }
    return pi;
  }

  private spawn(
    cwd: string, args: readonly string[],
    onEvent: (event: PiEvent) => void, onExit: (reason: string) => void, onDeclined?: (method: string) => void,
  ): PiProcessLike {
    const options: PiProcessOptions = {
      command: this.options.command,
      args: [...(this.options.commandArgs ?? []), "--mode", "rpc", ...args],
      cwd,
      // mypi fires schedules in RPC only when the host takes them on, and gives a host each goal lap
      // as a run of its own (design §0).
      env: { ...this.options.env, MYPI_SCHEDULES: "1", MYPI_GOAL_LAP_RUNS: "1" },
      onEvent,
      onExit,
      ...(this.options.onStderr ? { onStderr: this.options.onStderr } : {}),
      ...(onDeclined ? { onDialogDeclined: (method: string) => onDeclined(method) } : {}),
      ...(this.options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: this.options.requestTimeoutMs }),
    };
    return this.options.createProcess ? this.options.createProcess(options) : new PiProcess(options);
  }

  private async applyModel(pi: PiProcessLike, state: ThreadState, model: string): Promise<void> {
    const target = splitModel(model);
    if (state.model && state.model.provider === target.provider && state.model.id === target.id) return;
    const applied = await pi.request<PiModel>({ type: "set_model", provider: target.provider, modelId: target.id });
    state.model = applied?.provider ? { provider: applied.provider, id: applied.id, contextWindow: applied.contextWindow } : target;
  }

  // Stops the thread's process without reporting it lost: the caller has already accounted for it.
  private async stopProcess(state: ThreadState): Promise<void> {
    const pi = state.process;
    state.process = undefined;
    await pi?.close().catch(() => undefined);
  }

  // An idle worker's process is closed after a while; the thread stays loaded, and its next use
  // starts a new one on the same session. Memory goes to workers that are working.
  // Not while mypi says it has schedules or background work: a schedule only fires in a live process,
  // and background work dies with it.
  private scheduleReap(threadId: string, state: ThreadState): void {
    if (state.busy > 0 || state.running || !state.process || this.threads.get(threadId) !== state || keptAlive(state)) return;
    if (state.reapTimer) clearTimeout(state.reapTimer);
    state.reapTimer = setTimeout(() => {
      state.reapTimer = undefined;
      if (state.busy > 0 || state.running || this.threads.get(threadId) !== state || keptAlive(state)) return;
      const pi = state.process;
      state.process = undefined;
      void pi?.close().catch(() => undefined);
    }, this.options.idleReapMs ?? IDLE_REAP_MS);
    state.reapTimer.unref?.();
  }

  // Per thread: one worker's `pi` dying is not the endpoint going away.
  private processLost(threadId: string, state: ThreadState, pi: PiProcessLike, reason: string): void {
    // Judged by the process that ran the turn, not the thread's current one: a request arriving while
    // this one's output drained may already have started its replacement, and the turn must still end.
    const ownedTurn = state.running !== undefined && state.runProcess === pi;
    // What mypi last said it was keeping: schedules only fire in a live process.
    const wasKept = state.process === pi && keptAlive(state);
    // Background work dies with the process: the worker reads idle again.
    const hadActivity = state.process === pi && activityTotal(state) > 0;
    const hadSchedule = state.process === pi && scheduleOf(state) !== undefined;
    if (state.process === pi) {
      state.process = undefined;
      // Pi's queue died with it.
      state.steers = [];
      state.steeringQueued = 0;
      state.statuses.clear();
      state.agents.clear();
    } else if (!ownedTurn) {
      return;
    }
    if (this.threads.get(threadId) !== state) return;
    if (hadActivity) this.publishActivity(threadId, state);
    if (hadActivity || hadSchedule) this.publishTasks(threadId, state);
    if (wasKept && !ownedTurn && state.buffered === undefined) {
      // Idle when it died: started again in the background, within the same bound as a turn's loss.
      const now = this.now();
      state.losses = state.losses.filter((at) => now - at < LOSS_WINDOW_MS);
      if (state.losses.length < MAX_LOSSES) {
        state.losses.push(now);
        void this.ensureProcess(threadId, state).then(() => this.scheduleReap(threadId, state), () => undefined);
      }
      return;
    }
    // A turn not yet announced is still in `startRun`, whose own request now fails as uncertain and
    // releases it: announcing its end here, or asking for a resume, would report a turn the caller
    // has not been told started and could run the message twice. (It has no `runProcess` yet.)
    if (!ownedTurn || state.buffered !== undefined) return;
    // A message cut off mid-stream never reached the file; the stored view will not have it.
    if (state.openItemId !== undefined) {
      state.items = state.items.filter((item) => item.id !== state.openItemId);
      state.openItemId = undefined;
    }
    this.settle(threadId, state, "interrupted", `the worker's pi process exited (${reason})`);
    const now = this.now();
    state.losses = state.losses.filter((at) => now - at < LOSS_WINDOW_MS);
    if (state.losses.length >= MAX_LOSSES) return;
    state.losses.push(now);
    this.options.onThreadRuntimeLost?.(threadId);
  }

  // ---- Live events -----------------------------------------------------------------------------

  private project(threadId: string, state: ThreadState, event: PiEvent): void {
    switch (event.type) {
      case "agent_start": {
        // A run mypi started by itself (a schedule, a task's end, a goal lap): a turn of its own, under
        // the id its marker carries, so the file agrees (design §4.1). One with no marker still gets an
        // id, so it is not invisible.
        if (!state.running) {
          const turnId = state.pendingSelf ?? randomUUID();
          state.pendingSelf = undefined;
          state.running = turnId;
          state.selfTurn = true;
          // Set here too: a self run replayed from a refused claim's buffer was not seen live.
          state.runProcess ??= state.process;
          this.resetTurn(state);
          this.emit("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
          this.emit("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
        }
        state.agentStarted = true;
        if (state.reapTimer) { clearTimeout(state.reapTimer); state.reapTimer = undefined; }
        return;
      }
      case "message_update": {
        const update = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined;
        const turnId = state.running;
        if (!turnId || typeof update?.delta !== "string") return;
        if (update.type === "text_delta") {
          let item = state.openItemId === undefined ? undefined : state.items.find((entry) => entry.id === state.openItemId);
          if (!item) {
            item = { type: "agentMessage", id: agentItemId(turnId, state.ordinal), text: "", phase: "response" };
            state.items.push(item);
            state.openItemId = item.id;
          }
          item.text += update.delta;
          this.emit("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: update.delta });
        } else if (update.type === "thinking_delta") {
          state.thinking = (state.thinking + update.delta).slice(-MAX_STATUS_CHARS * 4);
          this.status(threadId, state, state.thinking.trim().split("\n").at(-1) ?? "");
        }
        return;
      }
      case "message_start": {
        const message = event.message as PiMessage | undefined;
        if (message?.role === "assistant") state.thinking = "";
        return;
      }
      case "message_end": {
        const message = event.message as PiMessage | undefined;
        const turnId = state.running;
        if (!message || !turnId) return;
        if (message.role === "user") {
          // The first user message of QiYan's turn is its prompt; each later one is a steer landing. A
          // run mypi started has no prompt of the owner's: each one is a steer.
          state.userMessages += 1;
          const ordinal = state.selfTurn ? state.userMessages : state.userMessages - 1;
          const clientId = ordinal === 0 ? turnId : state.steers.shift()?.clientId;
          // Published under the id and send id the file gives it, so the panel's pending copy is
          // replaced by this one and a reload finds the same message.
          const text = messageText(message);
          if (text.length > 0) {
            this.emit("item/completed", {
              threadId, turnId,
              ...(typeof message.timestamp === "number" ? { completedAtMs: message.timestamp } : {}),
              item: {
                type: "userMessage", id: requestItemId(turnId, ordinal), ...(clientId === undefined ? {} : { clientId }),
                content: [{ type: "text", text, text_elements: [] }],
              },
            });
          }
          return;
        }
        if (message.role === "custom") {
          // mypi's own message -- a subagent's report, a finished background command, a scheduled
          // prompt. A notice: it is not the owner's, whatever role Pi gives it in the model's context.
          const text = visibleCustomText(message);
          if (text.length === 0) return;
          this.emit("item/completed", {
            threadId, turnId,
            ...(typeof message.timestamp === "number" ? { completedAtMs: message.timestamp } : {}),
            item: {
              type: "userMessage", id: customItemId(turnId, state.customs), selfStarted: true,
              content: [{ type: "text", text, text_elements: [] }],
            },
          });
          state.customs += 1;
          return;
        }
        if (message.role !== "assistant") return;
        state.lastAssistant = message;
        this.usage(threadId, state, turnId, message);
        const open = state.openItemId === undefined ? undefined : state.items.find((entry) => entry.id === state.openItemId);
        state.openItemId = undefined;
        // The split rule shared with the stored view (`saysSomething`): one item per assistant message
        // that says something, numbered among those that do -- so the ids match the file's.
        if (!saysSomething(message)) {
          if (open) state.items.splice(state.items.indexOf(open), 1);
          return;
        }
        const item = open ?? { type: "agentMessage", id: agentItemId(turnId, state.ordinal), text: "", phase: "response" };
        if (!open) state.items.push(item);
        item.text = messageText(message);
        state.ordinal += 1;
        this.emit("item/completed", {
          threadId, turnId, item: { ...item },
          ...(typeof message.timestamp === "number" ? { completedAtMs: message.timestamp } : {}),
        });
        return;
      }
      case "tool_execution_start": {
        const name = typeof event.toolName === "string" ? event.toolName : "tool";
        this.status(threadId, state, `${name} ${describeArgs(event.args)}`.trim(), true);
        return;
      }
      case "compaction_end": {
        // A compaction that failed or was aborted writes no entry, so it is not an item either.
        if (!event.result) return;
        // Pi may compact as a run is being prepared, before its marker is written: the file then has the
        // compaction in the turn before, and so does this view.
        const turnId = (state.agentStarted ? state.running : undefined) ?? state.lastTurnId;
        if (!turnId) return;
        const ordinal = state.compactions.get(turnId) ?? 0;
        state.compactions.set(turnId, ordinal + 1);
        if (state.compactions.size > 64) state.compactions.delete(state.compactions.keys().next().value!);
        this.emit("item/completed", {
          threadId, turnId, item: { type: "contextCompaction", id: compactionItemId(turnId, ordinal) },
        });
        return;
      }
      case "queue_update": {
        state.steeringQueued = Array.isArray(event.steering) ? event.steering.length : 0;
        return;
      }
      case "entry_appended": {
        const entry = event.entry as PiEntry | undefined;
        if (entry?.type === "custom" && entry.customType === TURN_MARKER && !state.running) {
          const data = entry.data as { turnId?: unknown; self?: unknown } | undefined;
          if (data?.self === true && typeof data.turnId === "string") state.pendingSelf = data.turnId;
          return;
        }
        if (entry?.type === "custom" && entry.customType === "mypi-agent") {
          const child = entry.data as Record<string, unknown> | undefined;
          if (child?.owner !== threadId || typeof child.id !== "string" || !child.id) return;
          const { id, status, model, label } = child;
          if (status === "queued" || status === "running") {
            const previous = state.agents.get(id);
            const detail = {
              ...(typeof label === "string" ? { description: label } : {}),
              ...(typeof model === "string" ? { model } : {}),
            };
            if (previous && previous.description === detail.description && previous.model === detail.model) return;
            state.agents.set(id, detail);
          } else if (!state.agents.delete(id)) return;
          if (activityOf(state)?.subagents === state.agents.size && state.agents.size) this.publishTasks(threadId, state);
          return;
        }
        if (entry?.type === "custom" && entry.customType === GOAL_ENTRY) {
          const goal = parseGoal(entry.data);
          state.goalVersion += 1;
          state.liveGoal = goal;
          this.noteGoal(threadId, state, goal);
        }
        return;
      }
      case "extension_ui_request": {
        const method = event.method;
        if (method === "setStatus" && typeof event.statusKey === "string") {
          const text = typeof event.statusText === "string" ? event.statusText : "";
          const before = state.statuses.get(event.statusKey) ?? "";
          if (text.length > 0) state.statuses.set(event.statusKey, text); else state.statuses.delete(event.statusKey);
          if (event.statusKey === "tasks" && before !== text) {
            if (!activityOf(state)?.subagents) state.agents.clear();
            this.publishTasks(threadId, state);
            this.publishActivity(threadId, state);
          }
          if (event.statusKey === "schedule" && before !== text) this.publishTasks(threadId, state);
          if (!keptAlive(state)) this.scheduleReap(threadId, state);
          else if (state.reapTimer) { clearTimeout(state.reapTimer); state.reapTimer = undefined; }
        } else if (method === "notify" && typeof event.message === "string" && state.ownCommands === 0) {
          this.options.onWorkerNotice?.(threadId, event.message, typeof event.notifyType === "string" ? event.notifyType : "info");
        }
        return;
      }
      case "agent_settled": {
        if (!state.running) return;
        const aborted = event.aborted === true;
        if (aborted) state.abortedTurn = state.running;
        this.settle(threadId, state, aborted ? "interrupted" : terminalOf(state.lastAssistant, false), undefined,
          state.lastAssistant?.errorMessage);
        this.refreshGoal(threadId, state);
        if (state.steeringQueued > 0 || state.steers.length > 0) {
          // The owner stopped the turn those steers were for: they are dropped with it rather than
          // resurfacing in whatever turn comes next. Otherwise they are run now.
          if (aborted) void this.discardSteers(state);
          else void this.rescueSteers(threadId, state);
        }
        return;
      }
      default:
        return;
    }
  }

  // Pi's `steer` does not check that a run is streaming, so a steer read after the run's last queue
  // check is left queued when it settles, and would wait for whatever turn came next. It is taken back
  // and run now: as a turn of its own under the first steer's id, or, if a turn has started in the
  // meantime, steered into that. One rescue at a time, joined by every path that finds a stranded
  // steer; it answers which turn each rescued steer's id went into.
  private rescueSteers(threadId: string, state: ThreadState): Promise<void> {
    const previous = state.rescue ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.rescueOnce(threadId, state));
    state.rescue = next;
    void next.finally(() => { if (state.rescue === next) state.rescue = undefined; }).catch(() => undefined);
    return next;
  }

  private async rescueOnce(threadId: string, state: ThreadState): Promise<void> {
    const pi = state.process;
    if (!pi?.running) return;
    const place = (clientId: string, turnId: string): void => {
      state.placed.set(clientId, turnId);
      if (state.placed.size > 64) state.placed.delete(state.placed.keys().next().value!);
    };
    let unplaced = new Set<{ text: string; clientId: string }>();
    try {
      const cleared = await pi.request<{ steering?: string[] }>({ type: "clear_queue" });
      state.steeringQueued = 0;
      const texts = cleared?.steering ?? [];
      // Matched by text, not position: a steer that already landed is no longer in the list. Pi queues
      // the EXPANDED text of a skill or template command, so one text left unmatched against one record
      // left unmatched is the same steer.
      const matched = texts.map((text) => {
        const index = state.steers.findIndex((steer) => steer.text === text);
        return index >= 0 ? state.steers.splice(index, 1)[0]! : undefined;
      });
      const unmatched = matched.filter((steer) => steer === undefined).length;
      // Only a steer Pi has accepted can be in its queue; one still in flight is not a candidate.
      const candidates = state.steers.filter((steer) => steer.answered === true);
      const stranded = texts.map((text, index) => {
        const steer = matched[index];
        if (steer) return { text, clientId: steer.clientId };
        const paired = unmatched === 1 && candidates.length === 1 ? candidates[0]! : undefined;
        if (paired) removeSteer(state, paired);
        return { text, clientId: paired?.clientId ?? randomUUID() };
      });
      unplaced = new Set(stranded);
      // Entries not matched stay: a steer still in flight is not in Pi's queue yet, and its own call
      // brings it here when it finds the run gone.
      for (const steer of stranded) {
        // A turn claimed but not yet announced has no marker in the file yet; a steer record written
        // now would precede it and be dropped by the reader's reset at the marker.
        while (state.running && state.runStart) await state.runStart;
        // A run mypi started takes the worker first: the steer goes into it instead. A compaction
        // that ends with no run lets the start go ahead after all, once.
        let started = false;
        for (let attempt = 0; attempt < 2 && !started && !state.running; attempt += 1) {
          try {
            await this.startRun(threadId, state, steer.clientId, { text: steer.text, images: [] }, {});
            started = true;
          } catch (error) {
            if (!(error instanceof RunRefused)) throw error;
            await this.waitForRun(threadId, state);
          }
        }
        if (started) {
          place(steer.clientId, steer.clientId);
        } else {
          const answer = await this.turnSteer({ threadId, input: steer.text, clientUserMessageId: steer.clientId }, true);
          place(steer.clientId, String(answer.turnId));
        }
        unplaced.delete(steer);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.options.onStderr?.(`qiyan: could not run steers left queued on ${threadId}: ${reason}`);
      // Already reported as accepted, and taken out of Pi's queue: lost unless the owner knows.
      for (const steer of unplaced) {
        this.options.onWorkerNotice?.(threadId, `a message sent while the turn was ending was not delivered (${reason}); send it again: ${steer.text.slice(0, 200)}`, "error");
      }
    }
  }

  private async discardSteers(state: ThreadState): Promise<void> {
    state.steers = [];
    state.steeringQueued = 0;
    await state.process?.request({ type: "clear_queue" }).catch(() => undefined);
  }

  private settle(threadId: string, state: ThreadState, terminal: TurnTerminal, interruptedBecause?: string, errorMessage?: string): void {
    const turnId = state.running;
    if (!turnId) return;
    state.running = undefined;
    state.runProcess = undefined;
    state.buffered = undefined;
    state.selfTurn = false;
    state.agentStarted = false;
    state.lastTurnId = turnId;
    const items = state.items.filter((item) => item.text.length > 0);
    const phased = carriesFinalAnswer(terminal)
      ? items.map((item) => ({ ...item, phase: "final_answer" }))
      : items.map((item) => ({ ...item }));
    // The same sentence, under the same id, the stored view ends a failed turn with.
    if (terminal === "failed") {
      phased.push({ type: "agentMessage", id: failureItemId(turnId), text: failureText(errorMessage), phase: "final_answer" });
    }
    this.resetTurn(state);
    for (const item of phased) this.emit("item/completed", { threadId, turnId, item });
    // The contract has no failed terminal; a failed turn is reported interrupted live, as Cursor does,
    // and its final-answer items and failure line are what reach the owner.
    const status = terminal === "completed" ? "completed" : "interrupted";
    this.emit("turn/completed", {
      threadId,
      turn: phased.length > 0 ? { id: turnId, status, itemsView: "full", items: phased } : { id: turnId, status },
    });
    if (interruptedBecause) this.status(threadId, state, interruptedBecause, true, turnId);
    this.publishActivity(threadId, state);
    this.scheduleReap(threadId, state);
  }

  private resetTurn(state: ThreadState): void {
    state.items = [];
    state.openItemId = undefined;
    state.ordinal = 0;
    state.userMessages = 0;
    state.customs = 0;
    state.lastAssistant = undefined;
    state.thinking = "";
  }

  // The live status line: what the worker is doing now, replaced in place, never stored.
  private status(threadId: string, state: ThreadState, text: string, force = false, turnId = state.running): void {
    if (!turnId || text.length === 0) return;
    const now = this.now();
    if (!force && now - state.statusAt < STATUS_THROTTLE_MS) return;
    state.statusAt = now;
    this.emit("thread/status/updated", { threadId, turnId, text: text.slice(0, MAX_STATUS_CHARS), atMs: now });
  }

  private usage(threadId: string, state: ThreadState, turnId: string, message: PiMessage): void {
    const usage = message.usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number } | undefined;
    if (!usage) return;
    const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    const last = {
      totalTokens: usage.totalTokens ?? input + (usage.output ?? 0),
      inputTokens: input,
      cachedInputTokens: usage.cacheRead ?? 0,
      outputTokens: usage.output ?? 0,
      reasoningOutputTokens: 0,
    };
    state.usage = {
      input: state.usage.input + last.inputTokens,
      output: state.usage.output + last.outputTokens,
      cacheRead: state.usage.cacheRead + last.cachedInputTokens,
      reasoning: 0,
      total: state.usage.total + last.totalTokens,
    };
    this.emit("thread/tokenUsage/updated", {
      threadId,
      turnId,
      tokenUsage: {
        total: {
          totalTokens: state.usage.total, inputTokens: state.usage.input, cachedInputTokens: state.usage.cacheRead,
          outputTokens: state.usage.output, reasoningOutputTokens: 0,
        },
        last,
        modelContextWindow: state.model?.contextWindow ?? null,
      },
    });
  }

  private emit(method: string, params: Record<string, unknown>): void {
    this.emitter.emit("notification", method, params);
  }

  private newState(cwd: string, threadSource: string | undefined): ThreadState {
    return {
      cwd, busy: 0, items: [], ordinal: 0, userMessages: 0, customs: 0, compactions: new Map(), steers: [], steeringQueued: 0,
      thinking: "", statusAt: Number.NEGATIVE_INFINITY, losses: [], goalVersion: 0, placed: new Map(),
      selfTurn: false, agentStarted: false, statuses: new Map(), agents: new Map(), ownCommands: 0,
      usage: { input: 0, output: 0, cacheRead: 0, reasoning: 0, total: 0 },
      ...(threadSource === undefined ? {} : { threadSource }),
    };
  }

  private requireThread(threadId: string): ThreadState {
    const state = this.threads.get(threadId);
    // THREAD_NOT_FOUND, not a silent create: a thread this process has not opened must be resumed.
    if (!state) throw new AppError("THREAD_NOT_FOUND", `pi thread is not loaded: ${threadId}`);
    return state;
  }

  private now(): number { return (this.options.now ?? Date.now)(); }
}

interface PiModel {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown>;
}

// QiYan names a Pi model `<provider>/<modelId>`. Model ids may contain slashes of their own
// (`gcp/google/eccn-gemini-4-neon`); provider names do not, so the split is at the FIRST slash.
export function splitModel(model: string): { provider: string; id: string } {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new AppError("CONFIGURATION_ERROR", `pi model must be <provider>/<modelId>: ${model}`);
  }
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

function joinModel(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

// The thinking levels a model takes: those its map gives a value. A model without reasoning takes
// none, and its effort option reads as not settable.
export function thinkingLevels(model: PiModel): string[] {
  if (model.reasoning === false) return [];
  const map = model.thinkingLevelMap;
  if (!map || typeof map !== "object") return ["low", "medium", "high"];
  return Object.entries(map).filter(([, value]) => value !== null && value !== undefined).map(([level]) => level);
}

function modelRow(model: PiModel, isDefault: boolean): Record<string, unknown> {
  const levels = thinkingLevels(model);
  const id = joinModel(model);
  return {
    id, model: id, displayName: model.name && model.name !== model.id ? model.name : id, hidden: false,
    supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
    ...(levels.includes("medium") ? { defaultReasoningEffort: "medium" } : levels[0] ? { defaultReasoningEffort: levels[0] } : {}),
    isDefault,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  };
}

function lastSettings(entries: readonly PiEntry[]): { model?: { provider: string; id: string }; thinkingLevel?: string } {
  let model: { provider: string; id: string } | undefined;
  let thinkingLevel: string | undefined;
  for (const entry of entries) {
    if (entry.type === "model_change" && typeof entry.provider === "string" && typeof entry.modelId === "string") {
      model = { provider: entry.provider, id: entry.modelId };
    }
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") thinkingLevel = entry.thinkingLevel;
  }
  return { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) };
}

// The goal as QiYan's goal surface takes it.
function wireGoal(goal: PiGoal | null): Record<string, unknown> | null {
  if (goal === null) return null;
  return {
    objective: goal.objective, status: goal.status, goalId: goal.goalId, continuationCount: goal.continuations,
    ...(goal.reason === undefined ? {} : { reason: goal.reason }),
    ...(goal.updatedAt === undefined ? {} : { updatedAt: goal.updatedAt }),
  };
}

function describeArgs(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const record = args as Record<string, unknown>;
  const first = record.command ?? record.path ?? record.file_path ?? record.pattern ?? record.query ?? record.url;
  return typeof first === "string" ? first.replace(/\s+/gu, " ").slice(0, 160) : "";
}

// What Pi's `prompt` takes: text and images (base64). Attachments are CARRIED, and an item this
// provider has no representation for is refused rather than silently dropped.
export async function inputToSend(input: unknown): Promise<{ text: string; images: Array<Record<string, unknown>> }> {
  if (typeof input === "string") return { text: input, images: [] };
  if (!Array.isArray(input)) return { text: "", images: [] };
  const parts: string[] = [];
  const images: Array<Record<string, unknown>> = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.text === "string") { parts.push(record.text); continue; }
    if (record.type === "image" && typeof record.data === "string") {
      images.push({ type: "image", data: record.data, mimeType: typeof record.mimeType === "string" ? record.mimeType : "image/png" });
      continue;
    }
    if (record.type === "localImage" && typeof record.path === "string") {
      const mimeType = IMAGE_TYPES[extname(record.path).toLowerCase()];
      if (!mimeType) throw new AppError("UNSUPPORTED_CAPABILITY", `pi endpoint cannot send an image of this type: ${record.path}`);
      images.push({ type: "image", data: (await readFile(record.path)).toString("base64"), mimeType });
      continue;
    }
    if (record.type === "mention" && typeof record.path === "string") { parts.push(`@${record.path}`); continue; }
    throw new AppError("UNSUPPORTED_CAPABILITY", `pi endpoint cannot send an input item of type ${String(record.type ?? "unknown")}`);
  }
  return { text: parts.join(""), images };
}

function decodeHistoryCursor(value: unknown, ordered: readonly PiHistoryTurn[]): number {
  if (value === undefined || value === null || value === "") return 0;
  if (typeof value !== "string") throw new AppError("CONFIGURATION_ERROR", `pi endpoint: invalid history cursor ${String(value)}`);
  const index = ordered.findIndex((turn) => turn.id === value);
  if (index < 0) throw new AppError("CONFIGURATION_ERROR", `pi endpoint: unknown history cursor ${value}`);
  return index + 1;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new AppError("CONFIGURATION_ERROR", `pi endpoint: missing ${field}`);
  return value;
}

function removeSteer(state: { steers: Array<{ text: string; clientId: string }> }, steer: { text: string; clientId: string }): void {
  const index = state.steers.indexOf(steer);
  if (index >= 0) state.steers.splice(index, 1);
}

// What Pi answers to a `compact` it refused before doing anything (agent-session.js `compact()`).
const COMPACT_REFUSAL = /Nothing to compact|Already compacted|Compaction cancelled|No model selected/u;

// Pi refused QiYan's prompt because a run or a compaction was already under way: definite, Pi did
// nothing with it.
function isRunRefusal(error: unknown): boolean {
  return error instanceof AppError && error.code === "OPERATION_FAILED"
    && /already processing|compaction is in progress/u.test(error.message);
}

class RunRefused extends Error {
  constructor(readonly original: unknown) { super(original instanceof Error ? original.message : String(original)); }
}

// `runningTurnId` names the run to steer into; `definite` says Pi did nothing with the message, so a
// caller may send it again (as a steer) without doubling it.
function busy(threadId: string, runningTurnId: string | undefined): AppError {
  return new AppError("SESSION_BUSY", `${threadId} already has a turn in flight`, {
    definite: true, ...(runningTurnId === undefined ? {} : { runningTurnId }),
  });
}

// mypi's `tasks` status line, "2 subagents running, 1 background command": what is still running.
function activityOf(state: { statuses: Map<string, string> }): { backgroundTasks: number; subagents: number } | undefined {
  const text = state.statuses.get("tasks") ?? "";
  const count = (pattern: RegExp): number => Number(pattern.exec(text)?.[1] ?? 0);
  const activity = { backgroundTasks: count(/(\d+) background command/u), subagents: count(/(\d+) subagent/u) };
  if (activity.backgroundTasks + activity.subagents > 0) return activity;
  // A line mypi words differently is still work running, so the worker is not reported idle over it.
  return text.length > 0 ? { backgroundTasks: 1, subagents: 0 } : undefined;
}

function activityTotal(state: { statuses: Map<string, string> }): number {
  const activity = activityOf(state);
  return activity ? activity.backgroundTasks + activity.subagents : 0;
}

// mypi's `schedule` status line, "2 schedules, next Wed 2026-12-23 01:56": how many, and when the
// next is due. The time is the Pi process's local time, which is QiYan's: the process is its child.
function scheduleOf(state: { statuses: Map<string, string> }): { count: number; nextAt?: number } | undefined {
  const text = state.statuses.get("schedule") ?? "";
  const count = Number(/^(\d+) schedule/u.exec(text)?.[1] ?? 0);
  if (count <= 0) return undefined;
  const next = /next \w+ (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/u.exec(text);
  if (!next) return { count };
  const [, year, month, day, hour, minute] = next.map(Number);
  return { count, nextAt: new Date(year!, month! - 1, day!, hour!, minute!).getTime() };
}

// mypi's `schedule` and `tasks` status lines: while either says something, the process must run.
function keptAlive(state: { statuses: Map<string, string> }): boolean {
  return (state.statuses.get("schedule") ?? "").length > 0 || (state.statuses.get("tasks") ?? "").length > 0;
}
