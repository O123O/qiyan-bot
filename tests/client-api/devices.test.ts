import { wire } from "../../src/client-api/protocol.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { fixture } from "./fixture-server.ts";
import { DeviceAuth } from "../../src/client-api/devices.ts";
import { mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushPayload } from "../../src/client-api/push.ts";

function phone() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    proof: (value: string) => sign("sha256", Buffer.from(value), privateKey).toString("base64url"),
  };
}
export function deviceApi(api: Awaited<ReturnType<typeof fixture>>) {
  const key = phone();
  const post = async (path: string, body: object = {}, token?: string) => {
    const r = await fetch(api.base + "/api/" + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-qiyan-device": "1",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
    });
    return {
      status: r.status,
      data: r.headers.get("content-type")?.includes("json") ? await r.json() : null,
    };
  };
  const admin = (body: object) => post("devices", body, api.token);
  const claim = (code: string) =>
    post("device/claim", {
      code,
      origin: api.base,
      name: "Test phone",
      publicKey: key.publicKey,
      signature: key.proof(["qiyan-link-v1", api.base, code].join("\n")),
    });
  const grant = async (id: string) => {
    const challenge = await post("device/challenge", { id });
    assert.equal(challenge.status, 200);
    const nonce = challenge.data.nonce;
    const signature = key.proof(["qiyan-access-v1", api.base, id, nonce].join("\n"));
    const ticket = { id, nonce, signature };
    const result = await post("device/access", ticket);
    assert.equal(result.status, 200);
    assert.equal(result.data.expiresIn, 900);
    assert.equal((await post("device/access", ticket)).status, 401);
    return result.data;
  };
  const login = async (id: string) => (await grant(id)).token as string;
  return { post, admin, claim, login, grant };
}

test("pairing requires explicit approval, replay fails, device tokens cannot administer the Web UI", async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const start = await admin({ action: "start", origin: api.base });
  assert.equal(start.status, 200);
  const code = start.data.code;
  assert.ok(code && code !== api.token);
  const claimed = await claim(code);
  assert.equal(claimed.status, 200);
  const { id } = claimed.data;
  assert.equal((await claim(code)).status, 401);
  assert.equal((await post("device/challenge", { id })).status, 202);
  assert.equal((await admin({ action: "list" })).data.pending.id, id);
  assert.equal((await admin({ action: "approve", id, access: "read" })).status, 200);
  const token = await login(id);
  const bearer = { Authorization: "Bearer " + token };
  const url = api.base + "/api/v1/conversations";
  assert.equal((await fetch(url, { headers: bearer })).status, 200);
  assert.equal((await fetch(url + "?token=" + token)).status, 401);
  assert.equal((await fetch(api.base + "/api/filesystem", { headers: bearer })).status, 401);
  assert.equal((await post("devices", { action: "list" }, token)).status, 401);
  assert.equal(
    (await post("v1/conversations/worker:mobile/messages", { clientId: randomUUID(), text: "blocked" }, token)).status,
    403,
  );
  assert.ok(wire.safeParse((await post("v1/conversations/worker:mobile/interrupt", {}, token)).data).success);
  assert.equal((await post("upload", {}, token)).status, 403);
  assert.deepEqual(api.calls, []);
  const socket = new WebSocket(api.base.replace("http", "ws") + "/ws", { headers: bearer });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const closed = once(socket, "close");
  assert.equal((await admin({ action: "revoke", id })).status, 200);
  assert.equal((await closed)[0], 4003);
  assert.equal((await fetch(url, { headers: bearer })).status, 401);
  assert.equal((await post("device/challenge", { id })).status, 401);
  assert.equal((await admin({ action: "list" })).data.devices.length, 0);
});

test("pairing enforces origin, key ownership and owner-only requests", async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  assert.equal(
    (
      await fetch(api.base + "/api/devices", {
        method: "POST",
        headers: { cookie: "qiyan_web_token=" + api.token },
      })
    ).status,
    403,
  );
  assert.equal((await admin({ action: "start", origin: "http://example.org" })).status, 400);
  const { code } = (await admin({ action: "start", origin: api.base })).data;
  assert.equal(
    (
      await post("device/claim", {
        code,
        origin: api.base,
        name: "phone",
        publicKey: phone().publicKey,
        signature: "invalid",
      })
    ).status,
    401,
  );
  const { id } = (await claim(code)).data;
  await admin({ action: "approve", id, access: "control" });
  const { nonce } = (await post("device/challenge", { id })).data;
  const signature = phone().proof(["qiyan-access-v1", api.base, id, nonce].join("\n"));
  assert.equal((await post("device/access", { id, nonce, signature })).status, 401);
  const token = await login(id);
  assert.equal(
    (await post("v1/conversations/worker:mobile/messages", { clientId: randomUUID(), text: "queue" }, token)).status,
    200,
  );
  assert.equal((await post("exec", {}, token)).status, 401);
  await admin({ action: "revokeAll" });
  assert.equal((await post("device/challenge", { id })).status, 401);
});

