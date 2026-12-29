import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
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
    await worker.click();
    await page.getByText("32 tests passed.").waitFor();
    await page.locator(".trace-toggle").last().click();
    await page.getByText("Checked the build output.").waitFor();
    await message("from web", "All done. from web");
    assert.ok(events.includes("attention"));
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
