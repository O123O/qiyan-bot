import type { DeviceAuth } from "./devices.ts";
import type { WebSocket } from "ws";
import { APP_VERSION } from "../version.ts";
import type { WebServerOptions } from "../webui/web-server.ts";
import { listSessions, type WebSessionSummary } from "../webui/web-reads.ts";
import type { ConversationObserver, WebEvent } from "../webui/web-bus.ts";
import type { WorkerChatEvent } from "../webui/worker-stream.ts";
import {
  command,
  goalBody,
  sendBody,
  type ApiError,
  type Conversation,
  type Event,
  type Summary,
  type Row,
} from "./protocol.ts";
import { Timeline, keyOf, ownerOrder, transmit, type Target, type Pending } from "./timeline.ts";
import { workerStatus } from "./worker-status.ts";

type Alert = Extract<Event, { type: "attention" }>;
function excerpt(text: string) {
  // Avoid copying a long reply or retaining a slice of its backing string.
  const points = Array.from(
    text
      .slice(0, 4096)
      .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
      .trim(),
  );
  return points.length > 160 ? points.slice(0, 159).join("") + "…" : points.join("");
}
const retention = 30 * 60 * 1000;
const qiyan: Conversation = { kind: "qiyan" };
const worker = (nickname: string): Conversation => ({ kind: "worker", nickname });
const key = (target: Target) => [keyOf(target.conversation), target.endpoint, target.thread, target.mapping].join("\0");
function fail(status: number, code: ApiError["code"], message: string) {
  return { status, body: { error: { code, message } } };
}
function ok(body: unknown) {
  return { status: 200, body };
}
const stale = () => fail(409, "stale", "Open this conversation again.");
const invalid = () => fail(400, "invalid", "Invalid request.");
const unknown = () => fail(404, "unknown-conversation", "Conversation not found.");

