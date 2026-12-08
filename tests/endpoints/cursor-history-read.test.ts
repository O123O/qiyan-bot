import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { CursorRuntime, type CursorPluginClient } from "../../src/endpoints/cursor-runtime.ts";
import { readReadyWorkerTurns } from "../../src/webui/worker-native-read.ts";
import type { CursorSessionEvent } from "../../src/cursor-host/session.ts";

// The seam between the Cursor runtime and the reader that actually serves a worker's
// conversation to its owner. The runtime's own tests prove `thread/turns/list` returns what the
// runtime intends; they cannot prove the READER understands it, and that gap has cost this
// project real defects — history refused by routing, history served in a shape the reader
// dropped on the floor, and a transcript capped at one page.
//
// Why a 7ms test exists beside a 600s one: docs/development/hot-plugin-harness-design.md §11,
// "an acceptance test proves the wiring EXISTS; a seam test proves the shapes AGREE".
function storedTurn(index: number): Record<string, unknown> {
  const id = `run-${index}`;
  const question = `question ${index}`;
  return {
    id,
    status: "completed",
    items: [
      {
        type: "userMessage", id: `${id}:request`, text: question, phase: "request",
        content: [{ type: "text", text: question }],
      },
      { type: "agentMessage", id: `${id}:0`, text: `answer ${index}`, phase: "final_answer" },
    ],
  };
}

class FakePlugin implements CursorPluginClient {
  running = false;
  history: Record<string, unknown>[] = [];
  readonly calls: Array<{ method: string; params: readonly unknown[] }> = [];
  private agents = 0;
  constructor(private readonly emit: (event: CursorSessionEvent) => void) { void this.emit; }

  async start(): Promise<{ contentDigest: string }> { this.running = true; return { contentDigest: "d".repeat(64) }; }
  async stop(): Promise<void> { this.running = false; }
  async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    this.calls.push({ method, params });
    switch (method) {
      case "agentId": { this.agents += 1; return `agent-${this.agents}` as unknown as T; }
      case "history": return this.history as unknown as T;
      case "send": return true as unknown as T;
      case "quiesce": return { empty: true, sessions: [] } as T;
      default: return undefined as T;
    }
  }
}

async function started(turns: number): Promise<{ endpoint: CursorRuntime; plugin: FakePlugin; threadId: string }> {
  let plugin!: FakePlugin;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    model: "composer-1",
    createPlugin: (handlers) => { plugin = new FakePlugin(handlers.onEvent); return plugin; },
  });
  await endpoint.start();
  const view = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/work/repo" });
  plugin.history = Array.from({ length: turns }, (_value, index) => storedTurn(index));
  return { endpoint, plugin, threadId: view.thread.id };
}

const reader = (endpoint: CursorRuntime) => ({
  withReadyWorkLease: async <T,>(_id: string, run: (lease: never) => Promise<T>) => await run(undefined as never),
  request: (_id: string, method: string, params: unknown) => endpoint.request(method, params),
});

test("a cursor worker's turn reaches the reader as a question and an answer", async () => {
  const { endpoint, threadId } = await started(1);

  const page = await readReadyWorkerTurns(
    reader(endpoint), "cursor-local", threadId, 20, undefined, new AbortController().signal,
  );

  // Both halves, with the roles the owner sees. An item the reader silently drops is the failure
  // this exists to catch: it looks like an empty conversation, not like a bug. A userMessage
  // carries `content` as typed parts and an agentMessage carries `text`; getting that wrong once
  // meant every question was dropped and answers appeared with nothing above them.
  assert.deepEqual(page.messages.map((message) => `${message.role ?? "worker"}:${message.body}`), [
    "you:question 0",
    "worker:answer 0",
  ]);
});

// The reader asks for 12 turns at a time and walks older pages only while `nextCursor` is
// non-null. A runtime that always answered null capped a worker's readable transcript at its
// newest 12 turns: healthy-looking, and quietly missing everything before that.
test("a transcript longer than one reader page is readable in full", async () => {
  const { endpoint, threadId } = await started(20);

  const page = await readReadyWorkerTurns(
    reader(endpoint), "cursor-local", threadId, 50, undefined, new AbortController().signal,
  );
  const bodies = page.messages.map((message) => message.body);
  assert.ok(bodies.includes("question 0"), "the oldest turn should still be reachable");
  assert.ok(bodies.includes("answer 19"), "the newest turn should be present");
});

