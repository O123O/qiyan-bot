import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  acknowledgeWorkerSubscription,
  addOptimisticWorkerMessage,
  applyWorkerSnapshot,
  beginWorkerHistory,
  beginWorkerSubscription,
  failWorkerHistory,
  receiveWorkerEvent,
  receiveWorkerPending,
  receiveWorkerState,
  reconcilePendingSends,
  removeOptimisticWorkerMessage,
  resetWorkerHistory,
  type WorkerEventEnvelope,
  type WorkerSnapshot,
  type WorkerStateEvent,
  type WorkerStreamState,
} from "../../webui-client/src/worker-chat-stream.ts";

const ids = { nickname: "worker", requestId: "11111111-1111-4111-8111-111111111111", subscriptionId: "22222222-2222-4222-8222-222222222222" };
let sequence = 0;
const envelope = (event: WorkerEventEnvelope["event"], override: Partial<WorkerEventEnvelope> = {}): WorkerEventEnvelope => ({
  type: "worker/event", ...ids, streamId: override.subscriptionId ?? ids.subscriptionId, seq: ++sequence, event, ...override,
});
const stateEvent = (event: WorkerStateEvent) => ({ type: "worker/state" as const, ...ids, event });
// A panel whose subscription is acknowledged and whose first newest page has been applied.
const opened = (provider = "codex", page: Partial<WorkerSnapshot> = {}): WorkerStreamState => {
  sequence = 0;
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", provider, ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  return applyWorkerSnapshot(state, snapshot([], page));
};
const snapshot = (messages: WorkerSnapshot["messages"], page: Partial<WorkerSnapshot> = {}): WorkerSnapshot => ({
  messages, hasOlder: false, openTurnIds: [], terminalTurnIds: [], ...page,
});
const row = (id: string, completedAt: number, override: Partial<WorkerSnapshot["messages"][number]> = {}): WorkerSnapshot["messages"][number] => ({
  id, turnId: "turn", body: id, completedAt, terminalStatus: "completed", turnOrder: 0, itemOrder: 0, ...override,
});
const view = (state: WorkerStreamState) => state.messages.map((message) => [message.id, message.body]);

test("a live owner item acknowledges its pending send by clientId", () => {
  let state = opened();
  state = addOptimisticWorkerMessage(state, "to:web:input", "hello", 1);
  state = receiveWorkerEvent(state, envelope({ kind: "item-started", turnId: "turn", atMs: 2, item: { type: "user-message", id: "u1", clientId: "to:web:input", text: "hello" } }));
  assert.deepEqual(state.messages.map((message) => [message.id, message.body, message.optimistic]), [["u:u1", "hello", false]]);
});

test("a history row acknowledges a pending send, and its live twin then updates that one row", () => {
  let state = opened();
  state = addOptimisticWorkerMessage(state, "to:web:input", "hello", 1);
  state = applyWorkerSnapshot(state, snapshot([row("u:u1", 2, { role: "you", clientId: "to:web:input", body: "hello" })]));
  assert.deepEqual(state.messages.map((message) => [message.id, message.optimistic]), [["u:u1", false]]);
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", atMs: 2, item: { type: "user-message", id: "u1", clientId: "to:web:input", text: "hello" } }));
  assert.deepEqual(view(state), [["u:u1", "hello"]]);
});

test("a pending send another row merely repeats the text of stays pending", () => {
  let state = opened("claude");
  state = addOptimisticWorkerMessage(state, "send-2", "same text", 10);
  state = applyWorkerSnapshot(state, snapshot([row("u:older", 5, { role: "you", clientId: "send-1", body: "same text" })]));
  assert.deepEqual(state.messages.map((message) => [message.id, message.optimistic]), [["u:older", false], ["optimistic:send-2", true]]);
});

