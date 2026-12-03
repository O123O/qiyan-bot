import { EventEmitter } from "node:events";
import { AppError } from "../core/errors.ts";
import type { QuiesceReport } from "../claude-host/protocol.ts";
import type { AcpClient, AcpUpdate } from "../cursor-acp/client.ts";
import type { PermissionBlockedEvent } from "../app-server/managed-endpoint.ts";
import type { EndpointLossKind, ManagedAppServerEndpoint } from "./types.ts";

// A Cursor endpoint, speaking the app-server surface the dispatcher already knows, over
// `cursor-agent acp`.
//
// The three reconciliations that matter:
//
//   - **A thread IS an ACP session.** The session id is durable, survives this process, is
//     listable with `session/list` and reloadable with `session/load`, so QiYan stores no
//     mapping of its own and a resume is Cursor's own identity being used again.
//   - **A turn id is the caller's `clientUserMessageId`.** ACP has no turn identity to borrow;
//     choosing the caller's own id makes correlation exact instead of inferred.
//   - **There is NO steer, and a second prompt is not a queue — it CANCELS the running turn.**
//     Observed, not inferred: two concurrent `session/prompt` calls return `cancelled` for the
//     first and `end_turn` for the second. So a steer is refused with OPERATION_CONFLICT, which
//     `turnNoLongerSteerable` already answers by sending the text as its own turn once the
//     current one ends. The owner's words are delivered late rather than destroying the work in
//     flight, and nothing is silently dropped.

interface ReplayTurn {
  id: string;
  // The turn's own terminal, not a blanket "completed": a turn is recorded the moment it starts,
  // so the live one is in progress and an interrupted one must not read as having finished.
  status: "inProgress" | "completed" | "interrupted";
  // `content` is present on a user message only; see the note where one is built.
  items: Array<{ type: string; id: string; text: string; phase: string; content?: unknown }>;
}

interface ThreadState {
  cwd: string;
  // The caller's creation nonce, echoed back on every view of this thread. `thread/start`
  // always carries one and `requireFreshThread` rejects a thread that does not return it, so a
  // runtime that ignored it could never create a session at all. Held in memory because ACP has
  // nowhere to persist caller metadata on a session.
  threadSource?: string;
  // The last turn to settle, so an event that arrives between turns still has an item to hang
  // off rather than being unreportable.
  lastTurnId?: string;
  running: string[];
  items: Map<string, Array<{ type: string; id: string; text: string; phase: string }>>;
  // Live subagents, keyed by their own session id. Counted by `quiesce`, because a swap that
  // retires a process with a subagent still working would strand it.
  subagents: Map<string, string>;
  // This thread's conversation, in order, serving `thread/turns/list`. Two sources, and both
  // are needed: the replay `session/load` produces for a thread resumed from a previous process,
  // and the turns that happen HERE. Recording only the replay would leave a worker's history
  // empty until QiYan restarted, which is the opposite of when it is wanted.
  history: ReplayTurn[];
  // True only while THIS thread's `session/load` is replaying. Per-thread rather than one field
  // on the runtime: nothing serializes two loads — work leases are per-RPC — and a single field
  // would be corrupted by any interleaving, republishing a whole past conversation to the owner
  // as new messages.
  replaying?: boolean;
  models?: ReadonlyArray<{ modelId: string; name?: string }>;
  currentModelId?: string;
}

export interface CursorRuntimeOptions {
  readonly id: string;
  // Optional, unlike the SDK path: ACP reports the account's model catalogue per session and
  // picks a default, so an endpoint that names none is configured correctly rather than broken.
  readonly model?: string;
  readonly mode?: string;
  // Built per activation, so a restart gets a new process rather than a revived one.
  readonly createClient: (handlers: {
    onUpdate(update: AcpUpdate): void;
    onExit(reason: string): void;
  }) => AcpClient;
  readonly now?: () => number;
}