test("device public keys survive a listener restart, credentials and invites expire on schedule", (t) => {
  let now = 1000000;
  const dir = mkdtempSync(join(tmpdir(), "qiyan-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "registry");
  let registry = new DeviceAuth(file, () => now);
  const key = phone();
  const origin = "https://example.org";
  const start = () => (registry.handle("/api/devices", { action: "start", origin }).data as { code: string }).code;
  const link = (code: string) =>
    registry.handle("/api/device/claim", {
      code,
      origin,
      publicKey: key.publicKey,
      name: "Android",
      signature: key.proof(["qiyan-link-v1", origin, code].join("\n")),
    });
  const expired = start();
  now += 60000;
  assert.equal(link(expired).status, 401);
  const { id } = link(start()).data as { id: string };
  assert.equal(registry.handle("/api/devices", { action: "approve", id, access: "control" }).status, 200);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  registry = new DeviceAuth(file, () => now);
  const nonce = () => (registry.handle("/api/device/challenge", { id }).data as { nonce: string }).nonce;
  const login = (nonce: string) =>
    registry.handle("/api/device/access", {
      id,
      nonce,
      signature: key.proof(["qiyan-access-v1", origin, id, nonce].join("\n")),
    });
  const stale = nonce();
  now += 60000;
  assert.equal(login(stale).status, 401);
  const { token } = login(nonce()).data as { token: string };
  now += 899999;
  assert.ok(registry.authorize("Bearer " + token));
  now++;
  assert.equal(registry.authorize("Bearer " + token), undefined);
  now += 90 * 86400000;
  assert.equal(registry.handle("/api/device/challenge", { id }).status, 401);
});

test("push registration is per device and only a random event reference reaches the sender", async (t) => {
  const sent: unknown[][] = [];
  const api = await fixture(0, undefined, {
    send: async (...args: unknown[]) => {
      sent.push(args);
      return "sent";
    },
  });
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const { code } = (await admin({ action: "start", origin: api.base })).data;
  const { id } = (await claim(code)).data;
  await admin({ action: "approve", id, access: "read" });
  const token = await login(id);
  const fid = "a".repeat(22);
  await fetch(api.base + "/api/v1/conversations", { headers: { Authorization: "Bearer " + token } });
  assert.equal((await post("device/push", { fid })).status, 401);
  assert.equal((await post("device/push", { fid }, token)).status, 200);
  assert.ok(!JSON.stringify((await admin({ action: "list" })).data).includes(fid));
  api.bus.observer?.blocked("local", "thread", "private-turn");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]![0], fid);
  assert.match(String(sent[0]![1]), /^[0-9a-f-]{36}$/);
  assert.equal(sent[0]!.length, 2);
  assert.equal((await post("device/push", { fid: null }, token)).status, 200);
  api.bus.observer?.blocked("local", "thread", "again");
  assert.equal(sent.length, 1);
  await post("device/push", { fid }, token);
  await post("device/push", { fid, muted: ["worker:mobile"] }, token);
  api.bus.observer?.blocked("local", "thread", "muted");
  assert.equal(sent.length, 1);
  await post("device/push", { fid }, token);
  const ws = new WebSocket(api.base.replace("http", "ws") + "/ws", {
    headers: { Authorization: "Bearer " + token },
  });
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "hello", protocol: 1 }));
  await once(ws, "message");
  api.bus.observer?.blocked("local", "thread", "already-connected");
  assert.equal(sent.length, 1);
  ws.close();
  await once(ws, "close");
  assert.equal((await post("device/unlink", {}, token)).status, 200);
  assert.equal((await post("device/challenge", { id })).status, 401);
  api.bus.observer?.blocked("local", "thread", "revoked");
  assert.equal(sent.length, 1);
});
test("only a responsive device socket that completed hello suppresses push", { timeout: 8000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const sent: string[] = [];
  const api = await fixture(0, undefined, {
    async send(_, event) {
      sent.push(event);
      return "sent";
    },
  });
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const { code } = (await admin({ action: "start", origin: api.base })).data;
  const { id } = (await claim(code)).data;
  await admin({ action: "approve", id, access: "read" });
  const token = await login(id);
  await post("device/push", { fid: "d".repeat(22) }, token);
  const ws = new WebSocket(api.base.replace("http", "ws") + "/ws", {
    headers: { Authorization: "Bearer " + token },
  });
  t.after(() => ws.terminate());
  await once(ws, "open");
  const alert = (id: string) => api.bus.observer?.blocked("local", "thread", id);
  ws.ping();
  await once(ws, "pong");
  alert("before-hello");
  assert.equal(sent.length, 1);
  ws.send(JSON.stringify({ type: "hello", protocol: 1, alertsAfter: "" }));
  await once(ws, "message");
  alert("connected");
  assert.equal(sent.length, 1);
  // A background monitor has no foreground presence but OkHttp still sends pings.
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(20_000);
    ws.ping();
    await once(ws, "pong");
  }
  alert("monitoring");
  assert.equal(sent.length, 1);
  t.mock.timers.tick(60_000);
  alert("lost-route");
  assert.equal(sent.length, 2);
  ws.send(JSON.stringify({ type: "presence", state: "heartbeat" }));
  // Read the same cursor on the live stream to deduplicate the fallback push.
  const frames: string[] = [];
  ws.on("message", (raw) => {
    const event = JSON.parse(String(raw));
    if (event.type === "attention") frames.push(event.alertCursor);
  });
  ws.ping();
  await once(ws, "pong");
  assert.equal(frames.at(-1), sent.at(-1));
  alert("recovered");
  assert.equal(sent.length, 2);
});