test("a queued send is shown again when the panel comes back to its worker, until the worker takes it in", () => {
  const pending = [{ clientId: "to:web:queued", body: "next question", at: 10 }];
  // Switching away and back starts the worker's panel empty; the send it had not taken comes back.
  let back = reconcilePendingSends(opened("cursor", { messages: [row("u:old", 5, { role: "you", clientId: "to:web:old", body: "old" })] }), pending);
  assert.deepEqual(back.state.messages.map((message) => [message.id, message.optimistic]), [["u:old", false], ["optimistic:to:web:queued", true]]);
  assert.deepEqual(back.pending, pending);
  // Reconciling again does not add a second bubble.
  back = reconcilePendingSends(back.state, back.pending);
  assert.equal(back.state.messages.filter((message) => message.optimistic).length, 1);
  // Once a page shows it delivered, it is no longer pending and the bubble is the delivered row.
  const delivered = applyWorkerSnapshot(back.state, snapshot([row("u:new", 20, { role: "you", clientId: "to:web:queued", body: "next question" })]));
  const settled = reconcilePendingSends(delivered, back.pending);
  assert.deepEqual(settled.pending, []);
  assert.deepEqual(settled.state.messages.map((message) => [message.id, message.optimistic]), [["u:old", false], ["u:new", false]]);
});

test("a delivered row without the send's client id settles it by text, but an older repeat of the text does not", () => {
  const pending = [{ clientId: "to:web:a", body: "check", at: 100_000 }];
  const older = opened("cursor", { messages: [row("u:earlier", 10_000, { role: "you", body: "check" })] });
  assert.deepEqual(reconcilePendingSends(older, pending).pending, pending);
  const taken = opened("cursor", { messages: [row("u:run", 99_000, { role: "you", body: "check" })] });
  const settled = reconcilePendingSends(taken, pending);
  assert.deepEqual(settled.pending, []);
  assert.deepEqual(settled.state.messages.map((message) => message.id), ["u:run"]);
});

test("a rejected worker send removes only its optimistic echo", () => {
  let state = opened();
  state = addOptimisticWorkerMessage(state, "a", "first", 1);
  state = addOptimisticWorkerMessage(state, "b", "second", 2);
  state = removeOptimisticWorkerMessage(state, "a");
  assert.deepEqual(state.messages.map((message) => message.clientId), ["b"]);
});

test("a prompt the worker raised itself stays a notice live and on reload", () => {
  let state = opened("pi");
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "user-message", id: "t:custom:0", selfStarted: true, text: "report" } }));
  state = applyWorkerSnapshot(state, snapshot([row("e:t:custom:0", 3, { role: "event", body: "report" })]));
  assert.deepEqual(state.messages.map((message) => [message.id, message.role]), [["e:t:custom:0", "event"]]);
});

test("deltas accumulate into one row, completion replaces it, and a late delta never reopens it", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "hel" }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "lo" }));
  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming]), [["hello", true]]);
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "a1", text: "hello!", phase: "final_answer" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: " again" }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-started", turnId: "turn", item: { type: "agent-message", id: "a1", text: "" } }));
  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming, message.phase]), [["hello!", false, "final_answer"]]);
});

test("a started item does not shorten what the deltas already said", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "partial text" }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-started", turnId: "turn", item: { type: "agent-message", id: "a1", text: "" } }));
  assert.deepEqual(view(state), [["a:a1", "partial text"]]);
});

test("an oversized live delta keeps one bounded streaming row", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "big", delta: "x".repeat(600 * 1024) }));
  assert.equal(state.messages.length, 1);
  assert.ok(new TextEncoder().encode(state.messages[0]!.body).byteLength <= 512 * 1024);
  assert.match(state.messages[0]!.body, /^\[earlier live output truncated by Web UI\]/u);
});

test("rows sort by native position, live-only rows follow in arrival order, never by key or clock", () => {
  let state = opened();
  // Live rows stamped by a skewed remote clock: arrival, not time, orders them.
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t2", atMs: 900, item: { type: "agent-message", id: "x10", text: "first live" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t2", atMs: 100, item: { type: "agent-message", id: "x2", text: "second live" } }));
  state = applyWorkerSnapshot(state, snapshot([
    row("a:old2", 50, { turnOrder: 1, itemOrder: 1 }),
    row("a:old1", 50, { turnOrder: 1, itemOrder: 0 }),
  ]));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:old1", "a:old2", "a:x10", "a:x2"]);
  // A later page carries the live rows: they take its positions.
  state = applyWorkerSnapshot(state, snapshot([row("a:x2", 60), row("a:x10", 70)], { atSeq: state.lastSeq }));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:old1", "a:old2", "a:x2", "a:x10"]);
});