// The reader walks pages with an RPC between them, over a DESCENDING view. A position-based
// cursor shifts by one when a turn is appended mid-walk, because appending to history prepends
// to that view — so exactly one turn is skipped, silently, on a worker that is answering while
// someone reads its transcript. Naming the turn survives it.
test("a turn arriving mid-read does not displace the page that follows", async () => {
  const { endpoint, plugin, threadId } = await started(20);

  const first = await endpoint.request<{ data: Array<{ id: string }>; nextCursor: string | null }>(
    "thread/turns/list", { threadId, limit: 12, sortDirection: "desc" },
  );
  assert.equal(first.data.length, 12);
  assert.ok(first.nextCursor);

  plugin.history = [...plugin.history, storedTurn(20)];

  const second = await endpoint.request<{ data: Array<{ id: string }> }>(
    "thread/turns/list", { threadId, limit: 12, sortDirection: "desc", cursor: first.nextCursor },
  );
  const seen = [...first.data, ...second.data].map((turn) => turn.id);
  assert.equal(new Set(seen).size, seen.length, "no turn should be repeated across pages");
  for (let index = 0; index < 20; index += 1) {
    assert.ok(seen.includes(`run-${index}`), `run-${index} was skipped between pages`);
  }
});

test("a cursor handed back from somewhere else is refused, not read as the beginning", async () => {
  const { endpoint, threadId } = await started(3);
  await assert.rejects(
    () => endpoint.request("thread/turns/list", { threadId, cursor: "a-turn-from-elsewhere" }),
    (error: AppError) => error.code === "CONFIGURATION_ERROR",
  );
});

// The paging contract above is only half the seam. The other half is CONTENT, and it is the
// half that has bitten: a turn's status reaching the reader wrong is invisible — the transcript
// renders, it just says the wrong thing happened. Every run read as "completed" once, because
// the status strings were compared in the wrong case.
test("a cancelled turn reaches the reader as interrupted, not as a finished one", async () => {
  const { endpoint, plugin, threadId } = await started(0);
  plugin.history = [
    { ...storedTurn(0), status: "interrupted" },
    { ...storedTurn(1), status: "inProgress" },
    storedTurn(2),
  ];

  const page = await endpoint.request<{ data: Array<{ id: string; status: string }> }>(
    "thread/turns/list", { threadId, limit: 12 },
  );
  assert.deepEqual(page.data.map((turn) => `${turn.id}:${turn.status}`), [
    "run-0:interrupted", "run-1:inProgress", "run-2:completed",
  ]);
});

// A failed turn carries its reason as the worker's own words, because the turn contract has no
// "failed" terminal. The owner must read why, not a question followed by silence.
test("a failed turn reaches the reader with a reason, not with nothing", async () => {
  const { endpoint, plugin, threadId } = await started(0);
  const question = "deploy it";
  plugin.history = [{
    id: "run-0", status: "completed",
    items: [
      {
        type: "userMessage", id: "run-0:request", text: question, phase: "request",
        content: [{ type: "text", text: question }],
      },
      { type: "agentMessage", id: "run-0:0", text: "This turn failed: model overloaded.", phase: "final_answer" },
    ],
  }];

  const page = await readReadyWorkerTurns(
    reader(endpoint), "cursor-local", threadId, 20, undefined, new AbortController().signal,
  );
  assert.deepEqual(page.messages.map((message) => `${message.role ?? "worker"}:${message.body}`), [
    "you:deploy it",
    "worker:This turn failed: model overloaded.",
  ]);
});

// A reader that re-reads the store while a turn runs sees the running turn grow between one page
// and the next. The message cursor is a position, so what the turn adds lands after it and the
// older rows it pages through do not move -- "load older" must keep working for the whole turn.
test("a running turn growing between pages does not make loading older messages stale", async () => {
  const say = (index: number) => ({ type: "agentMessage", id: `run-1:${index}`, text: `update ${index}`, phase: "final_answer", atMs: 1_000 + index });
  let items: Record<string, unknown>[] = [
    { type: "userMessage", id: "run-1:request", text: "go", phase: "request", content: [{ type: "text", text: "go" }], atMs: 1_000 },
    ...Array.from({ length: 6 }, (_value, index) => say(index + 1)),
  ];
  let status = "inProgress";
  const deps = {
    withReadyWorkLease: async <T,>(_id: string, run: (lease: never) => Promise<T>) => await run(undefined as never),
    request: async () => ({ data: [{ id: "run-1", status, itemsView: "full", startedAt: 1_000, items }], nextCursor: null }),
  };
  const newest = await readReadyWorkerTurns(deps, "cursor-local", "t", 3, undefined, new AbortController().signal);
  assert.deepEqual(newest.messages.map((message) => message.body), ["update 4", "update 5", "update 6"]);

  items = [...items, say(7)];
  const older = await readReadyWorkerTurns(deps, "cursor-local", "t", 3, newest.nextCursor, new AbortController().signal);
  assert.deepEqual(older.messages.map((message) => message.body), ["update 1", "update 2", "update 3"]);

  // The turn ENDING still retires the cursor: what a finished turn holds is no longer appended to.
  status = "completed";
  await assert.rejects(
    () => readReadyWorkerTurns(deps, "cursor-local", "t", 3, newest.nextCursor, new AbortController().signal),
    /cursor is stale/u,
  );
});
