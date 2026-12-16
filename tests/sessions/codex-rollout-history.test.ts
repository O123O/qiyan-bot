import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCodexRolloutHistoryPage, readLocalRolloutSlice, type RolloutSlice } from "../../src/sessions/codex-rollout-history.ts";

const row = (offset: number, value: unknown) => ({ offset, line: JSON.stringify(value) });
const event = (timestamp: string, type: string, turnId: string) => ({ timestamp, type: "event_msg", payload: { type, turn_id: turnId } });
const message = (timestamp: string, role: "user" | "assistant", text: string, phase?: string, turnId?: string) => ({
  timestamp,
  type: "response_item",
  payload: {
    type: "message", role, ...(phase ? { phase } : {}),
    ...(turnId ? { internal_chat_message_metadata_passthrough: { turn_id: turnId } } : {}),
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
  },
});
const userMessage = (timestamp: string, text: string) => ({
  timestamp,
  type: "event_msg",
  payload: { type: "user_message", message: text, images: [] },
});
const imageMessage = (timestamp: string) => ({
  timestamp,
  type: "event_msg",
  payload: {
    type: "user_message", message: "", images: ["data:image/png;base64,AA=="],
  },
});

test("shows semantic user messages but hides raw app-server control messages", async () => {
  const rows = [
    row(100, event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
    row(200, message("2026-01-01T00:00:01Z", "user", "<subagent_notification>internal result</subagent_notification>")),
    row(300, { timestamp: "2026-01-01T00:00:02Z", type: "event_msg", payload: { type: "user_message", client_id: "to:web:input", message: "real prompt", images: [] } }),
    row(400, message("2026-01-01T00:00:03Z", "assistant", "answer", "final_answer")),
    row(500, event("2026-01-01T00:00:04Z", "task_complete", "turn-1")),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 600, start: 0, end: 600, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.role ?? "worker", item.body]), [["you", "real prompt"], ["worker", "answer"]]);
  assert.equal(page.messages[0]!.clientId, "to:web:input");
});

test("reads recent Codex messages from bounded rollout slices without native turn history", async () => {
  const slices: RolloutSlice[] = [{
    device: "1", inode: "2", size: 10_000, start: 5_000, end: 10_000, lineStart: 5_000,
    rows: [
      row(5_100, event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
      row(5_200, userMessage("2026-01-01T00:00:01Z", "hello")),
      row(5_300, message("2026-01-01T00:00:02Z", "assistant", "working", "commentary")),
      row(5_400, message("2026-01-01T00:00:03Z", "assistant", "done", "final_answer")),
      row(5_500, event("2026-01-01T00:00:04Z", "task_complete", "turn-1")),
    ],
  }];
  const calls: Array<{ before?: number; maxBytes: number }> = [];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async (_path, _threadId, before, maxBytes) => {
      calls.push({ ...(before === undefined ? {} : { before }), maxBytes });
      return slices.shift()!;
    },
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 2 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.role ?? "worker", item.body, item.turnId, item.terminalStatus, item.phase]), [
    ["worker", "working", "turn-1", "completed", "commentary"],
    ["worker", "done", "turn-1", "completed", "final_answer"],
  ]);
  assert.deepEqual(page.terminalTurnIds, ["turn-1"]);
  assert.equal(page.hasOlder, true);
  assert.ok(page.nextCursor);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.maxBytes <= 8 * 1024 * 1024);
});

test("uses live native state for an incomplete tail turn", async () => {
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({
      device: "3", inode: "4", size: 1_000, start: 0, end: 1_000, lineStart: 0,
      rows: [row(100, message("2026-01-01T00:00:01Z", "assistant", "still working", "commentary"))],
    }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "active", activeTurnId: "active-turn", limit: 20 }, new AbortController().signal);
  assert.equal(page.messages[0]!.turnId, "active-turn");
  assert.equal(page.messages[0]!.terminalStatus, "inProgress");
  assert.deepEqual(page.openTurnIds, ["active-turn"]);
});

test("local rollout slices transfer only conversational and turn-boundary rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-rollout-"));
  const threadId = "019f0000-0000-7000-8000-000000000001";
  const path = join(dir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const lines = [
    JSON.stringify(event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
    JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "x".repeat(1_000) } }),
    JSON.stringify(message("2026-01-01T00:00:01Z", "assistant", "visible", "commentary")),
  ];
  await writeFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  const slice = await readLocalRolloutSlice(path, threadId, undefined, 8 * 1024 * 1024, new AbortController().signal);
  assert.equal(slice.start, 0);
  assert.equal(slice.rows.length, 2);
  assert.ok(slice.rows.every((item) => !item.line.includes("function_call_output")));
});

