import { once, on } from "node:events";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import { fixture } from "./fixture-server.ts";
import { event, page } from "../../src/client-api/protocol.ts";
import { ClientApi } from "../../src/client-api/server.ts";
import { ConversationStore } from "../../src/storage/conversation-store.ts";
import { createTestDatabase } from "../../src/storage/database.ts";
import { DeliveryStore } from "../../src/storage/delivery-store.ts";

function gatePromise() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
type Server = Awaited<ReturnType<typeof fixture>>;
const conversation = { kind: "worker", nickname: "mobile" };
const params = { threadId: "thread", turnId: "t", itemId: "a" };
async function connect(t: TestContext, api: Server) {
  const socket = new WebSocket(api.base.replace("http", "ws") + "/ws", {
    headers: { Authorization: "Bearer " + api.token },
  });
  t.after(() => socket.terminate());
  const messages = on(socket, "message", { signal: t.signal });
  await once(socket, "open");
  const send = (value: unknown) => socket.send(JSON.stringify(value));
  const next = async () => event.parse(JSON.parse(String((await messages.next()).value![0])));
  async function until<T extends ReturnType<typeof event.parse>["type"]>(type: T) {
    for (;;) {
      const message = await next();
      if (message.type === type) return message as Extract<typeof message, { type: T }>;
      assert.notEqual(message.type, "error");
    }
  }
  async function hello() {
    send({ type: "hello", protocol: 1 });
    assert.equal((await next()).type, "welcome");
    assert.equal((await next()).type, "conversations");
  }
  return { socket, send, next, until, hello };
}

test("a bearer socket never receives legacy broadcasts, including before hello", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  api.bus.broadcast({ type: "message", body: "unrelated", at: 1 });
  for (const invalid of [
    { type: "subscribe", conversation },
    { type: "hello", protocol: 2 },
  ]) {
    client.send(invalid);
    assert.equal((await client.until("error")).code, "protocol");
  }
  await client.hello();
  client.send({ type: "worker/subscribe" });
  assert.equal((await client.until("error")).code, "protocol");
  const url = api.base + "/api/v1/conversations";
  assert.equal((await fetch(url + "?token=" + api.token, { headers: { Authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(url, { headers: { cookie: "qiyan_web_token=" + api.token } })).status, 200);
  const result = await fetch(url + "/worker:mobile/messages", {
    method: "POST",
    headers: { Authorization: "Bearer " + api.token },
    body: "x".repeat(262145),
  });
  assert.equal(result.status, 413);
  assert.equal((await result.json()).error.code, "too-large");
});

test("subscribe rejects a worker reassigned since the alert", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation, mappingId: "obsolete" });
  assert.equal((await client.next()).type, "error");
  client.send({ type: "subscribe", conversation, mappingId: api.worker.mapping_id });
  await client.until("subscribed");
});

test("resume replays only missed ops, reset boundary cannot be replayed", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  const { subscriptionId } = await client.until("subscribed");
  const { seq } = await client.until("reset-end");
  client.socket.close();
  await once(client.socket, "close");
  const resumed = await connect(t, api);
  await resumed.hello();
  const delta = (delta: string) =>
    api.stream.handleNotification("local", "item/agentMessage/delta", { ...params, delta });
  delta("part");
  delta(" two");
  resumed.send({ type: "subscribe", conversation, resume: { subscriptionId, afterSeq: seq } });
  assert.equal((await resumed.until("subscribed")).subscriptionId, subscriptionId);
  assert.equal((await resumed.until("upsert")).row.body, "part");
  assert.equal((await resumed.until("append")).seq, seq + 2);
  resumed.send({ type: "refresh" });
  const begin = await resumed.until("reset-begin");
  assert.equal(begin.from, null);
  await resumed.until("reset-end");
  resumed.socket.close();
  await once(resumed.socket, "close");
  const newer = await connect(t, api);
  await newer.hello();
  newer.send({ type: "subscribe", conversation, resume: { subscriptionId, afterSeq: begin.seq } });
  assert.equal((await newer.until("subscribed")).subscriptionId, subscriptionId);
  assert.ok((await newer.until("reset-begin")).from);
});