test("a turn longer than the newest page keeps its early live rows before the last prompt and reply", () => {
  let state = opened("codex", { messages: [row("a:previous", 1)] });
  const rows = Array.from({ length: 34 }, (_, i) => {
    const owner = i === 0 || i === 31;
    const item = owner
      ? { type: "user-message" as const, id: String(i), text: "prompt" }
      : { type: "agent-message" as const, id: String(i), text: "reply", phase: i === 33 ? "final_answer" : "commentary" };
    state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", atMs: 9000 - i, item }));
    return row((owner ? "u:" : "a:") + i, 10 + i, owner ? { role: "you" } : {});
  });
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn" }));
  const expected = state.messages.map((message) => message.id);
  state = beginWorkerHistory(state, true).state;
  const page = snapshot(rows.slice(-20), { atSeq: state.lastSeq, hasOlder: true, terminalTurnIds: ["turn"] });
  state = applyWorkerSnapshot(state, page);
  assert.deepEqual(state.messages.map((message) => message.id), expected);
  // A repeated read and a partial backfill must keep the same order, even with another turn live.
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "next", itemId: "next", delta: "new" }));
  state = applyWorkerSnapshot(state, page);
  state = applyWorkerSnapshot(state, snapshot(rows.slice(7, 14), { hasOlder: true }), "before");
  assert.deepEqual(state.messages.map((message) => message.id), [...expected, "a:next"]);
  state = applyWorkerSnapshot(state, snapshot(rows.slice(0, 7)), "earlier");
  assert.deepEqual(state.messages.map((message) => message.id), [...expected, "a:next"]);
});

test("a queued send moved to the next turn cannot carry earlier live rows below the reply", () => {
  let state = opened();
  const rows = Array.from({ length: 34 }, (_, i) => {
    if (i === 11) state = addOptimisticWorkerMessage(state, "queued", "next", 11);
    const item = { type: "agent-message" as const, id: String(i), text: "reply" };
    state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item }));
    return row("a:" + i, i + 1);
  });
  rows.push(row("u:q", 35, { role: "you", turnId: "next", clientId: "queued" }));
  state = applyWorkerSnapshot(state, snapshot(rows.slice(-20), { atSeq: state.lastSeq, hasOlder: true }));
  assert.deepEqual(state.messages.map(m => m.id), rows.map(m => m.id));
});

test("a gap after a long turn leaves a cursor for live rows outside the replacement page", () => {
  let state = opened();
  const rows = Array.from({ length: 34 }, (_, i) => {
    const item = { type: "agent-message" as const, id: String(i), text: "reply" };
    state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item }));
    return row("a:" + i, i + 1);
  });
  const page = () => snapshot(rows.slice(-20), { atSeq: state.lastSeq, hasOlder: true, nextCursor: "13" });
  state = applyWorkerSnapshot(state, page());
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "next" }, { seq: state.lastSeq + 2 }));
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, page());
  assert.equal(state.hasOlder, true);
  assert.equal(state.olderCursor, "13");
  state = applyWorkerSnapshot(state, snapshot(rows.slice(0, 14)), state.olderCursor);
  assert.deepEqual(state.messages.map(m => m.id), rows.map(m => m.id));
});

test("a page read before a live update does not overwrite it; one read after it does", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "streamed so far" }));
  const readStartedAt = state.lastSeq - 1;
  state = applyWorkerSnapshot(state, snapshot([row("a:a1", 5, { body: "streamed", terminalStatus: "inProgress" })], { atSeq: readStartedAt, openTurnIds: ["turn"] }));
  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming, Boolean(message.pos)]), [["streamed so far", true, true]]);
  state = applyWorkerSnapshot(state, snapshot([row("a:a1", 5, { body: "streamed so far, and done" })], { atSeq: state.lastSeq }));
  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming, message.terminalStatus]), [["streamed so far, and done", false, "completed"]]);
});