export class ClientApi implements ConversationObserver {
  private sockets = new Set<WebSocket>();
  private timelines = new Map<string, Timeline>();
  private pending = new Map<string, Pending>();
  private targets = new Map<string, Target>();
  private activity = new Map<string, number>();
  private alertClients = new Set<WebSocket>();
  private previewClients = new Set<WebSocket>();
  private previews = new Map<string, { turn: string; text: string }>();
  private retainUntil = 0;
  private cursor: string = crypto.randomUUID();
  private alerts: { before: string; target: string; event: Alert }[] = [];
  private lastList = "";
  constructor(
    private deps: WebServerOptions,
    private devices?: DeviceAuth,
  ) {}
  dispose() {
    for (const timeline of this.timelines.values()) timeline.close();
    this.timelines.clear();
    this.sockets.clear();
    this.pending.clear();
    this.targets.clear();
    this.activity.clear();
    this.alertClients.clear();
    this.previewClients.clear();
    this.previews.clear();
    this.alerts = [];
    this.retainUntil = 0;
    this.cursor = crypto.randomUUID();
  }
  private resolve(conversation: Conversation): Target | undefined {
    const reads = this.deps.reads;
    const registry = reads.registrySnapshot();
    const session = conversation.kind === "qiyan" ? registry.assistant : registry.sessions[conversation.nickname];
    if (!session?.thread_id) return;
    return {
      conversation,
      endpoint: session.endpoint,
      thread: session.thread_id,
      mapping:
        conversation.kind === "qiyan"
          ? reads.assistantSession().mappingId
          : registry.sessions[conversation.nickname]!.mapping_id,
    };
  }
  private list() {
    const reads = this.deps.reads;
    const { assistant, sessions, registry } = reads.readBatch(() => ({
      assistant: reads.assistantSession(),
      sessions: listSessions(reads),
      registry: reads.registrySnapshot(),
    }));
    const targets = new Map<string, Target>();
    const make = (s: WebSessionSummary, conversation: Conversation): Summary => {
      const record = conversation.kind === "qiyan" ? registry.assistant : registry.sessions[conversation.nickname];
      const target = { conversation, thread: record?.thread_id ?? "", endpoint: s.endpoint, mapping: s.mappingId };
      targets.set(keyOf(conversation), target);
      return {
        conversation,
        title: conversation.kind === "qiyan" ? "QiYan" : s.nickname,
        provider: s.provider,
        host: s.host,
        projectDir: s.projectDir,
        status: workerStatus(s).label,
        mappingId: s.mappingId,
        activeTurnId: s.activeTurnId ?? undefined,
        model: s.model ?? undefined,
        effort: s.effort ?? undefined,
        goal: s.goal ?? undefined,
        options: s.options,
        lastActivityAt: this.activity.get(key(target)),
      };
    };
    const conversations = [make(assistant, qiyan), ...sessions.map((s) => make(s, worker(s.nickname)))];
    this.targets = targets;
    return conversations;
  }
  changed() {
    if (!this.watching) return;
    const conversations = this.list();
    const keys = new Set([...this.targets.values()].map(key));
    for (const t of this.timelines.values())
      if (!keys.has(key(t.target))) {
        transmit(t.socket, {
          type: "ended",
          subscriptionId: t.subscriptionId,
          reason: this.targets.has(keyOf(t.target.conversation)) ? "remapped" : "unknown-conversation",
        });
        this.drop(t);
      }
    for (const k of this.pending.keys()) if (!keys.has(k)) this.pending.delete(k);
    for (const k of this.previews.keys()) if (!keys.has(k)) this.previews.delete(k);
    for (const k of this.activity.keys()) if (!keys.has(k)) this.activity.delete(k);
    const data = JSON.stringify(conversations.map(({ lastActivityAt: _, ...rest }) => rest));
    if (data !== this.lastList) this.publish({ type: "conversations", conversations });
    this.lastList = data;
  }
  private publish(e: Event) {
    for (const s of this.sockets) transmit(s, e);
  }
  private drop(t: Timeline) {
    this.timelines.delete(t.subscriptionId);
    t.close();
    this.releaseQueue(t.target);
  }
  private releaseQueue(target: Target) {
    const id = key(target);
    if (!this.pending.get(id)?.size && ![...this.timelines.values()].some((t) => key(t.target) === id))
      this.pending.delete(id);
  }
  get watching() {
    return (
      this.devices?.watching === true ||
      Date.now() < this.retainUntil ||
      this.sockets.size > 0 ||
      this.timelines.size > 0 ||
      this.pending.size > 0
    );
  }
  private current(s: WebSocket) {
    return [...this.timelines.values()].find((t) => t.socket === s);
  }
  attach(socket: WebSocket) {
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.previewClients.delete(socket);
      if (this.alertClients.delete(socket)) this.retainUntil = Date.now() + retention;
      const t = this.current(socket);
      if (t) {
        t.socket = undefined;
        t.expiry = setTimeout(() => this.drop(t), 30000);
        t.expiry.unref();
      }
    });
    socket.on("message", (raw) => {
      try {
        const result = command.safeParse(JSON.parse(String(raw)));
        if (!result.success) throw new Error();
        const cmd = result.data;
        if (!this.sockets.has(socket)) {
          if (cmd.type !== "hello") throw new Error();
          const conversations = this.list();
          const replay = cmd.alertsAfter !== undefined;
          if (replay) this.alertClients.add(socket);
          if (cmd.previews) this.previewClients.add(socket);
          const start = replay ? this.alerts.findIndex((a) => a.before === cmd.alertsAfter) : -1;
          const missed =
            start < 0
              ? []
              : this.alerts.slice(start).filter((a) => {
                  const target = this.targets.get(keyOf(a.event.conversation));
                  return a.event.at > Date.now() - retention && target && key(target) === a.target;
                });
          transmit(socket, {
            type: "welcome",
            protocol: 1,
            serverVersion: APP_VERSION,
            ...(replay ? { alertCursor: missed[0]?.before ?? this.cursor } : {}),
          });
          this.sockets.add(socket);
          transmit(socket, { type: "conversations", conversations });
          for (const alert of missed) transmit(socket, alert.event);
          return;
        }
        if (cmd.type === "hello") throw new Error();
        const old = this.current(socket);
        if (cmd.type === "refresh") {
          old?.refresh("full");
          return;
        }
        if (old) this.drop(old);
        if (cmd.type === "unsubscribe") return;
        const target = this.resolve(cmd.conversation);
        if (!target) {
          transmit(socket, { type: "error", code: "unknown-conversation", message: "Conversation not found." });
          return;
        }
        const id = key(target);
        const resumed = cmd.resume && this.timelines.get(cmd.resume.subscriptionId);
        if (resumed && !resumed.socket && key(resumed.target) === id) {
          resumed.attach(socket, cmd.resume!.afterSeq);
          return;
        }
        const pending = this.pendingFor(target);
        const timeline: Timeline = new Timeline(
          target,
          this.deps,
          pending,
          () => {
            const current = this.resolve(target.conversation);
            return !timeline.abort.signal.aborted && !!current && key(current) === id;
          },
          (clientId) => this.ack(target, clientId),
        );
        this.timelines.set(timeline.subscriptionId, timeline);
        timeline.attach(socket);
      } catch {
        transmit(socket, { type: "error", code: "protocol", message: "Expected a v1 command." });
      }
    });
  }
  private pendingFor(target: Target) {
    const id = key(target);
    let queue = this.pending.get(id);
    if (!queue) {
      queue = new Map();
      this.pending.set(id, queue);
    }
    return queue;
  }
  private ack(target: Target, clientId: string) {
    if (!this.pending.get(key(target))?.delete(clientId)) return;
    for (const t of this.timelines.values()) if (key(t.target) === key(target)) t.remove("pending:" + clientId);
    this.releaseQueue(target);
  }
  private match(endpoint: string, thread: string) {
    return [...this.targets.values()].filter((t) => t.thread === thread && t.endpoint === endpoint);
  }
  // A separate cursor covers every conversation, including those with no open panel.
  // Keep only event metadata. Old clients still receive their original unsequenced events.
  private attention(target: Target, event: Alert, preview?: string) {
    if (
      !this.devices?.watching &&
      !this.previewClients.size &&
      !this.alertClients.size &&
      Date.now() >= this.retainUntil
    ) {
      this.publish(event);
      return;
    }
    const before = this.cursor;
    this.cursor = crypto.randomUUID();
    const tagged = { ...event, alertCursor: this.cursor };
    this.devices?.notify(keyOf(event.conversation), this.cursor, event.kind, preview);
    this.alerts.push({ before, target: key(target), event: tagged });
    if (this.alerts.length > 128) this.alerts.shift();
    for (const socket of this.sockets) {
      const frame = this.alertClients.has(socket) ? tagged : event;
      transmit(socket, preview && this.previewClients.has(socket) ? { ...frame, preview } : frame);
    }
  }
  blocked(endpoint: string, thread: string, turnId?: string) {
    for (const target of this.match(endpoint, thread))
      this.attention(target, {
        type: "attention",
        conversation: target.conversation,
        kind: "blocked",
        at: Date.now(),
        turnId,
      });
  }
  worker(endpoint: string, thread: string, event: WorkerChatEvent) {
    for (const target of this.match(endpoint, thread)) {
      const { conversation } = target;
      if ("item" in event && event.item.type === "user-message" && event.item.clientId)
        this.ack(target, event.item.clientId);
      if (event.kind === "status-updated" || event.kind === "item-completed") {
        const at = Math.floor(Date.now() / 10000) * 10000;
        if (at !== this.activity.get(key(target))) {
          this.activity.set(key(target), at);
          this.publish({ type: "activity", conversation, at });
        }
      }
      const id = key(target);
      if (event.kind === "turn-started" || event.kind === "stream-discontinuity") this.previews.delete(id);
      if (
        event.kind === "item-completed" &&
        event.item.type === "agent-message" &&
        (!event.item.phase || event.item.phase === "final_answer") &&
        (this.previewClients.size || this.devices?.wantsPreviews)
      ) {
        this.previews.set(id, { turn: event.turnId, text: excerpt(event.item.text) });
      }
      if (event.kind === "turn-completed") {
        const pending = this.previews.get(id);
        const preview = pending?.turn === event.turnId ? pending.text : undefined;
        if (preview !== undefined) this.previews.delete(id);
        this.attention(
          target,
          {
            type: "attention",
            conversation,
            kind: event.status === "failed" ? "turn-failed" : "turn-finished",
            turnId: event.turnId,
            at: Date.now(),
          },
          preview,
        );
      }
    }
    for (const t of this.timelines.values())
      if (t.target.endpoint === endpoint && t.target.thread === thread) {
        if (event.kind !== "agent-message-delta" && !t.valid()) {
          this.changed();
          return;
        }
        t.worker(event);
      }
  }
  discontinuity(endpoint: string) {
    for (const target of this.targets.values()) if (target.endpoint === endpoint) this.previews.delete(key(target));
    for (const t of this.timelines.values())
      if (t.target.endpoint === endpoint) t.worker({ kind: "stream-discontinuity" });
  }
  message(event: Extract<WebEvent, { type: "message" }>) {
    if (!this.timelines.size) return;
    const id = event.id ?? "delivery:" + crypto.randomUUID();
    this.owner({
      id,
      at: event.at,
      order: ownerOrder(event.at, id),
      body: event.body,
      author: event.worker,
      role: "agent",
      state: "complete",
    });
  }
  private owner(row: Row) {
    for (const t of this.timelines.values()) if (t.target.conversation.kind === "qiyan") t.message(row);
  }
  private async send(conversation: Conversation, body: unknown) {
    const parsed = sendBody.safeParse(body);
    if (!parsed.success) return invalid();
    const { clientId, text } = parsed.data;
    const mention = conversation.kind === "qiyan" && /^@([a-z0-9][a-z0-9_-]{0,63})\s+([\s\S]+)$/.exec(text.trim());
    const redirect = mention && this.resolve(worker(mention[1]!));
    const target = conversation.kind === "worker" ? this.resolve(conversation) : redirect || undefined;
    const nickname = target?.conversation.kind === "worker" ? target.conversation.nickname : undefined;
    const content = redirect && mention ? mention[2]! : text.trim();
    const at = Date.now();
    const stamp = "to:web:" + clientId;
    if (target) {
      this.targets.set(keyOf(target.conversation), target);
      const queue = this.pendingFor(target);
      if (queue.has(stamp)) return ok({ ok: true });
      if (queue.size >= 20) this.ack(target, queue.keys().next().value!);
      const row: Row = {
        id: "pending:" + stamp,
        order: "zz" + ownerOrder(at, clientId),
        at,
        body: content,
        role: "you",
        state: "pending",
        clientId: stamp,
      };
      queue.set(stamp, row);
      for (const t of this.timelines.values()) if (key(t.target) === key(target)) t.put(row);
    }
    let accepted = false;
    try {
      accepted = (await this.deps.submitInput(content, nickname, clientId, !!redirect)).ok;
    } finally {
      if (!accepted && target) {
        this.ack(target, stamp);
        for (const t of this.timelines.values())
          if (key(t.target) === key(target)) {
            t.put({
              id: "failure:" + stamp,
              role: "notice",
              body: "Message was not delivered.",
              state: "complete",
              at,
              order: "zz" + ownerOrder(at, clientId),
            });
          }
      }
    }
    if (!accepted) return fail(400, "invalid", "Message rejected.");
    if (conversation.kind === "qiyan") {
      const id = "web:" + clientId;
      this.owner({
        id,
        clientId,
        body: redirect ? "→ @" + nickname + "  " + content : content,
        at,
        order: ownerOrder(at, id),
        role: "you",
        state: "complete",
      });
    }
    return ok({ ok: true });
  }
  async http(method: string, url: URL, body: unknown) {
    try {
      const path = url.pathname;
      if (method === "GET" && path === "/api/v1/conversations") return ok({ conversations: this.list() });
      const route = /^\/api\/v1\/conversations\/(qiyan|worker:([a-z0-9][a-z0-9_-]{0,63}))\/(.+)$/.exec(path);
      if (!route) return unknown();
      const c = route[2] ? worker(route[2]) : qiyan;
      const current = this.resolve(c);
      if (!current) return unknown();
      const action = route[3]!;
      if (method === "GET") {
        const t = this.timelines.get(url.searchParams.get("subscriptionId") ?? "");
        if (!t || !t.socket || keyOf(t.target.conversation) !== keyOf(c) || !t.valid()) return stale();
        if (action === "rows") {
          const before = url.searchParams.get("before");
          const limit = Number(url.searchParams.get("limit") ?? 20);
          if (!before || !Number.isInteger(limit) || limit < 1 || limit > 50) return invalid();
          return ok(await t.older(limit, before));
        }
        const trace = /^turns\/([^/]+)\/trace$/.exec(action);
        if (trace) return ok(await t.trace(decodeURIComponent(trace[1]!)));
      }
      if (method === "POST") {
        if (body && typeof body === "object" && "mappingId" in body && body.mappingId !== current.mapping)
          return stale();
        if (action === "messages") return await this.send(c, body);
        if (action === "interrupt") {
          if (body && typeof body === "object" && "turnId" in body) {
            const session = this.list().find((s) => keyOf(s.conversation) === keyOf(c));
            if (!session?.activeTurnId || session.activeTurnId !== body.turnId) return stale();
          }
          const result =
            c.kind === "qiyan" ? await this.deps.interruptAssistant?.() : await this.deps.interruptSession(c.nickname);
          return result?.ok ? ok({ ok: true }) : fail(409, "invalid", "Unable to stop the current turn.");
        }
        if (action === "goal" && c.kind === "worker") {
          const parsed = goalBody.safeParse(body);
          if (!parsed.success) return invalid();
          const result = await this.deps.controlGoal({ ...parsed.data, nickname: c.nickname });
          return result.ok ? ok({ ok: true }) : fail(400, "invalid", "Goal action rejected.");
        }
      }
      return invalid();
    } catch (error) {
      if (/cursor is stale|transcript changed during/.test(String(error)))
        return fail(409, "stale-cursor", "Refresh history.");
      if (error instanceof Error && error.message === "stale") return stale();
      return fail(503, "unavailable", "Conversation temporarily unavailable.");
    }
  }
}