test(
  "assistant final replaces a live item, attention also reaches an unsubscribed socket",
  { timeout: 5000 },
  async (t) => {
    const api = await fixture();
    t.after(api.stop);
    const client = await connect(t, api);
    await client.hello();
    client.send({ type: "subscribe", conversation: { kind: "qiyan" } });
    await client.until("reset-end");
    api.stream.handleNotification("local", "item/started", {
      threadId: "owner",
      turnId: "t",
      item: { type: "agentMessage", id: "i", phase: "final_answer", text: "Hi" },
    });
    assert.equal((await client.until("upsert")).row.id, "a:i");
    api.bus.broadcast({ type: "message", body: "Hi!", at: 42, id: "assistant:t" });
    assert.equal((await client.until("remove")).id, "a:i");
    assert.equal((await client.until("upsert")).row.id, "assistant:t");
    api.bus.observer?.blocked("local", "thread", "t");
    assert.equal((await client.until("attention")).kind, "blocked");
    api.stream.handleNotification("local", "turn/completed", {
      threadId: "thread",
      turn: { id: "t", status: "failed" },
    });
    assert.equal((await client.until("attention")).kind, "turn-failed");
  },
);

test("QiYan pages through rows sharing a millisecond without skips or repeats", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const db = createTestDatabase();
  t.after(() => db.close());
  const store = new ConversationStore(db, new DeliveryStore(db));
  api.reads.listOwnerConversation = store.listOwnerConversation.bind(store);
  const at = Date.now();
  const ids = Array.from({ length: 23 }, (_, i) => "assistant-commentary:t:item:" + String(i).padStart(2, "0"));
  for (const id of ids) store.recordOwnerTranscriptEntry({ id, turnId: "t", kind: "commentary", body: id, at });
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation: { kind: "qiyan" } });
  const { subscriptionId, olderCursor } = await client.until("reset-begin");
  const seen: string[] = [];
  for (;;) {
    const e = await client.next();
    if (e.type === "reset-end") break;
    if (e.type === "upsert") seen.push(e.row.id);
  }
  let cursor = olderCursor;
  for (let i = 0; i < 3 && cursor; i++) {
    const query = new URLSearchParams({ subscriptionId, before: cursor, limit: "2" });
    const response = await fetch(api.base + "/api/v1/conversations/qiyan/rows?" + query, {
      headers: { Authorization: "Bearer " + api.token },
    });
    const older = page.parse(await response.json());
    seen.unshift(...older.rows.map((row) => row.id));
    cursor = older.olderCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(seen, ids);
});

test("QiYan replaces live finals with panel entries and then a joined delivery", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  const entries = ["one", "two"].map((body, i) => ({
    id: "assistant-final:t:i" + i, role: "assistant" as const, at: 100 + i, body,
  }));
  api.reads.listOwnerConversation = () => [];
  client.send({ type: "subscribe", conversation: { kind: "qiyan" } });
  await client.until("reset-end");
  const visible = new Set<string>();
  async function through(last: string) {
    for (;;) {
      const e = await client.next();
      if (e.type === "remove") visible.delete(e.id);
      if (e.type === "upsert") {
        visible.add(e.row.id);
        if (e.row.id === last) break;
      }
    }
  }
  for (const [i, entry] of entries.entries()) {
    api.stream.handleNotification("local", "item/completed", {
      threadId: "owner", turnId: "t",
      item: { type: "agentMessage", id: "i" + i, text: entry.body, phase: i ? "final_answer" : null },
    });
  }
  api.reads.listOwnerConversation = () => entries;
  api.stream.handleNotification("local", "turn/completed", { threadId: "owner", turn: { id: "t", status: "completed" } });
  await through(entries[1]!.id);
  assert.deepEqual([...visible], entries.map((e) => e.id));
  api.bus.broadcast({ type: "message", body: "one\ntwo", at: 102, id: "assistant:t" });
  await through("assistant:t");
  assert.deepEqual([...visible], ["assistant:t"]);
});

test("oversized history and delivered bodies fit WebSocket frames while HTTP retains the full text", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  const body = "界".repeat(400_000) + "end!";
  const original = api.reads.readWorkerTurns;
  api.reads.readWorkerTurns = async (...args) => {
    const history = await original(...args);
    history.messages = [{ ...history.messages[0]!, body }];
    return history;
  };
  client.send({ type: "subscribe", conversation });
  const { subscriptionId, olderCursor } = await client.until("reset-begin");
  const closed = once(client.socket, "close").then(([code]) => "closed " + code);
  const tail = await Promise.race([client.until("upsert").then((e) => e.row.body), closed]);
  assert.match(tail, /^\[Earlier output truncated\]\n界+end!$/u);
  await client.until("reset-end");
  const query = new URLSearchParams({ subscriptionId, before: olderCursor! });
  const response = await fetch(api.base + "/api/v1/conversations/worker:mobile/rows?" + query, {
    headers: { Authorization: "Bearer " + api.token },
  });
  assert.equal(page.parse(await response.json()).rows[0]!.body, body);
  api.stream.handleNotification("local", "turn/completed", { ...params, turn: { id: "t", status: "completed" } });
  assert.equal((await client.until("upsert")).row.body, tail);
  client.send({ type: "subscribe", conversation: { kind: "qiyan" } });
  await client.until("reset-end");
  // Control characters expand to six bytes each in JSON.
  api.bus.broadcast({ type: "message", id: "large", at: 100, body: "\0".repeat(190_000) + "end!" });
  const delivered = await Promise.race([client.until("upsert").then((e) => e.row.body), closed]);
  assert.match(delivered, /^\[Earlier output truncated\]\n\0+end!$/u);
});

