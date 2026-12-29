import assert from "node:assert/strict";
import test from "node:test";
import type { WebSocket } from "ws";
import { WebBus } from "../../src/webui/web-bus.ts";

interface FakeSocket {
  readyState: number;
  bufferedAmount: number;
  sent: string[];
  closed: Array<{ code?: number; reason?: string }>;
  send(payload: string): void;
  close(code?: number, reason?: string): void;
}

function socket(): FakeSocket {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closed: [],
    send(payload) { this.sent.push(payload); },
    close(code, reason) { this.closed.push({ ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) }); this.readyState = 3; },
  };
}

const target = (nickname: string, threadId: string, requestId = crypto.randomUUID()) => ({
  nickname, endpointId: "local", threadId, mappingId: `mapping-${nickname}`, requestId,
});

test("worker delivery targets only the socket's one active subscription", () => {
  const bus = new WebBus();
  const one = socket(), two = socket(), idle = socket();
  bus.add(one as unknown as WebSocket); bus.add(two as unknown as WebSocket); bus.add(idle as unknown as WebSocket);
  const first = bus.subscribe(one as unknown as WebSocket, target("one", "t1"));
  bus.subscribe(two as unknown as WebSocket, target("two", "t2"));

  assert.match(first.subscriptionId, /^[0-9a-f-]{36}$/u);
  assert.equal(bus.hasWorkerSubscriber("local", "t1"), true);
  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "item", delta: "hello" });

  assert.equal(one.sent.length, 1);
  assert.equal(two.sent.length, 0);
  assert.equal(idle.sent.length, 0);
  assert.deepEqual(JSON.parse(one.sent[0]!), {
    type: "worker/event", nickname: "one", requestId: first.requestId,
    subscriptionId: first.subscriptionId, streamId: first.subscriptionId, seq: 1,
    event: { kind: "agent-message-delta", turnId: "turn", itemId: "item", delta: "hello" },
  });

  const replacement = bus.subscribe(one as unknown as WebSocket, target("two", "t2"));
  assert.equal(bus.hasWorkerSubscriber("local", "t1"), false);
  assert.equal(bus.subscription(first.subscriptionId, "one"), undefined);
  assert.equal(bus.subscription(replacement.subscriptionId, "two")?.threadId, "t2");
});

test("unsubscribe, socket removal, and mapping invalidation clear exact subscriptions", () => {
  const bus = new WebBus();
  const one = socket(), two = socket();
  bus.add(one as unknown as WebSocket); bus.add(two as unknown as WebSocket);
  const removed: string[] = [];
  const off = bus.onSubscriptionRemoved((subscription) => removed.push(subscription.subscriptionId));
  const first = bus.subscribe(one as unknown as WebSocket, target("one", "t1"));
  const second = bus.subscribe(two as unknown as WebSocket, target("one", "t1"));

  bus.pruneWorkerSubscriptions("local", "t1", (subscription) => subscription.mappingId === first.mappingId && subscription.subscriptionId === first.subscriptionId);
  assert.equal(bus.subscription(first.subscriptionId, "one")?.threadId, "t1");
  assert.equal(bus.subscription(second.subscriptionId, "one"), undefined);
  assert.equal(JSON.parse(two.sent[0]!).code, "stale-worker");

  bus.unsubscribe(one as unknown as WebSocket);
  bus.remove(two as unknown as WebSocket);
  off();
  assert.deepEqual(new Set(removed), new Set([first.subscriptionId, second.subscriptionId]));
});

test("a slow worker socket detaches for bounded replay before its outbound queue exceeds the cap", () => {
  const bus = new WebBus();
  const slow = socket(); slow.bufferedAmount = 1024 * 1024;
  bus.add(slow as unknown as WebSocket);
  const subscription = bus.subscribe(slow as unknown as WebSocket, target("one", "t1"));

  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "item", delta: "x" });

  assert.equal(bus.subscription(subscription.subscriptionId, "one")?.threadId, "t1");
  assert.deepEqual(slow.closed, [{ code: 1013, reason: "worker stream backpressure" }]);
  assert.equal(slow.sent.length, 0);
});

