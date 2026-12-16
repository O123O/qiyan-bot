import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  acknowledgeWorkerSubscription,
  addOptimisticWorkerMessage,
  applyWorkerSnapshot,
  beginWorkerHistory,
  beginWorkerSubscription,
  drainWorkerRecoveryAfterAttempt,
  dequeueWorkerRecovery,
  discardWorkerHistoryCursor,
  failWorkerHistory,
  removeOptimisticWorkerMessage,
  requeueWorkerRecovery,
  receiveWorkerEvent,
  retainWorkerDraftMessages,
  storeWorkerDraftMessages,
  takeWorkerDraftMessages,
  type WorkerEventEnvelope,
} from "../../webui-client/src/worker-chat-stream.ts";

const ids = { nickname: "worker", requestId: "11111111-1111-4111-8111-111111111111", subscriptionId: "22222222-2222-4222-8222-222222222222" };
let sequence = 0;
const envelope = (event: WorkerEventEnvelope["event"], override: Partial<WorkerEventEnvelope> = {}): WorkerEventEnvelope => ({
  type: "worker/event", ...ids, streamId: override.subscriptionId ?? ids.subscriptionId, seq: ++sequence, event, ...override,
});

test("native user item replaces the correlated optimistic bubble", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = addOptimisticWorkerMessage(state, "to:web:input", "hello", 1);
  state = receiveWorkerEvent(state, envelope({ kind: "item-started", turnId: "turn", atMs: 2, item: { type: "user-message", id: "u1", clientId: "to:web:input", text: "hello" } }));
  assert.deepEqual(state.messages.map((message) => [message.id, message.body, message.optimistic]), [["u:turn:u1", "hello", false]]);
});

test("native user item replaces history that already replaced its optimistic bubble", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = addOptimisticWorkerMessage(state, "to:web:input", "hello", 1);
  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "u:thread:300", turnId: "turn", body: "hello", completedAt: 2,
      terminalStatus: "inProgress", role: "you", clientId: "to:web:input", turnOrder: 300, itemOrder: 300,
    }],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["turn"],
  });
  state = receiveWorkerEvent(state, envelope({
    kind: "item-started", turnId: "turn", atMs: 2,
    item: { type: "user-message", id: "u1", clientId: "to:web:input", text: "hello" },
  }));
  assert.deepEqual(state.messages.map((message) => [message.id, message.body, message.optimistic]), [["u:turn:u1", "hello", false]]);
});

test("a Claude message stays visible while an active turn delays native acceptance", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = addOptimisticWorkerMessage(state, "to:web:pending", "follow up", 10);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "active", itemId: "a1", delta: "working" }));

  assert.deepEqual(state.messages.map((message) => [message.body, message.optimistic]), [
    ["follow up", true],
    ["working", false],
  ]);
});

// The stream carries an assistant message before its stop reason is settled; the transcript row
// is written with it. So the same text arrives live as `commentary` and reloads as
// `final_answer`. When the ids also diverge, the content fallback is the only thing that can
// reunite them — and comparing phase made it fail on exactly the messages it exists for, so the
// reader saw the worker say the same thing twice.
test("a reloaded message rejoins its live twin even when their phases disagree", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({
    kind: "item-completed",
    turnId: "turn",
    item: { type: "agent-message", id: "live-uuid:0", text: "Yes — and it should unify more cleanly.", phase: "commentary" },
  }));

  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "a:turn:disk-uuid:0", turnId: "turn", body: "Yes — and it should unify more cleanly.", completedAt: 5,
      terminalStatus: "completed", phase: "final_answer", turnOrder: 100, itemOrder: 100,
    }],
    hasOlder: false, terminalTurnIds: ["turn"], openTurnIds: [],
  }, ids.requestId);

  assert.deepEqual(state.messages.map((message) => message.body), ["Yes — and it should unify more cleanly."]);
});

// Claude's row uuid IS the send id, so a pending message pairs with its own native row by id.
// Text decides nothing: two pending sends of the same words stay two until each row arrives.
test("a native Claude user event replaces only the pending message with its send id", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = addOptimisticWorkerMessage(state, "to:web:first", "repeat", 10);
  state = addOptimisticWorkerMessage(state, "to:web:second", "repeat", 11);
  state = receiveWorkerEvent(state, envelope({
    kind: "item-started", turnId: "to:web:second", atMs: 12,
    item: { type: "user-message", id: "to:web:second", clientId: "to:web:second", text: "repeat" },
  }));

  assert.deepEqual(state.messages.map((message) => [message.id, message.clientId, message.optimistic]), [
    ["optimistic:to:web:first", "to:web:first", true],
    ["u:to:web:second:to:web:second", "to:web:second", false],
  ]);
});