test("a slow page coalesces queued refreshes and a full reset takes precedence over merges", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const gate = gatePromise();
  const started = gatePromise();
  const original = api.reads.readWorkerTurns;
  let reads = 0;
  api.reads.readWorkerTurns = async (...args) => {
    reads++;
    started.resolve();
    await gate.promise;
    return original(...args);
  };
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  await started.promise;
  const complete = () => api.stream.handleNotification("local", "turn/completed", {
    ...params, turn: { id: "t", status: "completed" },
  });
  complete();
  for (let i = 0; i < 25; i++) client.send({ type: "refresh" });
  client.send({ type: "invalid" });
  await client.until("error");
  complete();
  gate.resolve();
  await client.until("reset-end");
  assert.equal((await client.until("reset-begin")).from, null);
  await client.until("reset-end");
  client.send({ type: "invalid" });
  await client.until("error");
  assert.equal(reads, 2);
});

test("history and trace queues bound independent bursts and recover after draining", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  const { subscriptionId, olderCursor } = await client.until("reset-begin");
  await client.until("reset-end");
  const handler = api.bus.observer;
  assert.ok(handler instanceof ClientApi);
  const get = (path: string) => handler.http("GET", new URL(
    api.base + "/api/v1/conversations/worker:mobile/" + path + "?subscriptionId=" + subscriptionId + "&before=" + olderCursor,
  ), undefined);
  const burst = (path: string) => Promise.all(Array.from({ length: 12 }, () => get(path)));
  const results = await Promise.all([burst("rows"), burst("turns/t/trace")]);
  for (const responses of results) {
    assert.equal(responses.filter((r) => r.status === 200).length, 8);
    assert.equal(responses.filter((r) => r.status === 503).length, 4);
  }
  assert.equal((await get("rows")).status, 200);
  assert.equal((await get("turns/t/trace")).status, 200);
});

test("a remap invalidates a trace already in flight and a queued trace never starts", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  const { subscriptionId } = await client.until("subscribed");
  await client.until("reset-end");
  const gate = gatePromise();
  const started = gatePromise();
  let runs = 0;
  api.reads.readWorkerTrace = async () => {
    runs++;
    started.resolve();
    await gate.promise;
    return [{ text: "stale" }];
  };
  const url = api.base + "/api/v1/conversations/worker:mobile/";
  const get = (path: string) =>
    fetch(url + path + "?subscriptionId=" + subscriptionId, {
      headers: { Authorization: "Bearer " + api.token },
    });
  const first = get("turns/turn/trace");
  await started.promise;
  const second = get("turns/other/trace");
  await get("rows");
  api.worker.mapping_id = randomUUID();
  api.notify();
  gate.resolve();
  for (const response of await Promise.all([first, second])) assert.equal(response.status, 409);
  assert.equal(runs, 1);
});

test(
  "a failed initial page can be refreshed and the live body wins over a delayed page",
  { timeout: 5000 },
  async (t) => {
    const api = await fixture();
    t.after(api.stop);
    const client = await connect(t, api);
    await client.hello();
    api.reads.readWorkerTurns = async () => {
      throw new Error("unavailable");
    };
    client.send({ type: "subscribe", conversation });
    assert.equal((await client.until("error")).code, "unavailable");
    const started = gatePromise();
    const finish = gatePromise();
    api.reads.readWorkerTurns = async () => {
      started.resolve();
      await finish.promise;
      return {
        messages: [
          {
            id: "a:a",
            body: "stale",
            completedAt: 10,
            turnId: "t",
            terminalStatus: "",
            turnOrder: 1,
            itemOrder: 1,
          },
        ],
        openTurnIds: ["t"],
        terminalTurnIds: [],
        hasOlder: false,
      };
    };
    client.send({ type: "refresh" });
    await started.promise;
    api.stream.handleNotification("local", "item/agentMessage/delta", { ...params, delta: "live" });
    await client.until("upsert");
    finish.resolve();
    await client.until("reset-begin");
    const { row } = await client.until("upsert");
    assert.equal(row.body, "live");
    assert.ok(!row.order.startsWith("z"));
    await client.until("reset-end");
  },
);