test("an endpoint discontinuity reaches only its active worker panels", () => {
  const bus = new WebBus();
  const local = socket(), remote = socket();
  bus.add(local as unknown as WebSocket); bus.add(remote as unknown as WebSocket);
  const localSubscription = bus.subscribe(local as unknown as WebSocket, target("one", "t1"));
  bus.subscribe(remote as unknown as WebSocket, { ...target("two", "t2"), endpointId: "remote" });

  const tasks = { kind: "tasks-updated" as const, background: 1, subagents: 2, descriptions: [] };
  bus.recordWorkerTasks("local", "unwatched", tasks);
  bus.recordWorkerTasks("remote", "unwatched", tasks);
  bus.publishWorkerDiscontinuity("local");
  assert.equal(bus.workerState("local", "unwatched").tasks, undefined);
  assert.deepEqual(bus.workerState("remote", "unwatched").tasks, tasks);

  assert.deepEqual(JSON.parse(local.sent[0]!), {
    type: "worker/event", nickname: "one", requestId: localSubscription.requestId,
    subscriptionId: localSubscription.subscriptionId, streamId: localSubscription.subscriptionId, seq: 1,
    event: { kind: "stream-discontinuity" },
  });
  assert.equal(remote.sent.length, 0);
});

test("a foreground subscription replays sequenced events after a transient socket disconnect", () => {
  const bus = new WebBus();
  const firstSocket = socket();
  bus.add(firstSocket as unknown as WebSocket);
  const first = bus.subscribe(firstSocket as unknown as WebSocket, target("one", "t1", "11111111-1111-4111-8111-111111111111"));
  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "item", delta: "one" });
  bus.remove(firstSocket as unknown as WebSocket);
  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "item", delta: "two" });

  const replacementSocket = socket();
  bus.add(replacementSocket as unknown as WebSocket);
  const resumed = bus.subscribe(replacementSocket as unknown as WebSocket, target("one", "t1", "33333333-3333-4333-8333-333333333333"), {
    subscriptionId: first.subscriptionId, afterSeq: 1,
  });
  assert.equal(resumed.subscriptionId, first.subscriptionId);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.replayGap, false);
  assert.equal(resumed.latestSeq, 2);
  bus.replay(resumed.subscriptionId, 1);

  assert.deepEqual(replacementSocket.sent.map((payload) => {
    const event = JSON.parse(payload);
    return [event.seq, event.requestId, event.event.delta];
  }), [[2, resumed.requestId, "two"]]);
});

test("bounded worker replay reports a gap instead of silently skipping events", () => {
  const bus = new WebBus({ maxReplayEvents: 2 });
  const firstSocket = socket();
  bus.add(firstSocket as unknown as WebSocket);
  const first = bus.subscribe(firstSocket as unknown as WebSocket, target("one", "t1"));
  bus.remove(firstSocket as unknown as WebSocket);
  // Three messages: deltas of one message would be coalesced into one entry and fit.
  for (const delta of ["one", "two", "three"]) {
    bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: delta, delta });
  }
  const replacementSocket = socket();
  bus.add(replacementSocket as unknown as WebSocket);
  const resumed = bus.subscribe(replacementSocket as unknown as WebSocket, target("one", "t1"), {
    subscriptionId: first.subscriptionId, afterSeq: 0,
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.replayGap, true);
  assert.equal(resumed.latestSeq, 3);
  bus.replay(resumed.subscriptionId, 0);
  assert.equal(replacementSocket.sent.length, 0);
});

