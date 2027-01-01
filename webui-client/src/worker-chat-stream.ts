export type WorkerProvider = "codex" | "claude" | string;

// A row's place in its native record, as the history reader orders it. Live-only rows have none
// until a history page carries them. Keep their place relative to rows already seen live.
export type WorkerRowPosition = readonly [completedAt: number, turnOrder: number, itemOrder: number];

export interface WorkerChatMessage {
  id: string;
  turnId: string;
  body: string;
  completedAt: number;
  terminalStatus: string;
  // "event": a prompt neither you nor the worker wrote (another session's message, a scheduled
  // wake-up, mypi's own report). Shown as a notice. Pi streams these live; Claude only in history.
  role: "you" | "worker" | "event";
  clientId?: string;
  phase?: string;
  streaming: boolean;
  optimistic: boolean;
  // The live seq that last wrote this row's content; 0 when a history page wrote it. A page read
  // that began before this seq is older than the row and must not overwrite it.
  seq: number;
  pos?: WorkerRowPosition;
  // Read from a page older than the newest. A newest page's range is decided by position, and an
  // older page's rows are not always ordered by it (Codex pages by byte offset, sorted by time), so
  // only a full reset removes them.
  older?: true;
  arrival: number;
}

export type WorkerChatItem =
  // selfStarted: a prompt neither you nor the worker wrote (mypi's own message); shown as a notice.
  | { type: "user-message"; id: string; clientId?: string; selfStarted?: true; text: string }
  | { type: "agent-message"; id: string; text: string; phase?: string };

export type WorkerChatEvent =
  | { kind: "stream-discontinuity" }
  | { kind: "turn-started"; turnId: string; status?: string }
  | { kind: "turn-completed"; turnId: string; status?: string }
  | { kind: "item-started" | "item-completed"; turnId: string; item: WorkerChatItem; atMs?: number }
  | { kind: "agent-message-delta"; turnId: string; itemId: string; delta: string };

// State, not history: only the newest means anything. Sent outside the numbered stream and re-sent
// by the server on every (re)subscribe.
export interface WorkerTasks {
  background: number;
  subagents: number;
  descriptions: string[];
  agents?: { description?: string; model?: string }[];
}

export type WorkerStateEvent =
  // Claude's own background work, shown as a live indicator beside the composer rather
  // than as conversation. Providers that report none simply never send this.
  // `schedules`/`nextScheduledAt`: prompts the worker scheduled for itself, and when the next is due.
  | (WorkerTasks & { kind: "tasks-updated"; schedules?: number; nextScheduledAt?: number })
  | { kind: "status-updated"; turnId: string; text: string; atMs?: number };

export interface WorkerEventEnvelope {
  type: "worker/event";
  nickname: string;
  requestId: string;
  subscriptionId: string;
  streamId: string;
  seq: number;
  // A replayed entry that coalesced several deltas stands for every seq from firstSeq to seq.
  firstSeq?: number;
  event: WorkerChatEvent;
}

export interface WorkerStateEnvelope {
  type: "worker/state";
  nickname: string;
  requestId: string;
  subscriptionId: string;
  event: WorkerStateEvent;
}

export interface WorkerPendingEnvelope {
  type: "worker/pending";
  nickname: string;
  requestId: string;
  subscriptionId: string;
  clientId: string;
  message?: { body: string; at: number };
}

export interface WorkerSnapshot {
  messages: Array<{
    id: string;
    turnId: string;
    body: string;
    completedAt: number;
    terminalStatus: string;
    role?: "you" | "event";
    clientId?: string;
    phase?: string;
    turnOrder?: number;
    itemOrder?: number;
  }>;
  // The subscription's seq when the server began this read (0: unknown, so every live row wins).
  atSeq?: number;
  hasOlder: boolean;
  nextCursor?: string;
  openTurnIds: string[];
  terminalTurnIds: string[];
}