// The status line is a status, not a message: it never joins `messages`, so nothing stores it,
// reloads it or delivers it, and it is replaced rather than appended -- Cursor sends ~89 of
// these over a long turn and only the newest means anything.
test("a status update replaces the last one and never becomes a message", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "cursor", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "status-updated", turnId: "turn", text: "**Gathering Information**", atMs: 1000 }));
  state = receiveWorkerEvent(state, envelope({ kind: "status-updated", turnId: "turn", text: "**Analyzing Mismatch Script**", atMs: 5000 }));

  assert.deepEqual(state.status, { turnId: "turn", text: "**Analyzing Mismatch Script**", atMs: 5000 });
  assert.deepEqual(state.messages, []);
});

// It dies with its turn. Leaving it up would show a finished worker still "analyzing".
test("the status line is cleared when its own turn ends", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "cursor", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "status-updated", turnId: "turn", text: "working", atMs: 1000 }));

  // Another turn finishing does not take it down.
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "other", status: "completed" }));
  assert.equal(state.status?.text, "working");

  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn", status: "completed" }));
  assert.equal(state.status, undefined);
});

test("a Claude snapshot row replaces its own pending message, and a row with the same text does not", () => {
  let state = beginWorkerSubscription("worker", "claude", ids.requestId);
  state = addOptimisticWorkerMessage(state, "to:web:pending", "repeat", 10);
  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "u:old:old", turnId: "old", body: "repeat", completedAt: 5, clientId: "old",
      terminalStatus: "completed", role: "you", turnOrder: 1, itemOrder: 1,
    }],
    hasOlder: false, terminalTurnIds: ["old"], openTurnIds: [],
  });
  assert.deepEqual(state.messages.map((message) => [message.id, message.optimistic]), [
    ["u:old:old", false],
    ["optimistic:to:web:pending", true],
  ]);

  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "u:to:web:pending:to:web:pending", turnId: "to:web:pending", body: "repeat", completedAt: 12, clientId: "to:web:pending",
      terminalStatus: "inProgress", role: "you", turnOrder: 2, itemOrder: 1,
    }],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["to:web:pending"],
  });
  assert.deepEqual(state.messages.map((message) => [message.id, message.clientId, message.optimistic]), [
    ["u:old:old", "old", false],
    ["u:to:web:pending:to:web:pending", "to:web:pending", false],
  ]);
});

// A send made while a turn runs is folded into that turn: live it is keyed under its own send id,
// on reload under the running turn and the attachment row. The send id is all that pairs them --
// the text match that used to back this up is gone -- so it must end as one row, pending dropped.
test("a Claude send folded into a running turn is one row live and after reload", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = addOptimisticWorkerMessage(state, "to:web:steer", "use bits", 10);
  state = receiveWorkerEvent(state, envelope({
    kind: "item-started", turnId: "to:web:steer", atMs: 11,
    item: { type: "user-message", id: "to:web:steer", clientId: "to:web:steer", text: "use bits" },
  }));
  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "u:to:web:running:attach-1", turnId: "to:web:running", body: "use bits", completedAt: 12, clientId: "to:web:steer",
      terminalStatus: "inProgress", role: "you", turnOrder: 1, itemOrder: 2,
    }],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["to:web:running"],
  });
  assert.deepEqual(state.messages.map((message) => [message.clientId, message.optimistic, message.body]), [
    ["to:web:steer", false, "use bits"],
  ]);
});

// A prompt the worker's harness raised itself keeps its role through the reducer, so the panel
// can show it as a notice instead of as something you said.
test("a snapshot event row stays an event", () => {
  let state = beginWorkerSubscription("worker", "claude", ids.requestId);
  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "e:t1:r1", turnId: "t1", body: "Another Claude session sent a message", completedAt: 5,
      terminalStatus: "completed", role: "event", turnOrder: 1, itemOrder: 0,
    }],
    hasOlder: false, terminalTurnIds: ["t1"], openTurnIds: [],
  });
  assert.deepEqual(state.messages.map((message) => [message.id, message.role]), [["e:t1:r1", "event"]]);
});

// An agent message streamed while the session believed a stale turn was still running carries
// THAT turn's id, and the transcript row written for it carries the real one. Requiring the two
// to agree before reuniting them is then the reason the same answer is shown twice — which is
// what the reader saw, on a few messages rather than all: only the ones that straddled it.
test("a live agent message reloaded under a different turn id is reunited, not shown twice", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({
    kind: "item-completed", turnId: "ghost", atMs: 10,
    item: { type: "agent-message", id: "a1", text: "the answer", phase: "commentary" },
  }));
  assert.equal(state.messages.length, 1);

  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "a:real:1", turnId: "real", body: "the answer", completedAt: 11,
      terminalStatus: "completed", turnOrder: 1, itemOrder: 1,
    }],
    hasOlder: false, terminalTurnIds: ["real"], openTurnIds: [],
  });

  assert.deepEqual(state.messages.map((message) => message.body), ["the answer"],
    "the same answer under a corrected turn id is one message, not two");
});