test("FCM receives only the Firebase target and an opaque event reference", () => {
  const fid = "a".repeat(22),
    event = randomUUID();
  assert.deepEqual(pushPayload(fid, event), {
    message: { fid, data: { event }, android: { priority: "high", ttl: "300s" } },
  });
});

test("cross-project push uses the target Firebase project and rejects malformed project settings", async () => {
  const { pushEndpoint } = await import("../../src/client-api/push.ts");
  assert.equal(
    pushEndpoint("sender-demo", "target-demo"),
    "https://fcm.googleapis.com/v1/projects/target-demo/messages:send",
  );
  assert.equal(pushEndpoint("sender-demo"), "https://fcm.googleapis.com/v1/projects/sender-demo/messages:send");
  assert.throws(() => pushEndpoint("sender-demo", "untrusted/url"));
});

test("opt-in alerts encrypt a bounded final reply for that phone and keep plaintext out of FCM", async (t) => {
  const { createDecipheriv } = await import("node:crypto");
  const sent: { event: string; box?: string }[] = [];
  const api = await fixture(0, undefined, {
    async send(fid, event, box) {
      sent.push(pushPayload(fid, event, box).message.data);
      return "sent";
    },
  });
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const { code } = (await admin({ action: "start", origin: api.base })).data;
  const { id } = (await claim(code)).data;
  await admin({ action: "approve", id, access: "read" });
  const token = await login(id);
  await fetch(api.base + "/api/v1/conversations", { headers: { Authorization: "Bearer " + token } });
  const fid = "b".repeat(22);
  const register = async (previews: boolean) => (await post("device/push", { fid, previews }, token)).data;
  const { previewKey } = await register(true);
  assert.ok(typeof previewKey === "string");
  assert.equal((await register(true)).previewKey, previewKey);
  assert.ok(!JSON.stringify((await admin({ action: "list" })).data).includes(previewKey));
  const emit = (method: string, params: object) =>
    api.stream.handleNotification("local", method, { threadId: "thread", turnId: "one", ...params });
  const item = (text: string, phase: string) =>
    emit("item/completed", { item: { id: randomUUID(), type: "agentMessage", phase, text } });
  const finish = (id: string, status = "completed") => emit("turn/completed", { turn: { id, status } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  item("Private\n  result " + "🌈".repeat(500), "final_answer");
  finish("different", "failed");
  finish("one");
  t.mock.timers.tick(5000);
  item("hidden", "commentary");
  finish("one");
  api.bus.observer?.blocked("local", "thread", "one");
  const read = (i: number, event = sent[i]!.event, key = previewKey) => {
    const bytes = Buffer.from(sent[i]!.box!, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from("qiyan-alert-v1\n" + id + "\n" + event));
    decipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
  };
  assert.deepEqual(read(0), { key: "worker:mobile", mappingId: "mapping", kind: "turn-failed" });
  assert.deepEqual(read(1), {
    key: "worker:mobile",
    mappingId: "mapping",
    kind: "turn-finished",
    preview: "Private result " + "🌈".repeat(144) + "…",
  });
  assert.equal(sent.length, 3);
  assert.deepEqual(read(2), { key: "worker:mobile", mappingId: "mapping", kind: "blocked" });
  assert.throws(() => read(1, sent[0]!.event));
  for (const data of sent) {
    assert.deepEqual(Object.keys(data).sort(), ["box", "event"]);
    assert.ok(JSON.stringify(data).length < 3500);
    assert.doesNotMatch(JSON.stringify(data), /worker:mobile|Private result|turn-failed/);
  }
  const routeOnly = async () => (await post("device/push", { fid, routing: true, previews: false }, token)).data;
  const { routingKey } = await routeOnly();
  assert.equal(typeof routingKey, "string");
  assert.notEqual(routingKey, previewKey);
  const registry = join(api.worker.project_dir, "private-data", "linked-devices.json");
  utimesSync(registry, 1, 1);
  assert.deepEqual(await routeOnly(), { ok: true, routingKey });
  assert.equal(statSync(registry).mtimeMs, 1000, "unchanged registration should not rewrite the registry");
  assert.ok(!JSON.stringify((await admin({ action: "list" })).data).includes(routingKey));
  // Ensure the same event has an actual excerpt for somebody else.
  const socket = new WebSocket(api.base.replace("http", "ws") + "/ws", {
    headers: { Authorization: "Bearer " + api.token },
  });
  t.after(() => socket.terminate());
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "hello", protocol: 1, previews: true }));
  const live: string[] = [];
  socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    if (frame.type === "attention") live.push(frame.preview);
  });
  await once(socket, "message");
  emit("item/completed", {
    turnId: "private",
    item: { id: "private", type: "agentMessage", text: "Private result", phase: "final_answer" },
  });
  finish("private");
  t.mock.timers.tick(5000);
  socket.ping();
  await once(socket, "pong");
  assert.deepEqual(live, ["Private result"]);
  assert.deepEqual(read(3, sent[3]!.event, routingKey), {
    key: "worker:mobile", mappingId: "mapping", kind: "turn-finished",
  });
  assert.throws(() => read(3));
  assert.doesNotMatch(JSON.stringify(sent[3]), /mobile|mapping|Private result|turn-finished/);
  await register(false);
  emit("item/completed", {
    turnId: "new",
    item: { type: "agentMessage", id: "final", text: "Done", phase: "final_answer" },
  });
  finish("new");
  t.mock.timers.tick(5000);
  assert.deepEqual(Object.keys(sent.at(-1)!), ["event"]);
  assert.notEqual((await register(true)).previewKey, previewKey);
});

