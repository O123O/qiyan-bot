import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { WorkerChatEvent } from "./worker-stream.ts";

export type WebEvent =
  | { type: "message"; id?: string; body: string; at: number; kind?: string; worker?: string; origin?: string }
  | { type: "sessions"; serverVersion: string; presence?: boolean; sessions: unknown[]; assistant: unknown; at: number };

export interface WorkerSubscriptionTarget {
  nickname: string;
  endpointId: string;
  threadId: string;
  mappingId: string;
  requestId: string;
}

export interface WorkerSubscription extends WorkerSubscriptionTarget {
  subscriptionId: string;
}

export interface WorkerSubscriptionResult extends WorkerSubscription {
  resumed: boolean;
  replayGap: boolean;
  latestSeq: number;
}

interface ReplayEntry {
  seq: number;
  // The first seq this entry stands for. Consecutive deltas of one message are coalesced into one
  // entry, so a long answer streaming does not push the rest of a turn out of the buffer.
  firstSeq: number;
  // For a coalesced delta: where in its text each seq's delta starts, so a replay can resume inside it.
  offsets?: number[];
  event: WorkerChatEvent;
  bytes: number;
}

// Status lines and task counts are state, not history: only the newest means anything. They are
// sent outside the numbered stream, never take replay slots, and are re-sent on (re)subscribe.
type WorkerStateEvent = Extract<WorkerChatEvent, { kind: "status-updated" | "tasks-updated" }>;
const isStateEvent = (event: WorkerChatEvent): event is WorkerStateEvent =>
  event.kind === "status-updated" || event.kind === "tasks-updated";

interface SubscriptionState {
  subscription: WorkerSubscription;
  socket?: WebSocket;
  replay: ReplayEntry[];
  replayBytes: number;
  latestSeq: number;
  droppedThroughSeq: number;
  expiry?: ReturnType<typeof setTimeout>;
}

const MAX_WORKER_SOCKET_BYTES = 1024 * 1024;
const MAX_REPLAY_EVENT_BYTES = 256 * 1024;
const DEFAULT_MAX_REPLAY_EVENTS = 500;
const DEFAULT_MAX_REPLAY_BYTES = 2 * 1024 * 1024;
const DEFAULT_DETACHED_TTL_MS = 30_000;
const workerKey = (endpointId: string, threadId: string): string => `${endpointId}\0${threadId}`;

export interface ConversationObserver {
  readonly watching: boolean;
  worker(endpoint: string, thread: string, event: WorkerChatEvent): void;
  discontinuity(endpoint: string): void;
  message(event: Extract<WebEvent, { type: "message" }>): void;
  blocked(endpoint: string, thread: string, turn?: string): void;
}

export class WebBus {
  observer: ConversationObserver | undefined;
  // A failed native client must never interrupt delivery to the browser or the bot.
  observe(deliver: (observer: ConversationObserver) => void): void {
    if (!this.observer) return;
    try { deliver(this.observer); } catch { /* isolate a failed secondary listener */ }
  }

  workerState(endpoint: string, thread: string) {
    const key = workerKey(endpoint, thread);
    return { status: this.workerStatus.get(key), tasks: this.workerTasks.get(key) };
  }

  private readonly sockets = new Set<WebSocket>();
  private readonly subscriptions = new Map<WebSocket, SubscriptionState>();
  private readonly subscriptionsById = new Map<string, SubscriptionState>();
  private readonly workerTasks = new Map<string, WorkerChatEvent>();
  private readonly workerStatus = new Map<string, Extract<WorkerChatEvent, { kind: "status-updated" }>>();
  private readonly subscriptionsByWorker = new Map<string, Set<SubscriptionState>>();
  private readonly removalListeners = new Set<(subscription: WorkerSubscription) => void>();
  private readonly maxReplayEvents: number;
  private readonly maxReplayBytes: number;
  private readonly detachedTtlMs: number;

  constructor(options: { maxReplayEvents?: number; maxReplayBytes?: number; detachedTtlMs?: number } = {}) {
    this.maxReplayEvents = options.maxReplayEvents ?? DEFAULT_MAX_REPLAY_EVENTS;
    this.maxReplayBytes = options.maxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES;
    this.detachedTtlMs = options.detachedTtlMs ?? DEFAULT_DETACHED_TTL_MS;
  }

  add(socket: WebSocket): void { this.sockets.add(socket); }

  remove(socket: WebSocket): void {
    this.detachSubscription(socket);
    this.sockets.delete(socket);
  }

  get size(): number { return this.sockets.size; }