test("a rejected worker send removes only its optimistic echo", () => {
  let state = beginWorkerSubscription("worker", "codex", ids.requestId);
  state = addOptimisticWorkerMessage(state, "to:web:one", "first", 1);
  state = addOptimisticWorkerMessage(state, "to:web:two", "second", 2);

  const failed = removeOptimisticWorkerMessage(state, "to:web:two");

  assert.deepEqual(failed.messages.map((message) => message.body), ["first"]);
});

test("agent deltas accumulate into one draft and item completion replaces it authoritatively", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "work" }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "ing" }));
  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming]), [["working", true]]);
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", atMs: 3, item: { type: "agent-message", id: "a1", text: "complete", phase: "final_answer" } }));
  assert.deepEqual(state.messages.map((message) => [message.id, message.body, message.streaming, message.phase]), [["a:turn:a1", "complete", false, "final_answer"]]);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "duplicate" }));
  assert.equal(state.messages[0]!.body, "complete");
});

test("switching away and back retains the bounded recent timeline", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:done:a1", turnId: "done", body: "old", completedAt: 1, terminalStatus: "completed", turnOrder: 0, itemOrder: 0 }],
    hasOlder: false, terminalTurnIds: ["done"], openTurnIds: [],
  });
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "running", item: { type: "user-message", id: "u1", text: "question" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "running", itemId: "a2", delta: "working" }));

  const retained = retainWorkerDraftMessages(state);
  const restored = beginWorkerSubscription("worker", "codex", crypto.randomUUID(), retained);

  assert.deepEqual(restored.messages.map((message) => [message.body, message.streaming]), [
    ["old", false],
    ["question", false],
    ["working", true],
  ]);
});

test("a fresh same-mapping snapshot preserves retained rows omitted from its bounded page", () => {
  let old = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  old = receiveWorkerEvent(old, envelope({ kind: "item-completed", turnId: "old-turn", item: { type: "user-message", id: "u1", text: "old question" } }));
  const retained = retainWorkerDraftMessages(old);
  let replacement = beginWorkerSubscription("worker", "codex", crypto.randomUUID(), retained);
  replacement = applyWorkerSnapshot(replacement, { messages: [], hasOlder: false, terminalTurnIds: [], openTurnIds: [] });
  assert.deepEqual(replacement.messages.map((message) => message.body), ["old question"]);
  assert.deepEqual(replacement.retainedMessageIds, []);
});

test("a replacement mapping cannot inherit an optimistic row", () => {
  let old = beginWorkerSubscription("worker", "codex", ids.requestId, [], "mapping-old");
  old = addOptimisticWorkerMessage(old, "to:web:old", "old question", 1);
  const cache = new Map();
  storeWorkerDraftMessages(cache, old);
  assert.deepEqual(takeWorkerDraftMessages(cache, "worker", "mapping-new"), []);

  let restored = beginWorkerSubscription("worker", "codex", crypto.randomUUID(), retainWorkerDraftMessages(old), "mapping-old");
  restored = addOptimisticWorkerMessage(restored, "to:web:fresh", "new question", 2);
  const rebound = acknowledgeWorkerSubscription(restored, crypto.randomUUID(), "mapping-new");
  assert.deepEqual(rebound.messages.map((message) => [message.clientId, message.body]), [["to:web:fresh", "new question"]]);
  assert.deepEqual(rebound.retainedMessageIds, []);
});

test("the selected panel resubscribes when its mapping identity changes", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  assert.match(source, /const selectedSession = selected === null \? assistantSession : sessions\.find\([^;]+\?\? null;/u);
  assert.match(source, /const selectedMappingId = selectedSession\?\.mappingId \?\? null;/u);
  // `loadDir` is deliberately absent: the tab-switch effect no longer reads a directory, so the
  // explorer costs nothing until it is opened. What this pins is unchanged -- a mapping change
  // still resubscribes the panel.
  assert.match(source, /\}, \[selected, selectedMappingId, subscribeWorker\]\);/u);
  assert.match(source, /active\?\.nickname === target && active\.mappingId === mappingId/u);
});

test("terminal proof preserves a retained live item omitted from the bounded page", () => {
  const retained = [{
    id: "a:turn:a", turnId: "turn", body: "partial", completedAt: 1,
    terminalStatus: "", role: "worker" as const, streaming: true, optimistic: false,
  }];
  let state = beginWorkerSubscription("worker", "codex", ids.requestId, retained);
  state = applyWorkerSnapshot(state, { messages: [], hasOlder: true, terminalTurnIds: ["turn"], openTurnIds: [] });
  assert.deepEqual(state.messages.map((message) => message.body), ["partial"]);
});

test("a bounded snapshot authoritatively replaces a retained row with the same native item id", () => {
  const retained = [{
    id: "a:turn:a", turnId: "turn", body: "live value", completedAt: 1,
    terminalStatus: "", role: "worker" as const, streaming: true, optimistic: false,
  }];
  let state = beginWorkerSubscription("worker", "codex", ids.requestId, retained, "mapping");
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:turn:a", turnId: "turn", body: "native value", completedAt: 2, terminalStatus: "completed", turnOrder: 0, itemOrder: 0 }],
    hasOlder: false, terminalTurnIds: ["turn"], openTurnIds: [],
  });
  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming]), [["native value", false]]);
});