test(
  "an expired view stops reading session snapshots and old page cursors are typed errors",
  { timeout: 5000 },
  async (t) => {
    const api = await fixture();
    t.after(api.stop);
    const client = await connect(t, api);
    await client.hello();
    client.send({ type: "subscribe", conversation });
    const { subscriptionId } = await client.until("subscribed");
    await client.until("reset-end");
    const response = await fetch(
      api.base + "/api/v1/conversations/worker:mobile/rows?subscriptionId=" + subscriptionId + "&before=expired",
      { headers: { Authorization: "Bearer " + api.token } },
    );
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "stale-cursor");
    client.send({ type: "unsubscribe" });
    client.send({ type: "invalid" });
    await client.until("error");
    client.socket.close();
    await once(client.socket, "close");
    await new Promise((resolve) => setTimeout(resolve, 20));
    let calls = 0;
    const original = api.reads.dashboardSnapshot;
    api.reads.dashboardSnapshot = () => {
      calls++;
      return original();
    };
    api.notify();
    assert.equal(calls, 0);
  },
);

test("reset includes queued messages and a failed submit removes the pending row", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  await client.until("reset-end");
  const clientId = randomUUID();
  const result = await fetch(api.base + "/api/v1/conversations/worker:mobile/messages", {
    method: "POST",
    headers: { Authorization: "Bearer " + api.token },
    body: JSON.stringify({ clientId, text: "reject" }),
  });
  assert.equal(result.status, 400);
  const pending = (await client.until("upsert")).row;
  assert.equal(pending.state, "pending");
  assert.equal((await client.until("remove")).id, pending.id);
  assert.equal((await client.until("upsert")).row.role, "notice");
});

test(
  "opt-in attention replay covers a socket gap, respects mappings and skips acknowledged events",
  { timeout: 5000 },
  async (t) => {
    const api = await fixture();
    t.after(api.stop);
    async function resume(after: string) {
      const c = await connect(t, api);
      c.send({ type: "hello", protocol: 1, alertsAfter: after });
      const welcome = await c.until("welcome");
      assert.ok(welcome.alertCursor);
      await c.until("conversations");
      return { c, cursor: welcome.alertCursor };
    }
    const first = await resume("");
    first.c.socket.close();
    await once(first.c.socket, "close");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    api.stream.handleNotification("local", "turn/completed", {
      threadId: "thread",
      turn: {
        id: "off",
        status: "completed",
        itemsView: "full",
        items: [{ type: "agentMessage", text: "Done", phase: "final_answer" }],
      },
    });
    t.mock.timers.tick(5000);
    const second = await resume(first.cursor);
    const missed = await second.c.until("attention");
    assert.equal(missed.mappingId, api.worker.mapping_id);
    assert.equal(missed.turnId, "off");
    assert.ok(missed.alertCursor);
    const third = await resume(missed.alertCursor);
    api.bus.observer?.blocked("local", "thread", "new");
    assert.equal((await third.c.until("attention")).turnId, "new");
    api.worker.mapping_id = "replacement";
    api.notify();
    const fourth = await resume(first.cursor);
    api.bus.observer?.blocked("local", "thread", "latest");
    assert.equal((await fourth.c.until("attention")).turnId, "latest");
  },
);

test("quick actions refuse replaced sessions and obsolete turns", async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const request = (path: string, body: object) =>
    fetch(api.base + "/api/v1/conversations/worker:mobile/" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + api.token },
      body: JSON.stringify(body),
    });
  assert.equal((await request("messages", { mappingId: "old", clientId: randomUUID(), text: "no" })).status, 409);
  assert.equal((await request("interrupt", { mappingId: "mapping", turnId: "ended" })).status, 409);
  assert.deepEqual(api.calls, []);
  api.reads.nativeSession = () => ({ availability: "ready", status: "active", activeTurnId: "fresh" }) as never;
  assert.equal((await request("interrupt", { mappingId: "mapping", turnId: "fresh" })).status, 200);
  assert.deepEqual(api.calls, ["stop mobile"]);
});

test("a failing native observer cannot block legacy web delivery", async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const browser = new WebSocket(api.base.replace("http", "ws") + "/ws?token=" + api.token);
  t.after(() => browser.terminate());
  const frames = on(browser, "message", { signal: t.signal });
  await once(browser, "open");
  await frames.next();
  const observer = api.bus.observer!;
  observer.message = () => {
    throw new Error("observer unavailable");
  };
  observer.worker = () => {
    throw new Error("observer unavailable");
  };
  Object.defineProperty(observer, "watching", { get: () => true });
  api.bus.broadcast({ type: "message", id: "still-live", at: 1, body: "test" });
  assert.equal(JSON.parse(String((await frames.next()).value![0])).id, "still-live");
  api.stream.handleNotification("local", "item/agentMessage/delta", { ...params, delta: "part" });
});

