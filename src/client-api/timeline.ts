import { hash, randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { WorkerChatEvent } from "../webui/worker-stream.ts";
import type { WebServerOptions } from "../webui/web-server.ts";
import { assistantTranscript } from "../webui/web-reads.ts";
import type { Conversation, Event, Page, Row } from "./protocol.ts";

type Op = Extract<Event, { seq: number }>;
type Payload<T> = T extends Op ? Omit<T, "seq" | "subscriptionId"> : never;
const width = (n: number) => String(Math.max(0, Math.trunc(n))).padStart(16, "0");
export const ownerOrder = (at: number, id: string) => width(at) + ":" + id;
export const keyOf = (c: Conversation) => (c.kind === "qiyan" ? "qiyan" : "worker:" + c.nickname);
export type Target = { conversation: Conversation; endpoint: string; thread: string; mapping: string };
// Shared by every view of a worker, including the legacy browser history reader.
export class Pending extends Map<string, Row> {
  private readonly claimed = new Set<string>();

  match(id: string, clientId: string | undefined, body: string, at: number | undefined) {
    if (!this.size) return;
    if (clientId) return this.has(clientId) ? clientId : undefined;
    // Some providers omit the send ID. A previous "yes" must not accept another
    // "yes", and two panels reading the same history row must only claim it once.
    if (!at || this.claimed.has(id)) return;
    for (const [stamp, row] of this) {
      if (at < (row.at ?? 0) || row.body.trim() !== body.trim()) continue;
      this.claimed.add(id);
      if (this.claimed.size > 64) this.claimed.delete(this.claimed.values().next().value!);
      return stamp;
    }
  }
}
const maxBytes = 2 * 1024 * 1024;
const maxRequests = 8;
type Refresh = "full" | "range" | "merge";
const priority = { full: 3, range: 2, merge: 1 };

// Leave room for row metadata within the 1 MiB frame limit. JSON can expand
// a control character to six bytes. Keep the full record for HTTP history.
function socketBody(body: string, limit = 768 * 1024, payload = body) {
  // When appending, only the delta needs to fit on the wire. Avoid encoding
  // the growing message once per token.
  if (Buffer.byteLength(body) <= limit &&
      (Buffer.byteLength(payload) <= 128 * 1024 || Buffer.byteLength(JSON.stringify(payload)) <= 768 * 1024)) return body;
  const tail = body.slice(-192 * 1024 - 1);
  const keep = Buffer.byteLength(JSON.stringify(tail)) <= 768 * 1024 ? 192 * 1024 : 128 * 1024;
  const bytes = Buffer.from(tail);
  let start = Math.max(0, bytes.length - keep);
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return "[Earlier output truncated]\n" + bytes.toString("utf8", start);
}
export function transmit(socket: WebSocket | undefined, event: Event | string) {
  if (socket?.readyState !== 1) return;
  const data = typeof event === "string" ? event : JSON.stringify(event);
  if (Buffer.byteLength(data) + socket.bufferedAmount > 1024 * 1024) {
    socket.close(1013, "backpressure");
    return;
  }
  socket.send(data);
}
function terminal(status?: string): NonNullable<Row["turnStatus"]> {
  return status === "failed" || status === "interrupted" ? status : "completed";
}
export class Timeline {
  readonly subscriptionId = randomUUID();
  readonly abort = new AbortController();
  socket: WebSocket | undefined;
  expiry: ReturnType<typeof setTimeout> | undefined;
  private seq = 0;
  private floor = 0;
  // Reuse the immutable row bodies in live and replay. Keeping the encoded frame
  // as well would store every completed message twice for each open viewer.
  private replay: Array<{ event: Op; bytes: number }> = [];
  private bytes = 0;
  private live = new Map<string, { row: Row; seq: number; phase?: string; bytes: number }>();
  // A turn's panel entries can appear in history before its joined delivery arrives.
  // Keep only their ids so the delivery can replace all of them.
  private panelFinals = new Set<string>();
  private liveBytes = 0;
  private reads = Promise.resolve();
  private traces = Promise.resolve();
  private pagesPending = 0;
  private tracesPending = 0;
  private queuedRefresh: Refresh | undefined;
  private arrival = 0;
  private initialized = false;
  private readingInitial = false;
  private cached: string[] | undefined;
  private historyDigests = new Map<string, string>();
  private recordedSends = new Set<string>();
  constructor(
    readonly target: Target,
    private deps: WebServerOptions,
    readonly pending: Pending,
    readonly valid: () => boolean,
    private acknowledge: (clientId: string) => void,
    readonly historyLimit = 20,
  ) {}

  close() {
    clearTimeout(this.expiry);
    this.abort.abort();
    this.socket = undefined;
  }
  attach(socket: WebSocket, after?: number, cached?: string[]) {
    // A resumed reader may have evicted its preview while the first read was in flight.
    this.cached = this.initialized && cached ? [] : cached;
    clearTimeout(this.expiry);
    this.socket = socket;
    const subscriptionId = this.subscriptionId;
    transmit(socket, { type: "subscribed", subscriptionId, conversation: this.target.conversation });
    this.state();
    if (this.readingInitial) return;
    if (after === undefined || !this.initialized || after < this.floor || after > this.seq) {
      this.refresh(after === undefined || !this.initialized || after > this.seq ? "full" : "range");
    } else {
      for (const item of this.replay) if (item.event.seq > after) transmit(socket, item.event);
    }
  }
  state() {
    const { status, tasks } = this.deps.bus.workerState(this.target.endpoint, this.target.thread);
    const state: Extract<Event, { type: "state" }> = { type: "state", subscriptionId: this.subscriptionId };
    if (status) state.activity = { text: status.text, turnId: status.turnId, atMs: status.atMs };
    if (tasks?.kind === "tasks-updated") {
      if (tasks.subagents || tasks.background)
        state.tasks = {
          background: tasks.background,
          subagents: tasks.subagents,
          descriptions: tasks.descriptions,
          ...(tasks.agents ? { agents: tasks.agents } : {}),
        };
      if (tasks.schedules) state.schedule = { count: tasks.schedules, nextAt: tasks.nextScheduledAt };
    }
    transmit(this.socket, state);
  }
  // Only operations after the most recent reset can be replayed. A client which
  // lost part of a reset needs a new snapshot, never a suffix of that reset.
  private emit(op: Payload<Op>, reset = false) {
    // A live edit invalidates the comparison with the previous history page.
    if (op.type === "reset-begin") this.historyDigests.clear();
    else if ("id" in op) this.historyDigests.delete(op.id);
    if (op.type === "upsert") {
      this.historyDigests.delete(op.row.id);
      const body = socketBody(op.row.body);
      if (body !== op.row.body) op = { ...op, row: { ...op.row, body } };
    }
    const event = { ...op, subscriptionId: this.subscriptionId, seq: ++this.seq };
    const data = JSON.stringify(event);
    if (reset) this.floor = this.seq;
    else {
      const bytes = Buffer.byteLength(data);
      this.replay.push({ event, bytes });
      this.bytes += bytes;
      while (this.replay.length > 500 || this.bytes > maxBytes) {
        const old = this.replay.shift()!;
        this.bytes -= old.bytes;
        this.floor = old.event.seq;
      }
    }
    transmit(this.socket, data);
  }
  // A turn completion reconciles the whole page. Compact clients only need the
  // changed rows. Retain bounded fingerprints instead of a second copy of the text.
  private sendHistory(row: Row, reset: boolean) {
    if (this.historyLimit === 20) return this.emit({ type: "upsert", row }, reset);
    const body = socketBody(row.body);
    if (body !== row.body) row = { ...row, body };
    const digest = hash("sha256", JSON.stringify(row), "base64");
    const unchanged = this.historyDigests.get(row.id) === digest;
    // Compare against the newly authorized page. A hint cannot select records.
    const revision = this.cached && row.state === "complete" ? digest : undefined;
    if (reset && revision && this.cached?.includes(revision)) this.emit({ type: "reuse", revision }, true);
    else if (reset || !unchanged) this.emit({ type: "upsert", row, revision }, reset);
    this.historyDigests.delete(row.id);
    this.historyDigests.set(row.id, digest);
    if (this.historyDigests.size > this.historyLimit)
      this.historyDigests.delete(this.historyDigests.keys().next().value!);
  }
  private forget(id: string) {
    this.liveBytes -= this.live.get(id)?.bytes ?? 0;
    this.live.delete(id);
  }
  private remember(row: Row, phase?: string) {
    this.forget(row.id);
    const bytes = Buffer.byteLength(row.body) + 256;
    this.live.set(row.id, { row, seq: this.seq, bytes, ...(phase ? { phase } : {}) });
    this.liveBytes += bytes;
    while (this.live.size > 500 || this.liveBytes > maxBytes) {
      let id = this.live.keys().next().value!;
      for (const item of this.live.values()) {
        if (item.row.state !== "streaming") {
          id = item.row.id;
          break;
        }
      }
      this.forget(id);
    }
  }
  put(row: Row) {
    this.emit({ type: "upsert", row });
  }
  remove(id: string) {
    this.forget(id);
    this.emit({ type: "remove", id });
  }
  private trackPanelFinal(id: string) {
    if (!id.startsWith("assistant-final:")) return;
    this.panelFinals.add(id);
    if (this.panelFinals.size > 500) this.panelFinals.delete(this.panelFinals.values().next().value!);
  }
  private durable(row: Row) {
    const panel = /^assistant-(?:commentary|final):[^:]+:(.+)$/.exec(row.id);
    if (panel && this.live.has("a:" + panel[1])) this.remove("a:" + panel[1]);
    this.trackPanelFinal(row.id);
    const turn = /^assistant:([^:]+)$/.exec(row.id)?.[1];
    if (!turn) return;
    for (const id of this.panelFinals) {
      if (!id.startsWith("assistant-final:" + turn + ":")) continue;
      this.panelFinals.delete(id);
      this.remove(id);
    }
    // The transcript treats every non-commentary item, including unphased answers, as final.
    for (const item of this.live.values()) {
      if (item.phase !== "commentary" && item.row.turnId === turn) this.remove(item.row.id);
    }
  }
  message(row: Row) {
    this.durable(row);
    this.put(row);
    this.remember(row);
  }
  // Legacy Codex user_message records have a file offset instead of the live
  // item id. Match only these records by send id. Native items keep their own
  // keys even if the send id is missing on some events or reused in history.
  private trackRecordedSend(key: string) {
    // Retain only bounded identifiers for late events, never a second body.
    if (key.length > 512) return;
    this.recordedSends.add(key);
    if (this.recordedSends.size > 500) this.recordedSends.delete(this.recordedSends.values().next().value!);
  }
  private reconcileCodexSends(rows: Row[], older: boolean) {
    const prefix = "u:" + this.target.thread + ":";
    const saved = new Map<string, Row>();
    for (const row of rows) {
      if (row.role !== "you" || !row.clientId || !row.id.startsWith(prefix) || !/^\d+$/.test(row.id.slice(prefix.length))) continue;
      saved.set(row.clientId, row);
      this.trackRecordedSend("send:" + row.clientId);
    }
    if (!saved.size) return;
    for (const { row } of this.live.values()) {
      if (row.role !== "you" || !row.clientId) continue;
      const replacement = saved.get(row.clientId);
      if (!replacement || replacement.id === row.id) continue;
      this.trackRecordedSend(row.id);
      this.remove(row.id);
      // HTTP pagination can be cancelled independently of this socket.
      if (older) this.put(replacement);
    }
  }
  worker(event: WorkerChatEvent) {
    if (event.kind === "stream-discontinuity") {
      this.live.clear();
      this.recordedSends.clear();
      this.liveBytes = 0;
      this.refresh("full");
      return;
    }
    if (event.kind === "status-updated" || event.kind === "tasks-updated") {
      this.state();
      return;
    }
    if (event.kind === "turn-started") return;
    if (event.kind === "turn-completed") {
      for (const item of [...this.live.values()])
        if (item.row.turnId === event.turnId) {
          const row = { ...item.row, state: "complete" as const, turnStatus: terminal(event.status) };
          // A successful, already complete item needs no intermediate body.
          // The history merge supplies its final ordering and timestamp.
          if (this.historyLimit === 20 || item.row.state !== "complete" || row.turnStatus !== "completed")
            this.put(row);
          this.remember(row, item.phase);
        }
      this.state();
      this.refresh("merge");
      return;
    }
    const owner = this.target.conversation.kind === "qiyan";
    const delta = event.kind === "agent-message-delta" ? event.delta : undefined;
    const item = "item" in event ? event.item : undefined;
    const user = item?.type === "user-message" ? item : undefined;
    if (owner && user) return;
    const itemId = "itemId" in event ? event.itemId : event.item.id;
    const id = !user ? "a:" + itemId : user.selfStarted ? "e:" + itemId : "u:" + itemId;
    const old = this.live.get(id);
    if (user && !user.selfStarted && (this.recordedSends.has(id) ||
      (user.clientId && this.recordedSends.has("send:" + user.clientId)))) {
      this.trackRecordedSend(id);
      if (old) this.remove(id);
      return;
    }
    const done = event.kind === "item-completed";
    if (old?.row.state === "complete" && !done) return;
    const at = old?.row.at ?? (!owner && "atMs" in event ? event.atMs : undefined) ?? Date.now();
    const previous = old?.row.body ?? "";
    const text = item?.text ?? "";
    const body = delta !== undefined ? previous + delta : !done && previous.length > text.length ? previous : text;
    const row: Row = {
      id,
      body: socketBody(body, 256 * 1024, old ? delta : undefined),
      at,
      order: old?.row.order ?? (owner ? ownerOrder(at, id) : "z" + width(++this.arrival)),
      role: user ? (user.selfStarted ? "notice" : "you") : "agent",
      turnId: event.turnId,
      state: done ? "complete" : "streaming",
      clientId: user?.clientId ?? old?.row.clientId,
    };
    if (old && delta !== undefined && row.body === body) this.emit({ type: "append", id, text: delta });
    else this.put(row);
    this.remember(row, item?.type === "agent-message" ? (item.phase ?? old?.phase) : old?.phase);
  }
  private async page(limit: number, before?: string): Promise<Page & { open?: string[] }> {
    if (this.abort.signal.aborted || !this.valid()) throw new Error("stale");
    const { endpoint, thread, conversation } = this.target;
    if (conversation.kind === "qiyan") {
      const cursor = before === undefined ? undefined : /^(\d+)(?::(.+))?$/s.exec(before);
      if (cursor === null || (cursor && !Number.isSafeInteger(Number(cursor[1])))) throw new Error("cursor is stale");
      const page = assistantTranscript(this.deps.reads, limit, cursor ? Number(cursor[1]) : undefined, cursor?.[2]);
      const oldest = page.messages[0];
      return {
        hasOlder: page.hasOlder,
        olderCursor: page.hasOlder && oldest ? String(oldest.at) + ":" + oldest.id : null,
        rows: page.messages.map((m) => ({
          id: m.id,
          at: m.at,
          order: ownerOrder(m.at, m.id),
          role: m.role === "you" ? "you" : "agent",
          body: m.body,
          state: "complete",
          author: m.worker,
          ...(m.role === "you" && m.id.startsWith("web:") ? { clientId: m.id.slice(4) } : {}),
        })),
      };
    }
    const page = await this.deps.reads.readWorkerTurns(
      endpoint,
      thread,
      this.target.mapping,
      limit,
      before,
      this.abort.signal,
    );
    if (!this.valid()) throw new Error("stale");
    const result: Page & { open: string[] } = {
      hasOlder: page.hasOlder,
      olderCursor: page.nextCursor ?? null,
      open: page.openTurnIds,
      rows: page.messages.map((m) => ({
        id: m.id,
        body: m.body,
        role: m.role === "you" ? "you" : m.role === "event" ? "notice" : "agent",
        turnId: m.turnId,
        clientId: m.clientId,
        state: "complete",
        at: m.completedAt,
        order: [m.completedAt, m.turnOrder ?? 0, m.itemOrder ?? 0].map(width).join(":"),
        ...(page.openTurnIds.includes(m.turnId) ? {} : { turnStatus: terminal(m.terminalStatus) }),
      })),
    };
    if (this.deps.reads.provider(endpoint) === "codex") this.reconcileCodexSends(result.rows, before !== undefined);
    return result;
  }
  older(limit: number, before: string) {
    if (this.pagesPending >= maxRequests) return Promise.reject(new Error("history queue full"));
    this.pagesPending++;
    const read = this.reads.then(async () => {
      const { rows, hasOlder, olderCursor } = await this.page(limit, before);
      if (this.target.conversation.kind === "qiyan") for (const row of rows) this.trackPanelFinal(row.id);
      return { rows, hasOlder, olderCursor };
    });
    const release = () => { this.pagesPending--; };
    this.reads = read.then(release, release);
    return read;
  }
  trace(turn: string) {
    if (this.tracesPending >= maxRequests) return Promise.reject(new Error("trace queue full"));
    this.tracesPending++;
    const read = this.traces.then(async () => {
      if (this.abort.signal.aborted || !this.valid()) throw new Error("stale");
      const entries =
        (await this.deps.reads.readWorkerTrace?.(
          this.target.endpoint,
          this.target.thread,
          turn,
          this.abort.signal,
        )) ?? [];
      if (!this.valid()) throw new Error("stale");
      return { entries };
    });
    const release = () => { this.tracesPending--; };
    this.traces = read.then(release, release);
    return read;
  }
  refresh(request: Refresh) {
    // Only the next read can see events that arrive during the active one.
    // Keep a single follow-up, upgrading it if a reset is requested.
    if (this.queuedRefresh) {
      if (priority[request] > priority[this.queuedRefresh]) this.queuedRefresh = request;
      return;
    }
    this.queuedRefresh = request;
    this.reads = this.reads
      .then(async () => {
        const mode = this.queuedRefresh!;
        this.queuedRefresh = undefined;
        this.readingInitial = !this.initialized;
        const start = this.seq;
        // Reconcile the entire live turn when it outgrows a phone page. Otherwise
        // its earliest items keep temporary "z" keys and sort after the final answer.
        const limit = mode === "merge" && this.historyLimit < 20
          ? Math.max(this.historyLimit, Math.min(50, this.live.size))
          : this.historyLimit;
        const page = await this.page(limit);
        if (!this.valid()) return;
        const rows = new Map<string, Row>();
        const owner = this.target.conversation.kind === "qiyan";
        if (mode === "full" || (mode === "range" && !page.hasOlder)) this.panelFinals.clear();
        for (const row of page.rows) {
          if (owner) this.durable(row);
          else if (row.role === "you") {
            const match = this.pending.match(row.id, row.clientId, row.body, row.at);
            if (match) this.acknowledge(match);
          }
          const old = this.live.get(row.id);
          // A live edit heard during this read wins even if the page finishes later.
          if (
            old &&
            (old.seq > start || (old.row.state === "streaming" && page.open?.includes(old.row.turnId ?? "")))
          ) {
            old.row = { ...old.row, order: row.order };
            rows.set(row.id, old.row);
            if (mode === "merge") this.emit({ type: "reorder", id: row.id, order: row.order });
          } else {
            this.forget(row.id);
            rows.set(row.id, row);
            if (mode === "merge") this.sendHistory(row, false);
          }
        }
        if (mode === "merge") return;
        const from = mode === "range" && page.hasOlder ? (page.rows.map((r) => r.order).sort()[0] ?? null) : null;
        for (const [id, item] of this.live) {
          if (
            item.seq > start ||
            (item.row.state === "streaming" && (owner || page.open?.includes(item.row.turnId ?? "")))
          )
            rows.set(id, item.row);
          else if (!rows.has(id)) this.forget(id);
        }
        for (const row of this.pending.values()) rows.set(row.id, row);
        this.replay = [];
        this.bytes = 0;
        this.emit({ type: "reset-begin", from, hasOlder: page.hasOlder, olderCursor: page.olderCursor }, true);
        for (const row of rows.values()) this.sendHistory(row, true);
        // Only the first reset can reference the snapshot supplied at subscribe time.
        if (this.cached) this.cached = [];
        this.emit({ type: "reset-end" }, true);
        this.initialized = true;
      })
      .catch(() => {
        if (!this.abort.signal.aborted)
          transmit(this.socket, {
            type: "error",
            code: "unavailable",
            message: "Could not read conversation history.",
          });
      })
      .finally(() => {
        this.readingInitial = false;
      });
  }
}
