import test from "node:test";
import assert from "node:assert/strict";
import { on, once } from "node:events";
import { WebSocket } from "ws";
import { fixture } from "./fixture-server.ts";
import { randomUUID } from "node:crypto";
import { createTestDatabase } from "../../src/storage/database.ts";
import { FinalMessageStore } from "../../src/sessions/final-messages.ts";

test(
  "native client can list, open, page, trace, stream, control and switch conversations",
  { timeout: 8000 },
  async (t) => {
    const api = await fixture();
    t.after(api.stop);
    const headers = { Authorization: "Bearer " + api.token };
    const url = api.base + "/api/v1/conversations";
    const denied = await fetch(url);
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "unauthorized");
    const wsUrl = api.base.replace("http", "ws") + "/ws";
    await assert.rejects(once(new WebSocket(wsUrl), "open"), /401/);
    const list = await (await fetch(url, { headers })).json();
    assert.deepEqual(
      list.conversations.map((c: any) => c.title),
      ["QiYan", "mobile"],
    );
    const socket = new WebSocket(wsUrl, { headers });
    t.after(() => socket.terminate());
    const stream = on(socket, "message");
    const read = async () => JSON.parse(String((await stream.next()).value![0]));
    async function until(type: string) {
      for (;;) {
        const event = await read();
        assert.notEqual(event.type, "error");
        if (event.type === type) return event;
      }
    }
    const send = (msg: object) => socket.send(JSON.stringify(msg));
    await once(socket, "open");
    send({ type: "hello", protocol: 1 });
    assert.equal((await read()).type, "welcome");
    assert.equal((await read()).type, "conversations");
    const conversation = { kind: "worker", nickname: "mobile" };
    send({ type: "subscribe", conversation });
    const { subscriptionId } = await until("subscribed");
    const reset = await until("reset-begin");
    assert.ok(reset.hasOlder);
    await until("reset-end");
    const root = url + "/worker:mobile";
    const page = await (
      await fetch(root + "/rows?subscriptionId=" + subscriptionId + "&before=" + reset.olderCursor, { headers })
    ).json();
    assert.ok(page.rows.length);
    assert.equal((await fetch(root + "/turns/t/trace?subscriptionId=" + randomUUID(), { headers })).status, 409);
    assert.equal(
      (await (await fetch(root + "/turns/t/trace?subscriptionId=" + subscriptionId, { headers })).json()).entries
        .length,
      1,
    );
    const post = async (path: string, body: object) =>
      (await fetch(path, { method: "POST", headers, body: JSON.stringify(body) })).status;
    assert.equal(await post(root + "/messages", { text: "bad" }), 400);
    assert.equal(await post(root + "/messages", { text: "go", clientId: randomUUID() }), 200);
    assert.equal((await until("upsert")).row.state, "pending");
    await until("remove");
    assert.equal((await until("append")).text, "done.");
    assert.equal((await until("attention")).kind, "turn-finished");
    assert.equal(await post(root + "/interrupt", {}), 200);
    assert.equal(await post(root + "/goal", { requestId: randomUUID(), action: "set", objective: "ship" }), 200);
    send({ type: "subscribe", conversation: { kind: "qiyan" } });
    await until("reset-end");
    assert.equal((await fetch(root + "/rows?subscriptionId=" + subscriptionId + "&before=1", { headers })).status, 409);
    assert.equal(await post(url + "/qiyan/messages", { text: "hello", clientId: randomUUID() }), 200);
    assert.equal((await until("upsert")).row.body, "hello");
    assert.equal((await until("upsert")).row.body, "Ready to help. hello");
    assert.equal(await post(url + "/qiyan/messages", { text: "@mobile queue", clientId: randomUUID() }), 200);
    assert.deepEqual(api.calls, ["mobile", "stop mobile", "set", "qiyan", "mobile"]);
    send({ type: "subscribe", conversation });
    await until("reset-begin");
    const rows = [];
    for (;;) {
      const e = await read();
      if (e.type === "reset-end") break;
      if (e.row) rows.push(e.row);
    }
    assert.equal(rows.filter((r) => r.state === "pending").length, 1);
    api.worker.mapping_id = "new";
    api.notify();
    assert.equal((await until("ended")).reason, "remapped");
  },
);