export interface WorkerStreamState {
  nickname: string;
  mappingId: string;
  provider: WorkerProvider;
  requestId: string;
  subscriptionId?: string;
  sharedPending?: boolean;
  lastSeq: number;
  // Rows in display order. The next history merge uses this order for rows outside its page.
  messages: WorkerChatMessage[];
  arrivals: number;
  // The newest page must be (re)read: a new subscription, a replay gap or a stream discontinuity.
  reloadPending: boolean;
  // The next newest page replaces the rows in the range it covers instead of merging into them,
  // because events were missed and rows they would have changed or removed cannot be trusted.
  replacePending: boolean;
  // ...and replaces every row, older pages included: after a new subscription or a discontinuity
  // the runtime may key the same messages differently (a Cursor run re-keyed before a restart).
  replaceAll: boolean;
  // Events were missed since the newest read in flight began: that page cannot do the replacing.
  // Not set by a completed turn, whose read is owed but which missed nothing.
  missedDuringRead: boolean;
  // Newest reads that failed in a row. Retried up to MAX_RELOAD_FAILURES, then left to the next
  // subscribe, gap or completed turn.
  reloadFailures: number;
  // Live count of the work Claude started for itself. Session-scoped, not turn-scoped: it
  // outlives the turn that began it, so it is not part of the message list.
  tasks?: WorkerTasks;
  // Prompts the worker scheduled for itself: between them it is waiting, not stopped.
  schedule?: { count: number; nextAt?: number };
  // What the worker says it is doing right now, and which turn is saying it. ONE line, replaced
  // each time. Not in `messages`, because it is not one: nothing stores it or reloads it.
  status?: { turnId: string; text: string; atMs: number };
  historyInFlight: boolean;
  historyLoaded: boolean;
  hasOlder: boolean;
  olderCursor: string | undefined;
}

const MAX_ACTIVE_MESSAGES = 1_000;
const MAX_RELOAD_FAILURES = 3;
const MAX_ACTIVE_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_MESSAGE_BODY_BYTES = 512 * 1024;
const LIVE_TRUNCATION_MARKER = "[earlier live output truncated by Web UI]\n";
const utf8Bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

// A live item's message id. History readers must produce the same id for the same item: that is
// the parity contract (docs/development/webui-single-timeline-design.md §1), pinned per provider.
// The turn is NOT part of it: providers attribute a message to different turns live and on reload
// (a Claude reply to a prompt it raised itself), and every item id is already unique in its thread.
export function workerItemMessageId(role: WorkerChatMessage["role"], itemId: string): string {
  return `${role === "you" ? "u" : role === "event" ? "e" : "a"}:${itemId}`;
}

// Opening a panel, or renewing the request for the one already open (a reconnected socket, a
// sessions update). The same worker under the same mapping keeps its rows and seq, so the
// subscribe can ask to resume; anything else starts empty.
export function beginWorkerSubscription(
  nickname: string,
  provider: WorkerProvider,
  requestId: string,
  mappingId = "",
  previous?: WorkerStreamState | null,
): WorkerStreamState {
  if (previous && previous.nickname === nickname && previous.mappingId === mappingId) {
    return { ...previous, requestId, historyInFlight: false };
  }
  return {
    nickname, mappingId, provider, requestId, lastSeq: 0, messages: [], arrivals: 0,
    reloadPending: false, replacePending: false, replaceAll: false, missedDuringRead: false, reloadFailures: 0,
    historyInFlight: false, historyLoaded: false, hasOlder: false, olderCursor: undefined,
  };
}

export function acknowledgeWorkerSubscription(
  state: WorkerStreamState,
  subscriptionId: string,
  mappingId = state.mappingId,
  replay: { resumed?: boolean; replayGap?: boolean; latestSeq?: number; sharedPending?: boolean } = {},
): WorkerStreamState {
  // The server re-sends the current status line and task counts after this reply; whatever the
  // panel held may have ended while it was away.
  const { status: _status, tasks: _tasks, schedule: _schedule, ...base } = state;
  // A reconnect can miss a withdrawal, even when the sequenced transcript has no gap.
  // Servers that own the queue always resend the outstanding rows after subscribing.
  if (replay.sharedPending) {
    base.sharedPending = true;
    base.messages = state.messages.filter((message) => !message.optimistic);
  } else delete base.sharedPending;
  if (mappingId !== state.mappingId) {
    return {
      ...base, mappingId, subscriptionId, lastSeq: 0, messages: [],
      reloadPending: true, replacePending: false, replaceAll: false, missedDuringRead: true, reloadFailures: 0,
      historyInFlight: false, historyLoaded: false, hasOlder: false, olderCursor: undefined,
    };
  }
  if (replay.resumed && !replay.replayGap) return { ...base, subscriptionId };
  if (replay.resumed) {
    return { ...base, subscriptionId, lastSeq: replay.latestSeq ?? state.lastSeq, reloadPending: true, replacePending: true, missedDuringRead: true };
  }
  // A new subscription numbers from 1 again: no seq this panel holds means anything against it.
  return {
    ...base, subscriptionId, lastSeq: 0,
    messages: base.messages.map((message) => message.seq === 0 ? message : { ...message, seq: 0 }),
    reloadPending: true, replacePending: true, replaceAll: true, missedDuringRead: true,
  };
}