test(
  "only opted-in live sockets receive reply previews and replay stays metadata-only",
  { timeout: 5000 },
  async (t) => {
    const api = await fixture();
    t.after(api.stop);
    const plain = await connect(t, api);
    await plain.hello();
    const rich = await connect(t, api);
    rich.send({ type: "hello", protocol: 1, alertsAfter: "", previews: true });
    const cursor = (await rich.until("welcome")).alertCursor;
    await rich.until("conversations");
    api.stream.handleNotification("local", "item/completed", {
      ...params,
      item: { id: "a", type: "agentMessage", text: "All done.", phase: "final_answer" },
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    api.stream.handleNotification("local", "turn/completed", {
      ...params,
      turn: { id: "t", status: "completed" },
    });
    t.mock.timers.tick(5000);
    assert.equal((await rich.until("attention")).preview, "All done.");
    assert.equal((await plain.until("attention")).preview, undefined);
    const replay = await connect(t, api);
    replay.send({ type: "hello", protocol: 1, alertsAfter: cursor, previews: true });
    assert.equal((await replay.until("attention")).preview, undefined);
  },
);

test("compact subscriptions page consistently and only merge changed messages", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  const snapshot = async () => {
    const begin = await client.until("reset-begin");
    const ids: string[] = [];
    for (;;) {
      const item = await client.next();
      if (item.type === "reset-end") return { ...begin, ids, seq: item.seq };
      assert.equal(item.type, "upsert");
      ids.push(item.row.id);
    }
  };

  client.send({ type: "subscribe", conversation });
  assert.equal((await snapshot()).ids.length, 20);
  for (const historyLimit of [0, 1.5, 21]) {
    client.send({ type: "subscribe", conversation, historyLimit });
    assert.equal((await client.next()).type, "error");
  }
  client.send({ type: "subscribe", conversation, historyLimit: 6 });
  const { subscriptionId, olderCursor, ids, seq } = await snapshot();
  assert.deepEqual(ids, ["a:26", "a:27", "a:28", "a:29", "a:30", "a:31"]);
  const query = new URLSearchParams({ subscriptionId, before: olderCursor! });
  const response = await fetch(api.base + "/api/v1/conversations/worker:mobile/rows?" + query, {
    headers: { Authorization: "Bearer " + api.token },
  });
  assert.deepEqual(page.parse(await response.json()).rows.map((r) => r.id), ["a:20", "a:21", "a:22", "a:23", "a:24", "a:25"]);

  const original = api.reads.readWorkerTurns;
  api.reads.readWorkerTurns = async (...args) => {
    const result = await original(...args);
    return { ...result, messages: result.messages.map((row) => row.id === "a:31" ? { ...row, body: "Updated" } : row) };
  };
  api.stream.handleNotification("local", "turn/completed", { ...params, turn: { id: "t", status: "completed" } });
  const changed = await client.until("upsert");
  assert.equal(changed.seq, seq + 1);
  assert.equal(changed.row.body, "Updated");
  client.send({ type: "refresh" });
  const refreshed = await snapshot();
  assert.deepEqual(refreshed.ids, ids);
  assert.equal(refreshed.seq, changed.seq + 8);
});

test("Codex keeps one native item through missing send IDs and preserves distinct steers", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  api.reads.provider = () => "codex";
  const history: Awaited<ReturnType<typeof api.reads.readWorkerTurns>>["messages"] = [];
  api.reads.readWorkerTurns = async () => ({
    messages: history, hasOlder: false, openTurnIds: [], terminalTurnIds: [],
  });
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation, historyLimit: 6 });
  await client.until("reset-end");
  const rows = new Map<string, string>();
  // Exercise all combinations of clientId on start, completion and history.
  for (let i = 0; i < 8; i++) {
    const id = "item" + i;
    const body = "steer " + i;
    const clientId = "send" + i;
    for (const [method, bit] of [["item/started", 1], ["item/completed", 2]] as const) {
      api.stream.handleNotification("local", method, {
        ...params, item: { type: "userMessage", id, clientId: i & bit ? clientId : null, content: [{ type: "text", text: body }] },
      });
      const { row } = await client.until("upsert");
      rows.set(row.id, row.body);
    }
    history.push({
      id: "u:" + id, body, role: "you", turnId: "t", completedAt: 100 + i,
      turnOrder: 0, itemOrder: i, terminalStatus: "completed", ...(i & 4 ? { clientId } : {}),
    });
  }
  assert.equal(rows.size, 8);
  api.stream.handleNotification("local", "turn/completed", { ...params, turn: { id: "t", status: "completed" } });
  for (let i = 0; i < history.length; i++) {
    const { row } = await client.until("upsert");
    assert.ok(!row.order.startsWith("z"));
    rows.set(row.id, row.body);
  }
  assert.deepEqual([...rows.values()], history.map((row) => row.body));
  // Even if imported history reuses a correlation ID, native items stay distinct.
  history[0]!.clientId = history[7]!.clientId!;
  client.send({ type: "refresh" });
  await client.until("reset-begin");
  const ids = new Set<string>();
  for (let i = 0; i < history.length; i++) ids.add((await client.until("upsert")).row.id);
  assert.equal(ids.size, history.length);
});