test("universal Android push configuration is scoped to approved sessions and the intended sender", async (t) => {
  const { androidConfig } = await import("../../src/client-api/push.ts");
  const config = {
    projectId: "sample-demo",
    senderId: "123456789012",
    appId: "1:123456789012:android:abcd1234",
    apiKey: "A" + "x".repeat(38),
  };
  const client = (name: string) => ({
    client_info: { mobilesdk_app_id: config.appId, android_client_info: { package_name: name } },
    api_key: [{ current_key: config.apiKey }],
    oauth_client: [{ other: "unused" }],
  });
  const source = {
    project_info: { project_number: config.senderId, project_id: config.projectId },
    client: [client("other.android"), client("dev.qiyan.app")],
    extra: "ignore",
  };
  const android = androidConfig(source);
  assert.deepEqual(android, config);
  assert.throws(() => androidConfig({ ...source, client: [client("example.org")] }));
  assert.throws(() =>
    androidConfig({ ...source, project_info: { ...source.project_info, project_number: "999999999" } }),
  );
  assert.throws(() => androidConfig({ ...source, type: "service_account", private_key: "private" }));
  assert.throws(() => androidConfig(source, "wrong-target"));
  const api = await fixture(0, undefined, {
    android,
    async send() {
      return "sent";
    },
  });
  t.after(api.stop);
  const { admin, claim, grant, post } = deviceApi(api);
  const start = await admin({ action: "start", origin: api.base });
  const claimed = await claim(start.data.code);
  const { id } = claimed.data;
  const pending = await post("device/challenge", { id });
  const listed = await admin({ action: "list" });
  for (const result of [start, claimed, pending, listed]) assert.ok(!JSON.stringify(result).includes(config.apiKey));
  await admin({ action: "approve", id, access: "read" });
  const access = await grant(id);
  assert.deepEqual(access.pushConfig, config);
  const fid = "f".repeat(22);
  assert.equal((await post("device/push", { fid, senderId: "987654321" }, access.token)).status, 409);
  assert.equal((await post("device/push", { fid, senderId: config.senderId }, access.token)).status, 200);
  assert.equal((await post("device/push", { fid: null }, access.token)).status, 200);
  assert.equal((await post("device/push", { fid }, access.token)).status, 200);
});

