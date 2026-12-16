import assert from "node:assert/strict";
import test from "node:test";
import type { WebSocket } from "ws";
import { WebBus } from "../../src/webui/web-bus.ts";
import { WorkerHistoryError, createWorkerHistoryReader } from "../../src/webui/worker-history-reader.ts";
import { readReadyWorkerTurns } from "../../src/webui/worker-native-read.ts";

const turn = (text = "done") => ({ id: "turn", status: "completed", startedAt: 1, completedAt: 2, items: [{ type: "agentMessage", id: "a1", text, phase: "final_answer" }] });
const nativePage = (body = "done") => ({
  messages: [{ id: "a:turn:a1", turnId: "turn", body, completedAt: 2_000, terminalStatus: "completed", turnOrder: 0, itemOrder: 0 }],
  hasOlder: false, openTurnIds: [], terminalTurnIds: ["turn"],
});
const resolveWorker = (mappingId = "m1") => (nickname: string) => nickname === "worker"
  ? { endpointId: "local", threadId: "thread", mappingId }
  : undefined;

function fakeSocket(): WebSocket {
  return { readyState: 1, bufferedAmount: 0, send: () => undefined, close: () => undefined } as unknown as WebSocket;
}

function subscribe(bus: WebBus, socket: WebSocket) {
  bus.add(socket);
  return bus.subscribe(socket, { nickname: "worker", endpointId: "local", threadId: "thread", mappingId: "m1", requestId: crypto.randomUUID() });
}

test("shares one native read across subscriptions but rejects overlap from the same subscription", async () => {
  const bus = new WebBus(); const first = subscribe(bus, fakeSocket()), second = subscribe(bus, fakeSocket());
  let resolve!: (page: ReturnType<typeof nativePage>) => void; let reads = 0;
  const pending = new Promise<ReturnType<typeof nativePage>>((done) => { resolve = done; });
  const reader = createWorkerHistoryReader({ bus, resolveSession: resolveWorker(), readTurns: async () => { reads += 1; return pending; } });

  const one = reader.read(first.subscriptionId, "worker", 20);
  const two = reader.read(second.subscriptionId, "worker", 20);
  await assert.rejects(reader.read(first.subscriptionId, "worker", 20), (error) => error instanceof WorkerHistoryError && error.code === "busy");
  assert.equal(reads, 1);
  resolve(nativePage());
  assert.deepEqual((await one).messages.map((message) => message.body), ["done"]);
  assert.deepEqual((await two).messages.map((message) => message.body), ["done"]);
});

test("subscription removal and HTTP cancellation detach consumers and abort the last native read", async () => {
  const bus = new WebBus(); const socket = fakeSocket(); const subscription = subscribe(bus, socket);
  let aborted = false;
  const reader = createWorkerHistoryReader({
    bus, resolveSession: resolveWorker(),
    readTurns: async (_endpoint, _thread, _mapping, _limit, _cursor, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true })),
  });
  const requestAbort = new AbortController();
  const read = reader.read(subscription.subscriptionId, "worker", 20, undefined, requestAbort.signal);
  requestAbort.abort();
  await assert.rejects(read);
  assert.equal(aborted, true);

  const next = subscribe(bus, socket);
  aborted = false;
  const removed = reader.read(next.subscriptionId, "worker", 20);
  bus.unsubscribe(socket);
  await assert.rejects(removed);
  assert.equal(aborted, true);
});

test("revalidates the complete mapping after the raw read before extracting text", async () => {
  const bus = new WebBus(); const subscription = subscribe(bus, fakeSocket());
  let mappingId = "m1"; let resolve!: (page: ReturnType<typeof nativePage>) => void;
  const pending = new Promise<ReturnType<typeof nativePage>>((done) => { resolve = done; });
  const reader = createWorkerHistoryReader({ bus, resolveSession: (nickname) => resolveWorker(mappingId)(nickname), readTurns: async () => pending });
  const read = reader.read(subscription.subscriptionId, "worker", 20);
  mappingId = "m2";
  resolve(nativePage("must not be returned"));
  await assert.rejects(read, (error) => error instanceof WorkerHistoryError && error.code === "stale");
});