export function beginWorkerHistory(state: WorkerStreamState, newest: boolean): { state: WorkerStreamState; started: boolean } {
  if (state.historyInFlight) return { state, started: false };
  return { state: { ...state, historyInFlight: true, ...(newest ? { reloadPending: false, missedDuringRead: false } : {}) }, started: true };
}

// A read that failed. A failed newest read is still owed, and is retried a bounded number of times.
export function failWorkerHistory(state: WorkerStreamState, newest: boolean): WorkerStreamState {
  if (!newest) return { ...state, historyInFlight: false };
  const reloadFailures = state.reloadFailures + 1;
  return { ...state, historyInFlight: false, reloadFailures, reloadPending: state.reloadPending || reloadFailures < MAX_RELOAD_FAILURES };
}

// A paging cursor the server can no longer honour (the window it pinned has moved). Forget it,
// so the newest page the caller reads next installs a fresh one.
export function resetWorkerHistory(state: WorkerStreamState): WorkerStreamState {
  return { ...state, historyInFlight: false, historyLoaded: false, olderCursor: undefined };
}

export function addOptimisticWorkerMessage(state: WorkerStreamState, clientId: string, body: string, at: number): WorkerStreamState {
  const arrivals = state.arrivals + 1;
  const message: WorkerChatMessage = {
    id: `optimistic:${clientId}`, turnId: "", body, completedAt: at, terminalStatus: "",
    role: "you", clientId, streaming: false, optimistic: true, seq: 0, arrival: arrivals,
  };
  const messages = state.messages.filter((candidate) => candidate.clientId !== clientId);
  return { ...state, arrivals, messages: capMessages([...messages, message]) };
}

export function receiveWorkerPending(state: WorkerStreamState, envelope: WorkerPendingEnvelope): WorkerStreamState {
  if (envelope.nickname !== state.nickname || envelope.requestId !== state.requestId
    || envelope.subscriptionId !== state.subscriptionId) return state;
  const { clientId, message } = envelope;
  if (!message) return removeOptimisticWorkerMessage(state, clientId);
  // Either the sending tab already drew its bubble or a history read confirmed the ID.
  if (state.messages.some((row) => row.clientId === clientId)) return state;
  return addOptimisticWorkerMessage(state, clientId, message.body, message.at);
}

export function removeOptimisticWorkerMessage(state: WorkerStreamState, clientId: string): WorkerStreamState {
  return { ...state, messages: state.messages.filter((message) => !(message.optimistic && message.clientId === clientId)) };
}

// A message sent from this tab that the worker has not taken in yet. The panel holds one worker
// at a time and starts another one empty, so the pending bubble would vanish on a switch away and
// back, then reappear only once the worker consumed it. The owner keeps these per worker and puts
// back whichever the timeline does not yet show as delivered.
export interface PendingWorkerSend { clientId: string; body: string; at: number }

export function workerPendingKey(nickname: string, mappingId: string): string {
  return `${nickname}\u0000${mappingId}`;
}

// How far a delivered row's time may precede the send that matches it by text (the two clocks
// differ). Only for rows that came back without the send's client id.
const PENDING_TEXT_MATCH_SKEW_MS = 60_000;

export function reconcilePendingSends(
  state: WorkerStreamState,
  pending: readonly PendingWorkerSend[],
): { state: WorkerStreamState; pending: PendingWorkerSend[] } {
  if (pending.length === 0) return { state, pending: [] };
  const claimed = new Set<string>();
  const delivered = (send: PendingWorkerSend): boolean => {
    const byId = state.messages.find((message) => !message.optimistic && message.clientId === send.clientId);
    if (byId) { claimed.add(byId.id); return true; }
    const body = send.body.trim();
    const byText = state.messages.find((message) => !message.optimistic && message.role === "you" && !message.clientId
      && !claimed.has(message.id) && message.body.trim() === body && message.completedAt >= send.at - PENDING_TEXT_MATCH_SKEW_MS);
    if (byText) { claimed.add(byText.id); return true; }
    return false;
  };
  const still = pending.filter((send) => !delivered(send));
  let next = state;
  for (const send of still) {
    if (!next.messages.some((message) => message.optimistic && message.clientId === send.clientId)) {
      next = addOptimisticWorkerMessage(next, send.clientId, send.body, send.at);
    }
  }
  return { state: next, pending: still };
}

