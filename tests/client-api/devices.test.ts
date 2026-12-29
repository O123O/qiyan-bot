import { wire } from "../../src/client-api/protocol.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { fixture } from "./fixture-server.ts";
import { DeviceAuth } from "../../src/client-api/devices.ts";
import { mkdtempSync, rmSync, statSync } from "node:fs";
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
    return { status: r.status, data: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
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
  const login = async (id: string) => {
    const challenge = await post("device/challenge", { id });
    assert.equal(challenge.status, 200);
    const nonce = challenge.data.nonce;
    const signature = key.proof(["qiyan-access-v1", api.base, id, nonce].join("\n"));
    const ticket = { id, nonce, signature };
    const result = await post("device/access", ticket);
    assert.equal(result.status, 200);
    assert.equal(result.data.expiresIn, 900);
    assert.equal((await post("device/access", ticket)).status, 401);
    return result.data.token as string;
  };
  return { post, admin, claim, login };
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
    (await fetch(api.base + "/api/devices", { method: "POST", headers: { cookie: "qiyan_web_token=" + api.token } }))
      .status,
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
  const ws = new WebSocket(api.base.replace("http", "ws") + "/ws", { headers: { Authorization: "Bearer " + token } });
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