test("ready native reads request bounded message summaries through the existing lease and never activate", async () => {
  const lease = { endpointId: "local", endpointGeneration: 3, leaseId: "lease" } as never;
  const requests: unknown[][] = [];
  const read = (cursor?: string) => readReadyWorkerTurns({
    withReadyWorkLease: async (endpointId, run) => { assert.equal(endpointId, "local"); return run(lease); },
    request: async (...args) => {
      requests.push(args);
      assert.equal((args[2] as any).limit, 12, "foreground history should use Codex Web UI's bounded native turn page");
      if (args[1] === "thread/turns/list" && (args[2] as any).cursor === "older-page") return {
        data: [{ ...turn("older"), id: "older-turn", itemsView: "summary" }],
        nextCursor: null,
        backwardsCursor: null,
      };
      if (args[1] === "thread/turns/list") return {
        data: [{
          ...turn(), itemsView: "summary",
          items: [
            { type: "userMessage", id: "u1", content: [{ type: "text", text: "work" }] },
            { type: "agentMessage", id: "a1", text: "done", phase: "final_answer" },
          ],
        }],
        nextCursor: "older-page", backwardsCursor: null,
      };
      throw new Error(`unexpected method: ${String(args[1])}`);
    },
  }, "local", "thread", 1, cursor, new AbortController().signal);
  const page = await read();
  assert.deepEqual(page.messages.map((message) => message.body), ["done"]);
  assert.equal(page.hasOlder, true);
  assert.ok(page.nextCursor);
  const withinTurn = await read(page.nextCursor);
  assert.deepEqual(withinTurn.messages.map((message) => message.body), ["work"]);
  assert.equal(withinTurn.hasOlder, true);
  assert.ok(withinTurn.nextCursor);
  const older = await read(withinTurn.nextCursor);
  assert.deepEqual(older.messages.map((message) => message.body), ["older"]);
  assert.equal(older.hasOlder, false);
  assert.deepEqual(requests.map((request) => request[1]), ["thread/turns/list", "thread/turns/list", "thread/turns/list"]);
  assert.equal((requests[0]?.[2] as any).cursor, undefined);
  assert.equal((requests[1]?.[2] as any).cursor, undefined);
  assert.equal((requests[2]?.[2] as any).cursor, "older-page");
  assert.equal((requests[0]?.[2] as any).itemsView, "summary");
  assert.ok(requests.every((request) => request[0] === "local" && request[4] === lease));
  assert.equal(requests.some((request) => request[1] === "thread/read"), false);

  let touched = false;
  await assert.rejects(readReadyWorkerTurns({
    withReadyWorkLease: async () => { throw new Error("not ready"); },
    request: async () => { touched = true; return { thread: { turns: [] } }; },
  }, "remote", "thread", 20, undefined, new AbortController().signal), /not ready/u);
  assert.equal(touched, false);
});

test("native Web UI paging wraps one stable turn cursor without head-relative message boundaries", async () => {
  let requests = 0;
  const cursors: unknown[] = [];
  const request = async (_endpoint: string, method: string, params: unknown) => {
    requests += 1;
    assert.equal(method, "thread/turns/list");
    assert.equal((params as any).itemsView, "summary");
    assert.equal((params as any).limit, 12, "message count must not expand the bounded native turn page");
    cursors.push((params as any).cursor);
    return {
      data: [{ id: "turn", status: "completed", itemsView: "summary", items: [] }],
      nextCursor: (params as any).cursor === undefined ? "older" : null,
      backwardsCursor: null,
    };
  };
  const deps = {
    withReadyWorkLease: async (_endpoint, run) => run({ endpointId: "local", endpointGeneration: 1, leaseId: "lease" } as never),
    request,
  } satisfies Parameters<typeof readReadyWorkerTurns>[0];
  const page = await readReadyWorkerTurns(deps, "local", "thread", 20, undefined, new AbortController().signal);

  assert.deepEqual(page.messages, []);
  // A page that cannot answer the requested count walks to the next one rather than
  // returning almost nothing: a single large turn used to fill the bounded transfer and
  // leave a `count: 20` request with one or two messages. The walk stops when the
  // transcript runs out, and each native page still asks for the same bounded 12 turns.
  assert.deepEqual(cursors, [undefined, "older"], "it followed the older cursor itself");
  assert.equal(requests, 2);
  assert.equal(page.nextCursor, undefined, "no cursor once the transcript is exhausted");
});