export class CursorRuntime implements ManagedAppServerEndpoint {
  readonly id: string;
  // The CLI is a child of this process and dies with it, exactly as the local Claude host does.
  // There is no detached runtime to prove the identity of or to shut down separately.
  readonly daemonless = true;
  private endpointState: "starting" | "ready" | "unavailable" | "stopped" = "starting";
  private readonly emitter = new EventEmitter();
  private readonly threads = new Map<string, ThreadState>();
  private client: AcpClient | undefined;
  private digest: string | undefined;

  constructor(private readonly options: CursorRuntimeOptions) {
    this.id = options.id;
  }

  get state(): "starting" | "ready" | "unavailable" | "stopped" { return this.endpointState; }

  async start(): Promise<void> {
    if (this.client?.running) return;
    const client = this.options.createClient({
      onUpdate: (update) => { this.project(update); },
      // runtime-lost, not connection-lost: the CLI process IS this endpoint's runtime, so its
      // exit is the runtime going away rather than a transport that can be redialled.
      onExit: (reason) => { this.lose("runtime-lost", reason); },
    });
    this.client = client;
    const manifest = await client.start();
    this.digest = manifest.contentDigest;
    this.endpointState = "ready";
    this.emitter.emit("ready");
  }

  async closeConnection(): Promise<void> {
    this.endpointState = "stopped";
    // Every loaded thread goes with the process. Settling them here rather than letting the
    // caller discover it means a turn in flight is reported interrupted instead of never
    // answering at all.
    for (const [threadId, state] of this.threads) {
      for (const turnId of [...state.running]) this.settleTurn(threadId, turnId, "interrupted");
    }
    this.threads.clear();
    await this.client?.stop().catch(() => undefined);
    this.client = undefined;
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
      case "thread/turns/list": return this.turnsList(args) as T;
      case "thread/list": return await this.threadList() as T;
      case "turn/start": return await this.turnStart(args) as T;
      case "turn/steer": return this.turnSteer(args) as T;
      case "turn/interrupt": return this.turnInterrupt(args) as T;
      case "thread/unsubscribe": return this.threadUnsubscribe(args) as T;
      case "model/list": return this.modelList() as T;
      // NOT AVAILABLE OVER ACP, each verified against the shipped CLI bundle's own method table
      // rather than assumed, and each refused BY NAME so nothing reads a gap as a fact:
      //   thread/compact/start — `session/compact` and `session/summarize` are both "method not
      //                          found". The CLI compacts automatically inside the agent; ACP
      //                          exposes no way to ask for it and no event that reports it.
      //   thread/goal/*        — no goal method exists on the ACP surface at all.
      //   thread/tasks/stop    — subagents are reported (`subagent_spawned`) but there is no
      //                          per-subagent stop; `turn/interrupt` ends the turn they live in.
      //   thread/name/set      — `session_info_update` carries a title the AGENT chooses; there
      //                          is no client method to set one.
      //   thread/archive       — no archive method on this surface.
      case "thread/compact/start":
      case "thread/archive":
      case "thread/name/set":
      case "thread/goal/get":
      case "thread/goal/set":
      case "thread/goal/clear":
      case "thread/tasks/stop":
        throw new AppError("UNSUPPORTED_CAPABILITY", `cursor endpoint does not implement ${method}`);
      default:
        throw new AppError("UNSUPPORTED_CAPABILITY", `cursor endpoint does not implement ${method}`);
    }
  }

  // Whether this endpoint can be replaced right now, in the shape the drain contract expects.
  // A live subagent counts: it is work that a retired process would take down with it.
  async quiesce(): Promise<QuiesceReport> {
    const now = this.options.now?.() ?? Date.now();
    const sessions = [...this.threads.entries()]
      .filter(([, state]) => state.running.length > 0 || state.subagents.size > 0)
      .map(([threadId, state]) => ({
        sessionId: threadId,
        activity: (state.running.length > 0 ? "working" : "background") as "working" | "background",
        inFlightTurns: [...state.running],
        backgroundTasks: [...state.subagents.entries()].map(([taskId, description]) => ({
          taskId, kind: "subagent" as const, description, startedAt: now,
        })),
      }));
    return { empty: sessions.length === 0, sessions };
  }

  get contentDigest(): string | undefined { return this.digest; }

  // Creating the session IS the materialization: it exists from this moment and can be reloaded
  // by the id returned here, which is why `requiresThreadMaterialization` is false for this
  // provider. There is no window in which the thread is nameable but not durable.
  private async threadStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cwd = requireString(params.cwd, "cwd");
    const threadSource = typeof params.threadSource === "string" ? params.threadSource : undefined;
    const session = await this.requireClient().newSession(cwd);
    const state: ThreadState = {
      cwd, running: [], items: new Map(), subagents: new Map(), history: [],
      ...(threadSource === undefined ? {} : { threadSource }),
      ...(session.models?.availableModels ? { models: session.models.availableModels } : {}),
      ...(session.models?.currentModelId ? { currentModelId: session.models.currentModelId } : {}),
    };
    this.threads.set(session.sessionId, state);
    await this.applyConfiguredSettings(session.sessionId, state);
    return this.threadView(session.sessionId, cwd);
  }

  private async threadResume(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const cwd = requireString(params.cwd, "cwd");
    const existing = this.threads.get(threadId);
    if (existing) return this.threadView(threadId, existing.cwd);
    const state: ThreadState = { cwd, running: [], items: new Map(), subagents: new Map(), history: [] };
    this.threads.set(threadId, state);
    // Set across the call, because `session/load` publishes the whole past conversation as
    // ordinary updates BEFORE it returns. Without this the owner would be sent every message of
    // the thread again as if it had just been said.
    state.replaying = true;
    try {
      const session = await this.requireClient().loadSession(threadId, cwd);
      if (session.models?.availableModels) state.models = session.models.availableModels;
      if (session.models?.currentModelId) state.currentModelId = session.models.currentModelId;
    } catch (error) {
      this.threads.delete(threadId);
      throw error;
    } finally {
      state.replaying = false;
    }
    await this.applyConfiguredSettings(threadId, state);
    return this.threadView(threadId, cwd);
  }

  // The endpoint's configured model/mode, applied to a session once it exists. Unlike the SDK
  // path these ARE settable per session, so a configured value is applied rather than being a
  // claim the runtime then has to defend.
  private async applyConfiguredSettings(sessionId: string, state: ThreadState): Promise<void> {
    const client = this.requireClient();
    if (this.options.model !== undefined) {
      await client.setModel(sessionId, this.options.model);
      state.currentModelId = this.options.model;
    }
    if (this.options.mode !== undefined) await client.setMode(sessionId, this.options.mode);
  }

  private threadRead(params: Record<string, unknown>): Record<string, unknown> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    return this.threadView(threadId, state.cwd);
  }

  // The thread's conversation, PAGED. A single page is not enough even though the whole history
  // is in memory: the shared reader asks for 12 turns at a time and walks older pages only while
  // `nextCursor` is non-null, so returning null once capped a worker's readable transcript at
  // its newest 12 turns — healthy-looking and quietly missing its past.
  //
  // The cursor names the last TURN of the page, never its index. An index is stable under append
  // only in ascending order, and the reader always asks for descending — where appending to
  // history PREPENDS to the view and shifts every index by one. A worker that answered between
  // two pages of one read would then skip exactly one turn, silently. Ids are unique and history
  // is only appended to, so naming the turn is stable in either direction.
  private turnsList(params: Record<string, unknown>): Record<string, unknown> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const descending = params.sortDirection === "desc";
    const ordered = descending ? [...state.history].reverse() : [...state.history];
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.trunc(params.limit) : ordered.length;
    const offset = decodeHistoryCursor(params.cursor, ordered);
    const page = ordered.slice(offset, offset + limit);
    const next = offset + page.length;
    return {
      data: page.map((turn) => ({
        id: turn.id, status: turn.status, itemsView: "full", items: turn.items,
      })),
      // Null only when this page reached the end. A cursor that points past the last turn would
      // send the reader round again for nothing.
      nextCursor: next < ordered.length ? (page.at(-1)?.id ?? null) : null,
    };
  }

  private async threadList(): Promise<Record<string, unknown>> {
    const sessions = await this.requireClient().listSessions();
    return {
      data: sessions.map((session) => ({
        id: session.sessionId,
        ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
        ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
      })),
      nextCursor: null,
    };
  }

  // The account's own catalogue when a session has reported one, and the configured model
  // otherwise. Never an empty list: an empty catalogue reads as "this account has no models",
  // which is a different and false claim.
  private modelList(): Record<string, unknown> {
    for (const state of this.threads.values()) {
      if (state.models && state.models.length > 0) {
        return { data: state.models.map((model) => ({ id: model.modelId, ...(model.name ? { name: model.name } : {}) })), nextCursor: null };
      }
    }
    if (this.options.model !== undefined) return { data: [{ id: this.options.model }], nextCursor: null };
    throw new AppError("ENDPOINT_UNAVAILABLE",
      "cursor model catalogue is not known yet; it is reported when a session is created");
  }

  private async turnStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const turnId = requireString(params.clientUserMessageId, "clientUserMessageId");
    // A reasoning effort is not a separate setting for this provider: Cursor encodes it inside
    // the model id (`grok-4.7[reasoning_effort=xhigh]`), so accepting one would mean claiming to
    // have applied something that has nowhere to go.
    if (params.effort !== undefined && params.effort !== null) {
      throw new AppError("UNSUPPORTED_CAPABILITY",
        "a cursor endpoint has no separate reasoning effort; it is part of the model id");
    }
    if (state.running.length > 0) {
      // Refused, and the refusal is the whole point. A second concurrent `session/prompt`
      // CANCELS the first one — observed — so queueing here would destroy the running turn.
      throw new AppError("SESSION_BUSY", `${threadId} already has a turn in flight`);
    }
    const blocks = inputToBlocks(params.input);
    if (blocks.length === 0) throw new AppError("CONFIGURATION_ERROR", "turn/start requires input");
    if (typeof params.model === "string" && params.model !== state.currentModelId) {
      await this.requireClient().setModel(threadId, params.model);
      state.currentModelId = params.model;
    }
    state.running.push(turnId);
    // The owner's own words enter the history now, not when the turn settles: an interrupted or
    // failed turn still happened, and a transcript that omits the question but keeps the answer
    // is worse than one that shows both.
    // A userMessage carries `content`, as an array of typed parts — NOT a bare `text` field.
    // The conversation reader reads `item.content` for a user message and `item.text` for an
    // agent one, and an item in the wrong shape is dropped without a word: the transcript simply
    // shows the answer with no question above it.
    const request = promptText(blocks);
    state.history.push({
      id: turnId,
      status: "inProgress",
      items: request.length > 0
        ? [{ type: "userMessage", id: `${turnId}:request`, text: request, phase: "request",
            content: [{ type: "text", text: request }] }]
        : [],
    });
    this.emitter.emit("notification", "turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
    // Not awaited: `session/prompt` resolves only when the turn reaches a terminal state, while
    // `turn/start` has to answer now with the id the caller will track. The terminal is
    // published through the same notification path the live updates use.
    void this.requireClient().prompt(threadId, blocks).then(
      (stopReason) => {
        // `cancelled` is interrupted; `end_turn` completed. `no_progress_resume_guard` is the
        // agent stopping itself, which is a completed turn with nothing more to say — not a
        // failure, and reporting it as one would put a false error in front of the owner.
        this.settleTurn(threadId, turnId, stopReason === "cancelled" ? "interrupted" : "completed");
      },
      () => { this.settleTurn(threadId, turnId, "interrupted"); },
    );
    return { turn: { id: turnId, status: "inProgress" } };
  }

  // ACP has no steer at all, so this throws before any RPC is sent: nothing reached the agent,
  // and that is PROVEN rather than assumed. OPERATION_CONFLICT is the code for exactly that —
  // `isProvenSendNoEffect` lists it, so the attachment holds are released on this path.
  //
  // The message says the text was NOT sent, and deliberately does not promise a follow-up. The
  // assistant's own conversation has `turnNoLongerSteerable`, which re-sends; a WORKER steer
  // does not go through it — it returns straight out of `send_to_session` to the caller. Saying
  // "sent as its own turn" here would be an assertion the caller believes and then repeats to
  // the owner, about something nothing did.
  private turnSteer(params: Record<string, unknown>): never {
    const threadId = requireString(params.threadId, "threadId");
    const state = this.requireThread(threadId);
    const running = state.running[0];
    if (!running) throw new AppError("SESSION_IDLE", `${threadId} has no turn to steer`);
    throw new AppError("OPERATION_CONFLICT",
      `cursor cannot steer a running turn: nothing was sent. ${running} holds the session; `
      + "send this text as a new turn once it finishes.");
  }

  private turnInterrupt(params: Record<string, unknown>): Record<string, never> {
    const threadId = requireString(params.threadId, "threadId");
    const turnId = requireString(params.turnId, "turnId");
    const state = this.requireThread(threadId);
    if (state.running[0] !== turnId) {
      throw new AppError("SESSION_IDLE", `turn ${turnId} is not the running turn on ${threadId}`);
    }
    // The running `session/prompt` resolves with `cancelled`, and THAT is what settles the turn.
    // Settling here as well would publish the terminal twice.
    this.requireClient().cancel(threadId);
    return {};
  }

  // A turn still running when this is called ends UNREPORTED: the thread is gone, so its
  // terminal has nowhere to go. That is deliberate and is not the same silence as a lost
  // process. Here the caller asked to stop listening, and publishing a terminal to a stream
  // nobody is reading is noise. `closeConnection` and `lose` settle instead, because there the
  // caller asked for nothing and would otherwise wait on a turn that will never answer.
  private threadUnsubscribe(params: Record<string, unknown>): Record<string, never> {
    const threadId = requireString(params.threadId, "threadId");
    this.threads.delete(threadId);
    return {};
  }

  private threadView(threadId: string, cwd: string): Record<string, unknown> {
    const state = this.threads.get(threadId);
    const busy = (state?.running.length ?? 0) > 0;
    return {
      thread: {
        id: threadId,
        cwd,
        // Echoed, not invented: the caller compares it to the nonce it sent.
        threadSource: state?.threadSource ?? null,
        itemsView: "full",
        status: { type: busy ? "active" : "idle" },
        ...(busy ? { activeTurnId: state?.running[0] } : {}),
        // Deliberately NOT a `backgroundWork` field. `NativeSessionView.backgroundWork` is a
        // BOOLEAN built elsewhere from native activity, and emitting a count under the same name
        // through a different channel is a collision waiting to be read as that field. Live
        // subagents are reported through `thread/tasks/updated` and counted by `quiesce`.
        turns: [],
      },
      ...(state?.currentModelId === undefined ? {} : { model: state.currentModelId }),
    };
  }

  // ACP updates become app-server notifications. This is the only place the two vocabularies
  // meet, so a Cursor-shaped update never reaches anything above.
  private project(event: AcpUpdate): void {
    const threadId = event.sessionId;
    const state = this.threads.get(threadId);
    if (!state) return;
    const kind = event.update.sessionUpdate;
    if (typeof kind !== "string") return;

    if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
      const text = chunkText(event.update.content);
      if (text.length === 0) return;
      if (state.replaying) { this.recordHistory(state, kind, text); return; }
      if (kind !== "agent_message_chunk") return;
      const turnId = state.running[0];
      if (!turnId) return;
      const items = state.items.get(turnId) ?? [];
      items.push({ type: "agentMessage", id: `${turnId}:${items.length}`, text, phase: "response" });
      state.items.set(turnId, items);
      this.emitter.emit("notification", "item/completed", {
        threadId, turnId, item: { type: "agentMessage", id: `${turnId}:${items.length - 1}`, text },
      });
      return;
    }
    if (state.replaying) return;

    if (kind === "subagent_spawned") {
      const id = event.update.subagentSessionId;
      if (typeof id !== "string") return;
      const name = typeof event.update.task === "string" && event.update.task.length > 0
        ? event.update.task
        : String(event.update.name ?? "subagent");
      state.subagents.set(id, name);
      this.publishSubagents(threadId, state);
      return;
    }
    if (kind === "subagent_state_update") {
      const id = event.update.subagentSessionId;
      if (typeof id !== "string") return;
      // Anything that is not an explicitly live state retires the subagent. A subagent left in
      // the set by an unrecognised state would make the session permanently unswappable.
      const live = event.update.state === "running" || event.update.state === "pending";
      if (live) state.subagents.set(id, state.subagents.get(id) ?? "subagent");
      else state.subagents.delete(id);
      this.publishSubagents(threadId, state);
      return;
    }
    if (kind === "usage_update") {
      this.emitter.emit("notification", "thread/usage/updated", { threadId, usage: event.update });
      return;
    }
    if (kind === "current_mode_update") {
      this.emitter.emit("notification", "thread/mode/changed", { threadId, mode: event.update.currentModeId });
    }
  }

  private recordHistory(state: ThreadState, kind: string, text: string): void {
    if (kind === "user_message_chunk") {
      const id = `replay:${state.history.length}`;
      state.history.push({
        id,
        // A replayed turn is one the server already finished.
        status: "completed",
        items: [{ type: "userMessage", id: `${id}:0`, text, phase: "request", content: [{ type: "text", text }] }],
      });
      return;
    }
    const turn = state.history.at(-1);
    if (!turn) {
      // An assistant message with no user message before it. Kept as its own turn rather than
      // dropped: it is something the thread actually contains.
      const id = `replay:${state.history.length}`;
      state.history.push({ id, status: "completed", items: [{ type: "agentMessage", id: `${id}:0`, text, phase: "final_answer" }] });
      return;
    }
    turn.items.push({ type: "agentMessage", id: `${turn.id}:${turn.items.length}`, text, phase: "final_answer" });
  }

  private publishSubagents(threadId: string, state: ThreadState): void {
    this.emitter.emit("notification", "thread/tasks/updated", {
      threadId, background: 0, subagents: state.subagents.size,
      descriptions: [...state.subagents.values()],
    });
  }

  private settleTurn(threadId: string, turnId: string, status: "completed" | "interrupted"): void {
    const state = this.threads.get(threadId);
    if (!state || !state.running.includes(turnId)) return;
    state.running = state.running.filter((id) => id !== turnId);
    state.lastTurnId = turnId;
    const items = state.items.get(turnId) ?? [];
    state.items.delete(turnId);
    // What the worker said joins its own history, so `thread/turns/list` answers for a turn that
    // ran in this process and not only for one replayed from a previous one.
    const recorded = state.history.find((turn) => turn.id === turnId);
    if (recorded) {
      recorded.status = status;
      for (const item of finalAnswer(items, status)) {
        recorded.items.push({ ...item, id: `${turnId}:history:${recorded.items.length}` });
      }
    }
    // A subagent is spawned inside the turn that started it, so the turn ending ends them.
    // Clearing here means one dropped state update cannot leave a session unswappable forever.
    if (state.subagents.size > 0) {
      state.subagents.clear();
      this.publishSubagents(threadId, state);
    }
    // The terminal carries the turn's text, so the relay reads what Cursor actually said rather
    // than going looking for a transcript.
    this.emitter.emit("notification", "turn/completed", {
      threadId,
      turn: items.length > 0
        ? { id: turnId, status, itemsView: "full", items: finalAnswer(items, status) }
        : { id: turnId, status },
    });
    this.emitter.emit("notification", "thread/status/changed", { threadId, status: { type: "idle" } });
  }

  private lose(kind: EndpointLossKind, reason: string): void {
    if (this.endpointState === "stopped") return;
    this.endpointState = "unavailable";
    // Every turn the dead process was running is settled as interrupted. A caller waiting on one
    // would otherwise wait for a request timeout to learn what the exit already said.
    for (const [threadId, state] of this.threads) {
      for (const turnId of [...state.running]) this.settleTurn(threadId, turnId, "interrupted");
    }
    this.threads.clear();
    this.lastLossReason = reason;
    // Emitted without the reason slot: that parameter is a closed `EndpointLossReason` union of
    // transport faults, and a CLI exit string is not one of them. It is kept here instead, so
    // the reason is still answerable rather than being forced into a type that cannot hold it.
    this.emitter.emit("unavailable", kind);
  }

  // Why the CLI went away, in its own words — `exit_1`, `signal_SIGKILL`, `spawn_failed:…`.
  get lossReason(): string | undefined { return this.lastLossReason; }
  private lastLossReason: string | undefined;

  private requireClient(): AcpClient {
    const client = this.client;
    if (!client?.running) throw new AppError("ENDPOINT_UNAVAILABLE", `cursor-agent is not running: ${this.id}`);
    return client;
  }

  private requireThread(threadId: string): ThreadState {
    const state = this.threads.get(threadId);
    // THREAD_NOT_FOUND, not a silent create: a thread this process has not opened is one the
    // caller must resume, and resuming is a different act from starting.
    if (!state) throw new AppError("THREAD_NOT_FOUND", `cursor thread is not loaded: ${threadId}`);
    return state;
  }
}