test("a page whose read joined another viewer's keeps every live row's content", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "a1", text: "live text" } }));
  state = applyWorkerSnapshot(state, snapshot([row("a:a1", 5, { body: "older text" })], { atSeq: 0 }));
  assert.deepEqual(view(state), [["a:a1", "live text"]]);
});

test("a live reply reloaded under another phase and turn is one row", () => {
  let state = opened("claude");
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "live-turn", item: { type: "agent-message", id: "uuid:0", text: "answer", phase: "commentary" } }));
  state = applyWorkerSnapshot(state, snapshot([row("a:uuid:0", 5, { turnId: "stored-turn", body: "answer", phase: "final_answer" })], { atSeq: state.lastSeq }));
  assert.deepEqual(state.messages.map((message) => [message.id, message.phase]), [["a:uuid:0", "final_answer"]]);
});

test("an open turn's rows keep the live terminal status a page has not caught up with", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "a1", text: "done" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn", status: "interrupted" }));
  state = applyWorkerSnapshot(state, snapshot([row("a:a1", 5, { body: "done", terminalStatus: "inProgress" })], { atSeq: state.lastSeq, openTurnIds: ["turn"] }));
  assert.equal(state.messages[0]!.terminalStatus, "interrupted");
});

test("a plain newest page merges and removes nothing", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "live", text: "not written yet" } }));
  state = applyWorkerSnapshot(state, snapshot([row("a:other", 5)], { atSeq: state.lastSeq }));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:other", "a:live"]);
});

test("a seq gap reads the newest page and replaces the range it covers", () => {
  let state = opened();
  state = applyWorkerSnapshot(state, snapshot([row("a:scrolled-back", 1)]), "cursor");
  state = applyWorkerSnapshot(state, snapshot([row("a:earlier", 9), row("a:rolled-back", 10), row("a:kept", 11)], { hasOlder: true }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "unwritten", text: "never stored" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "t", itemId: "writing", delta: "still going" }));
  state = addOptimisticWorkerMessage(state, "pending", "my send", 20);
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "t2" }, { seq: state.lastSeq + 3 }));
  assert.equal(state.reloadPending, true);
  assert.equal(state.replacePending, true);
  state = beginWorkerHistory(state, true).state;
  const atSeq = state.lastSeq;
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t2", item: { type: "agent-message", id: "after-read", text: "newer than the page" } }, { seq: atSeq + 1 }));
  state = applyWorkerSnapshot(state, snapshot([row("a:earlier", 9), row("a:kept", 11), row("a:new", 12)], { atSeq, hasOlder: true, openTurnIds: ["t"] }));
  assert.deepEqual(state.messages.map((message) => message.id), [
    "a:scrolled-back", "a:earlier", "a:kept", "a:new", "a:writing", "optimistic:pending", "a:after-read",
  ]);
  assert.equal(state.replacePending, false);
});

test("a gap during the read leaves the replace to the read it owes", () => {
  let state = opened();
  state = applyWorkerSnapshot(state, snapshot([row("a:one", 1)]));
  state = receiveWorkerEvent(state, envelope({ kind: "stream-discontinuity" }));
  state = beginWorkerHistory(state, true).state;
  assert.equal(state.reloadPending, false);
  state = receiveWorkerEvent(state, envelope({ kind: "stream-discontinuity" }));
  state = applyWorkerSnapshot(state, snapshot([], { atSeq: 1 }));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:one"]);
  assert.equal(state.reloadPending, true);
  assert.equal(state.replacePending, true);
});

test("stale, duplicate and foreign events are ignored", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "a", text: "one" } }, { seq: 1 }));
  const same = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "b", text: "dup" } }, { seq: 1 }));
  assert.equal(same, state);
  const foreign = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "c", text: "x" } }, { seq: 2, requestId: "other" }));
  assert.equal(foreign, state);
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "d", text: "two" } }, { seq: 2 }));
  assert.equal(state.reloadPending, false);
});