test("inactive worker drafts use a byte-bounded four-worker LRU", () => {
  const cache = new Map();
  for (let index = 0; index < 5; index += 1) {
    const state = {
      ...beginWorkerSubscription(`worker-${index}`, "codex", crypto.randomUUID()),
      messages: [{
        id: `a:turn-${index}:a`, turnId: `turn-${index}`, body: "draft", completedAt: index,
        terminalStatus: "", role: "worker" as const, streaming: true, optimistic: false,
      }],
    };
    storeWorkerDraftMessages(cache, state);
  }
  assert.equal(cache.size, 4);
  assert.deepEqual(takeWorkerDraftMessages(cache, "worker-0", ""), []);
  assert.deepEqual(takeWorkerDraftMessages(cache, "worker-4", "").map((message) => message.body), ["draft"]);
  assert.equal(cache.size, 3);

  const oversized = {
    ...beginWorkerSubscription("huge", "codex", crypto.randomUUID()),
    messages: [{
      id: "a:huge:a", turnId: "huge", body: "x".repeat(512 * 1024), completedAt: 1,
      terminalStatus: "", role: "worker" as const, streaming: true, optimistic: false,
    }],
  };
  storeWorkerDraftMessages(cache, oversized);
  assert.deepEqual(takeWorkerDraftMessages(cache, "huge", ""), []);

  cache.clear();
  for (let index = 0; index < 3; index += 1) {
    const state = {
      ...beginWorkerSubscription(`large-${index}`, "codex", crypto.randomUUID()),
      messages: [{
        id: `a:large-${index}:a`, turnId: `large-${index}`, body: "x".repeat(400 * 1024), completedAt: index,
        terminalStatus: "", role: "worker" as const, streaming: true, optimistic: false,
      }],
    };
    storeWorkerDraftMessages(cache, state);
  }
  assert.equal(cache.size, 2);
  assert.deepEqual(takeWorkerDraftMessages(cache, "large-0", ""), []);
});

test("snapshot merge identifies a mid-turn join while every completion reconciles", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "turn-started", turnId: "observed" }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "observed", itemId: "a4", delta: "new" }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "joined", itemId: "a5", delta: "suffix" }));
  state = applyWorkerSnapshot(state, {
    messages: [
      { id: "a:done:a1", turnId: "done", body: "old", completedAt: 1, terminalStatus: "completed", phase: "commentary" },
      { id: "a:observed:a2", turnId: "observed", body: "completed while loading", completedAt: 2, terminalStatus: "inProgress" },
      { id: "a:joined:a3", turnId: "joined", body: "earlier", completedAt: 2, terminalStatus: "inProgress" },
    ],
    hasOlder: false,
    terminalTurnIds: ["done"],
    openTurnIds: ["observed", "joined"],
  });
  assert.deepEqual(state.messages.map((message) => [message.id, message.body]), [
    ["a:done:a1", "old"],
    ["a:observed:a2", "completed while loading"],
    ["a:joined:a3", "earlier"],
    ["a:observed:a4", "new"],
    ["a:joined:a5", "suffix"],
  ]);
  assert.deepEqual(state.recoveryTurnIds, ["joined"]);

  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "observed" }));
  assert.deepEqual(state.pendingRecoveryTurnIds, ["observed"]);
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "joined" }));
  assert.deepEqual(state.pendingRecoveryTurnIds, ["observed", "joined"]);
});

test("initial snapshot shows items from a turn that started before the panel subscribed", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = applyWorkerSnapshot(state, {
    messages: [
      { id: "u:joined:u1", turnId: "joined", body: "latest question", completedAt: 1, terminalStatus: "inProgress", role: "you", turnOrder: 0, itemOrder: 0 },
      { id: "a:joined:a1", turnId: "joined", body: "latest update", completedAt: 1, terminalStatus: "inProgress", phase: "commentary", turnOrder: 0, itemOrder: 1 },
    ],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["joined"],
  });

  assert.deepEqual(state.messages.map((message) => [message.id, message.body, message.terminalStatus, message.streaming]), [
    ["u:joined:u1", "latest question", "", false],
    ["a:joined:a1", "latest update", "", false],
  ]);
  assert.deepEqual(state.recoveryTurnIds, ["joined"]);
  assert.equal(state.recentBoundaryPending, false);
});

test("initial open-turn history keeps paging until it reaches the latest terminal turn", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:open:a1", turnId: "open", body: "current update", completedAt: 3, terminalStatus: "inProgress" }],
    hasOlder: true, nextCursor: "older-1", terminalTurnIds: [], openTurnIds: ["open"],
  });
  assert.equal(state.recentBoundaryPending, true);

  state = beginWorkerHistory(state, false).state;
  state = applyWorkerSnapshot(state, {
    messages: [], hasOlder: true, nextCursor: "older-2", terminalTurnIds: [], openTurnIds: [],
  });
  assert.equal(state.recentBoundaryPending, true, "tool-only history windows must not end the bridge");

  state = beginWorkerHistory(state, false).state;
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:done:final", turnId: "done", body: "latest final", completedAt: 2, terminalStatus: "completed", phase: "final_answer" }],
    hasOlder: true, nextCursor: "older-3", terminalTurnIds: ["done"], openTurnIds: [],
  });
  assert.equal(state.recentBoundaryPending, false);
  assert.deepEqual(state.messages.map((message) => message.body), ["latest final", "current update"]);
});

