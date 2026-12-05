// The one interface QiYan uses to run Claude sessions, and its in-process implementation.
//
// There are two transports and exactly one behavioural implementation:
//
//   LocalClaudeHost   — holds SDK queries in this process. A QiYan restart ends them,
//                       which is the local behaviour today; nothing regresses.
//   remote (later)    — the same ClaudeHostSession actor running inside the endpoint's
//                       tmux-supervised `qiyan-claude-host`, reached over SSH. There a
//                       restart of QiYan does NOT end a turn.
//
// Both satisfy `ClaudeHost`, so `ClaudeCodeRuntime` never learns which one it has, and
// session behaviour is defined once in ClaudeHostSession rather than per transport.
// Every method is async so the remote transport needs no shape changes.
import { AppError } from "../core/errors.ts";
import type { HostEvent, QuiesceReport, SessionStatus } from "./protocol.ts";
import { ClaudeHostSession, type SessionQueryFactory } from "./session.ts";

export interface OpenSessionRequest {
  sessionId: string;
  // "create" reserves the caller's UUID as the native session id; "resume" reopens an
  // existing native session without forking it. Both are proven in the capability spike.
  mode: "create" | "resume";
  cwd: string;
  model?: string;
  effort?: string;
}

export interface ClaudeHost {
  open(request: OpenSessionRequest): Promise<SessionStatus>;
  close(sessionId: string): Promise<void>;
  // Returns false when the uuid was already accepted, so a retry after an ambiguous
  // transport failure reports "already accepted" instead of queueing a second turn.
  send(sessionId: string, uuid: string, text: string): Promise<boolean>;
  interrupt(sessionId: string): Promise<void>;
  status(sessionId: string): Promise<SessionStatus>;
  setModel(sessionId: string, model?: string): Promise<void>;
  setEffort(sessionId: string, effort?: string): Promise<void>;
  // Provisioned ahead of their callers, and kept because switching to them is a QiYan-side
  // change only: `model/list` still answers from the static claude-models.ts catalog, and no
  // manager tool cancels a native background task yet.
  models(sessionId: string): Promise<unknown[]>;
  stopTask(sessionId: string, taskId: string): Promise<void>;
  subscribe(listener: (event: HostEvent) => void): () => void;
  // Whether this host can be replaced right now: every loaded session empty of in-flight turns
  // and background tasks. A reading, not a guarantee — see QuiesceReport. The caller closes the
  // admission gate FIRST and asks second, or it is reading a number that can still go up.
  quiesce(): Promise<QuiesceReport>;
  // Unload idle sessions above the loaded-session budget. A session with a running turn
  // or a live background task is never evicted, or its output would be lost.
  evictIdle(keep: number): Promise<string[]>;
  shutdown(): Promise<void>;
}

export class LocalClaudeHost implements ClaudeHost {
  private readonly sessions = new Map<string, ClaudeHostSession>();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly unsubscribes = new Map<string, () => void>();

  // `prepare` resolves everything a session needs (launch options, permission
  // pass-through) before the actor exists, so the actor's constructor stays synchronous
  // and nothing is patched in afterwards.
  constructor(
    private readonly prepare: (request: OpenSessionRequest) => Promise<SessionQueryFactory>,
    private readonly options: { now?: () => number } = {},
  ) {}

  async open(request: OpenSessionRequest): Promise<SessionStatus> {
    const existing = this.sessions.get(request.sessionId);
    if (existing) return existing.status();
    const session = new ClaudeHostSession(request.sessionId, await this.prepare(request), this.options);
    this.sessions.set(request.sessionId, session);
    this.unsubscribes.set(request.sessionId, session.subscribe((event) => {
      for (const listener of this.listeners) listener(event);
    }));
    // A query can end without anyone closing the session — the `claude` child is killed, the
    // CLI is replaced underneath it, the SDK transport fails. Retire the dead session once it
    // has finished settling its in-flight turns, so the next open builds a live one instead
    // of accepting sends nothing will ever run.
    void session.drained.then(() => this.forget(request.sessionId, session));
    return session.status();
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    // Close and drain BEFORE dropping the subscription. Ending the query makes the actor
    // settle its in-flight turns as interrupted, and that terminal event is the only one
    // a waiting caller will ever get — unsubscribing first would swallow it and leave the
    // turn hanging forever. Only then stop forwarding, so genuinely late output from a
    // closed session is still not republished.
    session.close();
    await session.drained;
    this.unsubscribes.get(sessionId)?.();
    this.unsubscribes.delete(sessionId);
  }

  async send(sessionId: string, uuid: string, text: string): Promise<boolean> {
    return this.require(sessionId).send(uuid, text);
  }

  async interrupt(sessionId: string): Promise<void> { await this.require(sessionId).interrupt(); }
  async status(sessionId: string): Promise<SessionStatus> { return this.require(sessionId).status(); }
  async setModel(sessionId: string, model?: string): Promise<void> { await this.require(sessionId).setModel(model); }
  async setEffort(sessionId: string, effort?: string): Promise<void> { await this.require(sessionId).setEffort(effort); }
  async models(sessionId: string): Promise<unknown[]> { return await this.require(sessionId).supportedModels(); }
  async stopTask(sessionId: string, taskId: string): Promise<void> { await this.require(sessionId).stopTask(taskId); }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // Least recently active first, so the sessions a worker is actually driving stay loaded
  // and the ones merely opened first do not outrank them.
  async evictIdle(keep: number): Promise<string[]> {
    const excess = this.sessions.size - keep;
    if (excess <= 0) return [];
    const evictable = [...this.sessions.entries()]
      .filter(([, session]) => session.isEvictable())
      .sort(([, left], [, right]) => left.activeAt - right.activeAt);
    const evicted: string[] = [];
    for (const [sessionId] of evictable.slice(0, excess)) {
      await this.close(sessionId);
      evicted.push(sessionId);
    }
    return evicted;
  }

  async quiesce(): Promise<QuiesceReport> {
    const sessions = [...this.sessions.values()].map((session) => session.status());
    // Turns are reported before tasks on purpose: a turn in flight is the stronger reason and
    // the one an operator can act on by waiting, while a background task may outlive any
    // particular turn.
    const working = sessions.find((session) => session.inFlightTurns.length > 0);
    if (working) return { empty: false, sessions, reason: "turn_in_flight" };
    // A turn Claude started for itself is work in exactly the sense this reading exists to
    // protect -- it writes files and runs commands -- and it is named separately because
    // "wait for it" is the same advice while "which turn?" has no answer.
    const unattributed = sessions.find((session) => session.unattributedTurn);
    if (unattributed) return { empty: false, sessions, reason: "unattributed_turn" };
    const busy = sessions.find((session) => session.backgroundTasks.length > 0);
    if (busy) return { empty: false, sessions, reason: "background_tasks" };
    return { empty: true, sessions };
  }

  async shutdown(): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) await this.close(sessionId);
  }

  // Drop a session that retired itself. An explicit close() has already removed it and owns
  // the unsubscribe, so this only fires for a query that ended on its own.
  private forget(sessionId: string, session: ClaudeHostSession): void {
    if (this.sessions.get(sessionId) !== session) return;
    this.sessions.delete(sessionId);
    this.unsubscribes.get(sessionId)?.();
    this.unsubscribes.delete(sessionId);
  }

  private require(sessionId: string): ClaudeHostSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new AppError("UNKNOWN_SESSION", `claude session is not loaded: ${sessionId}`);
    return session;
  }
}
