import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";
import { fixture } from "./fixture-server.ts";

const root = join(homedir(), ".cache/ms-playwright");
const executablePath =
  existsSync(root) &&
  readdirSync(root)
    .filter((name) => name.startsWith("chromium-"))
    .flatMap((name) => ["chrome-linux64/chrome", "chrome-linux/chrome"].map((path) => join(root, name, path)))
    .find((path) => existsSync(path));

test(
  "shipped Web UI and native v1 share worker updates and recover independently",
  { skip: !executablePath, timeout: 30000 },
  async (t) => {
    if (!executablePath) return;
    const api = await fixture();
    t.after(api.stop);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", () => errors.push("uncaught page exception"));
    page.on("response", (r) => {
      if (r.status() >= 400) errors.push(r.status() + " " + new URL(r.url()).pathname);
    });
    const headers = { Authorization: "Bearer " + api.token };
    const native = new WebSocket(api.base.replace("http", "ws") + "/ws", { headers });
    t.after(() => native.terminate());
    const events: string[] = [];
    native.on("message", (data) => events.push(JSON.parse(String(data)).type));
    await once(native, "open");
    native.send(JSON.stringify({ type: "hello", protocol: 1 }));
    native.send(JSON.stringify({ type: "subscribe", conversation: { kind: "worker", nickname: "mobile" } }));
    const received: string[] = [];
    const presence: string[] = [];
    page.on("websocket", (socket) =>
      socket.on("framesent", (frame) => {
        const msg = JSON.parse(String(frame.payload));
        if (msg.type === "presence") {
          assert.deepEqual(Object.keys(msg).sort(), ["state", "type"]);
          presence.push(msg.state);
        }
      }),
    );
    page.on("websocket", (socket) =>
      socket.on("framereceived", (frame) => {
        received.push(JSON.parse(String(frame.payload)).type);
      }),
    );
    await page.goto(api.base + "/?token=" + api.token);
    const message = async (text: string, expected: string) => {
      await page.locator(".composer textarea").fill(text);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText(expected, { exact: true }).first().waitFor();
    };
    const worker = page.locator(".tab-name").getByText("mobile", { exact: true });
    await page.getByText("What should we work on today?").waitFor();
    await message("from browser", "Ready to help. from browser");
    if (!process.env.QIYAN_TEST_WEBUI_DIR) {
      assert.ok(presence.includes("active"));
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(100);
      assert.equal(presence.at(-1), "idle");
      await page.evaluate(() => {
        Reflect.deleteProperty(document, "visibilityState");
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    await worker.click();
    await page.getByText("32 tests passed.").waitFor();
    await page.locator(".trace-toggle").last().click();
    await page.getByText("Checked the build output.").waitFor();
    await message("from web", "All done. from web");
    assert.ok(!events.includes("attention"));
    await new Promise<void>((resolve) => {
      native.on("message", (raw) => {
        if (JSON.parse(String(raw)).type === "attention") resolve();
      });
    });
    const sendNative = () =>
      fetch(api.base + "/api/v1/conversations/worker:mobile/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "from phone", clientId: randomUUID() }),
      });
    assert.ok((await sendNative()).ok);
    const reply = page.getByText("All done. from phone", { exact: true });
    await reply.waitFor();
    assert.equal(await reply.count(), 1);
    assert.ok(received.includes("worker/event"));
    assert.ok(!received.includes("upsert") && !events.includes("sessions"));
    native.close();
    await once(native, "close");
    await page.goto(api.base);
    await worker.click();
    await reply.waitFor();
    await message("after reload", "All done. after reload");
    assert.deepEqual(errors, []);
  },
);

test(
  "the Web UI pairs and revokes a phone without disclosing the owner token",
  { skip: !executablePath || !!process.env.QIYAN_TEST_WEBUI_DIR, timeout: 20000 },
  async (t) => {
    if (!executablePath) return;
    const api = await fixture();
    t.after(api.stop);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(api.base + "/?token=" + api.token);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Linked devices").click();
    const start = page.waitForResponse(
      async (r) => r.url().endsWith("/api/devices") && r.request().postDataJSON().action === "start",
    );
    await button("Link a phone").click();
    await start;
    await page.locator("svg[aria-label='Pairing QR code']").waitFor();
    // A second owner tab replaces the one-use invitation. Hide the stale QR.
    const replacement = await fetch(api.base + "/api/devices", {
      method: "POST",
      headers: { "x-qiyan-device": "1", authorization: "Bearer " + api.token },
      body: JSON.stringify({ action: "start", origin: api.base }),
    });
    assert.equal(replacement.status, 200);
    await button("Link a phone").waitFor();
    const newStart = page.waitForResponse(
      (r) => r.url().endsWith("/api/devices") && r.request().postDataJSON().action === "start",
    );
    await button("Link a phone").click();
    const { code } = await (await newStart).json();
    await page.locator("svg[aria-label='Pairing QR code']").waitFor();
    assert.equal((await page.locator("dialog").innerText()).includes(api.token), false);
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const signature = sign("sha256", Buffer.from(["qiyan-link-v1", api.base, code].join("\n")), privateKey).toString(
      "base64url",
    );
    const claim = await fetch(api.base + "/api/device/claim", {
      method: "POST",
      headers: { "x-qiyan-device": "1" },
      body: JSON.stringify({
        code,
        origin: api.base,
        publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
        name: "Test phone",
        signature,
      }),
    });
    assert.equal(claim.status, 200);
    await page.getByText("Test phone", { exact: true }).waitFor();
    await button("Approve").click();
    await button("Revoke").click();
    await button("Confirm revocation").click();
    await page.getByText("No linked devices").waitFor();
    await button("Close").click();
    await page.locator(".composer textarea").waitFor();
  },
);

test("browser loads Markdown, images and downloads through conversation previews", {
  skip: !executablePath, timeout: 25000,
}, async (t) => {
  if (!executablePath) return;
  const api = await fixture();
  t.after(api.stop);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const urls: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/preview") || url.pathname === "/api/raw") urls.push(url);
  });
  await page.goto(api.base + "/?token=" + api.token);
  await page.locator(".tab-name").getByText("mobile", { exact: true }).click();
  await page.getByText("32 tests passed.").waitFor();
  await page.locator(".composer textarea").fill("[Notes](Notes.md) ![Logo](logo.png)");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator(".md-img").last().evaluate((img) => (img as HTMLImageElement).decode());
  await page.locator(".file-link").filter({hasText: "Notes"}).last().click();
  await page.locator(".modal").getByText("Release notes", {exact:true}).waitFor();
  const saved = page.waitForEvent("download");
  await page.locator('.modal button[title="Download"]').click();
  const download = await saved;
  assert.equal(download.suggestedFilename(), "Notes.md");
  urls.push(new URL(download.url()));
  assert.ok(urls.some(u => u.searchParams.get("path") === "logo.png"));
  assert.ok(urls.some(u => u.searchParams.get("download") === "1"));
  for (const url of urls) {
    assert.equal(url.pathname, process.env.QIYAN_TEST_WEBUI_DIR ? "/api/raw" : "/api/v1/conversations/worker:mobile/preview");
    if (!process.env.QIYAN_TEST_WEBUI_DIR) assert.equal(url.searchParams.get("mappingId"), api.worker.mapping_id);
  }
  if (!process.env.QIYAN_TEST_WEBUI_DIR) {
    api.worker.mapping_id = "replacement";
    api.notify();
    await page.locator(".modal").waitFor({state:"detached"});
  }
});