test("an initial tool-only history window still searches for the latest terminal turn", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = applyWorkerSnapshot(state, {
    messages: [], hasOlder: true, nextCursor: "older", terminalTurnIds: [], openTurnIds: [],
  });
  assert.equal(state.recentBoundaryPending, true);
});

test("open snapshot reconciles by item identity instead of message text", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "joined", itemId: "a1", delta: "ha" }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "joined", itemId: "a2", delta: "ha" }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "joined", item: { type: "agent-message", id: "a3", text: "authoritative", phase: "commentary" } }));
  state = applyWorkerSnapshot(state, {
    messages: [
      { id: "a:joined:a1", turnId: "joined", body: "alpha", completedAt: 1, terminalStatus: "inProgress", phase: "commentary", turnOrder: 0, itemOrder: 0 },
    ],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["joined"],
  });

  assert.deepEqual(state.messages.map((message) => [message.id, message.body]), [
    ["a:joined:a1", "alpha"],
    ["a:joined:a2", "ha"],
    ["a:joined:a3", "authoritative"],
  ]);
});

test("a stale history response cannot erase a same-item live delta received during the read", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "ing" }));
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:turn:a1", turnId: "turn", body: "work", completedAt: 1, terminalStatus: "inProgress", turnOrder: 0, itemOrder: 0 }],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["turn"],
  });

  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming]), [["working", true]]);
});

test("a terminal snapshot replaces a partial draft after turn completion", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "partial" }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn", status: "completed" }));
  state = beginWorkerHistory(state, true).state;
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:turn:a1", turnId: "turn", body: "complete authoritative body", completedAt: 2, terminalStatus: "completed", turnOrder: 0, itemOrder: 0 }],
    hasOlder: false, terminalTurnIds: ["turn"], openTurnIds: [],
  }, "turn");

  assert.deepEqual(state.messages.map((message) => [message.body, message.streaming]), [["complete authoritative body", false]]);
});

test("an oversized live delta retains one bounded streaming row", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "x".repeat(5 * 1024 * 1024) }));
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "turn", itemId: "a1", delta: "tail" }));

  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0]?.streaming, true);
  assert.match(state.messages[0]!.body, /^\[earlier live output truncated by Web UI\]/u);
  assert.match(state.messages[0]!.body, /tail$/u);
  assert.ok(new TextEncoder().encode(JSON.stringify(state.messages[0])).byteLength < 1024 * 1024);
});

test("paging does not classify an open turn as a mid-turn join", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, false).state;
  state = applyWorkerSnapshot(state, { messages: [], hasOlder: true, terminalTurnIds: [], openTurnIds: ["live"] });
  assert.deepEqual(state.recoveryTurnIds, []);
});

test("a stale older page cannot downgrade a live terminal turn", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "a1", text: "already visible" } }));
  state = beginWorkerHistory(state, false).state;
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn", status: "completed" }));
  state = applyWorkerSnapshot(state, {
    messages: [
      { id: "a:turn:a1", turnId: "turn", body: "already visible", completedAt: 1, terminalStatus: "inProgress" },
      { id: "a:turn:a2", turnId: "turn", body: "older row", completedAt: 1, terminalStatus: "inProgress" },
    ],
    hasOlder: false, terminalTurnIds: [], openTurnIds: ["turn"],
  });

  assert.deepEqual(state.messages.map((message) => [message.body, message.terminalStatus]), [
    ["already visible", "completed"],
    ["older row", "completed"],
  ]);
});

test("a failed initial history read leaves the live overlay visible", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "live", itemId: "a", delta: "still visible" }));
  state = failWorkerHistory(state);
  assert.equal(state.initialHistoryPending, false);
  assert.deepEqual(state.messages.map((message) => message.body), ["still visible"]);
});

test("completion recovery queues behind paging for every provider", () => {
  let claude = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  claude = beginWorkerHistory(claude, false).state;
  claude = receiveWorkerEvent(claude, envelope({ kind: "turn-completed", turnId: "fast" }));
  assert.equal(claude.historyInFlight, true);
  assert.deepEqual(claude.pendingRecoveryTurnIds, ["fast"]);
  assert.equal(dequeueWorkerRecovery({ ...claude, historyInFlight: false }).turnId, "fast");

  let codex = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  codex = beginWorkerHistory(codex, false).state;
  codex = receiveWorkerEvent(codex, envelope({ kind: "turn-completed", turnId: "ordinary" }));
  assert.equal(dequeueWorkerRecovery({ ...codex, historyInFlight: false }).turnId, "ordinary");
});