test("Codex live sends and legacy rollout rows occupy one position per send across compact merges", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  api.reads.provider = () => "codex";
  const history: Awaited<ReturnType<typeof api.reads.readWorkerTurns>>["messages"] = [];
  api.reads.readWorkerTurns = async (_, __, ___, limit, before) => {
    const end = before ? Number(before) : history.length;
    const start = Math.max(0, end - limit);
    return {
      messages: history.slice(start, end), hasOlder: start > 0, nextCursor: String(start),
      openTurnIds: [], terminalTurnIds: [],
    };
  };
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation, historyLimit: 6 });
  await client.until("reset-end");
  const rows = new Map<string, { order: string; body: string }>();
  const expected: string[] = [];
  for (let i = 0; i < 5; i++) {
    const turnId = "turn" + i;
    const clientId = "to:web:" + randomUUID();
    const body = "same question";
    const answer = "reply " + i;
    const at = 1000 + i * 10;
    const emit = (method: string, extra: object) =>
      api.stream.handleNotification("local", method, { threadId: "thread", turnId, ...extra });
    const item = { type: "userMessage", id: "live" + i, content: [{ type: "text", text: body }] };
    emit("item/started", { startedAtMs: at, item: { ...item, clientId: i % 2 ? clientId : null } });
    emit("item/completed", { completedAtMs: at, item: { ...item, clientId: i % 2 ? null : clientId } });
    emit("item/completed", { completedAtMs: at + 1, item: { type: "agentMessage", id: turnId, text: answer } });
    const common = { turnId, turnOrder: i, terminalStatus: "completed" };
    history.push(
      { ...common, role: "you", id: "u:thread:" + i, clientId, body, completedAt: at, itemOrder: 0 },
      { ...common, id: "a:" + turnId, body: answer, completedAt: at + 1, itemOrder: 1 },
    );
    emit("turn/completed", { turn: { id: turnId, status: "completed" } });
    for (;;) {
      const item = await client.next();
      if (item.type === "remove") rows.delete(item.id);
      if (item.type === "upsert") {
        rows.set(item.row.id, item.row);
        if (item.row.id === "a:" + turnId && item.row.turnStatus === "completed") break;
      }
    }
    expected.push(body, answer);
    assert.deepEqual([...rows.values()].sort((a, b) => a.order.localeCompare(b.order)).map((r) => r.body), expected);
    // A delayed replay may also omit the send ID after its live row was replaced.
    emit("item/completed", { completedAtMs: at, item: { ...item, clientId: i % 2 ? null : clientId } });
    emit("thread/status/updated", { text: "barrier" });
    for (;;) {
      const event = await client.next();
      assert.notEqual(event.type, "upsert");
      if (event.type === "state") break;
    }
  }
  // A reopened conversation and its older HTTP page must agree with the live view.
  client.send({ type: "subscribe", conversation, historyLimit: 6 });
  const { subscriptionId, olderCursor } = await client.until("reset-begin");
  const newest = [];
  for (let i = 0; i < 6; i++) newest.push((await client.until("upsert")).row);
  await client.until("reset-end");
  const query = new URLSearchParams({ subscriptionId, before: olderCursor! });
  const response = await fetch(api.base + "/api/v1/conversations/worker:mobile/rows?" + query, {
    headers: { Authorization: "Bearer " + api.token },
  });
  const older = page.parse(await response.json()).rows;
  const displayed = [...rows].sort((a, b) => a[1].order.localeCompare(b[1].order)).map(([id]) => id);
  assert.deepEqual([...older, ...newest].map((row) => row.id), displayed);
});

