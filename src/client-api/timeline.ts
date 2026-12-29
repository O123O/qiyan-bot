import { randomUUID } from "node:crypto";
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
export type Pending = Map<string, Row>;
const maxBytes = 2 * 1024 * 1024;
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
  private liveBytes = 0;
  private reads = Promise.resolve();
  private traces = Promise.resolve();
  private arrival = 0;
  private initialized = false;
  constructor(
    readonly target: Target,
    private deps: WebServerOptions,
    readonly pending: Pending,
    readonly valid: () => boolean,
    private acknowledge: (clientId: string) => void,
  ) {}

  close() {
    clearTimeout(this.expiry);
    this.abort.abort();
    this.socket = undefined;
  }
  attach(socket: WebSocket, after?: number) {
    clearTimeout(this.expiry);
    this.socket = socket;
    const subscriptionId = this.subscriptionId;
    transmit(socket, { type: "subscribed", subscriptionId, conversation: this.target.conversation });
    this.state();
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
        };
      if (tasks.schedules) state.schedule = { count: tasks.schedules, nextAt: tasks.nextScheduledAt };
    }
    transmit(this.socket, state);
  }
  // Only operations after the most recent reset can be replayed. A client which
  // lost part of a reset needs a new snapshot, never a suffix of that reset.
  private emit(op: Payload<Op>, reset = false) {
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
  private durable(row: Row) {
    const commentary = /^assistant-commentary:[^:]+:(.+)$/.exec(row.id);
    if (commentary && this.live.has("a:" + commentary[1])) this.remove("a:" + commentary[1]);
    const turn = /^assistant:([^:]+)$/.exec(row.id)?.[1];
    if (turn)
      for (const item of this.live.values()) {
        if (item.phase === "final_answer" && item.row.turnId === turn) this.remove(item.row.id);
      }
  }
  message(row: Row) {
    this.durable(row);
    this.put(row);
    this.remember(row);
  }
  worker(event: WorkerChatEvent) {
    if (event.kind === "stream-discontinuity") {
      this.live.clear();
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
    const id =
      (user ? (user.selfStarted ? "e:" : "u:") : "a:") + ("itemId" in event ? event.itemId : event.item.id);
    const old = this.live.get(id);
    const done = event.kind === "item-completed";
    if (old?.row.state === "complete" && !done) return;
    const at = old?.row.at ?? (!owner && "atMs" in event ? event.atMs : undefined) ?? Date.now();
    const previous = old?.row.body ?? "";
    const text = item?.text ?? "";
    const body = delta !== undefined ? previous + delta : !done && previous.length > text.length ? previous : text;
    const row: Row = {
      id,
      body,
      at,
      order: old?.row.order ?? (owner ? ownerOrder(at, id) : "z" + width(++this.arrival)),
      role: user ? (user.selfStarted ? "notice" : "you") : "agent",
      turnId: event.turnId,
      state: done ? "complete" : "streaming",
      clientId: user?.clientId ?? old?.row.clientId,
    };
    if (Buffer.byteLength(row.body) > 256 * 1024)
      row.body =
        "[Earlier output truncated]\n" +
        Buffer.from(body)
          .subarray(-192 * 1024)
          .toString();
    if (old && delta !== undefined && row.body === body) this.emit({ type: "append", id, text: delta });
    else this.put(row);
    this.remember(row, item?.type === "agent-message" ? (item.phase ?? old?.phase) : old?.phase);
  }
  private async page(limit: number, before?: string): Promise<Page & { open?: string[] }> {
    if (!this.valid()) throw new Error("stale");
    const { endpoint, thread, conversation } = this.target;
    if (conversation.kind === "qiyan") {
      if (before !== undefined && !/^\d+$/.test(before)) throw new Error("cursor is stale");
      const page = assistantTranscript(this.deps.reads, limit, before === undefined ? undefined : Number(before));
      const oldest = page.messages[0]?.at;
      return {
        hasOlder: page.hasOlder,
        olderCursor: page.hasOlder && oldest ? String(oldest - 1) : null,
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
    return {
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
  }
  older(limit: number, before: string) {
    const read = this.reads.then(async () => {
      const { rows, hasOlder, olderCursor } = await this.page(limit, before);
      return { rows, hasOlder, olderCursor };
    });
    this.reads = read.then(
      () => {},
      () => {},
    );
    return read;
  }
  trace(turn: string) {
    const read = this.traces.then(async () => {
      if (!this.valid()) throw new Error("stale");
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
    this.traces = read.then(
      () => {},
      () => {},
    );
    return read;
  }
  refresh(mode: "full" | "range" | "merge") {
    this.reads = this.reads
      .then(async () => {
        const start = this.seq;
        const page = await this.page(20);
        if (!this.valid()) return;
        const rows = new Map<string, Row>();
        const owner = this.target.conversation.kind === "qiyan";
        for (const row of page.rows) {
          if (owner) this.durable(row);
          else if (row.role === "you") {
            const match =
              row.clientId ??
              [...this.pending.values()].find(
                (p) => p.body.trim() === row.body.trim() && (row.at ?? 0) >= (p.at ?? 0) - 60000,
              )?.clientId;
            if (match && this.pending.has(match)) this.acknowledge(match);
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
            if (mode === "merge") this.put(row);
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
        for (const row of rows.values()) this.emit({ type: "upsert", row }, true);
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
      });
  }
}