test("a stream discontinuity requests one durable latest-page reconciliation", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "stream-discontinuity" }));
  assert.equal(state.reconcilePending, true);
  const queued = dequeueWorkerRecovery(state);
  assert.equal(queued.reconcileLatest, true);
  assert.equal(queued.state.reconcilePending, false);
});

test("a discontinuity received during a snapshot is reconciled after that snapshot", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "stream-discontinuity" }));
  state = applyWorkerSnapshot(state, { messages: [], hasOlder: false, terminalTurnIds: [], openTurnIds: [] });

  assert.equal(state.reconcilePending, true);
  assert.equal(dequeueWorkerRecovery(state).reconcileLatest, true);
});

test("the Web UI queues a delayed completion reload when a history request is busy", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  assert.match(source, /workerPageLoaderRef\.current\?\.\(nickname, subscriptionId, false\)\s*\.then\(\(started\)/u);
  assert.match(source, /!started[\s\S]{0,500}reconcilePending:\s*true/u);
});

test("exhausting one recovery attempt drains the next queued completed turn", () => {
  const state = {
    ...acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId),
    pendingRecoveryTurnIds: ["first", "second"],
  };
  const waiting = drainWorkerRecoveryAfterAttempt(state, "first", true);
  assert.equal(waiting.turnId, undefined);
  assert.deepEqual(waiting.state.pendingRecoveryTurnIds, ["first", "second"]);

  const exhausted = drainWorkerRecoveryAfterAttempt(state, "first", false);
  assert.equal(exhausted.turnId, "second");
  assert.deepEqual(exhausted.state.pendingRecoveryTurnIds, []);
});

test("recovery is complete only after the native snapshot proves the turn terminal", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = { ...state, pendingRecoveryTurnIds: ["turn"] };
  state = applyWorkerSnapshot(state, { messages: [], hasOlder: false, terminalTurnIds: [], openTurnIds: [] }, "turn");
  assert.deepEqual(state.recoveredTurnIds, []);
  assert.deepEqual(state.pendingRecoveryTurnIds, ["turn"]);

  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:turn:a", turnId: "turn", body: "complete", completedAt: 2, terminalStatus: "completed", turnOrder: 0, itemOrder: 0 }],
    hasOlder: false, terminalTurnIds: ["turn"], openTurnIds: [],
  }, "turn");
  assert.deepEqual(state.recoveredTurnIds, ["turn"]);
  assert.deepEqual(state.pendingRecoveryTurnIds, []);

  state = requeueWorkerRecovery({ ...state, recoveredTurnIds: [] }, "retry");
  assert.deepEqual(state.pendingRecoveryTurnIds, ["retry"]);
});

test("terminal recovery overrides a provisional status-less Claude completion", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "turn" }));
  state = beginWorkerHistory(state, true).state;
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:turn:a", turnId: "turn", body: "failed", completedAt: 2, terminalStatus: "failed", turnOrder: 0, itemOrder: 0 }],
    hasOlder: false, terminalTurnIds: ["turn"], openTurnIds: [],
  }, "turn");

  assert.deepEqual(state.messages.map((message) => [message.body, message.terminalStatus]), [["failed", "failed"]]);
});

test("a long recovered turn advances paging so omitted target rows remain reachable", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = { ...state, historyLoaded: true, hasOlder: true, olderCursor: "pre-recovery-cursor", pendingRecoveryTurnIds: ["long"] };
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `a:long:a${index + 10}`, turnId: "long", body: `item-${index + 10}`,
    completedAt: 2, terminalStatus: "completed", turnOrder: 1, itemOrder: index + 10,
  }));
  state = applyWorkerSnapshot(state, {
    messages, hasOlder: true, nextCursor: "recovery-cursor", terminalTurnIds: ["long"], openTurnIds: [],
  }, "long");
  assert.deepEqual(state.messages.map((message) => message.body), messages.map((message) => message.body));
  assert.equal(state.olderCursor, "recovery-cursor", "scroll-up must begin before the newest recovery page");
  assert.equal(state.hasOlder, true);
  assert.deepEqual(state.recoveredTurnIds, ["long"]);
});

test("buffer replay cannot downgrade terminal items and recovered items keep native order", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  state = receiveWorkerEvent(state, envelope({ kind: "item-started", turnId: "turn", item: { type: "agent-message", id: "a1", text: "partial" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "turn", item: { type: "agent-message", id: "a2", text: "later" } }));
  state = applyWorkerSnapshot(state, {
    messages: [
      { id: "a:turn:a1", turnId: "turn", body: "earlier", completedAt: 2, terminalStatus: "completed", turnOrder: 0, itemOrder: 0 },
      { id: "a:turn:a2", turnId: "turn", body: "later", completedAt: 2, terminalStatus: "completed", turnOrder: 0, itemOrder: 1 },
    ],
    hasOlder: false, terminalTurnIds: ["turn"], openTurnIds: [],
  });
  assert.deepEqual(state.messages.map((message) => [message.id, message.body, message.streaming, message.itemOrder]), [
    ["a:turn:a1", "earlier", false, 0], ["a:turn:a2", "later", false, 1],
  ]);
});