test("a resumed subscription keeps its rows and seq; a gap jumps the seq and owes a replace", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "a", text: "one" } }, { seq: 4 }));
  const renewed = beginWorkerSubscription("worker", "codex", "new-request", "", state);
  assert.equal(renewed.messages.length, 1);
  const resumed = acknowledgeWorkerSubscription(renewed, ids.subscriptionId, "", { resumed: true });
  assert.equal(resumed.lastSeq, 4);
  assert.equal(resumed.reloadPending, false);
  const gapped = acknowledgeWorkerSubscription(renewed, ids.subscriptionId, "", { resumed: true, replayGap: true, latestSeq: 40 });
  assert.equal(gapped.lastSeq, 40);
  assert.equal(gapped.reloadPending && gapped.replacePending, true);
});

test("a new subscription renumbers: no row's old seq outranks the next page", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "t", item: { type: "agent-message", id: "a", text: "live" } }, { seq: 9 }));
  state = acknowledgeWorkerSubscription(state, "33333333-3333-4333-8333-333333333333", "", { resumed: false });
  assert.equal(state.lastSeq, 0);
  assert.deepEqual(state.messages.map((message) => message.seq), [0]);
  assert.equal(state.reloadPending && state.replacePending, true);
  state = { ...state, subscriptionId: ids.subscriptionId };
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([row("a:a", 3, { body: "stored" })], { atSeq: 0 }));
  assert.deepEqual(view(state), [["a:a", "stored"]]);
});

test("another worker, or a new mapping, starts empty", () => {
  let state = opened();
  state = addOptimisticWorkerMessage(state, "pending", "hi", 1);
  assert.deepEqual(beginWorkerSubscription("other", "codex", "request", "", state).messages, []);
  const remapped = acknowledgeWorkerSubscription(state, ids.subscriptionId, "replacement", { resumed: true });
  assert.deepEqual(remapped.messages, []);
  assert.equal(remapped.reloadPending, true);
  assert.equal(remapped.historyLoaded, false);
});

test("status and task counts are state: replaced, cleared by their turn's end and by a resubscribe", () => {
  let state = opened("cursor");
  state = receiveWorkerState(state, stateEvent({ kind: "status-updated", turnId: "t", text: "reading", atMs: 1 }));
  state = receiveWorkerState(state, stateEvent({ kind: "status-updated", turnId: "t", text: "editing", atMs: 2 }));
  state = receiveWorkerState(state, stateEvent({ kind: "tasks-updated", background: 1, subagents: 2, descriptions: ["x"] }));
  assert.deepEqual(state.status, { turnId: "t", text: "editing", atMs: 2 });
  assert.equal(state.messages.length, 0, "never a message");
  assert.deepEqual(state.tasks, { background: 1, subagents: 2, descriptions: ["x"] });
  assert.equal(receiveWorkerState(state, { ...stateEvent({ kind: "status-updated", turnId: "t", text: "x" }), requestId: "other" }), state);
  const ended = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "t" }));
  assert.equal(ended.status, undefined);
  const otherTurn = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "older" }, { seq: state.lastSeq + 1 }));
  assert.equal(otherTurn.status?.text, "editing");
  const cleared = receiveWorkerState(state, stateEvent({ kind: "tasks-updated", background: 0, subagents: 0, descriptions: [] }));
  assert.equal("tasks" in cleared, false);
  const resubscribed = acknowledgeWorkerSubscription(state, ids.subscriptionId, "", { resumed: true });
  assert.equal(resubscribed.status, undefined);
  assert.equal(resubscribed.tasks, undefined);
});