test("paging reconciles a legacy Codex send even if the HTTP result is discarded", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  api.reads.provider = () => "codex";
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation, historyLimit: 6 });
  const { subscriptionId, olderCursor } = await client.until("reset-begin");
  await client.until("reset-end");
  const clientId = "to:web:" + randomUUID();
  const item = { type: "userMessage", id: "live", clientId, content: [{ type: "text", text: "steer" }] };
  api.stream.handleNotification("local", "item/completed", { ...params, item });
  const live = await client.until("upsert");
  api.reads.readWorkerTurns = async () => ({
    messages: [{
      id: "u:thread:42", role: "you", turnId: "t", body: "steer", completedAt: 123,
      itemOrder: 42, turnOrder: 42, terminalStatus: "completed", clientId,
    }],
    hasOlder: false, openTurnIds: [], terminalTurnIds: ["t"],
  });
  const query = new URLSearchParams({ subscriptionId, before: olderCursor! });
  const response = await fetch(api.base + "/api/v1/conversations/worker:mobile/rows?" + query, {
    headers: { Authorization: "Bearer " + api.token },
  });
  assert.equal(response.status, 200);
  await response.body?.cancel();
  assert.equal((await client.until("remove")).id, live.row.id);
  const saved = await client.until("upsert");
  assert.equal(saved.row.id, "u:thread:42");
  assert.ok(!saved.row.order.startsWith("z"));
});

test("compact reconciliation keeps long turns in order without resending completed live items", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation, historyLimit: 6 });
  await client.until("reset-end");
  const messages = Array.from({ length: 8 }, (_, i) => ({
    id: "a:item" + i, body: "part " + i, turnId: "t", completedAt: Date.now(),
    turnOrder: 0, itemOrder: i, terminalStatus: "completed" as const,
  }));
  api.reads.readWorkerTurns = async (_, __, ___, limit) => ({
    messages: messages.slice(-limit), hasOlder: limit < messages.length, openTurnIds: [], terminalTurnIds: ["t"],
  });
  const orders = new Map<string, string>();
  for (const row of messages) {
    api.stream.handleNotification("local", "item/completed", {
      ...params, item: { id: row.id.slice(2), type: "agentMessage", text: row.body, phase: "commentary" },
    });
    const { row: live } = await client.until("upsert");
    orders.set(live.id, live.order);
  }
  api.stream.handleNotification("local", "turn/completed", { ...params, turn: { id: "t", status: "completed" } });
  let bodies = 0;
  while (orders.get("a:item7")!.startsWith("z")) {
    const item = await client.next();
    if (item.type === "upsert") {
      orders.set(item.row.id, item.row.order);
      bodies++;
    } else if (item.type === "reorder") orders.set(item.id, item.order);
  }
  assert.deepEqual([...orders].sort((a, b) => a[1].localeCompare(b[1])).map(([id]) => id), messages.map((m) => m.id));
  assert.ok(bodies <= messages.length);
});

test("reopening a compact chat reuses only matching complete rows from the new page", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const client = await connect(t, api);
  await client.hello();
  const open = (cached?: string[]) => client.send({ type: "subscribe", conversation, historyLimit: 6, cached });
  const snapshot = async () => {
    const begin = await client.until("reset-begin");
    const sent = [];
    const reused = [];
    let seq = begin.seq;
    for (;;) {
      const item = await client.next();
      assert.ok("seq" in item);
      assert.equal(item.seq, ++seq);
      if (item.type === "reset-end") return { sent, reused };
      if (item.type === "reuse") reused.push(item.revision);
      else {
        assert.equal(item.type, "upsert");
        sent.push(item);
      }
    }
  };
  open([]);
  const first = await snapshot();
  const versions = first.sent.map((item) => {
    assert.ok(item.revision);
    return item.revision;
  });
  assert.equal(versions.length, 6);
  client.send({ type: "unsubscribe" });
  open(versions);
  assert.deepEqual(await snapshot(), { sent: [], reused: versions });

  const original = api.reads.readWorkerTurns;
  api.reads.readWorkerTurns = async (...args) => {
    const result = await original(...args);
    return { ...result, messages: result.messages.slice(1).map((row) =>
      row.id === "a:31" ? { ...row, body: "Corrected" } : row) };
  };
  open(versions);
  const updated = await snapshot();
  assert.deepEqual(updated.reused, versions.slice(1, 5));
  assert.deepEqual(updated.sent.map((item) => item.row.body), ["Corrected"]);
  client.send({ type: "refresh" });
  assert.equal((await snapshot()).sent.length, 5);
  open();
  assert.ok((await snapshot()).sent.every((item) => !item.revision));
  open([...versions, versions[0]!]);
  assert.equal((await client.next()).type, "error");
});