  subscribe(
    socket: WebSocket,
    target: WorkerSubscriptionTarget,
    resume?: { subscriptionId: string; afterSeq: number },
  ): WorkerSubscriptionResult {
    if (!this.sockets.has(socket)) this.sockets.add(socket);
    this.deleteSocketSubscription(socket);
    const resumable = resume ? this.subscriptionsById.get(resume.subscriptionId) : undefined;
    if (resumable && resumable.socket === undefined && sameTarget(resumable.subscription, target)) {
      if (resumable.expiry) clearTimeout(resumable.expiry);
      delete resumable.expiry;
      resumable.subscription = { ...resumable.subscription, requestId: target.requestId };
      resumable.socket = socket;
      this.subscriptions.set(socket, resumable);
      const replayGap = this.replayGap(resumable, resume!.afterSeq);
      return { ...resumable.subscription, resumed: true, replayGap, latestSeq: resumable.latestSeq };
    }

    let subscriptionId = randomUUID();
    while (this.subscriptionsById.has(subscriptionId)) subscriptionId = randomUUID();
    const subscription: WorkerSubscription = { ...target, subscriptionId };
    const state: SubscriptionState = {
      subscription, replay: [], replayBytes: 0, latestSeq: 0, droppedThroughSeq: 0,
    };
    this.subscriptions.set(socket, state);
    this.subscriptionsById.set(subscriptionId, state);
    const key = workerKey(target.endpointId, target.threadId);
    const subscriptions = this.subscriptionsByWorker.get(key) ?? new Set<SubscriptionState>();
    subscriptions.add(state);
    this.subscriptionsByWorker.set(key, subscriptions);
    state.socket = socket;
    return { ...subscription, resumed: false, replayGap: false, latestSeq: state.latestSeq };
  }

  // After the caller's `worker/subscribed` reply, never before it: the panel drops anything for a
  // subscription id it has not been told. The buffered events past `afterSeq` (none for a new
  // subscription), then the worker's current status line and task counts.
  replay(subscriptionId: string, afterSeq: number): void {
    const state = this.subscriptionsById.get(subscriptionId);
    if (!state?.socket) return;
    if (!this.replayGap(state, afterSeq)) {
      for (const entry of state.replay) {
        if (entry.seq <= afterSeq) continue;
        if (entry.firstSeq > afterSeq || entry.event.kind !== "agent-message-delta") { this.sendWorkerEntry(state, entry); continue; }
        // The panel has this coalesced delta's start: send it the rest.
        const from = entry.offsets?.[afterSeq + 1 - entry.firstSeq] ?? entry.event.delta.length;
        this.sendWorkerEntry(state, { ...entry, firstSeq: afterSeq + 1, event: { ...entry.event, delta: entry.event.delta.slice(from) } });
      }
    }
    const key = workerKey(state.subscription.endpointId, state.subscription.threadId);
    const tasks = this.workerTasks.get(key);
    if (tasks?.kind === "tasks-updated") this.sendWorkerState(state, tasks);
    const status = this.workerStatus.get(key);
    if (status) this.sendWorkerState(state, status);
  }

  // The last seq this subscription has been sent, or undefined for none. A history read stamps its
  // page with this, taken as the read starts: a live event numbered after it is newer than the page.
  latestSeq(subscriptionId: string): number | undefined {
    return this.subscriptionsById.get(subscriptionId)?.latestSeq;
  }

  unsubscribe(socket: WebSocket): void { this.deleteSocketSubscription(socket); }

  subscription(subscriptionId: string, nickname?: string): WorkerSubscription | undefined {
    const value = this.subscriptionsById.get(subscriptionId)?.subscription;
    return value && (nickname === undefined || value.nickname === nickname) ? value : undefined;
  }

  isSubscriptionCurrent(expected: WorkerSubscription): boolean {
    const current = this.subscriptionsById.get(expected.subscriptionId)?.subscription;
    return current?.endpointId === expected.endpointId && current.threadId === expected.threadId
      && current.mappingId === expected.mappingId && current.nickname === expected.nickname;
  }

  hasWorkerSubscriber(endpointId: string, threadId: string): boolean {
    return (this.subscriptionsByWorker.get(workerKey(endpointId, threadId))?.size ?? 0) > 0;
  }

  pruneWorkerSubscriptions(
    endpointId: string,
    threadId: string,
    keep: (subscription: WorkerSubscription) => boolean,
  ): void {
    for (const state of [...(this.subscriptionsByWorker.get(workerKey(endpointId, threadId)) ?? [])]) {
      if (keep(state.subscription)) continue;
      if (state.socket) this.send(state.socket, {
        type: "worker/subscription-error", requestId: state.subscription.requestId,
        subscriptionId: state.subscription.subscriptionId, code: "stale-worker",
      });
      this.deleteState(state);
    }
  }

