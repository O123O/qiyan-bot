import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readCodexRolloutHistoryPage } from "../../src/sessions/codex-rollout-history.ts";
import { normalize } from "../../src/webui/worker-stream.ts";
import { workerItemMessageId } from "../../webui-client/src/worker-chat-stream.ts";

// The parity contract of docs/development/webui-single-timeline-design.md §1, for Codex: a message
// read back from the rollout has the same id, body and time the panel gave it live. Each item below
// is written the way Codex writes it -- the live notification and the rollout lines for the same
// item -- including a reply delivered asynchronously, which has no `response_item` copy.

interface Item {
  turnId: string;
  id: string;
  role: "you" | "worker";
  text: string;
  phase?: string;
  async?: boolean;
  clientId?: string;
  completedAtMs: number;
}

const items: Item[] = [
  { turnId: "turn-1", id: "item-u1", role: "you", text: "start the run", clientId: "to:web:1", completedAtMs: 1_000 },
  { turnId: "turn-1", id: "msg_a1", role: "worker", text: "Starting it now.", phase: "commentary", completedAtMs: 2_000 },
  { turnId: "turn-1", id: "item-u2", role: "you", text: "is mine the largest?", clientId: "to:web:2", completedAtMs: 3_000 },
  { turnId: "turn-1", id: "call_a2", role: "worker", text: "Yes, yours is the largest.", phase: "final_answer", async: true, completedAtMs: 4_000 },
  { turnId: "turn-1", id: "msg_a3", role: "worker", text: "The run is queued.", phase: "final_answer", completedAtMs: 5_000 },
];

const iso = (ms: number) => new Date(ms).toISOString();

function liveNotification(item: Item): [string, Record<string, unknown>] {
  return ["item/completed", {
    threadId: "thread", turnId: item.turnId, completedAtMs: item.completedAtMs,
    item: item.role === "you"
      ? { type: "userMessage", id: item.id, clientId: item.clientId, content: [{ type: "text", text: item.text }] }
      : { type: "agentMessage", id: item.id, text: item.text, ...(item.phase ? { phase: item.phase } : {}) },
  }];
}

// The rollout lines Codex writes for one item: an ordinary reply has a `response_item` followed by
// its `item_completed`; an async reply and the owner's message have only the `item_completed`.
function rolloutLines(item: Item): unknown[] {
  const completed = {
    timestamp: iso(item.completedAtMs + 7), type: "event_msg",
    payload: {
      type: "item_completed", thread_id: "thread", turn_id: item.turnId,
      started_at_ms: item.completedAtMs - 500, completed_at_ms: item.completedAtMs,
      item: item.role === "you"
        ? { type: "UserMessage", id: item.id, client_id: item.clientId, content: [{ type: "text", text: item.text, text_elements: [] }] }
        : { type: "AgentMessage", id: item.id, phase: item.phase, ...(item.async ? { delivery: "async" } : {}), content: [{ type: "Text", text: item.text }] },
    },
  };
  if (item.role === "you" || item.async) return [completed];
  return [{
    timestamp: iso(item.completedAtMs + 3), type: "response_item",
    payload: {
      type: "message", id: item.id, role: "assistant", phase: item.phase,
      internal_chat_message_metadata_passthrough: { turn_id: item.turnId },
      content: [{ type: "output_text", text: item.text }],
    },
  }, completed];
}

function rows(lines: unknown[]): Array<{ offset: number; line: string }> {
  let offset = 0;
  return lines.map((value) => {
    const line = JSON.stringify(value);
    const row = { offset, line };
    offset += Buffer.byteLength(line) + 1;
    return row;
  });
}

async function history(lines: unknown[]) {
  const slice = rows(lines);
  const size = slice.length === 0 ? 0 : slice.at(-1)!.offset + Buffer.byteLength(slice.at(-1)!.line) + 1;
  return readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size, start: 0, end: size, lineStart: 0, rows: slice }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 50 }, new AbortController().signal);
}

test("codex: every completed message has the same id, body and time live and on reload", async () => {
  const live = items.map((item) => {
    const [method, params] = liveNotification(item);
    const event = normalize(method, params);
    assert.ok(event && event.kind === "item-completed", `live ${item.id} must normalize to a completed item`);
    const role = event.item.type === "user-message" ? "you" as const : "worker" as const;
    return { id: workerItemMessageId(role, event.turnId, event.item.id), body: event.item.text, at: event.atMs };
  });

  const page = await history([
    { timestamp: iso(500), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    ...items.flatMap(rolloutLines),
    { timestamp: iso(6_000), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
  ]);
  const reloaded = page.messages.map((message) => ({ id: message.id, body: message.body, at: message.completedAt }));

  assert.deepEqual(reloaded, live);
});

test("codex: a thread resumed on a newer Codex reads each format once, per turn", async () => {
  const page = await history([
    // An old turn: no item records, so its reply comes from `response_item` with the offset key.
    { timestamp: iso(100), type: "event_msg", payload: { type: "task_started", turn_id: "old" } },
    { timestamp: iso(110), type: "event_msg", payload: { type: "user_message", message: "old question", images: [] } },
    { timestamp: iso(120), type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "old answer" }] } },
    { timestamp: iso(130), type: "event_msg", payload: { type: "task_complete", turn_id: "old" } },
    // A new turn in the same file.
    { timestamp: iso(500), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    ...items.slice(0, 2).flatMap(rolloutLines),
  ]);
  assert.deepEqual(page.messages.map((message) => message.body),
    ["old question", "old answer", "start the run", "Starting it now."]);
  assert.equal(page.messages[3]!.id, workerItemMessageId("worker", "turn-1", "msg_a1"));
});