test("two servers route notifications to independent pairings on one Firebase installation", async (t) => {
  const fid = "f".repeat(22);
  const sent: Record<string, string>[] = [];
  const routes = [randomUUID(), randomUUID()];
  for (const route of routes) {
    const api = await fixture(0, undefined, {
      async send(to, event, box, server) {
        assert.equal(to, fid);
        sent.push(pushPayload(to, event, box, server).message.data);
        return "sent";
      },
    });
    t.after(api.stop);
    const { admin, claim, login, post } = deviceApi(api);
    const { code } = (await admin({ action: "start", origin: api.base })).data;
    const { id } = (await claim(code)).data;
    await admin({ action: "approve", id, access: "read" });
    const token = await login(id);
    await fetch(api.base + "/api/v1/conversations", { headers: { Authorization: "Bearer " + token } });
    assert.equal((await post("device/push", { fid, route: "Office" }, token)).status, 400);
    assert.equal((await post("device/push", { fid, route }, token)).status, 200);
    assert.ok(!JSON.stringify((await admin({ action: "list" })).data).includes(route));
    api.bus.observer?.blocked("local", "thread", "one");
    await post("device/push", { fid, route, previews: true }, token);
    api.bus.observer?.blocked("local", "thread", "two");
    await post("device/push", { fid: null }, token);
    api.bus.observer?.blocked("local", "thread", "three");
  }
  assert.deepEqual(
    sent.map((x) => x.route),
    [routes[0], routes[0], routes[1], routes[1]],
  );
  assert.deepEqual(Object.keys(sent[0]!).sort(), ["event", "route"]);
  assert.deepEqual(Object.keys(sent[1]!).sort(), ["box", "event", "route"]);
});

test("only a settled final answer notifies, including when a Claude turn is republished", async (t) => {
  const sent: string[] = [];
  const api = await fixture(0, undefined, {
    async send(_, event) {
      sent.push(event);
      return "sent";
    },
  });
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const { code } = (await admin({ action: "start", origin: api.base })).data;
  const { id } = (await claim(code)).data;
  await admin({ action: "approve", id, access: "read" });
  const token = await login(id);
  await post("device/push", { fid: "f".repeat(22) }, token);
  api.notify();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const emit = (method: string, data: object) =>
    api.stream.handleNotification("local", method, { threadId: "thread", ...data });
  const finish = (turnId: string, phase = "final_answer", status = "completed") => {
    emit("item/completed", {
      turnId,
      item: { type: "agentMessage", id: randomUUID(), text: "result", phase },
    });
    emit("turn/completed", { turn: { id: turnId, status } });
  };
  const tick = (ms = 5000) => t.mock.timers.tick(ms);
  finish("progress", "commentary");
  finish("cancel", "final_answer", "interrupted");
  emit("turn/completed", { turn: { id: "fold", folded: true, status: "completed", items: [] } });
  tick();
  assert.equal(sent.length, 0);
  emit("thread/tasks/updated", { background: 1, subagents: 2 });
  finish("parent");
  tick(20000);
  assert.equal(sent.length, 0);
  emit("thread/tasks/updated", { background: 0, subagents: 0 });
  tick(4000);
  // Claude streams the last text as commentary. Its full terminal
  // snapshot resolves that same text to a final answer.
  finish("parent", "commentary");
  emit("turn/completed", {
    turn: {
      id: "parent",
      status: "completed",
      itemsView: "full",
      items: [{ type: "agentMessage", id: "done", text: "Finished", phase: "final_answer" }],
    },
  });
  tick(4999);
  assert.equal(sent.length, 0);
  tick(1);
  assert.equal(sent.length, 1);
  finish("parent");
  tick();
  assert.equal(sent.length, 1);
  finish("next");
  tick(4999);
  emit("turn/started", { turn: { id: "resume" } });
  tick();
  assert.equal(sent.length, 1);
  finish("resume");
  api.worker.mapping_id = "remap";
  api.notify();
  tick();
  assert.equal(sent.length, 1);
  finish("bad", "commentary", "failed");
  finish("bad", "commentary", "failed");
  api.bus.observer?.blocked("local", "thread", "blocked");
  api.bus.observer?.blocked("local", "thread", "blocked");
  assert.equal(sent.length, 3);
  emit("turn/completed", {
    turn: {
      id: "provider",
      status: "interrupted",
      itemsView: "full",
      items: [{ type: "agentMessage", id: "provider:failure", phase: "final_answer", text: "Task failed" }],
    },
  });
  assert.equal(sent.length, 4);
  const native = api.reads.nativeSession;
  api.reads.nativeSession = () => ({ availability: "ready", status: "active", activeTurnId: null }) as never;
  api.notify();
  finish("working");
  tick(10000);
  assert.equal(sent.length, 4);
  api.reads.nativeSession = native;
  api.notify();
  tick();
  assert.equal(sent.length, 5);
});