function finalAnswer(
  items: ReadonlyArray<{ type: string; id: string; text: string; phase: string }>,
  status: "completed" | "interrupted",
): Array<{ type: string; id: string; text: string; phase: string }> {
  if (status !== "completed") return [...items];
  const last = items.map((item, index) => ({ item, index })).filter(({ item }) => item.type === "agentMessage").at(-1);
  if (!last) return [...items];
  return items.map((item, index) => (index === last.index ? { ...item, phase: "final_answer" } : item));
}

// The text of a prompt as the owner sent it. Attachment blocks carry no text of their own, so a
// prompt that is only an attachment records an empty request rather than a misleading one.
function promptText(blocks: ReadonlyArray<Record<string, unknown>>): string {
  return blocks.map((block) => (typeof block.text === "string" ? block.text : "")).join("");
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (typeof content !== "object" || content === null) return "";
  const text = (content as { text?: unknown }).text;
  return typeof text === "string" ? text : "";
}

// Turn QiYan's input items into ACP prompt blocks. Images are carried rather than dropped: the
// handshake advertises `promptCapabilities.image`, and an attachment the owner sent that never
// reaches the agent is the worst kind of failure — one where the answer looks fine.
function inputToBlocks(input: unknown): Array<Record<string, unknown>> {
  if (typeof input === "string") return input.length > 0 ? [{ type: "text", text: input }] : [];
  if (!Array.isArray(input)) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.text === "string" && record.text.length > 0) {
      blocks.push({ type: "text", text: record.text });
      continue;
    }
    if (record.type === "localImage" && typeof record.path === "string") {
      // A path, not bytes: the agent runs on this machine and reads it itself, which keeps a
      // large attachment out of the protocol.
      blocks.push({ type: "resource_link", uri: `file://${record.path}`, name: record.path });
      continue;
    }
    if (record.type === "mention" && typeof record.path === "string") {
      blocks.push({ type: "resource_link", uri: `file://${record.path}`, name: String(record.name ?? record.path) });
      continue;
    }
    if (record.type === "image" && typeof record.data === "string") {
      blocks.push({ type: "image", mimeType: String(record.mimeType ?? "image/png"), data: record.data });
      continue;
    }
    // An item this provider has no block for is REFUSED, not dropped. Dropping it is what the
    // SDK path did, and it meant an attachment could vanish while the turn looked healthy.
    throw new AppError("UNSUPPORTED_CAPABILITY",
      `cursor endpoint cannot send an input item of type ${String(record.type ?? "unknown")}`);
  }
  return blocks;
}

// Where to resume, given the id of the last turn of the previous page. Resolved against the
// CURRENT ordering, which is what makes it survive a turn arriving mid-read.
//
// An id this thread does not have is refused rather than quietly read as position zero: a cursor
// handed back from another provider, or from a thread that was replaced, would otherwise re-read
// page one forever — a transcript that will not advance, with nothing saying why.
function decodeHistoryCursor(value: unknown, ordered: readonly ReplayTurn[]): number {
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