function comparePosition(left: WorkerRowPosition, right: WorkerRowPosition): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function orderMessages(messages: WorkerChatMessage[], previousArrivals: number): WorkerChatMessage[] {
  // A partial history page positions only the end of a long live turn. Keep the
  // unpositioned prefix ahead of every previously visible row that followed it.
  // In particular, a queued send may have moved to a later turn in history.
  const positioned = messages.filter(m => m.pos);
  positioned.sort((a, b) => comparePosition(a.pos!, b.pos!) || a.arrival - b.arrival);
  const rank = new Map(positioned.map((message, index) => [message, index]));
  const before: WorkerChatMessage[][] = Array.from({ length: positioned.length + 1 }, () => []);
  let anchor = positioned.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (!message.pos) before[anchor]!.push(message);
    // Rows first discovered by this read have no prior display order.
    else if (message.arrival <= previousArrivals) anchor = Math.min(anchor, rank.get(message)!);
  }
  const ordered: WorkerChatMessage[] = [];
  for (const [i, message] of positioned.entries()) ordered.push(...before[i]!.reverse(), message);
  return ordered.concat(before[positioned.length]!.reverse());
}

function capMessages(messages: WorkerChatMessage[]): WorkerChatMessage[] {
  const retained: WorkerChatMessage[] = [];
  let bytes = 0;
  for (let index = messages.length - 1; index >= 0 && retained.length < MAX_ACTIVE_MESSAGES; index -= 1) {
    const message = capMessageBody(messages[index]!);
    const nextBytes = utf8Bytes(message);
    if (bytes + nextBytes > MAX_ACTIVE_MESSAGE_BYTES) break;
    retained.unshift(message);
    bytes += nextBytes;
  }
  return retained;
}

function capMessageBody(message: WorkerChatMessage): WorkerChatMessage {
  const encoded = new TextEncoder().encode(message.body);
  if (encoded.byteLength <= MAX_ACTIVE_MESSAGE_BODY_BYTES) return message;
  const markerBytes = new TextEncoder().encode(LIVE_TRUNCATION_MARKER).byteLength;
  const tail = encoded.subarray(encoded.byteLength - (MAX_ACTIVE_MESSAGE_BODY_BYTES - markerBytes));
  return { ...message, body: LIVE_TRUNCATION_MARKER + new TextDecoder().decode(tail) };
}