test("stale and duplicate sequences are ignored while a sequence gap requests reconciliation", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "codex", ids.requestId), ids.subscriptionId);
  state = beginWorkerHistory(state, true).state;
  const stale = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "t", itemId: "a", delta: "bad" }, { subscriptionId: crypto.randomUUID() }));
  assert.deepEqual(stale, state);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "t", itemId: "a", delta: "kept" }, { seq: 1 }));
  const first = envelope({ kind: "agent-message-delta", turnId: "t", itemId: "a", delta: " after gap" }, { seq: 3 });
  state = receiveWorkerEvent(state, first);
  assert.equal(state.messages[0]?.body, "kept after gap");
  assert.equal(state.reconcilePending, true);
  assert.equal(receiveWorkerEvent(state, first), state);
});

// A paging cursor pins the window it was issued against, and a live worker invalidates that
// window constantly: the transcript tail slides as the file grows, and the newest turn flips
// from inProgress to completed. Keeping the cursor meant every later scroll-to-top retried the
// same dead request and printed the same error for the rest of the session -- nothing short of
// resubscribing cleared it.
test("a stale history cursor is discarded rather than retried forever", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:t:1", turnId: "t", body: "hi", completedAt: 1, terminalStatus: "completed" }],
    hasOlder: true, nextCursor: "cursor-from-a-window-that-moved", terminalTurnIds: [], openTurnIds: [],
  });
  assert.equal(state.olderCursor, "cursor-from-a-window-that-moved", "paging starts with a cursor");

  const healed = discardWorkerHistoryCursor(state);
  assert.equal(healed.olderCursor, undefined, "the dead cursor is dropped, not kept for the next retry");
  assert.equal(healed.historyInFlight, false);
  assert.equal(healed.initialHistoryPending, false);
  // The messages already on screen are not thrown away with it.
  assert.deepEqual(healed.messages.map((message) => message.body), ["hi"]);
});

// The interaction, not the pieces. Discarding the cursor is only half a heal: the re-read that
// follows must INSTALL the cursor it fetches. Preserving instead keeps the one just cleared and
// drops the fresh one, so paging older dies permanently -- and silently, because every later
// scroll-up returns early on an absent cursor.
test("a stale-cursor re-read installs the fresh cursor instead of preserving the dead one", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "claude", ids.requestId), ids.subscriptionId);
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:t1:1", turnId: "t1", body: "first page", completedAt: 1, terminalStatus: "completed" }],
    hasOlder: true, nextCursor: "CURSOR-A", terminalTurnIds: [], openTurnIds: [],
  });
  assert.equal(state.historyLoaded, true, "the first page succeeded, which is what a stale error follows");

  // The server refuses CURSOR-A: the window it pinned has moved.
  state = discardWorkerHistoryCursor(state);
  assert.equal(state.olderCursor, undefined);

  // The re-read. preserveOlderCursor MUST be false here -- that is the whole fix.
  state = applyWorkerSnapshot(state, {
    messages: [{ id: "a:t1:1", turnId: "t1", body: "first page", completedAt: 1, terminalStatus: "completed" }],
    hasOlder: true, nextCursor: "CURSOR-B", terminalTurnIds: [], openTurnIds: [],
  }, undefined, false);
  assert.equal(state.olderCursor, "CURSOR-B", "paging resumes from a window the server will answer");

  // With the old behaviour (preserve on a latest-page refresh) the fresh cursor is thrown away.
  const preserved = applyWorkerSnapshot(discardWorkerHistoryCursor(state), {
    messages: [], hasOlder: true, nextCursor: "CURSOR-C", terminalTurnIds: [], openTurnIds: [],
  }, undefined, true);
  assert.equal(preserved.olderCursor, undefined, "preserving after a discard is exactly the dead-paging bug");
});