// A long answer streams thousands of deltas. One entry per delta pushed the rest of the turn out of
// the buffer, so every reconnect during a long answer became a full reload.
test("consecutive deltas of one message take one replay slot and replay from any seq inside it", () => {
  const bus = new WebBus({ maxReplayEvents: 3 });
  const live = socket();
  bus.add(live as unknown as WebSocket);
  const first = bus.subscribe(live as unknown as WebSocket, target("one", "t1"));
  bus.publishWorker("local", "t1", { kind: "item-started", turnId: "turn", item: { type: "agent-message", id: "item", text: "" } });
  for (const delta of ["a", "bb", "ccc", "dddd"]) bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "item", delta });
  bus.publishWorker("local", "t1", { kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "item", text: "abbcccdddd" } });
  assert.deepEqual(live.sent.map((payload) => JSON.parse(payload).seq), [1, 2, 3, 4, 5, 6], "the live socket gets every delta");
  bus.remove(live as unknown as WebSocket);

  const resume = (afterSeq: number) => {
    const replacement = socket();
    bus.add(replacement as unknown as WebSocket);
    const resumed = bus.subscribe(replacement as unknown as WebSocket, target("one", "t1"), { subscriptionId: first.subscriptionId, afterSeq });
    bus.replay(resumed.subscriptionId, afterSeq);
    bus.remove(replacement as unknown as WebSocket);
    return { gap: resumed.replayGap, sent: replacement.sent.map((payload) => JSON.parse(payload)).map((event) => [event.firstSeq, event.seq, event.event.kind, event.event.delta]) };
  };
  assert.deepEqual(resume(0), { gap: false, sent: [
    [undefined, 1, "item-started", undefined], [2, 5, "agent-message-delta", "abbcccdddd"], [undefined, 6, "item-completed", undefined],
  ] });
  assert.deepEqual(resume(3), { gap: false, sent: [[4, 5, "agent-message-delta", "cccdddd"], [undefined, 6, "item-completed", undefined]] });
  assert.deepEqual(resume(5), { gap: false, sent: [[undefined, 6, "item-completed", undefined]] });
});

test("deltas of different messages, or with an event between them, are not coalesced", () => {
  const bus = new WebBus();
  const live = socket();
  bus.add(live as unknown as WebSocket);
  const first = bus.subscribe(live as unknown as WebSocket, target("one", "t1"));
  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "a", delta: "1" });
  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "b", delta: "2" });
  bus.publishWorker("local", "t1", { kind: "turn-started", turnId: "other" });
  bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "b", delta: "3" });
  bus.remove(live as unknown as WebSocket);
  const replacement = socket();
  bus.add(replacement as unknown as WebSocket);
  bus.subscribe(replacement as unknown as WebSocket, target("one", "t1"), { subscriptionId: first.subscriptionId, afterSeq: 0 });
  bus.replay(first.subscriptionId, 0);
  assert.deepEqual(replacement.sent.map((payload) => JSON.parse(payload).seq), [1, 2, 3, 4]);
});

// Status lines arrive every few seconds on a long Cursor turn. In the numbered stream they took
// replay slots, so a long turn's reconnect could not be replayed.
test("status lines and task counts are sent as state: no seq, no replay slot, re-sent on resubscribe", () => {
  const bus = new WebBus({ maxReplayEvents: 1 });
  const live = socket();
  bus.add(live as unknown as WebSocket);
  const first = bus.subscribe(live as unknown as WebSocket, target("one", "t1"));
  bus.publishWorker("local", "t1", { kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "item", text: "x" } });
  for (const text of ["reading", "editing", "testing"]) {
    const event = { kind: "status-updated" as const, turnId: "turn", text, atMs: 1 };
    bus.recordWorkerStatus("local", "t1", event);
    bus.publishWorker("local", "t1", event);
  }
  assert.deepEqual(live.sent.slice(1).map((payload) => [JSON.parse(payload).type, JSON.parse(payload).seq]), [
    ["worker/state", undefined], ["worker/state", undefined], ["worker/state", undefined],
  ]);
  bus.remove(live as unknown as WebSocket);
  const replacement = socket();
  bus.add(replacement as unknown as WebSocket);
  const resumed = bus.subscribe(replacement as unknown as WebSocket, target("one", "t1"), { subscriptionId: first.subscriptionId, afterSeq: 0 });
  assert.equal(resumed.replayGap, false);
  bus.replay(resumed.subscriptionId, 0);
  assert.deepEqual(replacement.sent.map((payload) => [JSON.parse(payload).type, JSON.parse(payload).event.text ?? null]), [
    ["worker/event", null], ["worker/state", "testing"],
  ]);
});
