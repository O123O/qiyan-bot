import { filePreview, streamPreview, type DownloadSink } from "./file-preview.ts";
import { Presence, Results } from "./notification-policy.ts";
import type { DeviceAuth } from "./devices.ts";
import type { WebSocket } from "ws";
import { APP_VERSION } from "../version.ts";
import type { WebServerOptions } from "../webui/web-server.ts";
import { listSessions, type WebSessionSummary } from "../webui/web-reads.ts";
import type { ConversationObserver, WebEvent, WorkerSubscription } from "../webui/web-bus.ts";
import type { WorkerHistoryMessage } from "../webui/worker-history-reader.ts";
import type { WorkerChatEvent } from "../webui/worker-stream.ts";
import {
  command,
  goalBody,
  previewBody,
  sendBody,
  type ApiError,
  type Conversation,
  type Event,
  type Summary,
  type Row,
} from "./protocol.ts";
import { Timeline, keyOf, ownerOrder, transmit, type Target, Pending } from "./timeline.ts";
import { workerStatus } from "./worker-status.ts";

type Submission = Awaited<ReturnType<WebServerOptions["submitInput"]>>;
type Alert = Extract<Event, { type: "attention" }>;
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
  private previewReads = 0;
  private sockets = new Set<WebSocket>();
  private timelines = new Map<string, Timeline>();
  private pending = new Map<string, Pending>();
  private targets = new Map<string, Target>();
  private activity = new Map<string, { at: number; lastReplyAt: number; replyTurn: string | undefined }>();
  private alertClients = new Set<WebSocket>();
  private previewClients = new Set<WebSocket>();
  readonly presence = new Presence();
  private phones = new Map<WebSocket, string>();
  private idleTargets = new Set<string>();
  private results = new Results(
    (id, verify) => {
      const target = this.target(id);
      if (!target) return false;
      const tasks = this.deps.bus.workerState(target.endpoint, target.thread).tasks;
      if (tasks?.kind === "tasks-updated" && (tasks.background || tasks.subagents)) return false;
      // Reuse the existing snapshot on session changes. Only re-read the
      // registry and native state at the delivery boundary.
      if (!verify) return this.idleTargets.has(id);
      const conversation = target.conversation;
      return this.deps.reads.readBatch(() => {
        const current = this.resolve(conversation);
        if (!current || key(current) !== id) return false;
        const session =
          conversation.kind === "qiyan"
            ? this.deps.reads.assistantSession()
            : listSessions(this.deps.reads).find((s) => s.nickname === conversation.nickname);
        return !!session && workerStatus(session).label === "idle";
      });
    },
    (id, turnId, failed, preview) => {
      const target = this.target(id);
      if (target)
        this.attention(
          target,
          {
            type: "attention",
            conversation: target.conversation,
            kind: failed ? "turn-failed" : "turn-finished",
            turnId,
            at: Date.now(),
          },
          preview,
        );
    },
  );
  private target(id: string) {
    const target = this.targets.get(id.slice(0, id.indexOf("\0")));
    return target && key(target) === id ? target : undefined;
  }
  private retainUntil = 0;
  private cursor: string = crypto.randomUUID();
  private alerts: { before: string; target: string; event: Alert; excluded: Set<string> | undefined }[] = [];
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
    this.idleTargets.clear();
    this.results.dispose();
    this.presence.clear();
    this.phones.clear();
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
    return this.deps.reads.readBatch(() => this.readList());
  }
  private readList() {
    const reads = this.deps.reads;
    const assistant = reads.assistantSession();
    const sessions = listSessions(reads);
    const registry = reads.registrySnapshot();
    const targets = new Map<string, Target>();
    const idle = new Set<string>();
    const make = (s: WebSessionSummary, conversation: Conversation): Summary => {
      const record = conversation.kind === "qiyan" ? registry.assistant : registry.sessions[conversation.nickname];
      const target = {
        conversation,
        thread: record?.thread_id ?? "",
        endpoint: s.endpoint,
        mapping: s.mappingId,
      };
      targets.set(keyOf(conversation), target);
      const activity = this.activity.get(key(target));
      // The stream can finish before persistence. A saved reply can also arrive while no client is watching.
      const lastReplyAt = conversation.kind === "worker"
        ? Math.max(activity?.lastReplyAt ?? 0, reads.latestWorkerReplyAt?.(target.endpoint, target.thread) ?? 0)
        : undefined;
      const status = workerStatus(s).label;
      if (status === "idle") idle.add(key(target));
      return {
        conversation,
        title: conversation.kind === "qiyan" ? "QiYan" : s.nickname,
        provider: s.provider,
        host: s.host,
        projectDir: s.projectDir,
        status,
        mappingId: s.mappingId,
        activeTurnId: s.activeTurnId ?? undefined,
        model: s.model ?? undefined,
        effort: s.effort ?? undefined,
        goal: s.goal ?? undefined,
        options: s.options,
        lastActivityAt: activity?.at,
        lastReplyAt,
      };
    };
    const conversations = [make(assistant, qiyan), ...sessions.map((s) => make(s, worker(s.nickname)))];
    this.targets = targets;
    this.idleTargets = idle;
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
    this.results.keep(keys);
    for (const k of this.activity.keys()) if (!keys.has(k)) this.activity.delete(k);
    const data = JSON.stringify(conversations.map(({ lastActivityAt: _, lastReplyAt: __, ...rest }) => rest));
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
  attach(socket: WebSocket, device?: string) {
    if (device) this.phones.set(socket, device);
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.presence.update(socket, "idle");
      this.phones.delete(socket);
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
          if (device && cmd.delivery) this.devices?.setDelivery(device, cmd.delivery);
          const conversations = this.list();
          const replay = cmd.alertsAfter !== undefined;
          if (replay) this.alertClients.add(socket);
          if (cmd.previews) this.previewClients.add(socket);
          const start = replay ? this.alerts.findIndex((a) => a.before === cmd.alertsAfter) : -1;
          const missed =
            start < 0
              ? []
              : this.alerts.slice(start).filter((a) => {
                  if (device && a.excluded?.has(device)) return false;
                  const target = this.targets.get(keyOf(a.event.conversation));
                  return a.event.at > Date.now() - retention && target && key(target) === a.target;
                });
          transmit(socket, {
            type: "welcome",
            protocol: 1,
            serverVersion: APP_VERSION,
            previewBytes: true,
            previewStream: true,
            ...(device ? { presence: true } : {}),
            ...(replay ? { alertCursor: missed[0]?.before ?? this.cursor } : {}),
          });
          this.sockets.add(socket);
          transmit(socket, { type: "conversations", conversations });
          for (const alert of missed) transmit(socket, alert.event);
          if (device) this.devices?.ready(socket);
          return;
        }
        if (cmd.type === "hello") throw new Error();
        if (cmd.type === "presence") {
          if (device) this.presence.update(socket, cmd.state, device, cmd.conversation && keyOf(cmd.conversation));
          return;
        }
        const old = this.current(socket);
        if (cmd.type === "refresh") {
          old?.refresh("full");
          return;
        }
        if (old) this.drop(old);
        if (cmd.type === "unsubscribe") return;
        const target = this.resolve(cmd.conversation);
        if (!target || (cmd.mappingId !== undefined && target.mapping !== cmd.mappingId)) {
          transmit(socket, {
            type: "error",
            code: "unknown-conversation",
            message: "Conversation not found.",
          });
          return;
        }
        const id = key(target);
        const resumed = cmd.resume && this.timelines.get(cmd.resume.subscriptionId);
        if (resumed && !resumed.socket && key(resumed.target) === id) {
          resumed.attach(socket, cmd.resume!.afterSeq, cmd.cached);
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
          cmd.historyLimit,
        );
        this.timelines.set(timeline.subscriptionId, timeline);
        timeline.attach(socket, undefined, cmd.cached);
      } catch {
        transmit(socket, { type: "error", code: "protocol", message: "Expected a v1 command." });
      }
    });
  }
  private pendingFor(target: Target) {
    const id = key(target);
    let queue = this.pending.get(id);
    if (!queue) {
      queue = new Pending();
      this.pending.set(id, queue);
    }
    return queue;
  }
  private browserTarget(subscription: WorkerSubscription): Target {
    const { nickname, endpointId, threadId, mappingId } = subscription;
    return { conversation: worker(nickname), endpoint: endpointId, thread: threadId, mapping: mappingId };
  }
  reconcileBrowserHistory(subscription: WorkerSubscription, messages: WorkerHistoryMessage[]) {
    const target = this.browserTarget(subscription);
    const queue = this.pending.get(key(target));
    if (!queue?.size) return;
    let recovered = false;
    for (const row of messages) {
      if (row.role !== "you") continue;
      const match = queue.match(row.id, row.clientId, row.body, row.completedAt);
      if (match) {
        this.ack(target, match);
        recovered = true;
      }
    }
    // A missed live event also left open phones without the confirmed row.
    if (recovered) for (const t of this.timelines.values()) if (key(t.target) === key(target)) t.refresh("merge");
  }
  replayPending(subscription: WorkerSubscription) {
    const queue = this.pending.get(key(this.browserTarget(subscription)));
    if (!queue) return;
    for (const [clientId, row] of queue)
      this.deps.bus.publishPending(subscription, clientId, { body: row.body, at: row.at! }, subscription.subscriptionId);
  }
  private ack(target: Target, clientId: string) {
    if (!this.pending.get(key(target))?.delete(clientId)) return;
    if (target.conversation.kind === "worker") this.deps.bus.publishPending({
      nickname: target.conversation.nickname, endpointId: target.endpoint, threadId: target.thread, mappingId: target.mapping,
    }, clientId);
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
      !this.phones.size &&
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
    const tagged = { ...event, mappingId: target.mapping, alertCursor: this.cursor };
    const conversation = keyOf(event.conversation);
    const excluded = this.devices?.excluded(conversation, (id, settings) =>
      this.presence.suppress(id, conversation, settings, event.kind !== "turn-finished"),
    );
    this.devices?.notify(conversation, target.mapping, this.cursor, event.kind, preview, excluded);
    this.alerts.push({ before, target: key(target), event: tagged, excluded });
    if (this.alerts.length > 128) this.alerts.shift();
    for (const socket of this.sockets) {
      const device = this.phones.get(socket);
      if (device && excluded?.has(device)) continue;
      const frame = this.alertClients.has(socket) ? tagged : event;
      transmit(socket, preview && this.previewClients.has(socket) ? { ...frame, preview } : frame);
    }
  }
  blocked(endpoint: string, thread: string, turnId?: string) {
    for (const target of this.match(endpoint, thread))
      if (this.results.blocked(key(target), turnId))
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
      if (event.kind === "item-completed" && event.item.type === "agent-message" && event.item.unsettledClientId)
        this.ack(target, event.item.unsettledClientId);
      const id = key(target);
      const canPreview = event.kind === "item-completed" || event.kind === "turn-completed";
      const result = this.results.worker(
        id,
        event,
        canPreview && (!!this.previewClients.size || !!this.devices?.wantsPreviews),
      );
      if (result || event.kind === "status-updated" || event.kind === "item-completed") {
        const previous = this.activity.get(id);
        const now = Date.now();
        const at = Math.floor(now / 10000) * 10000;
        const reply = result && result.replyTurn !== previous?.replyTurn;
        if (reply || at !== previous?.at) {
          const lastReplyAt = reply ? now : (previous?.lastReplyAt ?? 0);
          this.activity.set(id, { at, lastReplyAt, replyTurn: result?.replyTurn ?? previous?.replyTurn });
          // Ordinary activity must preserve the reply timestamp from the client's snapshot.
          this.publish({ type: "activity", conversation, at, ...(reply ? { lastReplyAt } : {}) });
        }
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
    for (const target of this.targets.values()) if (target.endpoint === endpoint) this.results.clear(key(target));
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
  private sending = new Map<string, { conversation: string; text: string; echo: boolean; result: Promise<Submission> }>();
  private async send(conversation: Conversation, body: unknown) {
    const parsed = sendBody.safeParse(body);
    if (!parsed.success) return invalid();
    const { clientId, text } = parsed.data;
    const result = await this.sendInput(conversation, clientId, text);
    return result.ok ? ok({ ok: true }) : fail(400, "invalid", "Message rejected.");
  }
  // The browser has a different HTTP response format but shares admission, in-flight
  // retries and the pending queue with native clients.
  async sendInput(conversation: Conversation, clientId: string, text: string, echo = false): Promise<Submission> {
    // The provider may acknowledge a row before submitInput resolves. The pending
    // queue therefore cannot tell a retry whether the first HTTP request succeeded.
    const active = this.sending.get(clientId);
    if (active) return active.conversation === keyOf(conversation) && active.text === text && active.echo === echo
      ? active.result : { ok: false, error: "Message ID already in use." };
    const result = this.submit(conversation, clientId, text, echo).finally(() => this.sending.delete(clientId));
    this.sending.set(clientId, { conversation: keyOf(conversation), text, echo, result });
    return result;
  }
  private async submit(conversation: Conversation, clientId: string, text: string, echo: boolean): Promise<Submission> {
    const mention = conversation.kind === "qiyan" && /^@([a-z0-9][a-z0-9_-]{0,63})\s+([\s\S]+)$/.exec(text.trim());
    const redirect = mention && this.resolve(worker(mention[1]!));
    const target = conversation.kind === "worker" ? this.resolve(conversation) : redirect || undefined;
    const nickname = target?.conversation.kind === "worker" ? target.conversation.nickname : undefined;
    const content = redirect && mention ? mention[2]! : text.trim();
    if (conversation.kind === "worker" && !target) return { ok: false, error: "Unknown worker." };
    const stamp = "to:web:" + clientId;
    const duplicate = (matches: boolean): Submission => matches
      ? { ok: true, ...(target ? { clientUserMessageId: stamp } : {}) }
      : { ok: false, error: "Message rejected." };
    const previous = this.deps.reads.previousWebInput?.(clientId, content, nickname, echo || !!redirect);
    if (previous !== undefined) return duplicate(previous);
    const at = Date.now();
    if (target) {
      this.targets.set(keyOf(target.conversation), target);
      const queue = this.pendingFor(target);
      const queued = queue.get(stamp);
      if (queued) return duplicate(queued.body === content);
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
      this.deps.bus.publishPending({
        nickname: nickname!, endpointId: target.endpoint, threadId: target.thread, mappingId: target.mapping,
      }, stamp, { body: content, at });
      for (const t of this.timelines.values()) if (key(t.target) === key(target)) t.put(row);
    }
    let result: Submission | undefined;
    try {
      result = await this.deps.submitInput(content, nickname, clientId, echo || !!redirect);
    } finally {
      if (!result?.ok && target) {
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
    if (!result.ok) return result;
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
    return result;
  }
  async http(method: string, url: URL, body: unknown, access: "owner" | "control" | "read" = "control", sink?: DownloadSink) {
    try {
      const path = url.pathname;
      if (method === "GET" && path === "/api/v1/conversations") return ok({ conversations: this.list() });
      const route = /^\/api\/v1\/conversations\/(qiyan|worker:([a-z0-9][a-z0-9_-]{0,63}))\/(.+)$/.exec(path);
      if (!route) return unknown();
      const c = route[2] ? worker(route[2]) : qiyan;
      const current = this.resolve(c);
      if (!current) return unknown();
      const action = route[3]!;
      if (action === "preview" && (method === "GET" || method === "POST")) {
        if (access === "read") return fail(403, "forbidden", "Control access required.");
        const q = url.searchParams;
        if (method === "GET" && (q.getAll("path").length !== 1 || q.getAll("mappingId").length !== 1))
          return invalid();
        const parsed = previewBody.safeParse(method === "GET"
          ? { path: q.get("path"), mappingId: q.get("mappingId") } : body);
        if (!parsed.success) return invalid();
        if (parsed.data.mappingId !== current.mapping) return stale();
        const nickname = c.kind === "worker" ? c.nickname : undefined;
        // Only the authenticated owner can stream unrestricted files. No request
        // parameter or representation choice grants this permission.
        if (access === "owner" && method === "GET")
          return { status: 200, ownerFile: { nickname, path: parsed.data.path } };
        if (this.previewReads >= 4) return fail(503, "unavailable", "Try again shortly.");
        this.previewReads++;
        try {
          if (method === "GET" && q.get("stream") === "1") {
            if (!sink || q.get("download") !== "1") return invalid();
            const result = await streamPreview(this.deps, nickname, parsed.data.path, sink, () => {
              const after = this.resolve(c);
              return !!after && key(after) === key(current);
            }, q.get("save") === "1");
            if (result === "stale") return stale();
            if (result === "too-large") return fail(413, "too-large", "File exceeds the configured limit.");
            if (result === "binary") return fail(415, "invalid", "Unsupported binary file.");
            if (result === "complete") return { status: 200, streamed: true };
            return unknown();
          }
          const preview = await filePreview(this.deps, nickname, parsed.data.path, method === "GET" && q.get("download") === "1");
          const after = this.resolve(c);
          if (!after || key(after) !== key(current)) return stale();
          if (preview === "too-large") return fail(413, "too-large", "File exceeds the preview limit.");
          if (preview === "binary") return fail(415, "invalid", "Unsupported binary file.");
          if (preview) {
            if (method === "GET") return { status: 200, preview };
            // Compatibility for installed clients using the original JSON transport.
            const { kind, bytes, truncated } = preview;
            return ok({ kind, content: bytes.toString(kind === "text" ? "utf8" : "base64"), truncated });
          }
        } catch {
          // File and SSH errors can contain private paths and connection information.
        } finally {
          this.previewReads--;
        }
        return fail(404, "unavailable", "File unavailable. Choose a file in this project or a recent upload.");
      }
      if (method === "GET") {
        const t = this.timelines.get(url.searchParams.get("subscriptionId") ?? "");
        if (!t || !t.socket || keyOf(t.target.conversation) !== keyOf(c) || !t.valid()) return stale();
        if (action === "rows") {
          const before = url.searchParams.get("before");
          const limit = Number(url.searchParams.get("limit") ?? t.historyLimit);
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
          let expectedTurnId: string | undefined;
          if (body && typeof body === "object" && "turnId" in body) {
            const session = this.list().find((s) => keyOf(s.conversation) === keyOf(c));
            if (!session?.activeTurnId || session.activeTurnId !== body.turnId) return stale();
            expectedTurnId = session.activeTurnId;
          }
          const result =
            c.kind === "qiyan"
              ? await this.deps.interruptAssistant?.(expectedTurnId)
              : await this.deps.interruptSession(c.nickname, expectedTurnId);
          if (result?.stale) return stale();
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
