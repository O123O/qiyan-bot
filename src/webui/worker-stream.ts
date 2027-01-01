import { failureItemId } from "../endpoints/turn-terminal.ts";
import type { WebBus } from "./web-bus.ts";

export type WorkerChatItem =
  // selfStarted: a prompt neither you nor the worker wrote (mypi's own message); shown as a notice.
  | { type: "user-message"; id: string; clientId?: string; selfStarted?: true; text: string }
  | { type: "agent-message"; id: string; text: string; phase?: string; unsettledClientId?: string };

export type WorkerChatEvent =
  | { kind: "stream-discontinuity" }
  | { kind: "turn-started"; turnId: string; status?: string }
  | { kind: "turn-completed"; turnId: string; status?: string; final?: string; folded?: boolean }
  | { kind: "item-started" | "item-completed"; turnId: string; item: WorkerChatItem; atMs?: number }
  | { kind: "agent-message-delta"; turnId: string; itemId: string; delta: string }
  // Claude's own background work, shown as a live indicator beside the composer rather
  // than as conversation. Absent for providers that report no such work.
  // `schedules`/`nextScheduledAt`: prompts the worker scheduled for itself (mypi's), and when the
  // next is due. Absent for providers that have none.
  | { kind: "tasks-updated"; background: number; subagents: number; descriptions: string[]; agents?: { description?: string; model?: string }[]; schedules?: number; nextScheduledAt?: number }
  // What the worker says it is doing, right now. Replaces whatever stood there before: this is
  // a status, not a message, and only the newest one means anything. It is never stored and
  // never delivered to chat -- it exists so a turn spent in tool calls does not read as dead.
  //
  // It does travel the sequenced stream, so it takes a slot in the bus's replay buffer like any
  // other event -- a long Cursor turn publishes dozens. A subscription that reconnects after
  // one may therefore find its buffer evicted and reload history instead of replaying, which is
  // the correct fallback rather than a loss. Keeping it sequenced is deliberate: an unsequenced
  // side channel would need its own subscription and staleness checks, which is more to get
  // wrong than a reload costs.
  | { kind: "status-updated"; turnId: string; text: string; atMs?: number };

const METHODS = new Set(["turn/started", "turn/completed", "item/started", "item/completed", "item/agentMessage/delta", "thread/tasks/updated", "thread/status/updated"]);

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
const string = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function inputText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.flatMap((entry) => {
    const value = record(entry);
    return value?.type === "text" && typeof value.text === "string" ? [value.text] : [];
  }).join("").replace(/^\s*<environment_context>[\s\S]*?<\/environment_context>\s*/iu, "").trim();
}

function mapItem(value: unknown): WorkerChatItem | undefined {
  const item = record(value);
  const id = string(item?.id);
  if (!item || !id) return undefined;
  if (item.type === "userMessage") {
    const text = inputText(item.content);
    if (!text) return undefined;
    if (item.selfStarted === true) return { type: "user-message", id, selfStarted: true, text };
    const clientId = string(item.clientId);
    return { type: "user-message", id, ...(clientId ? { clientId } : {}), text };
  }
  if (item.type === "agentMessage" && typeof item.text === "string") {
    const phase = string(item.phase);
    const unsettledClientId = string(item.unsettledClientId);
    return { type: "agent-message", id, text: item.text, ...(phase ? { phase } : {}),
      ...(unsettledClientId ? { unsettledClientId } : {}) };
  }
  return undefined;
}

export function normalize(method: string, params: Record<string, unknown>): WorkerChatEvent | undefined {
  // Task activity is session-scoped, not turn-scoped: it outlives the turn that began it,
  // so it carries no turnId and must be normalized before the turnId guard below.
  if (method === "thread/tasks/updated") {
    const background = number(params.background) ?? 0;
    const subagents = number(params.subagents) ?? 0;
    const descriptions = Array.isArray(params.descriptions)
      ? params.descriptions.filter((entry): entry is string => typeof entry === "string")
      : [];
    // Keep labels and models together even if one is absent. Never forward
    // provider task objects (they can include prompts and workspace paths).
    const agents = Array.isArray(params.agents) ? params.agents.slice(0, Math.min(32, subagents)).map(value => {
      const agent = record(value);
      const description = string(agent?.description)?.trim().slice(0, 256);
      const model = string(agent?.model)?.trim().slice(0, 128);
      return { ...(description ? { description } : {}), ...(model ? { model } : {}) };
    }) : [];
    const schedules = number(params.schedules) ?? 0;
    const nextScheduledAt = number(params.nextScheduledAt);
    return {
      kind: "tasks-updated", background, subagents, descriptions,
      ...(agents.length ? { agents } : {}),
      ...(schedules > 0 ? { schedules, ...(nextScheduledAt === undefined ? {} : { nextScheduledAt }) } : {}),
    };
  }
  const turn = record(params.turn);
  const turnId = method.startsWith("turn/") ? string(turn?.id) : string(params.turnId);
  if (!turnId) return undefined;
  if (method === "thread/status/updated") {
    const text = string(params.text)?.trim();
    // An empty status would blank the line, which reads as the worker stopping.
    if (!text) return undefined;
    return { kind: "status-updated", turnId, text, ...(number(params.atMs) === undefined ? {} : { atMs: number(params.atMs)! }) };
  }
  if (method === "turn/started" || method === "turn/completed") {
    const status = string(turn?.status);
    return { kind: method === "turn/started" ? "turn-started" : "turn-completed", turnId, ...(status ? { status } : {}) };
  }
  if (method === "item/agentMessage/delta") {
    const itemId = string(params.itemId), delta = string(params.delta);
    return itemId && delta !== undefined ? { kind: "agent-message-delta", turnId, itemId, delta } : undefined;
  }
  const item = mapItem(params.item);
  if (!item) return undefined;
  const atMs = number(method === "item/started" ? params.startedAtMs : params.completedAtMs);
  return { kind: method === "item/started" ? "item-started" : "item-completed", turnId, item, ...(atMs === undefined ? {} : { atMs }) };
}