test("a worker's scheduled prompts are state beside its task counts: set, replaced, cleared", () => {
  let state = opened("pi");
  state = receiveWorkerState(state, stateEvent({ kind: "tasks-updated", background: 0, subagents: 0, descriptions: [], schedules: 1, nextScheduledAt: 5_000 }));
  assert.deepEqual(state.schedule, { count: 1, nextAt: 5_000 });
  assert.equal(state.tasks, undefined, "no counts, no counts row");
  state = receiveWorkerState(state, stateEvent({ kind: "tasks-updated", background: 1, subagents: 0, descriptions: [], schedules: 2 }));
  assert.deepEqual(state.schedule, { count: 2 });
  assert.deepEqual(state.tasks, { background: 1, subagents: 0, descriptions: [] });
  const resubscribed = acknowledgeWorkerSubscription(state, ids.subscriptionId, "", { resumed: true });
  assert.equal(resubscribed.schedule, undefined, "re-sent by the server after a resubscribe");
  state = receiveWorkerState(state, stateEvent({ kind: "tasks-updated", background: 0, subagents: 0, descriptions: [] }));
  assert.equal("schedule" in state, false);
  assert.equal("tasks" in state, false);
});

test("older pages set the cursor; a later newest page keeps the one scrolled back to", () => {
  let state = opened("codex", { hasOlder: true, nextCursor: "c1" });
  assert.equal(state.olderCursor, "c1");
  state = applyWorkerSnapshot(state, snapshot([row("a:old", 1)], { hasOlder: true, nextCursor: "c2" }), "c1");
  assert.equal(state.olderCursor, "c2");
  state = applyWorkerSnapshot(state, snapshot([row("a:new", 9)], { hasOlder: true, nextCursor: "c1" }));
  assert.equal(state.olderCursor, "c2");
  state = resetWorkerHistory(state);
  assert.equal(state.olderCursor, undefined);
  state = applyWorkerSnapshot(state, snapshot([row("a:new", 9)], { hasOlder: true, nextCursor: "fresh" }));
  assert.equal(state.olderCursor, "fresh");
});

test("one history read at a time", () => {
  const state = beginWorkerHistory(opened(), false).state;
  assert.equal(beginWorkerHistory(state, true).started, false);
});

test("the selected panel resubscribes when its mapping identity changes", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  assert.match(source, /const selectedSession = selected === null \? assistantSession : sessions\.find\([^;]+\?\? null;/u);
  assert.match(source, /const selectedMappingId = selectedSession\?\.mappingId \?\? null;/u);
  assert.match(source, /\}, \[selected, selectedMappingId, subscribeWorker\]\);/u);
  assert.match(source, /active\?\.nickname === target && active\.mappingId === mappingId/u);
});

test("the panel reloads only on a subscribe, a gap or a dead cursor -- never on a timer", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /RECOVERY_RETRY_MS|scheduleCompletionReloads|Recovery|WorkerDraft/u);
  assert.match(source, /m\.type === "worker\/state"/u);
});

test("a turn's end stops its streaming rows and owes one merge-only newest read", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "cut", delta: "interrupted mid" }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn", status: "interrupted" }));
  assert.deepEqual(state.messages.map((message) => [message.streaming, message.terminalStatus]), [[false, "interrupted"]]);
  assert.equal(state.reloadPending, true);
  assert.equal(state.replacePending, false);
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([row("e:self", 9, { role: "event", body: "raised itself" })], { atSeq: state.lastSeq }));
  assert.deepEqual(state.messages.map((message) => message.id), ["e:self", "a:cut"], "merged, nothing removed");
});

test("a replace drops a streaming row whose turn the page shows finished", () => {
  let state = opened();
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "done", itemId: "cut", delta: "never written" }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "running", itemId: "live", delta: "still going" }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "x" }, { seq: state.lastSeq + 2 }));
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([], { atSeq: state.lastSeq, openTurnIds: ["running"], terminalTurnIds: ["done"] }));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:live"]);
});

test("a new subscription or a discontinuity replaces every row, older pages included", () => {
  let state = opened("cursor", { hasOlder: true, nextCursor: "c1" });
  state = applyWorkerSnapshot(state, snapshot([row("a:run-1:0", 1)], { hasOlder: true, nextCursor: "c2" }), "c1");
  state = applyWorkerSnapshot(state, snapshot([row("a:turn-9:0", 9)], { hasOlder: true, nextCursor: "c1" }));
  state = receiveWorkerEvent(state, envelope({ kind: "stream-discontinuity" }));
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([row("a:run-9:0", 9)], { atSeq: state.lastSeq, hasOlder: true, nextCursor: "fresh" }));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:run-9:0"]);
  assert.equal(state.olderCursor, "fresh", "paging restarts from the new page");
});