  onSubscriptionRemoved(listener: (subscription: WorkerSubscription) => void): () => void {
    this.removalListeners.add(listener);
    return () => this.removalListeners.delete(listener);
  }

  send(socket: WebSocket, event: unknown): void {
    if (socket.readyState !== 1) return;
    try { socket.send(JSON.stringify(event)); } catch { /* drop on a broken socket */ }
  }

  broadcast(event: WebEvent): void {
    if (event.type === "message") this.observe(observer => observer.message(event));
    const payload = JSON.stringify(event);
    for (const socket of this.sockets) {
      if (socket.readyState === 1) { try { socket.send(payload); } catch { /* drop on a broken socket */ } }
    }
  }

  // Task activity is STATE, not an occurrence: "2 background tasks, 1 subagent" stays true until
  // it changes. It was only ever sent as a change event, so a panel opened after the work started
  // showed nothing until the next change -- which is why the indicator appeared to populate only
  // when a new question was asked, that being the next thing to change it.
  //
  // Recorded even with no subscribers, deliberately: the stream drops notifications when nobody is
  // watching, so a cache filled only while watched would go stale across exactly the interval it
  // exists to cover.
  recordWorkerTasks(endpointId: string, threadId: string, event: WorkerChatEvent): void {
    this.workerTasks.set(workerKey(endpointId, threadId), event);
  }

  // The status line is state for as long as its turn runs, for the same reason task counts are:
  // it was only ever sent as it changed, so a panel switched away and back showed no status
  // line until the worker's next update -- for a Cursor turn spent in one long tool call, none
  // at all. Recorded unwatched for the same reason too, and forgotten when the turn it belongs
  // to ends, so a reopened panel is never told a finished turn is still thinking.
  recordWorkerStatus(endpointId: string, threadId: string, event: Extract<WorkerChatEvent, { kind: "status-updated" }>): void {
    this.workerStatus.set(workerKey(endpointId, threadId), event);
  }

  // Only the status of THAT turn: a terminal for some other turn says nothing about this one.
  clearWorkerStatus(endpointId: string, threadId: string, turnId: string): void {
    const key = workerKey(endpointId, threadId);
    if (this.workerStatus.get(key)?.turnId === turnId) this.workerStatus.delete(key);
  }

  // Pending input is a snapshot on subscribe plus individual changes. It is never replayed
  // as history, and a worker sharing the same endpoint/thread under another mapping gets none.
  publishPending(
    target: Omit<WorkerSubscriptionTarget, "requestId">,
    clientId: string,
    message?: { body: string; at: number },
    only?: string,
  ): void {
    const states = this.subscriptionsByWorker.get(workerKey(target.endpointId, target.threadId));
    if (!states) return;
    for (const { socket, subscription } of states) {
      const { nickname, requestId, subscriptionId, mappingId } = subscription;
      if (!socket || nickname !== target.nickname || mappingId !== target.mappingId || (only && subscriptionId !== only)) continue;
      this.sendWorkerPayload(socket, JSON.stringify({
        type: "worker/pending", nickname, requestId, subscriptionId, clientId, message,
      }));
    }
  }

  publishWorker(endpointId: string, threadId: string, event: WorkerChatEvent): void {
    for (const state of [...(this.subscriptionsByWorker.get(workerKey(endpointId, threadId)) ?? [])]) {
      this.publishSubscription(state, event);
    }
  }

  publishWorkerDiscontinuity(endpointId: string): void {
    // The old stream can no longer retire its running tasks. Keep other
    // endpoints intact, as well as schedule-only snapshots.
    const prefix = workerKey(endpointId, "");
    for (const [key, event] of this.workerTasks) {
      if (key.startsWith(prefix) && event.kind === "tasks-updated" && (event.background || event.subagents))
        this.workerTasks.delete(key);
    }
    for (const state of [...this.subscriptionsById.values()]) {
      if (state.subscription.endpointId === endpointId) this.publishSubscription(state, { kind: "stream-discontinuity" });
    }
  }