test("a never-materialized rollout is empty only when the caller permits it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-rollout-"));
  const threadId = "019f0000-0000-7000-8000-000000000002";
  const path = join(dir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const signal = new AbortController().signal;

  await assert.rejects(
    readLocalRolloutSlice(path, threadId, undefined, 8 * 1024 * 1024, signal),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  assert.deepEqual(
    await readLocalRolloutSlice(path, threadId, undefined, 8 * 1024 * 1024, signal, true),
    { device: "unmaterialized", inode: threadId, size: 0, start: 0, end: 0, lineStart: 0, rows: [] },
  );
});

test("carries terminal status across message-page boundaries and exposes only the authoritative active turn", async () => {
  const rows = [
    row(100, message("2026-01-01T00:00:01Z", "assistant", "old-one", "commentary", "old")),
    row(200, message("2026-01-01T00:00:02Z", "assistant", "old-two", "final_answer", "old")),
    row(300, event("2026-01-01T00:00:03Z", "task_complete", "old")),
    row(400, event("2026-01-01T00:00:04Z", "task_started", "active")),
    row(500, message("2026-01-01T00:00:05Z", "assistant", "new", "commentary", "active")),
  ];
  const readSlice = async (_path: string, _threadId: string, before: number | undefined): Promise<RolloutSlice> => ({
    device: "1", inode: "2", size: 600, start: 0, end: before ?? 600, lineStart: 0, rows: rows.filter((item) => item.offset < (before ?? 600)),
  });
  const input = { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "active", activeTurnId: "active", limit: 1 };
  const first = await readCodexRolloutHistoryPage({ readSlice }, input, new AbortController().signal);
  const second = await readCodexRolloutHistoryPage({ readSlice }, { ...input, cursor: first.nextCursor! }, new AbortController().signal);
  const third = await readCodexRolloutHistoryPage({ readSlice }, { ...input, cursor: second.nextCursor! }, new AbortController().signal);
  assert.deepEqual([first.messages[0]!.body, second.messages[0]!.body, third.messages[0]!.body], ["new", "old-two", "old-one"]);
  assert.equal(third.messages[0]!.terminalStatus, "completed");
  assert.deepEqual(third.openTurnIds, ["active"]);
});

test("maps aborted and error completions to interrupted and failed terminal turns", async () => {
  const rows = [
    row(100, message("2026-01-01T00:00:01Z", "assistant", "aborted", "commentary", "a")),
    row(200, event("2026-01-01T00:00:02Z", "turn_aborted", "a")),
    row(300, message("2026-01-01T00:00:03Z", "assistant", "failed", "commentary", "f")),
    row(400, { timestamp: "2026-01-01T00:00:04Z", type: "event_msg", payload: { type: "task_complete", turn_id: "f", error: { message: "no" } } }),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 500, start: 0, end: 500, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.body, item.terminalStatus]), [["aborted", "interrupted"], ["failed", "failed"]]);
  assert.deepEqual(page.terminalTurnIds, ["a", "f"]);
});

