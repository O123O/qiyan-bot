import assert from "node:assert/strict";
import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { fixture } from "./fixture-server.ts";

const config = { hostname: "localhost", address: "127.0.0.1", clients: "127.0.0.0/8", port: 0 };

async function setup(home: string, settings: object = config) {
  await writeFile(join(home, "mobile-https.json"), JSON.stringify(settings));
  const api = await fixture(0, undefined, undefined, home);
  const admin = async (action: string, extra: object = {}) => {
    const response = await fetch(api.base + "/api/devices", {
      method: "POST",
      headers: { authorization: "Bearer " + api.token, "x-qiyan-device": "1" },
      body: JSON.stringify({ action, origin: api.base, ...extra }),
    });
    return { status: response.status, ...await response.json() };
  };
  return { ...api, admin };
}

test("native phone HTTPS shares device approval but refuses Web UI, owner credentials and browser sockets", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qiyan-private-"));
  const api = await setup(home);
  let stopped = false;
  t.after(async () => { if (!stopped) await api.stop(); await rm(home, { recursive: true, force: true }); });
  const { origin, code, certificate } = await api.admin("start");
  assert.match(origin, /^https:\/\/localhost:\d+$/);
  assert.equal((await api.admin("list")).mobileOrigin, origin);
  const ca = new X509Certificate(Buffer.from(certificate, "base64url"));
  assert.equal(ca.ca, false);
  assert.equal(ca.checkHost("localhost"), "localhost");
  const tls = { family: 4, ca: ca.toString() };
  const call = (path: string, data?: object, token?: string, extra: Record<string,string> = {}) => new Promise<{status: number; body: string}>((resolve, reject) => {
    const req = request(origin + path, { ...tls, method: data ? "POST" : "GET",
      headers: { "X-QiYan-Device": "1", ...extra, ...(token ? { authorization: "Bearer " + token } : {}) } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({status: res.statusCode!, body}));
    });
    req.on("error", reject);
    req.end(data && JSON.stringify(data));
  });
  for (const path of ["/", "/?token=" + api.token, "/api/sessions", "/api/devices", "/api/v1/conversations"]) {
    assert.ok((await call(path, undefined, api.token)).status >= 400);
  }
  assert.ok((await call("/api/devices", {action:"list"}, api.token)).status >= 400);
  for (const headers of [{ origin: "https://browser.example" }, { cookie: "qiyan_web_token=" + api.token }]) {
    assert.equal((await call("/api/device/claim", {}, undefined, headers)).status, 403);
  }
  const wsUrl = origin.replace("https:", "wss:") + "/ws";
  const owner = new WebSocket(wsUrl + "?token=" + api.token, tls);
  await once(owner, "error");
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const proof = (...parts: string[]) => sign("sha256", Buffer.from(parts.join("\n")), keys.privateKey).toString("base64url");
  const claim = await call("/api/device/claim", {
    origin, code, name: "Fixture", publicKey: keys.publicKey.export({format:"der",type:"spki"}).toString("base64url"),
    signature: proof("qiyan-link-v1", origin, code),
  });
  assert.equal(claim.status, 200);
  const { id } = JSON.parse(claim.body);
  assert.equal((await api.admin("approve", { id, access: "control" })).status, 200);
  const {nonce} = JSON.parse((await call("/api/device/challenge", { id })).body);
  const {token} = JSON.parse((await call("/api/device/access", {
    id, nonce, signature: proof("qiyan-access-v1", origin, id, nonce),
  })).body);
  assert.equal((await call("/api/v1/conversations", undefined, token)).status, 200);
  assert.ok((await call("/api/sessions", undefined, token)).status >= 400);
  const phone = new WebSocket(wsUrl, { ...tls, headers: { authorization: "Bearer " + token } });
  await once(phone, "open");
  phone.send(JSON.stringify({type:"hello",protocol:1}));
  await once(phone, "message");
  assert.equal((await fetch(api.base + "/api/sessions?token=" + api.token)).status, 200);
  const closed = once(phone, "close", { signal: AbortSignal.timeout(3000) });
  await api.stop();
  stopped = true;
  await closed;
});

test("mobile TLS pins survive restart and bad configuration never falls back to HTTP pairing", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qiyan-private-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  async function invite(settings: object) {
    const api = await setup(home, settings);
    try { return await api.admin("start"); } finally { await api.stop(); }
  }
  const first = await invite(config);
  assert.ok(first.certificate);
  assert.equal((await invite(config)).certificate, first.certificate);
  const key = join(home, "mobile-https", "server.key");
  assert.equal((await stat(key)).mode & 0o077, 0);
  const original = await readFile(key);
  for (const settings of [{...config,hostname:"different.local"}, {...config,address:"0.0.0.0"}, {...config,clients:"0.0.0.0/0"}]) {
    assert.equal((await invite(settings)).status, 503);
  }
  assert.deepEqual(await readFile(key), original);
});

test("mobile HTTPS declines clients outside its configured subnet", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qiyan-private-"));
  const api = await setup(home, { ...config, clients: "192.0.2.0/24" });
  t.after(async () => { await api.stop(); await rm(home, { recursive: true, force: true }); });
  const { origin, certificate } = await api.admin("start");
  const ca = new X509Certificate(Buffer.from(certificate, "base64url")).toString();
  await assert.rejects(new Promise((resolve, reject) => {
    request(origin, { family: 4, ca, signal: AbortSignal.timeout(3000) }, resolve).on("error", reject).end();
  }), { code: "ECONNRESET" });
});