test(
  "browser and phone activity filter push, sockets and replay for the same pairing",
  { timeout: 8000 },
  async (t) => {
    const sent: string[] = [];
    const api = await fixture(0, undefined, {
      async send(_, event) {
        sent.push(event);
        return "sent";
      },
    });
    t.after(api.stop);
    const { admin, claim, login, post } = deviceApi(api);
    const { code } = (await admin({ action: "start", origin: api.base })).data;
    const { id } = (await claim(code)).data;
    await admin({ action: "approve", id, access: "read" });
    const token = await login(id);
    await post("device/push", { fid: "p".repeat(22) }, token);
    const ws = api.base.replace("http", "ws") + "/ws";
    const web = new WebSocket(ws + "?token=" + api.token);
    t.after(() => web.terminate());
    await once(web, "message");
    async function send(socket: WebSocket, command: object) {
      socket.send(JSON.stringify(command));
      // A pong acknowledges delivery of the preceding command.
      socket.ping();
      await once(socket, "pong");
    }
    const blocked = (turn: string) => api.bus.observer?.blocked("local", "thread", turn);
    const browser = (state: string) => send(web, { type: "presence", state });
    const seen: string[] = [];
    let cursor = "";
    async function open(mode = "automatic", urgent = false) {
      const socket = new WebSocket(ws, { headers: { Authorization: "Bearer " + token } });
      t.after(() => socket.terminate());
      socket.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg.type === "attention") seen.push(msg.turnId);
        if (msg.type === "welcome") {
          assert.equal(msg.presence, true);
          cursor = msg.alertCursor;
        }
        assert.notEqual(msg.type, "error");
      });
      await once(socket, "open");
      await send(socket, { type: "hello", protocol: 1, alertsAfter: cursor, delivery: { mode, urgent } });
      return socket;
    }
    async function close(socket: WebSocket) {
      socket.close();
      await once(socket, "close");
    }
    const initial = await open();
    await close(initial);
    await post("device/push", { fid: "p".repeat(22), muted: ["worker:mobile"] }, token);
    const muted = await open();
    blocked("muted-live");
    await close(muted);
    blocked("muted-replay");
    await post("device/push", { fid: "p".repeat(22), muted: [] }, token);
    await browser("active");
    blocked("desktop");
    assert.equal(sent.length, 0);
    await browser("idle");
    blocked("away");
    assert.equal(sent.length, 1);
    const phone = await open();
    assert.deepEqual(seen, ["away"]);
    await browser("active");
    blocked("desktop-live");
    await send(phone, {
      type: "presence",
      state: "active",
      conversation: { kind: "worker", nickname: "mobile" },
    });
    blocked("reading");
    await send(phone, { type: "presence", state: "heartbeat", conversation: { kind: "qiyan" } });
    await browser("heartbeat");
    blocked("other-chat");
    await close(phone);
    assert.deepEqual(seen, ["away", "other-chat"]);
    await browser("active");
    const urgent = await open("automatic", true);
    blocked("urgent");
    await close(urgent);
    assert.equal(seen.at(-1), "urgent");
    const off = await open("off");
    await close(off);
    blocked("off");
    assert.equal(sent.length, 1);
    const always = await open("always");
    await close(always);
    blocked("always");
    assert.equal(sent.length, 2);
    const only = await open("phone");
    await browser("idle");
    blocked("waiting-for-phone");
    await send(only, { type: "presence", state: "active" });
    await send(only, { type: "presence", state: "idle" });
    blocked("phone-session");
    await close(only);
    assert.equal(seen.at(-1), "phone-session");
    for (const turn of ["desktop-live", "reading", "off", "waiting-for-phone"]) assert.ok(!seen.includes(turn));
    await browser("active");
    blocked("paused");
    assert.equal(sent.length, 2);
  },
);