test(
  "the local Web UI offers the private certificate and HTTPS origin to Android",
  { skip: !executablePath || !!process.env.QIYAN_TEST_WEBUI_DIR, timeout: 20000 },
  async (t) => {
    if (!executablePath) return;
    const home = await mkdtemp(join(tmpdir(), "qiyan-https-ui-"));
    await writeFile(join(home, "mobile-https.json"), JSON.stringify({
      hostname: "phone.vpn.example", address: "127.0.0.1", clients: "127.0.0.0/8", port: 0,
    }));
    const api = await fixture(0, undefined, undefined, home);
    t.after(async () => { await api.stop(); await rm(home, { recursive: true, force: true }); });
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.addInitScript({ content: `
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text) => { document.body.dataset.copied = text; },
      }});
    ` });
    await page.goto(api.base + "/?token=" + api.token);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Linked devices").click();
    await page.getByText(/Private HTTPS/).waitFor();
    const started = page.waitForResponse(
      (r) => r.url().endsWith("/api/devices") && r.request().postDataJSON().action === "start",
    );
    await button("Link a phone").click();
    const invite = await (await started).json();
    await page.locator("svg[aria-label='Pairing QR code']").waitFor();
    await button("Copy pairing code").click();
    await button("Copied").waitFor();
    const payload = await page.locator("body").getAttribute("data-copied");
    assert.equal(payload, ["qiyan-pair-v2", invite.origin, invite.code, invite.certificate].join("|"));
    assert.ok(!payload?.includes(api.token));
    assert.equal(new URL(invite.origin).hostname, "phone.vpn.example");
  },
);