// Cut from a real rollout (2026-12-15), text redacted and ids renamed, records kept in the order
// Codex wrote them: each ordinary reply's `item_completed` first, its `response_item` after.
const realTurn = JSON.parse(readFileSync(new URL("./fixtures/codex-rollout-turn.json", import.meta.url), "utf8")) as Array<{
  type: string; payload: { type: string; turn_id?: string; item?: { type: string; id: string; delivery?: string; content: Array<{ text: string }> } };
}>;
const realItems = realTurn.flatMap((line) => line.payload.type === "item_completed" && line.payload.item ? [{ turnId: line.payload.turn_id!, item: line.payload.item }] : []);

test("codex (real record order): every item is read once, under the id the panel uses live", async () => {
  const page = await history(realTurn);
  assert.deepEqual(page.messages.map((message) => [message.id, message.body]), realItems.map(({ turnId, item }) => [
    workerItemMessageId(item.type === "UserMessage" ? "you" : "worker", turnId, item.id), item.content[0]!.text,
  ]));
  assert.ok(realItems.some(({ item }) => item.delivery === "async"), "the fixture must hold an async reply");
});

test("codex: paging through a turn splits nothing into two ids", async () => {
  const slice = rows(realTurn);
  const size = slice.at(-1)!.offset + Buffer.byteLength(slice.at(-1)!.line) + 1;
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let pageCount = 0; pageCount < 20; pageCount += 1) {
    const page = await readCodexRolloutHistoryPage({
      readSlice: async (_path, _thread, before) => {
        const end = before ?? size;
        return { device: "1", inode: "2", size, start: 0, end, lineStart: 0, rows: slice.filter((row) => row.offset < end) };
      },
    }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 3, ...(cursor ? { cursor } : {}) }, new AbortController().signal);
    ids.unshift(...page.messages.map((message) => message.id));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  assert.equal(new Set(ids).size, ids.length, `no message twice: ${ids.join(", ")}`);
  assert.equal(ids.length, realItems.length);
});

test("codex: a reply whose records name no turn is read once, by offset", async () => {
  const page = await history([
    { timestamp: iso(500), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    { timestamp: iso(600), type: "event_msg", payload: { type: "item_completed", completed_at_ms: 600, item: { type: "AgentMessage", id: "msg_x", content: [{ type: "Text", text: "no turn" }] } } },
    { timestamp: iso(601), type: "response_item", payload: { type: "message", id: "msg_x", role: "assistant", content: [{ type: "output_text", text: "no turn" }] } },
  ]);
  assert.deepEqual(page.messages.map((message) => message.body), ["no turn"]);
  assert.match(page.messages[0]!.id, /^a:thread:\d+$/u);
});

test("codex: an item whose text this reader cannot take does not hide its twin", async () => {
  const page = await history([
    { timestamp: iso(500), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    { timestamp: iso(600), type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", completed_at_ms: 600, item: { type: "AgentMessage", id: "msg_y", content: [{ type: "Unknown", data: 1 }] } } },
    { timestamp: iso(601), type: "response_item", payload: { type: "message", id: "msg_y", role: "assistant", internal_chat_message_metadata_passthrough: { turn_id: "turn-1" }, content: [{ type: "output_text", text: "still here" }] } },
  ]);
  assert.deepEqual(page.messages.map((message) => [message.id, message.body]), [["a:turn-1:msg_y", "still here"]]);
});

test("codex: a rollback removes the item-keyed messages of the turns it undoes", async () => {
  const page = await history([
    ...realTurn,
    { timestamp: iso(9_000_000_000_000), type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
  ]);
  assert.deepEqual(page.messages, []);
});

test("codex: a turnless reply record read first takes the turn its item names", async () => {
  const page = await history([
    { timestamp: iso(600), type: "response_item", payload: { type: "message", id: "msg_z", role: "assistant", content: [{ type: "output_text", text: "late turn" }] } },
    { timestamp: iso(601), type: "event_msg", payload: { type: "item_completed", turn_id: "turn-9", completed_at_ms: 601, item: { type: "AgentMessage", id: "msg_z", content: [{ type: "Text", text: "late turn" }] } } },
  ]);
  assert.deepEqual(page.messages.map((message) => [message.id, message.turnId, message.completedAt]), [["a:turn-9:msg_z", "turn-9", 601]]);
});