  private publishSubscription(state: SubscriptionState, event: WorkerChatEvent): void {
    if (isStateEvent(event)) { this.sendWorkerState(state, event); return; }
    const seq = ++state.latestSeq;
    const last = state.replay.at(-1);
    if (event.kind === "agent-message-delta" && last?.event.kind === "agent-message-delta" && last.seq === seq - 1
      && last.event.turnId === event.turnId && last.event.itemId === event.itemId) {
      // Coalesced in the buffer, sent as itself: the live socket gets each delta, a replay gets one.
      const merged: WorkerChatEvent = { ...last.event, delta: last.event.delta + event.delta };
      const offsets = [...(last.offsets ?? [0]), last.event.delta.length];
      const bytes = Buffer.byteLength(JSON.stringify(merged), "utf8") + 256 + offsets.length * 8;
      if (bytes <= MAX_REPLAY_EVENT_BYTES) {
        state.replayBytes += bytes - last.bytes;
        state.replay[state.replay.length - 1] = { seq, firstSeq: last.firstSeq, offsets, event: merged, bytes };
        this.trimReplay(state);
        if (state.socket) this.sendWorkerEntry(state, { seq, firstSeq: seq, event, bytes });
        return;
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 256;
    const entry: ReplayEntry = { seq, firstSeq: seq, event, bytes };
    if (bytes <= MAX_REPLAY_EVENT_BYTES) {
      state.replay.push(entry);
      state.replayBytes += bytes;
      this.trimReplay(state);
    } else {
      state.droppedThroughSeq = seq;
    }
    if (state.socket) this.sendWorkerEntry(state, entry);
  }

  private trimReplay(state: SubscriptionState): void {
    while (state.replay.length > this.maxReplayEvents || state.replayBytes > this.maxReplayBytes) {
      const removed = state.replay.shift();
      if (!removed) break;
      state.replayBytes -= removed.bytes;
      state.droppedThroughSeq = Math.max(state.droppedThroughSeq, removed.seq);
    }
  }

  private sendWorkerState(state: SubscriptionState, event: WorkerStateEvent): void {
    const socket = state.socket;
    if (!socket) return;
    const subscription = state.subscription;
    this.send(socket, {
      type: "worker/state", nickname: subscription.nickname, requestId: subscription.requestId,
      subscriptionId: subscription.subscriptionId, event,
    });
  }

  private sendWorkerEntry(state: SubscriptionState, entry: ReplayEntry): void {
    const socket = state.socket;
    if (!socket) return;
    const subscription = state.subscription;
    const payload = JSON.stringify({
      type: "worker/event", nickname: subscription.nickname, requestId: subscription.requestId,
      subscriptionId: subscription.subscriptionId, streamId: subscription.subscriptionId,
      // A coalesced entry stands for every seq from firstSeq: the panel checks continuity from there.
      seq: entry.seq, ...(entry.firstSeq === entry.seq ? {} : { firstSeq: entry.firstSeq }), event: entry.event,
    });
    this.sendWorkerPayload(socket, payload);
  }

  private sendWorkerPayload(socket: WebSocket, payload: string): void {
    const bytes = Buffer.byteLength(payload);
    if (socket.readyState !== 1 || bytes > MAX_WORKER_SOCKET_BYTES || socket.bufferedAmount + bytes > MAX_WORKER_SOCKET_BYTES) {
      this.detachSubscription(socket);
      try { socket.close(1013, "worker stream backpressure"); } catch { /* already broken */ }
      return;
    }
    try { socket.send(payload); }
    catch { this.detachSubscription(socket); }
  }

  private replayGap(state: SubscriptionState, afterSeq: number): boolean {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > state.latestSeq) return true;
    if (afterSeq < state.droppedThroughSeq) return true;
    const first = state.replay[0]?.firstSeq;
    return first !== undefined && first > afterSeq + 1;
  }

  private detachSubscription(socket: WebSocket): void {
    const state = this.subscriptions.get(socket);
    if (!state) return;
    this.subscriptions.delete(socket);
    delete state.socket;
    if (state.expiry) clearTimeout(state.expiry);
    state.expiry = setTimeout(() => this.deleteState(state), this.detachedTtlMs);
    state.expiry.unref?.();
  }

  private deleteSocketSubscription(socket: WebSocket): void {
    const state = this.subscriptions.get(socket);
    if (state) this.deleteState(state);
  }

  private deleteState(state: SubscriptionState): void {
    if (state.expiry) clearTimeout(state.expiry);
    if (state.socket) this.subscriptions.delete(state.socket);
    this.subscriptionsById.delete(state.subscription.subscriptionId);
    const key = workerKey(state.subscription.endpointId, state.subscription.threadId);
    const subscriptions = this.subscriptionsByWorker.get(key);
    subscriptions?.delete(state);
    if (subscriptions?.size === 0) this.subscriptionsByWorker.delete(key);
    for (const listener of this.removalListeners) {
      try { listener(state.subscription); } catch { /* observers cannot break cleanup */ }
    }
  }
}

function sameTarget(subscription: WorkerSubscription, target: WorkerSubscriptionTarget): boolean {
  return subscription.nickname === target.nickname && subscription.endpointId === target.endpointId
    && subscription.threadId === target.threadId && subscription.mappingId === target.mappingId;
}