// The walk is bounded: a transcript that keeps offering more never turns one read into an
// unbounded ssh transfer.
test("native Web UI paging stops walking at its page budget", async () => {
  let requests = 0;
  const page = await readReadyWorkerTurns({
    withReadyWorkLease: async (_endpoint: string, run: (lease: never) => unknown) =>
      run({ endpointId: "local", endpointGeneration: 1, leaseId: "lease" } as never),
    request: async (_endpoint: string, _method: string, params: unknown) => {
      requests += 1;
      assert.equal((params as any).limit, 12, "message count must not expand the bounded native turn page");
      return {
        data: [{ id: `turn-${requests}`, status: "completed", itemsView: "summary", items: [] }],
        nextCursor: `older-${requests}`,          // always more available
        backwardsCursor: null,
      };
    },
  } as never, "local", "thread", 500, undefined, new AbortController().signal);

  assert.equal(requests, 8, "walked exactly the budget, not until the count was met");
  assert.ok(page.nextCursor, "and still hands back a cursor so the caller can continue");
});

test("native Web UI paging never requests full tool history", async () => {
  const views: string[] = [];
  const page = await readReadyWorkerTurns({
    withReadyWorkLease: async (_endpoint, run) => run({ endpointId: "legacy", endpointGeneration: 1, leaseId: "lease" } as never),
    request: async (_endpoint, method, params) => {
      assert.equal(method, "thread/turns/list");
      const view = String((params as any).itemsView);
      views.push(view);
      return {
        data: [{
          id: "turn", status: "completed", itemsView: view,
          items: [
            { type: "userMessage", id: "user", clientId: "client", content: [{ type: "text", text: "hello" }] },
            { type: "agentMessage", id: "final", text: "done", phase: "final_answer" },
          ],
        }],
        nextCursor: null,
        backwardsCursor: null,
      };
    },
  }, "legacy", "thread", 20, undefined, new AbortController().signal);

  assert.deepEqual(views, ["summary"]);
  assert.deepEqual(page.messages.map((message) => message.body), ["hello", "done"]);
});

test("history pages prove terminal turns and preserve native read failures", async () => {
  const bus = new WebBus(); const subscription = subscribe(bus, fakeSocket());
  const expected = new Error("thread read failed");
  const failed = createWorkerHistoryReader({
    bus, resolveSession: resolveWorker(),
    readTurns: async () => { throw expected; },
  });
  await assert.rejects(failed.read(subscription.subscriptionId, "worker", 20), (error) => error === expected);

  const next = subscribe(bus, fakeSocket());
  const reader = createWorkerHistoryReader({
    bus, resolveSession: resolveWorker(),
    readTurns: async () => nativePage(),
  });
  const page = await reader.read(next.subscriptionId, "worker", 20);
  assert.deepEqual(page.terminalTurnIds, ["turn"]);
});

