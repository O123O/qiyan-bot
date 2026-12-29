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