// The duplicate the owner reported: "it's on the top of all my message, every message will be
// duplicated". It is produced HERE, by merging the live stream with the stored history, and no
// server-side test can see it -- `inspect_worker_conversation` reads history alone and shows one
// copy whether or not the two views agree. Verified: the live acceptance test passes with the
// re-key disabled.
//
// Two causes, and they are NOT symmetric. The pair below pins both-wrong against both-right, so
// read what each one actually contributes:
//   * NO TIMESTAMPS is what duplicates the message. The stored row sorts at 0, above every live
//     message, and the body-based rescue in `mergeSnapshotMessage` cannot save it either: its
//     last guard is `snapshot.completedAt >= candidate.completedAt`, and 0 fails that.
//   * MISMATCHED IDS is what breaks recovery. `terminalTurnIds` carries the store's id, so the
//     confirmation the panel waits for never lands and every finished turn is re-fetched. On
//     its own it would usually NOT duplicate the display, because that same rescue matches on
//     the body -- but only by comparing the host's `endedAt` against the browser's `Date.now()`
//     taken when the first delta arrived. A browser far enough ahead of the host flips that
//     guard and the duplicate returns. Matching ids make the merge exact instead of cross-clock.
//
// Not pinned by a third test on purpose: an ids-only case would compare a fixture constant
// against the real clock, and a test whose outcome drifts with the date is worse than a
// sentence saying what was traced.
test("a stored turn keyed like its live twin merges into one message", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "cursor", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "ctx:call", itemId: "ctx:call:0", delta: "the answer" }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "ctx:call", atMs: 1796338622663, item: { type: "agent-message", id: "ctx:call:0", text: "the answer", phase: "final_answer" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "ctx:call", status: "completed" }));

  // History as the endpoint now serves it: re-keyed to the live turn id, and carrying the run's
  // own clock rather than nothing.
  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "a:ctx:call:ctx:call:0", turnId: "ctx:call", body: "the answer", completedAt: 1796338622663,
      // No `role`: the snapshot type spells only "you", and an absent role IS a worker row.
      terminalStatus: "completed", turnOrder: 0, itemOrder: 0,
    }],
    hasOlder: false, terminalTurnIds: ["ctx:call"], openTurnIds: [],
  }, "ctx:call");

  assert.deepEqual(state.messages.filter((message) => message.role === "worker").map((message) => message.body),
    ["the answer"], "one answer, not two");
  // Applied as the post-turn RECOVERY it really is, so this also pins the other half: recovery
  // confirms only when the id it is waiting for is in the snapshot, which while the two views
  // disagreed it never was -- so every finished turn stayed pending and was re-fetched.
  assert.deepEqual(state.recoveredTurnIds, ["ctx:call"], "the turn's recovery confirms");
  assert.deepEqual(state.pendingRecoveryTurnIds, [], "and nothing is left waiting");
});

// The same exchange as the endpoint served it BEFORE the fix. This is the control: it fails if
// the test above is passing for some reason other than the ids and times lining up.
test("a stored turn keyed by the run id duplicates the answer, at the top", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "cursor", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "agent-message-delta", turnId: "ctx:call", itemId: "ctx:call:0", delta: "the answer" }));
  state = receiveWorkerEvent(state, envelope({ kind: "item-completed", turnId: "ctx:call", atMs: 1796338622663, item: { type: "agent-message", id: "ctx:call:0", text: "the answer", phase: "final_answer" } }));
  state = receiveWorkerEvent(state, envelope({ kind: "turn-completed", turnId: "ctx:call", status: "completed" }));

  state = applyWorkerSnapshot(state, {
    messages: [{
      id: "a:run-1:run-1:0", turnId: "run-1", body: "the answer", completedAt: 0,
      // No `role`: the snapshot type spells only "you", and an absent role IS a worker row.
      terminalStatus: "completed", turnOrder: 0, itemOrder: 0,
    }],
    hasOlder: false, terminalTurnIds: ["run-1"], openTurnIds: [],
  }, "ctx:call");

  const answers = state.messages.filter((message) => message.role === "worker");
  assert.equal(answers.length, 2, "the defect: one turn, two messages");
  assert.equal(answers[0]!.completedAt, 0, "and the stored copy sorts above everything");
  assert.deepEqual(state.recoveredTurnIds, [], "recovery cannot confirm: the id it waits for is not in the snapshot");
  assert.deepEqual(state.pendingRecoveryTurnIds, ["ctx:call"], "so the finished turn stays pending and is re-fetched");
});

// Each snapshot is one page. Paging BACK -- by scrolling, or by the backfill loop that runs on
// its own -- hands this function a page that cannot possibly mention the running turn, and a
// clear keyed on "not in openTurnIds" would read that as the turn having ended and blank the
// row mid-turn. Cursor's reasoning arrives every few seconds at the median but went 364s
// between lines on a measured real turn, so the row would stay blank for minutes.
test("an older history page does not retire the status line of a turn that is still running", () => {
  let state = acknowledgeWorkerSubscription(beginWorkerSubscription("worker", "cursor", ids.requestId), ids.subscriptionId);
  state = receiveWorkerEvent(state, envelope({ kind: "status-updated", turnId: "live", text: "**Reading The Store**", atMs: 1000 }));
  assert.equal(state.status?.text, "**Reading The Store**");

  state = applyWorkerSnapshot(state, { messages: [], hasOlder: true, terminalTurnIds: ["old-1", "old-2"], openTurnIds: [] }, undefined, true);
  assert.deepEqual(state.status, { turnId: "live", text: "**Reading The Store**", atMs: 1000 }, "an older page says nothing about the live turn");

  // A page that does say the turn ended retires it -- this is the replay-gap case, where the
  // `turn-completed` event itself was dropped and the snapshot is the only witness.
  state = applyWorkerSnapshot(state, { messages: [], hasOlder: true, terminalTurnIds: ["live"], openTurnIds: [] });
  assert.equal(state.status, undefined);
});