test("resuming a pending history read discards the previous socket's cache hints", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const first = await connect(t, api);
  await first.hello();
  const cmd = { type: "subscribe", conversation, historyLimit: 6 };
  first.send({ ...cmd, cached: [] });
  const { revision } = await first.until("upsert");
  await first.until("reset-end");
  assert.ok(revision);
  const gate = gatePromise();
  const started = gatePromise();
  const original = api.reads.readWorkerTurns;
  let reads = 0;
  api.reads.readWorkerTurns = async (...args) => {
    reads++;
    started.resolve();
    await gate.promise;
    return original(...args);
  };
  first.send({ ...cmd, cached: [revision] });
  const { subscriptionId } = await first.until("subscribed");
  await started.promise;
  first.socket.close();
  await once(first.socket, "close");
  const next = await connect(t, api);
  await next.hello();
  next.send({ ...cmd, resume: { subscriptionId, afterSeq: 0 } });
  assert.equal((await next.until("subscribed")).subscriptionId, subscriptionId);
  gate.resolve();
  await next.until("reset-begin");
  assert.equal((await next.next()).type, "upsert");
  await next.until("reset-end");
  assert.equal(reads, 1);
});

test("agent models survive subscription and clear with the task state", { timeout: 5000 }, async t => {
  const api = await fixture();
  t.after(api.stop);
  const tasks = (agents: object[]) => api.stream.handleNotification("local", "thread/tasks/updated", {
    threadId: "thread", background: 0, subagents: agents.length, descriptions: [], agents,
  });
  tasks([{ description: "Check", model: "small", prompt: "private" }, { model: "large" }]);
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  assert.deepEqual((await client.until("state")).tasks?.agents,
    [{ description: "Check", model: "small" }, { model: "large" }]);
  tasks([]);
  assert.equal((await client.until("state")).tasks, undefined);
});

test("browser sends stay pending on native reconnect until the exact worker acknowledgement", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const phone = async () => {
    const client = await connect(t, api);
    await client.hello();
    client.send({ type: "subscribe", conversation });
    const rows = [];
    for (;;) {
      const message = await client.next();
      if (message.type === "reset-end") return { client, rows };
      if (message.type === "upsert" && message.row.state === "pending") rows.push(message.row.clientId);
    }
  };
  const post = async (clientInputId: string, text = "queue") => fetch(api.base + "/api/input", {
    method: "POST", headers: { cookie: "qiyan_web_token=" + api.token, "content-type": "application/json" },
    body: JSON.stringify({ text, clientInputId, target: "mobile" }),
  });
  const { client } = await phone();
  const first = randomUUID(), second = randomUUID();
  const stamp = "to:web:" + first;
  assert.equal((await post(first)).status, 200);
  assert.equal((await post(second)).status, 200);
  const resumed = await phone();
  assert.deepEqual(resumed.rows.sort(), [stamp, "to:web:" + second].sort());
  assert.equal((await client.until("upsert")).row.clientId, stamp);
  api.stream.handleNotification("local", "item/completed", {
    ...params, item: { type: "userMessage", id: first, clientId: stamp, content: [{ type: "text", text: "queue" }] },
  });
  assert.equal((await resumed.client.until("remove")).id, "pending:" + stamp);
  assert.equal((await resumed.client.until("upsert")).row.state, "complete");
  assert.equal((await post(randomUUID(), "reject")).status, 400);
  assert.deepEqual((await phone()).rows, ["to:web:" + second]);
  api.stream.handleNotification("local", "item/completed", {
    ...params, item: { type: "agentMessage", id: "late", phase: "commentary", text: "Not confirmed",
      unsettledClientId: "to:web:" + second },
  });
  assert.deepEqual((await phone()).rows, []);
  assert.equal((await post(randomUUID())).status, 200);
  api.worker.mapping_id = "new";
  api.notify();
  assert.deepEqual((await phone()).rows, []);
});

test("a recent identical message from before the send cannot acknowledge it on refresh", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const at = Date.now() - 5000;
  const clientId = randomUUID();
  const request = await fetch(api.base + "/api/input", {
    method: "POST", headers: { cookie: "qiyan_web_token=" + api.token, "content-type": "application/json" },
    body: JSON.stringify({ clientInputId: clientId, target: "mobile", text: "queue" }),
  });
  assert.equal(request.status, 200);
  api.reads.readWorkerTurns = async () => ({
    messages: [{ id: "u:old", role: "you", turnId: "old", completedAt: at, body: "queue",
      turnOrder: 1, itemOrder: 0, terminalStatus: "completed" }],
    openTurnIds: [], terminalTurnIds: [], hasOlder: false,
  });
  const client = await connect(t, api);
  await client.hello();
  client.send({ type: "subscribe", conversation });
  const ids = [];
  for (;;) {
    const event = await client.next();
    if (event.type === "reset-end") break;
    if (event.type === "upsert") ids.push(event.row.id);
  }
  assert.deepEqual(ids, ["u:old", "pending:to:web:" + clientId]);
});