// The reported symptom: one very large turn fills the bounded native page, so a request
// for 20 messages came back with a couple and the caller had to guess it should page.
test("a large turn no longer starves the requested message count", async () => {
  const bigTurn = {
    id: "huge", status: "completed", itemsView: "summary",
    items: [{ type: "userMessage", id: "u", content: [{ type: "text", text: "go", text_elements: [] }] },
      { type: "agentMessage", id: "a", text: "x".repeat(200) }],
  };
  let served = 0;
  const page = await readReadyWorkerTurns({
    withReadyWorkLease: async (_endpoint: string, run: (lease: never) => unknown) =>
      run({ endpointId: "local", endpointGeneration: 1, leaseId: "lease" } as never),
    request: async (_endpoint: string, _method: string, params: unknown) => {
      served += 1;
      // Each bounded page holds only this one big turn — exactly the starving case.
      return {
        data: [{ ...bigTurn, id: `huge-${served}` }],
        nextCursor: served < 5 ? `older-${served}` : null,
        backwardsCursor: null,
      };
    },
  } as never, "local", "thread", 8, undefined, new AbortController().signal);

  assert.ok(served > 1, "it kept reading instead of returning a near-empty page");
  assert.ok(page.messages.length >= 4,
    `expected the walk to accumulate messages, got ${page.messages.length} from ${served} pages`);
});

test("a window with no turn boundary is paged past, not rejected, so the panel still gets messages", async () => {
  const lease = { endpointId: "local", endpointGeneration: 3, leaseId: "lease" } as never;
  const cursors: Array<string | undefined> = [];
  // The shape the Claude transcript reader returns when a byte window lands entirely inside one
  // oversized turn: no turns, but a cursor past the window. The layer under test used to reject
  // that outright ("empty thread history page had a continuation cursor"), which left the session
  // unreadable for as long as that turn stayed newest.
  const page = await readReadyWorkerTurns({
    withReadyWorkLease: async (_endpointId, run) => run(lease),
    request: async (...args) => {
      if (args[1] !== "thread/turns/list") throw new Error(`unexpected method ${String(args[1])}`);
      const cursor = (args[2] as { cursor?: string }).cursor;
      cursors.push(cursor);
      if (cursor === undefined) return { data: [], nextCursor: "past-the-huge-turn", backwardsCursor: null };
      return {
        data: [{
          ...turn(), id: "older-turn", itemsView: "summary",
          items: [
            { type: "userMessage", id: "u1", content: [{ type: "text", text: "still readable" }] },
            { type: "agentMessage", id: "a1", text: "and so is the reply", phase: "final_answer" },
          ],
        }],
        nextCursor: null,
        backwardsCursor: null,
      };
    },
  }, "local", "thread", 20, undefined, new AbortController().signal);

  assert.deepEqual(cursors, [undefined, "past-the-huge-turn"], "the empty window is walked past within one request");
  assert.deepEqual(page.messages.map((message) => message.body), ["still readable", "and so is the reply"]);
});

// A page is stamped with the seq its read began at, so the panel can tell a live event that is
// newer than the page from one the page already contains. A viewer joining a read someone else
// started cannot know where that read began against ITS stream, so it gets 0: every live row wins.
test("a page carries the seq its native read began at, and 0 for a viewer joining that read", async () => {
  const bus = new WebBus(); const first = subscribe(bus, fakeSocket()), second = subscribe(bus, fakeSocket());
  bus.publishWorker("local", "thread", { kind: "turn-started", turnId: "turn" });
  bus.publishWorker("local", "thread", { kind: "turn-started", turnId: "turn-2" });
  let resolve!: (page: ReturnType<typeof nativePage>) => void;
  const pending = new Promise<ReturnType<typeof nativePage>>((done) => { resolve = done; });
  const reader = createWorkerHistoryReader({ bus, resolveSession: resolveWorker(), readTurns: async () => pending });
  const own = reader.read(first.subscriptionId, "worker", 20);
  bus.publishWorker("local", "thread", { kind: "turn-started", turnId: "turn-3" });
  const joined = reader.read(second.subscriptionId, "worker", 20);
  resolve(nativePage());
  assert.equal((await own).atSeq, 2);
  assert.equal((await joined).atSeq, 0);
});