test("control previews are confined to the current worker project and phone upload store", async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const pair = async (access: string) => {
    const { code } = (await admin({ action: "start", origin: api.base })).data;
    const { id } = (await claim(code)).data;
    await admin({ action: "approve", id, access });
    return login(id);
  };
  const token = await pair("control");
  const route = "v1/conversations/worker:mobile/preview";
  const read = (path: string, mappingId = api.worker.mapping_id) => post(route, { path, mappingId }, token);
  const request = { path: "Notes.md", mappingId: api.worker.mapping_id };
  assert.equal((await post(route, request)).status, 401);
  assert.equal((await post(route, request, await pair("read"))).status, 403);
  const text = await read("Notes.md");
  assert.equal(text.status, 200);
  assert.deepEqual(text.data, { kind: "text", content: "# Release notes\nA project preview.", truncated: false });
  assert.ok(wire.safeParse(text.data).success);
  assert.ok(wire.safeParse(request).success);
  const image = await read(join(api.worker.project_dir, "logo.png"));
  assert.equal(image.data.kind, "image");
  assert.ok(image.data.content.startsWith("iVBOR"));
  assert.equal((await read("Notes.md", "stale")).status, 409);
  assert.equal((await post(route, { path: "Notes.md" }, token)).status, 400);
  const { symlink, writeFile } = await import("node:fs/promises");
  await symlink("Notes.md", join(api.worker.project_dir, "alias.txt"));
  await writeFile(join(api.worker.project_dir, ".env"), "fixture");
  for (const path of ["private-data/state.json", "android-settings.json"]) {
    await writeFile(join(api.worker.project_dir, path), "fixture");
    assert.equal((await read(path)).status, 404);
  }
  for (const path of ["alias.txt", ".env", ".", "../linked-devices.json", "/elsewhere/file", "file:///path", "https://example.org/logo.png"]) {
    assert.notEqual((await read(path)).status, 200);
  }
  await writeFile(join(api.worker.project_dir, "long.txt"), "a".repeat(200000));
  const long = await read("long.txt");
  assert.equal(long.data.truncated, true);
  assert.equal(long.data.content.length, 128 * 1024);
  await writeFile(join(api.worker.project_dir, "file.bin"), Buffer.from([1, 0, 2]));
  assert.equal((await read("file.bin")).status, 415);
  const pdf = await read("report.pdf");
  assert.equal(pdf.data.kind, "pdf");
  assert.ok(wire.safeParse(pdf.data).success);
  await writeFile(join(api.worker.project_dir, "bundle.zip"), Buffer.from([80,75,3,4,0]));
  assert.equal((await read("bundle.zip")).data.kind, "file");
  await writeFile(join(api.worker.project_dir, "large.pdf"), Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.equal((await read("large.pdf")).status, 413);
  const upload = await fetch(api.base + "/api/upload?name=test.txt", {
    method: "POST", body: "uploaded", headers: { Authorization: "Bearer " + token },
  });
  const { path } = await upload.json();
  assert.equal((await post("v1/conversations/qiyan/preview", { path, mappingId: "q" }, token)).data.content, "uploaded");
  assert.equal((await read(path)).data.content, "uploaded");
  assert.notEqual((await read(join(api.worker.project_dir, "..", "linked-devices.json"))).status, 200);
  assert.equal((await fetch(api.base + "/api/raw?path=Notes.md", { headers: { Authorization: "Bearer " + token } })).status, 401);
});