function applyEvent(state: WorkerStreamState, event: WorkerChatEvent, seq: number): WorkerStreamState {
  if (event.kind === "stream-discontinuity") return { ...state, reloadPending: true, replacePending: true, replaceAll: true, missedDuringRead: true };
  if (event.kind === "turn-started") return state;
  if (event.kind === "turn-completed") {
    const terminalStatus = event.status ?? "completed";
    // The status line dies with its turn. Leaving it up would show a finished worker still
    // "analyzing the mismatch script", which is worse than showing nothing.
    const { status: _ended, ...withoutStatus } = state;
    // A message the turn ended in the middle of is not still streaming. One newest read (merge,
    // not replace) then brings what only the record has: a self-raised prompt, a follow-up run.
    return {
      ...(state.status?.turnId === event.turnId ? withoutStatus : state),
      messages: state.messages.map((message) => message.turnId === event.turnId ? { ...message, terminalStatus, streaming: false } : message),
      reloadPending: true, reloadFailures: 0,
    };
  }
  if (event.kind === "agent-message-delta") {
    const id = workerItemMessageId("worker", event.itemId);
    const index = state.messages.findIndex((message) => message.id === id);
    const existing = index < 0 ? undefined : state.messages[index]!;
    // A complete row is never reopened by a delta replayed or delivered late.
    if (existing && !existing.streaming) return state;
    if (existing) {
      const messages = [...state.messages];
      messages[index] = capMessageBody({ ...existing, body: existing.body + event.delta, seq });
      return { ...state, messages };
    }
    const arrivals = state.arrivals + 1;
    const message: WorkerChatMessage = {
      id, turnId: event.turnId, body: event.delta, completedAt: Date.now(), terminalStatus: "", role: "worker",
      streaming: true, optimistic: false, seq, arrival: arrivals,
    };
    return { ...state, arrivals, messages: capMessages([...state.messages, message]) };
  }

  const completed = event.kind === "item-completed";
  const role = event.item.type !== "user-message" ? "worker" as const
    : event.item.selfStarted ? "event" as const : "you" as const;
  const id = workerItemMessageId(role, event.item.id);
  const clientId = event.item.type === "user-message" ? event.item.clientId : undefined;
  // The exact key, else the pending send this row acknowledges. Nothing else matches.
  let index = state.messages.findIndex((message) => message.id === id);
  if (index < 0 && clientId) index = state.messages.findIndex((message) => message.clientId === clientId && message.role === role);
  const existing = index < 0 ? undefined : state.messages[index]!;
  if (!completed && existing && !existing.streaming && !existing.optimistic) return state;
  const phase = event.item.type === "agent-message" ? event.item.phase ?? existing?.phase : undefined;
  const resolvedClientId = clientId ?? existing?.clientId;
  // A started item carries what the worker has said so far; deltas may already have said more.
  const body = !completed && existing?.streaming && existing.body.length > event.item.text.length ? existing.body : event.item.text;
  const arrivals = existing ? state.arrivals : state.arrivals + 1;
  const message: WorkerChatMessage = {
    id, turnId: event.turnId, body,
    completedAt: existing && !existing.optimistic && existing.completedAt ? existing.completedAt : event.atMs ?? Date.now(),
    terminalStatus: existing?.terminalStatus ?? "",
    role, ...(resolvedClientId ? { clientId: resolvedClientId } : {}), ...(phase ? { phase } : {}),
    streaming: !completed, optimistic: false, seq,
    ...(existing?.pos ? { pos: existing.pos } : {}),
    arrival: existing?.arrival ?? arrivals,
  };
  let messages: WorkerChatMessage[];
  if (existing) {
    messages = [...state.messages];
    messages[index] = message;
    // A row keyed by id may still have its pending send beside it.
    if (clientId) messages = messages.filter((candidate, at) => at === index || candidate.clientId !== clientId || candidate.role !== role);
  } else {
    messages = [...state.messages, message];
  }
  return { ...state, arrivals, messages: capMessages(messages) };
}

export function receiveWorkerEvent(state: WorkerStreamState, envelope: WorkerEventEnvelope): WorkerStreamState {
  if (envelope.nickname !== state.nickname || envelope.requestId !== state.requestId
    || envelope.subscriptionId !== state.subscriptionId || envelope.streamId !== state.subscriptionId
    || !Number.isSafeInteger(envelope.seq) || envelope.seq <= 0 || envelope.seq <= state.lastSeq) return state;
  const next = applyEvent(state, envelope.event, envelope.seq);
  // A skipped seq is an event this panel will never see: read the newest page and trust it.
  const first = Number.isSafeInteger(envelope.firstSeq) && envelope.firstSeq! <= envelope.seq ? envelope.firstSeq! : envelope.seq;
  const gap = state.lastSeq > 0 && first !== state.lastSeq + 1;
  return gap
    ? { ...next, lastSeq: envelope.seq, reloadPending: true, replacePending: true, missedDuringRead: true }
    : { ...next, lastSeq: envelope.seq };
}

export function receiveWorkerState(state: WorkerStreamState, envelope: WorkerStateEnvelope): WorkerStreamState {
  if (envelope.nickname !== state.nickname || envelope.requestId !== state.requestId
    || envelope.subscriptionId !== state.subscriptionId) return state;
  const event = envelope.event;
  if (event.kind === "status-updated") {
    return { ...state, status: { turnId: event.turnId, text: event.text, atMs: event.atMs ?? Date.now() } };
  }
  // An empty set clears the indicator rather than leaving a stale "1 subagent running".
  const { tasks: _tasks, schedule: _schedule, ...rest } = state;
  return {
    ...rest,
    ...(event.background === 0 && event.subagents === 0 ? {} : {
      tasks: { background: event.background, subagents: event.subagents, descriptions: event.descriptions,
        ...(event.agents ? { agents: event.agents } : {}) },
    }),
    ...(event.schedules === undefined || event.schedules <= 0 ? {} : {
      schedule: { count: event.schedules, ...(event.nextScheduledAt === undefined ? {} : { nextAt: event.nextScheduledAt }) },
    }),
  };
}