test("worker list restores saved replies before opening a conversation", { timeout: 5000 }, async (t) => {
  const db = createTestDatabase();
  t.after(() => db.close());
  const writer = new FinalMessageStore(db);
  const saved = 1_750_000_000_000;
  const save = (id: string, completedAt: number, status = "completed", endpoint = "local", thread = "thread") =>
    writer.persistTerminalTurn(endpoint, thread, {
      id, status, completedAt,
      items: [{ type: "agentMessage", id, text: "test", phase: "final_answer" }],
    }, saved);
  save("old", saved - 1);
  save("recent", saved / 1000);
  save("failed", saved + 1, "failed");
  save("interrupted", saved + 2, "interrupted");
  save("other", saved + 3, "completed", "remote");
  save("owner", saved + 4, "completed", "local", "owner");

  const api = await fixture();
  t.after(api.stop);
  const reader = new FinalMessageStore(db);
  api.reads.latestWorkerReplyAt = (endpoint, thread) => reader.latestReplyAt(endpoint, thread);
  api.reads.readWorkerTurns = async () => assert.fail("listing workers must not fetch native transcripts");
  const headers = { Authorization: "Bearer " + api.token };
  const summary = async () =>
    (await (await fetch(api.base + "/api/v1/conversations", { headers })).json()).conversations[1];
  assert.equal((await summary()).lastReplyAt, saved);
  save("while-away", saved + 500);

  const socket = new WebSocket(api.base.replace("http", "ws") + "/ws", { headers });
  t.after(() => socket.terminate());
  const stream = on(socket, "message");
  const read = async () => JSON.parse(String((await stream.next()).value![0]));
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "hello", protocol: 1 }));
  assert.equal((await read()).type, "welcome");
  const list = (await read()).conversations;
  assert.equal(list[0].lastReplyAt, undefined);
  assert.equal(list[1].lastReplyAt, saved + 500);
  assert.equal(list[1].lastActivityAt, undefined);
  api.stream.handleNotification("local", "item/completed", {
    threadId: "thread", turnId: "new", item: { id: "new", type: "agentMessage", phase: "commentary", text: "test" },
  });
  const activity = await read();
  assert.equal(activity.type, "activity");
  assert.equal(activity.lastReplyAt ?? list[1].lastReplyAt, saved + 500);
  assert.equal((await summary()).lastReplyAt, saved + 500);
  api.worker.thread_id = "empty";
  api.worker.mapping_id = "replacement";
  assert.equal((await summary()).lastReplyAt, 0);
});

test("worker reply times track final answers independently of activity and alerts", { timeout: 5000 }, async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const headers = { Authorization: "Bearer " + api.token };
  const socket = new WebSocket(api.base.replace("http", "ws") + "/ws", { headers });
  t.after(() => socket.terminate());
  const stream = on(socket, "message");
  const read = async () => JSON.parse(String((await stream.next()).value![0]));
  const summary = async () =>
    (await (await fetch(api.base + "/api/v1/conversations", { headers })).json()).conversations[1];
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "hello", protocol: 1 }));
  assert.equal((await read()).type, "welcome");
  assert.equal((await read()).conversations[1].lastReplyAt, 0);

  const emit = (turnId: string, method: string, params: object) =>
    api.stream.handleNotification("local", method, { threadId: "thread", turnId, ...params });
  const item = (id: string, phase: string) =>
    emit(id, "item/completed", { item: { id, type: "agentMessage", phase, text: "example" } });
  const finish = (id: string, status = "completed") =>
    emit(id, "turn/completed", { turn: { id, status } });
  const bucket = Math.ceil(Date.now() / 10000) * 10000;
  t.mock.timers.enable({ apis: ["Date"], now: bucket });
  item("first", "commentary");
  finish("first");
  assert.equal((await read()).type, "activity");
  assert.equal((await summary()).lastReplyAt, 0);
  item("second", "final_answer");
  t.mock.timers.tick(123);
  finish("second");
  const reply = await read();
  assert.equal(reply.type, "activity");
  assert.equal(reply.at, bucket);
  assert.equal(reply.lastReplyAt, bucket + 123);
  assert.equal((await summary()).lastReplyAt, reply.lastReplyAt);
  t.mock.timers.tick(200);
  item("second", "final_answer");
  finish("second");
  item("third", "final_answer");
  finish("third", "interrupted");
  assert.equal((await summary()).lastReplyAt, reply.lastReplyAt);
  api.worker.mapping_id = "replacement";
  api.notify();
  assert.equal((await summary()).lastReplyAt, 0);
});