test("a range replace keeps rows from older pages even when their time sorts inside the range", () => {
  let state = opened("codex", { hasOlder: true, nextCursor: "c1" });
  // Codex pages by byte offset: an older page can hold a row completed after the newest page's first.
  state = applyWorkerSnapshot(state, snapshot([row("a:late-older", 50)], { hasOlder: false }), "c1");
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "x" }, { seq: 5 }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "y" }, { seq: 7 }));
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([row("a:new", 40), row("a:newer", 60)], { atSeq: 7, hasOlder: true }));
  assert.deepEqual(state.messages.map((message) => message.id), ["a:new", "a:late-older", "a:newer"]);
});

test("a failed newest read stays owed for a bounded number of retries", () => {
  let state = opened();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    state = beginWorkerHistory(state, true).state;
    state = failWorkerHistory(state, true);
    assert.equal(state.reloadPending, attempt < 3, `attempt ${attempt}`);
  }
  assert.equal(failWorkerHistory(beginWorkerHistory(state, false).state, false).reloadPending, false, "an older page is not retried");
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([]));
  assert.equal(state.reloadFailures, 0);
});

test("a replacing page clears a status line whose turn it shows finished", () => {
  let state = opened("cursor");
  state = receiveWorkerState(state, stateEvent({ kind: "status-updated", turnId: "t", text: "working", atMs: 1 }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "x" }, { seq: 3 }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "y" }, { seq: 5 }));
  state = applyWorkerSnapshot(beginWorkerHistory(state, true).state, snapshot([], { atSeq: 5, terminalTurnIds: ["t"] }));
  assert.equal(state.status, undefined);
});

test("a turn ending during a replacing read does not postpone the replace", () => {
  let state = opened();
  state = applyWorkerSnapshot(state, snapshot([row("a:rolled-back", 1)]));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "x" }, { seq: 3 }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "y" }, { seq: 5 }));
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "y" }, { seq: 6 }));
  state = applyWorkerSnapshot(state, snapshot([], { atSeq: 5 }));
  assert.deepEqual(state.messages, []);
  assert.equal(state.replacePending, false);
  assert.equal(state.reloadPending, true, "the completed turn's read is still owed");
});

test("agent models stay with their labels and disappear on a counts-only update", () => {
  const agents = [{ model: "one" }, { description: "Review", model: "two" }];
  const event = { kind: "tasks-updated" as const, background: 0, subagents: 2, descriptions: ["Review"] };
  const next = receiveWorkerState(opened("cursor"), stateEvent({ ...event, agents }));
  assert.deepEqual(next.tasks?.agents, agents);
  assert.equal(receiveWorkerState(next, stateEvent(event)).tasks?.agents, undefined);
});

test("only the current pending snapshot can replace optimistic bubbles, never confirmed history", () => {
  const put = { type: "worker/pending" as const, ...ids, clientId: "x", message: { body: "go", at: 3 } };
  const initial = opened("cursor");
  assert.equal(receiveWorkerPending(initial, { ...put, requestId: "old" }), initial);
  assert.equal(receiveWorkerPending(initial, { ...put, subscriptionId: "old" }), initial);
  const local = addOptimisticWorkerMessage(initial, "x", "go", 2);
  const queued = receiveWorkerPending(local, put);
  assert.deepEqual(view(queued), [["optimistic:x", "go"]]);
  const resumed = acknowledgeWorkerSubscription(queued, ids.subscriptionId, "", { resumed: true, sharedPending: true });
  assert.deepEqual(view(resumed), []);
  const confirmed = applyWorkerSnapshot(queued, snapshot([row("u:x", 5, { role: "you", clientId: "x", body: "go" })]));
  assert.deepEqual(view(receiveWorkerPending(confirmed, put)), [["u:x", "go"]]);
  assert.deepEqual(view(receiveWorkerPending(confirmed, { type: "worker/pending", ...ids, clientId: "x" })), [["u:x", "go"]]);
});