// A history page. `before` is undefined for the newest page.
export function applyWorkerSnapshot(state: WorkerStreamState, snapshot: WorkerSnapshot, before?: string): WorkerStreamState {
  const newest = before === undefined;
  const atSeq = Number.isSafeInteger(snapshot.atSeq) ? snapshot.atSeq! : 0;
  const open = new Set(snapshot.openTurnIds);
  // Replace only if nothing went missing again while this page was read: that page predates the
  // new gap, and the next read will do the replacing.
  const replacing = newest && state.replacePending && !state.missedDuringRead;
  const replaceAll = replacing && state.replaceAll;
  let messages = [...state.messages];
  let arrivals = state.arrivals;
  const covered = new Set<string>();
  let rangeStart: WorkerRowPosition | undefined;
  for (const row of snapshot.messages) {
    const role = row.role === "you" || row.role === "event" ? row.role : "worker" as const;
    const pos: WorkerRowPosition = [row.completedAt || 0, row.turnOrder ?? 0, row.itemOrder ?? 0];
    if (!rangeStart || comparePosition(pos, rangeStart) < 0) rangeStart = pos;
    let index = messages.findIndex((message) => message.id === row.id);
    if (index < 0 && row.clientId) index = messages.findIndex((message) => message.clientId === row.clientId && message.role === role);
    const existing = index < 0 ? undefined : messages[index]!;
    let message: WorkerChatMessage;
    if (existing && !existing.optimistic && existing.seq > atSeq) {
      // The panel heard about this row after the read began: its content is newer than the page's.
      message = { ...existing, id: row.id, pos, completedAt: row.completedAt || existing.completedAt };
      if (newest) delete message.older;
    } else {
      if (!existing) arrivals += 1;
      message = {
        id: row.id, turnId: row.turnId, body: row.body, completedAt: row.completedAt,
        terminalStatus: open.has(row.turnId) ? existing?.terminalStatus ?? "" : row.terminalStatus,
        role, ...(row.clientId ? { clientId: row.clientId } : {}), ...(row.phase ? { phase: row.phase } : {}),
        streaming: false, optimistic: false, seq: 0, pos, ...(newest ? {} : { older: true as const }), arrival: existing?.arrival ?? arrivals,
      };
    }
    covered.add(message.id);
    if (existing) {
      messages[index] = message;
      if (row.clientId) messages = messages.filter((candidate, at) => at === index || candidate.clientId !== row.clientId || candidate.role !== role);
    } else {
      messages.push(message);
    }
  }
  if (replacing) {
    // The page is the truth for its range: rows in it that the page lacks are gone (a rollback, a
    // live row never written), and live-only rows the panel heard of before the read began would be
    // in it if they had been kept. Rows older than the range -- pages scrolled back to -- stay,
    // unless the whole timeline is being replaced.
    const start = snapshot.hasOlder && !replaceAll ? rangeStart : undefined;
    messages = messages.filter((message) => {
      if (covered.has(message.id) || message.optimistic || message.seq > atSeq) return true;
      if (message.pos) return start !== undefined && (Boolean(message.older) || comparePosition(message.pos, start) < 0);
      // A message still streaming in a turn still running may not be written yet; dropping it
      // would restart it from the next delta.
      return message.streaming && message.seq > 0 && open.has(message.turnId);
    });
  }
  // A gap can discard live-only rows outside the newest page. Restart paging at
  // its boundary so scrolling can recover them even if we previously hit the top.
  const resetCursor = !state.historyLoaded || !newest || replacing;
  // A status line whose turn the replacing page shows finished lost its turn-completed.
  const { status: _ended, ...withoutStatus } = state;
  const base = replacing && state.status && snapshot.terminalTurnIds.includes(state.status.turnId) ? withoutStatus : state;
  return {
    ...base, arrivals, messages: capMessages(orderMessages(messages, state.arrivals)),
    replacePending: replacing ? false : state.replacePending,
    replaceAll: replacing ? false : state.replaceAll,
    reloadFailures: newest ? 0 : state.reloadFailures,
    historyInFlight: false, historyLoaded: true,
    hasOlder: resetCursor ? snapshot.hasOlder : state.hasOlder,
    olderCursor: resetCursor ? snapshot.nextCursor : state.olderCursor,
  };
}