test("removes rolled-back turns from paged history", async () => {
  const rows = [
    row(100, userMessage("2026-01-01T00:00:01Z", "keep")),
    row(200, userMessage("2026-01-01T00:00:02Z", "remove")),
    row(300, { timestamp: "2026-01-01T00:00:03Z", type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
    row(400, userMessage("2026-01-01T00:00:04Z", "latest")),
  ];
  const readSlice = async (_path: string, _threadId: string, before: number | undefined): Promise<RolloutSlice> => ({
    device: "1", inode: "2", size: 500, start: 0, end: before ?? 500, lineStart: 0, rows: rows.filter((item) => item.offset < (before ?? 500)),
  });
  const input = { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 1 };
  const first = await readCodexRolloutHistoryPage({ readSlice }, input, new AbortController().signal);
  const second = await readCodexRolloutHistoryPage({ readSlice }, { ...input, cursor: first.nextCursor! }, new AbortController().signal);
  assert.deepEqual([first.messages[0]!.body, second.messages[0]!.body], ["latest", "keep"]);
  assert.equal(second.hasOlder, false);
});

test("rollback skips standalone assistant turns without consuming the user-turn count", async () => {
  const rows = [
    row(100, userMessage("2026-01-01T00:00:01Z", "keep")),
    row(200, userMessage("2026-01-01T00:00:02Z", "remove")),
    row(250, message("2026-01-01T00:00:02Z", "assistant", "standalone", "commentary", "standalone")),
    row(300, { timestamp: "2026-01-01T00:00:03Z", type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 400, start: 0, end: 400, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => item.body), ["keep"]);
});

test("attachment-only user messages remain rollback turn boundaries", async () => {
  const rows = [
    row(100, userMessage("2026-01-01T00:00:01Z", "keep")),
    row(200, imageMessage("2026-01-01T00:00:02Z")),
    row(250, message("2026-01-01T00:00:02Z", "assistant", "image reply", "final_answer", "image")),
    row(300, { timestamp: "2026-01-01T00:00:03Z", type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 400, start: 0, end: 400, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => item.body), ["keep"]);
});

test("carries attachment-only rollback boundaries across bounded pages", async () => {
  const mib = 1024 * 1024;
  const size = 100 * mib;
  const rows = [
    row(1 * mib, userMessage("2026-01-01T00:00:01Z", "keep")),
    row(40 * mib, imageMessage("2026-01-01T00:00:02Z")),
    row(41 * mib, message("2026-01-01T00:00:02Z", "assistant", "image reply", "final_answer", "image")),
    row(70 * mib, { timestamp: "2026-01-01T00:00:03Z", type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
    row(80 * mib, userMessage("2026-01-01T00:00:04Z", "latest")),
  ];
  const readSlice = async (_path: string, _threadId: string, before: number | undefined, maxBytes: number): Promise<RolloutSlice> => {
    const end = before ?? size;
    const start = Math.max(0, end - maxBytes);
    return { device: "1", inode: "2", size, start, end, lineStart: start, rows: rows.filter((item) => item.offset >= start && item.offset < end) };
  };
  const input = { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 1 };
  let page = await readCodexRolloutHistoryPage({ readSlice }, input, new AbortController().signal);
  const bodies = [...page.messages.map((item) => item.body)];
  while (page.hasOlder && page.nextCursor) {
    page = await readCodexRolloutHistoryPage({ readSlice }, { ...input, cursor: page.nextCursor }, new AbortController().signal);
    bodies.push(...page.messages.map((item) => item.body));
  }
  assert.deepEqual(bodies, ["latest", "keep"]);
});

test("carries unresolved rollback state across bounded empty pages", async () => {
  const mib = 1024 * 1024;
  const size = 100 * mib;
  const rows = [
    row(1 * mib, userMessage("2026-01-01T00:00:01Z", "keep")),
    row(2 * mib, userMessage("2026-01-01T00:00:02Z", "remove")),
    row(60 * mib, message("2026-01-01T00:00:02Z", "assistant", "standalone", "commentary", "standalone")),
    row(70 * mib, { timestamp: "2026-01-01T00:00:03Z", type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
    row(80 * mib, userMessage("2026-01-01T00:00:04Z", "latest")),
  ];
  const readSlice = async (_path: string, _threadId: string, before: number | undefined, maxBytes: number): Promise<RolloutSlice> => {
    const end = before ?? size;
    const start = Math.max(0, end - maxBytes);
    return { device: "1", inode: "2", size, start, end, lineStart: start, rows: rows.filter((item) => item.offset >= start && item.offset < end) };
  };
  const input = { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 1 };
  let page = await readCodexRolloutHistoryPage({ readSlice }, input, new AbortController().signal);
  assert.equal(page.messages[0]!.body, "latest");
  const bodies: string[] = [];
  while (page.hasOlder && page.nextCursor) {
    page = await readCodexRolloutHistoryPage({ readSlice }, { ...input, cursor: page.nextCursor }, new AbortController().signal);
    bodies.push(...page.messages.map((item) => item.body));
  }
  assert.deepEqual(bodies, ["keep"]);
});

// CODEX STOPPED WRITING `user_message`. A thread started on a newer binary records the owner's
// message as `item_completed` carrying a `UserMessage` item, and nothing else in the rollout
// names the owner — so every message the owner had ever sent vanished from the panel of every
// worker created after that change, while the worker's own replies, still written as
// `response_item` messages, kept arriving. It read as the owner's half of the conversation
// being deleted rather than as history being unreadable.
//
// Measured on real rollouts: a thread from 2026-06 holds 364 `user_message` events and no
// `item_completed`; threads from 2026-09 onward hold zero `user_message` events and thousands
// of `item_completed`, 57 of them `UserMessage` on one worker whose panel showed the owner
// saying nothing across 84 turns.
const completedItem = (timestamp: string, turnId: string, item: Record<string, unknown>) => ({
  timestamp,
  type: "event_msg",
  payload: { type: "item_completed", thread_id: "thread", turn_id: turnId, item },
});

test("reads the owner's message from the item event current Codex writes", async () => {
  const rows = [
    row(100, event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
    row(200, completedItem("2026-01-01T00:00:01Z", "turn-1", {
      type: "UserMessage", id: "item-1", client_id: "to:web:input",
      content: [{ type: "text", text: "real prompt", text_elements: [] }],
    })),
    row(300, message("2026-01-01T00:00:02Z", "assistant", "answer", "final_answer")),
    row(400, event("2026-01-01T00:00:03Z", "task_complete", "turn-1")),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 500, start: 0, end: 500, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.role ?? "worker", item.body]), [["you", "real prompt"], ["worker", "answer"]]);
  assert.equal(page.messages[0]!.clientId, "to:web:input");
  // The turn the event names, so the panel pairs the question with the answer it got.
  assert.equal(page.messages[0]!.turnId, "turn-1");
});

// The worker's replies are read from `response_item` messages. Taking them from the item events
// too would show every answer twice -- and a current rollout carries BOTH for the same reply.
test("agent item events are not read as a second copy of the worker's answer", async () => {
  const rows = [
    row(100, event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
    row(200, completedItem("2026-01-01T00:00:01Z", "turn-1", {
      type: "UserMessage", id: "item-1", content: [{ type: "text", text: "ask", text_elements: [] }],
    })),
    row(300, completedItem("2026-01-01T00:00:02Z", "turn-1", { type: "AgentMessage", id: "item-2", text: "answer" })),
    row(400, { ...message("2026-01-01T00:00:03Z", "assistant", "answer", "final_answer"), payload: { ...message("2026-01-01T00:00:03Z", "assistant", "answer", "final_answer").payload, id: "item-2" } }),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 500, start: 0, end: 500, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.role ?? "worker", item.body]), [["you", "ask"], ["worker", "answer"]]);
});

// Neither spelling may be dropped in favour of the other: a rollout is written by whichever
// version started the thread, and both kinds of thread are live at once. No real file mixes
// them -- 657 of 744 hold only the old spelling and 42 only the new -- so this fixture is
// deliberately stronger than anything on disk: it proves the two branches do not shadow each
// other, which a per-file test could not.
test("both spellings of the owner's message are read from one rollout", async () => {
  const rows = [
    row(100, event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
    row(200, userMessage("2026-01-01T00:00:01Z", "the old way")),
    row(300, message("2026-01-01T00:00:02Z", "assistant", "first answer", "final_answer")),
    row(400, event("2026-01-01T00:00:03Z", "task_complete", "turn-1")),
    row(500, event("2026-01-01T00:00:04Z", "task_started", "turn-2")),
    row(600, completedItem("2026-01-01T00:00:05Z", "turn-2", {
      type: "UserMessage", id: "item-1", content: [{ type: "text", text: "the new way", text_elements: [] }],
    })),
    row(700, message("2026-01-01T00:00:06Z", "assistant", "second answer", "final_answer")),
    row(800, event("2026-01-01T00:00:07Z", "task_complete", "turn-2")),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 900, start: 0, end: 900, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.role ?? "worker", item.body]), [
    ["you", "the old way"], ["worker", "first answer"],
    ["you", "the new way"], ["worker", "second answer"],
  ]);
});

// The transfer filter runs over raw bytes before anything is parsed, so a line it drops can
// never reach the reader however right the parser is. This is the half that actually failed in
// production: the line was filtered out on the machine that holds the rollout.
test("local rollout slices carry the item event the owner's message now arrives in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-rollout-item-"));
  const threadId = "019f0000-0000-7000-8000-000000000002";
  const path = join(dir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const lines = [
    JSON.stringify(completedItem("2026-01-01T00:00:01Z", "turn-1", {
      type: "UserMessage", id: "item-1", content: [{ type: "text", text: "carried", text_elements: [] }],
    })),
    // Not conversational, and must stay off the wire.
    JSON.stringify(completedItem("2026-01-01T00:00:02Z", "turn-1", {
      type: "CommandExecution", id: "item-2", command: "x".repeat(1_000),
    })),
  ];
  await writeFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  const slice = await readLocalRolloutSlice(path, threadId, undefined, 8 * 1024 * 1024, new AbortController().signal);
  assert.equal(slice.rows.length, 1);
  assert.ok(slice.rows[0]!.line.includes("UserMessage"));
  assert.ok(!slice.rows[0]!.line.includes("CommandExecution"));
});

const itemCompleted = (timestamp: string, turnId: string, item: Record<string, unknown>) => ({
  timestamp, type: "event_msg", payload: { type: "item_completed", thread_id: "thread", turn_id: turnId, item },
});

test("reads a reply delivered asynchronously, which Codex writes only as a completed item", async () => {
  const rows = [
    row(100, event("2026-01-01T00:00:00Z", "task_started", "turn-1")),
    row(200, itemCompleted("2026-01-01T00:00:01Z", "turn-1", { type: "UserMessage", id: "u1", client_id: "to:web:1", content: [{ type: "text", text: "is mine largest?" }] })),
    row(300, { ...message("2026-01-01T00:00:02Z", "assistant", "checking", "commentary", "turn-1"), payload: { ...message("2026-01-01T00:00:02Z", "assistant", "checking", "commentary", "turn-1").payload, id: "msg_1" } }),
    // The ordinary reply's own completed item: its twin is the response_item above, so it must not be read again.
    row(350, itemCompleted("2026-01-01T00:00:02Z", "turn-1", { type: "AgentMessage", id: "msg_1", phase: "commentary", content: [{ type: "Text", text: "checking" }] })),
    row(400, itemCompleted("2026-01-01T00:00:03Z", "turn-1", { type: "AgentMessage", id: "call_1", phase: "final_answer", delivery: "async", content: [{ type: "Text", text: "Yes, yours is the largest." }] })),
  ];
  const page = await readCodexRolloutHistoryPage({
    readSlice: async () => ({ device: "1", inode: "2", size: 500, start: 0, end: 500, lineStart: 0, rows }),
  }, { path: "/x/rollout-thread.jsonl", threadId: "thread", nativeStatus: "active", activeTurnId: "turn-1", limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => [item.role ?? "worker", item.body, item.turnId, item.phase]), [
    ["you", "is mine largest?", "turn-1", undefined],
    ["worker", "checking", "turn-1", "commentary"],
    ["worker", "Yes, yours is the largest.", "turn-1", "final_answer"],
  ]);
});

test("a line straddling a slice boundary is read whole by the next slice, not dropped by both", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-rollout-boundary-"));
  const threadId = "019f0000-0000-7000-8000-0000000000b1";
  const path = join(dir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const slice = 8 * 1024 * 1024;
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const tail = line(message("2026-01-01T00:00:09Z", "assistant", "tail", "final_answer", "turn-1"));
  const straddler = line(userMessage("2026-01-01T00:00:05Z", "straddling the boundary"));
  // Filler sized so the first 8 MB slice (read back from the end) starts in the middle of `straddler`.
  const fillerLine = line({ timestamp: "2026-01-01T00:00:01Z", type: "response_item", payload: { type: "reasoning", text: "x".repeat(1000) } });
  const afterCount = Math.floor((slice - tail.length - Math.floor(straddler.length / 2)) / fillerLine.length);
  const after = fillerLine.repeat(afterCount);
  const gap = slice - tail.length - after.length;
  const pad = line({ timestamp: "2026-01-01T00:00:06Z", type: "response_item", payload: { type: "reasoning", text: "y".repeat(Math.max(0, gap - straddler.length / 2 - 120)) } });
  const head = line(event("2026-01-01T00:00:00Z", "task_started", "turn-1")) + fillerLine.repeat(50);
  const body = head + straddler + pad + after + tail;
  await writeFile(path, body, { mode: 0o600 });
  const straddleStart = Buffer.byteLength(head);
  const sliceStart = Buffer.byteLength(body) - slice;
  assert.ok(sliceStart > straddleStart && sliceStart < straddleStart + Buffer.byteLength(straddler),
    "fixture must put the slice boundary inside the straddling line");

  const page = await readCodexRolloutHistoryPage({
    readSlice: (p, t, before, maxBytes, signal) => readLocalRolloutSlice(p, t, before, maxBytes, signal),
  }, { path, threadId, nativeStatus: "idle", activeTurnId: null, limit: 20 }, new AbortController().signal);
  assert.deepEqual(page.messages.map((item) => item.body), ["straddling the boundary", "tail"]);
});