export interface WorkerStream {
  handleNotification(endpointId: string, method: string, params: unknown): void;
  handleDiscontinuity(endpointId: string): void;
}

// The Web UI is a non-owning observer. Its failure must never consume or block the core notification
// path (session observation, final relay, and every chat adapter continue independently).
export function offerWorkerNotification(stream: WorkerStream, endpointId: string, method: string, params: unknown): void {
  try { stream.handleNotification(endpointId, method, params); }
  catch { /* detailed Web UI flow is best-effort and never owns routing */ }
}

export function offerWorkerDiscontinuity(stream: WorkerStream, endpointId: string): void {
  try { stream.handleDiscontinuity(endpointId); }
  catch { /* detailed Web UI flow is best-effort and never owns routing */ }
}

export interface StreamSessionIdentity {
  endpointId: string;
  threadId: string;
  mappingId: string;
}

export function createWorkerStream(deps: { bus: WebBus; resolveSession(nickname: string): StreamSessionIdentity | undefined }): WorkerStream {
  return {
    handleDiscontinuity(endpointId) {
      deps.bus.publishWorkerDiscontinuity(endpointId);
      if (deps.bus.observer) deps.bus.observe(observer => observer.discontinuity(endpointId));
    },
    handleNotification(endpointId, method, rawParams) {
      if (!METHODS.has(method)) return;
      const params = record(rawParams);
      const threadId = string(params?.threadId);
      if (!params || !threadId) return;
      // Before the subscriber gate on purpose. Task counts are the session's current state, and
      // the gate below drops everything when no panel is open -- so recording only past it would
      // leave the snapshot stale over exactly the interval a later subscriber needs it for.
      if (method === "thread/tasks/updated") {
        const tasks = normalize(method, params);
        if (tasks) deps.bus.recordWorkerTasks(endpointId, threadId, tasks);
      }
      // The status line, likewise: kept while its turn runs, dropped when that turn ends.
      if (method === "thread/status/updated" || method === "turn/completed") {
        const event = normalize(method, params);
        if (event?.kind === "status-updated") deps.bus.recordWorkerStatus(endpointId, threadId, event);
        if (event?.kind === "turn-completed") deps.bus.clearWorkerStatus(endpointId, threadId, event.turnId);
      }
      if (deps.bus.observer) deps.bus.observe(observer => {
        if (!observer.watching) return;
        const live = normalize(method, params);
        // Only the notification observer needs the terminal snapshot. Leave the
        // browser stream unchanged, including the timing of commentary and deltas.
        if (live?.kind === "turn-completed") {
          const turn = record(params.turn);
          if (params.providerFailed === true) live.status = "failed";
          if (turn?.folded === true) live.folded = true;
          if (turn?.itemsView === "full" && Array.isArray(turn.items)) {
            const last = turn.items.findLast(item => record(item)?.type === "agentMessage");
            live.final = last?.phase === "final_answer" && typeof last.text === "string" ? last.text : "";
            if (live.status === "interrupted" && last?.id === failureItemId(live.turnId)) live.status = "failed";
          }
        }
        if (live) observer.worker(endpointId, threadId, live);
      });
      if (!deps.bus.hasWorkerSubscriber(endpointId, threadId)) return;

      deps.bus.pruneWorkerSubscriptions(endpointId, threadId, (subscription) => {
        const current = deps.resolveSession(subscription.nickname);
        return current?.endpointId === endpointId && current.threadId === threadId && current.mappingId === subscription.mappingId;
      });
      if (!deps.bus.hasWorkerSubscriber(endpointId, threadId)) return;
      const event = normalize(method, params);
      if (event) deps.bus.publishWorker(endpointId, threadId, event);
    },
  };
}