test("one GET preview serves browser and device bytes according to authenticated access", async (t) => {
  const api = await fixture();
  t.after(api.stop);
  const { admin, claim, login, post } = deviceApi(api);
  const pair = async (access: string) => {
    const { code } = (await admin({ action: "start", origin: api.base })).data;
    const { id } = (await claim(code)).data;
    await admin({ action: "approve", id, access });
    return login(id);
  };
  const token = await pair("control");
  const readOnly = await pair("read");
  const route = "/api/v1/conversations/worker:mobile/preview";
  const url = (path: string, mappingId = api.worker.mapping_id) =>
    api.base + route + "?" + new URLSearchParams({ path, mappingId });
  const get = (path: string, auth = token, extra = "") =>
    fetch(url(path) + extra, { headers: { authorization: "Bearer " + auth } });
  assert.equal((await fetch(url("Notes.md"))).status, 401);
  assert.equal((await get("Notes.md", readOnly, "&download=1")).status, 403);
  assert.equal((await get("Notes.md", token, "&mappingId=other")).status, 400);
  for (const auth of [token, api.token]) {
    const headers = { authorization: "Bearer " + auth };
    assert.equal((await fetch(url("Notes.md", "stale"), { headers })).status, 409);
    const text = await get("Notes.md", auth);
    assert.equal(text.status, 200);
    assert.equal(text.headers.get("cache-control"), "no-store");
    assert.equal(text.headers.get("x-qiyan-kind"), "text");
    assert.equal(await text.text(), "# Release notes\nA project preview.");
    for (const [path, kind, mime] of [["logo.png", "image", "image/png"], ["report.pdf", "pdf", "application/pdf"]] as const) {
      const r = await get(path, auth);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("x-qiyan-kind"), kind);
      assert.equal(r.headers.get("content-type"), mime);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      const prior = await post(route.slice(5), { path, mappingId: api.worker.mapping_id }, token);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(prior.data.content, "base64"));
    }
  }
  const { link, writeFile } = await import("node:fs/promises");
  const root = api.worker.project_dir;
  await writeFile(join(root, "private-data/state.txt"), "private");
  await link(join(root, "private-data/state.txt"), join(root, "alias.txt"));
  for (const path of ["alias.txt", "private-data/state.txt", "../outside", ".env"]) {
    assert.equal((await get(path, token, "&download=1&scope=owner&token=" + api.token)).status, 404);
  }
  const download = await get("private-data/state.txt", api.token, "&download=1");
  assert.match(download.headers.get("content-disposition")!, /attachment/);
  assert.equal(await download.text(), "private");
  await writeFile(join(root, "long.md"), "x".repeat(150000));
  const short = await get("long.md");
  assert.equal(short.headers.get("x-qiyan-truncated"), "1");
  assert.equal((await short.text()).length, 128 * 1024);
  assert.equal((await (await get("long.md", api.token)).text()).length, 150000);
  const report = "<h1>Report</h1>" + "x".repeat(140000);
  await writeFile(join(root, "report.HTM"), report);
  assert.equal((await get("report.HTM")).headers.get("x-qiyan-truncated"), "1");
  const attachment = await get("report.HTM", token, "&download=1");
  assert.equal(attachment.headers.get("x-qiyan-kind"), "file");
  assert.equal(attachment.headers.get("content-type"), "application/octet-stream");
  assert.equal(attachment.headers.get("x-qiyan-truncated"), "0");
  assert.equal(await attachment.text(), report);
  assert.equal((await get("report.HTM", readOnly, "&download=1")).status, 403);
  await writeFile(join(root, "big.html"), Buffer.alloc(4 * 1024 * 1024 + 1, 65));
  assert.equal((await get("big.html", token, "&download=1")).status, 413);
  const stream = "&download=1&stream=1";
  const save = stream + "&save=1";
  const binary = Buffer.from([0, 254, 255, 37]);
  for (const name of ["release.keystore", "client.PKCS12", "prod.jks", "auth.p8"]) {
    await writeFile(join(root, name), binary);
    assert.equal((await get(name, token, save)).status, 404);
  }
  await writeFile(join(root, "data.bin"), binary);
  assert.equal((await get("data.bin", token, stream)).status, 415);
  const saved = await get("data.bin", token, save);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("x-qiyan-kind"), "file");
  assert.equal(saved.headers.get("content-disposition"), "attachment");
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), binary);
  assert.equal((await get("data.bin", readOnly, save)).status, 403);
  assert.equal((await get("alias.txt", token, save)).status, 404);
  assert.equal((await get("private-data/state.txt", token, save)).status, 404);
  assert.equal((await get("logo.png", token, save)).headers.get("x-qiyan-kind"), "file");
  const big = await get("big.html", token, stream);
  assert.equal(big.status, 200);
  assert.equal(big.headers.get("content-length"), String(4 * 1024 * 1024 + 1));
  assert.equal(big.headers.get("content-type"), "application/octet-stream");
  assert.equal(big.headers.get("content-disposition"), "attachment");
  assert.equal(big.headers.get("x-qiyan-truncated"), "0");
  assert.equal(big.headers.get("cache-control"), "no-store, no-transform");
  assert.equal((await big.arrayBuffer()).byteLength, 4 * 1024 * 1024 + 1);
  assert.equal((await get("big.html", readOnly, stream)).status, 403);
  await writeFile(join(root, "private-data/ordinary.txt"), "private");
  await writeFile(join(root, "android-settings.json"), "{}");
  assert.equal((await get("private-data/ordinary.txt", token, stream)).status, 404);
  assert.equal((await get("alias.txt", token, stream)).status, 404);
  assert.equal((await get("android-settings.json", token, stream)).status, 404);
  await writeFile(join(root, "manual.pdf"), Buffer.alloc(5 * 1024 * 1024, 123));
  assert.equal((await get("manual.pdf")).status, 413);
  // Closing downloads early must release the four active preview slots.
  for (let i = 0; i < 6; i++) {
    const interrupted = await get("manual.pdf", token, stream);
    assert.equal(interrupted.status, 200);
    await interrupted.body!.cancel();
  }
  const pdf = await get("manual.pdf", token, stream);
  assert.equal(pdf.headers.get("x-qiyan-kind"), "pdf");
  assert.equal((await pdf.arrayBuffer()).byteLength, 5 * 1024 * 1024);
  assert.equal(await (await get("report.HTM", token, stream)).text(), report);
  await writeFile(join(root, "huge.zip"), Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.equal((await get("huge.zip", token, stream)).status, 413);
  await writeFile(join(root, "empty.txt"), "");
  assert.equal((await get("empty.txt", token, stream)).headers.get("content-length"), "0");
  await writeFile(join(root, "bad.html"), Buffer.from([0, 1]));
  assert.equal((await get("bad.html", token, stream)).status, 415);
  await writeFile(join(root, "deck.html"), "<b>test</b>");
  assert.match((await get("deck.html")).headers.get("content-type")!, /^text\/plain/);
  const hop = await fetch(url("deck.html") + "&token=" + api.token, { redirect: "manual" });
  assert.equal(hop.status, 302);
  assert.ok(!hop.headers.get("location")!.includes("token="));
  const page = await fetch(api.base + hop.headers.get("location"), { headers: { cookie: "qiyan_web_token=" + api.token } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy")!, /sandbox/);
  assert.doesNotMatch(page.headers.get("content-security-policy")!, /allow-same-origin/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
});
