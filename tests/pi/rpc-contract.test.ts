import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PiRuntime } from "../../src/endpoints/pi-runtime.ts";

// The contract QiYan relies on, checked against the `pi` installed on this machine rather than
// the fake. Skipped where there is no pi (CI). The tests that call a model -- slow, networked,
// and billed -- run only with QIYAN_PI_LIVE=1.
//
// Sessions go to a temporary directory (`--session-dir`), so the owner's own Pi sessions are
// never touched; Pi's configuration (models, credentials) is the owner's, read-only.

const extension = resolve("assets/qiyan-pi-extension.mjs");
const piVersion = (() => {
  try { return execFileSync("pi", ["--version"], { encoding: "utf8", timeout: 20_000 }).trim(); }
  catch { return undefined; }
})();
const noPi = piVersion === undefined ? "pi is not installed" : !existsSync(extension) ? "the extension is not built" : false;
const notLive = noPi || (process.env.QIYAN_PI_LIVE === "1" ? false : "set QIYAN_PI_LIVE=1 to call a model");

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "qiyan-pi-contract-"));
  const cwd = join(root, "proj");
  await mkdir(cwd);
  const notifications: Array<[string, any]> = [];
  const stderr: string[] = [];
  const runtime = new PiRuntime({
    id: "pi", command: "pi", extensionPath: extension, agentDir: join(root, "agent"),
    env: { ...process.env } as Record<string, string>,
    onStderr: (line) => stderr.push(line),
    requestTimeoutMs: 60_000,
  });
  runtime.onNotification((method, params) => notifications.push([method, params]));
  await runtime.start();
  const waitFor = async (predicate: () => boolean, ms: number, what: string) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; stderr: ${stderr.join("\n")}`);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  const close = async () => { await runtime.closeConnection(); await rm(root, { recursive: true, force: true }); };
  return { runtime, cwd, notifications, waitFor, close };
}

test("a real pi starts on QiYan's session id, loads the extension and reports its settings and models", { skip: noPi, timeout: 120_000 }, async () => {
  const { runtime, cwd, close } = await harness();
  try {
    const view = await runtime.request<any>("thread/start", { cwd });
    assert.match(view.thread.id, /^[0-9a-f-]{36}$/u);
    assert.match(view.model, /^[^/]+\/.+/u);
    const models = await runtime.request<any>("model/list", {});
    assert.ok(models.data.length > 0);
    assert.ok(models.data.some((row: any) => row.id === view.model), "the current model is in the catalogue");
    // An unknown extension command would be sent to the model as text; a known one is handled.
    const goal = await runtime.request<any>("thread/goal/get", { threadId: view.thread.id });
    assert.equal(goal.goal, null);
  } finally { await close(); }
});

test("a real turn streams, settles, and reads back from the session file as the same items", { skip: notLive, timeout: 240_000 }, async () => {
  const { runtime, cwd, notifications, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    await runtime.request("turn/start", { threadId: thread.id, clientUserMessageId: "contract-1", input: "Reply with exactly the word PONG and nothing else." });
    await waitFor(() => notifications.some(([method]) => method === "turn/completed"), 180_000, "turn/completed");
    const live = notifications.find(([method]) => method === "turn/completed")![1].turn;
    assert.equal(live.id, "contract-1");
    assert.equal(live.status, "completed");
    const answer = live.items.filter((item: any) => item.phase === "final_answer").map((item: any) => item.text).join("");
    assert.match(answer, /PONG/u);
    const page = await runtime.request<any>("thread/turns/list", { threadId: thread.id, limit: 10, sortDirection: "desc" });
    const stored = page.data.find((turn: any) => turn.id === "contract-1");
    assert.ok(stored, "the marker made the turn findable under QiYan's id");
    assert.equal(stored.status, "completed");
    assert.deepEqual(
      stored.items.filter((item: any) => item.type === "agentMessage").map((item: any) => [item.id, item.text, item.phase]),
      live.items.map((item: any) => [item.id, item.text, item.phase]),
    );
    assert.ok(stored.items.some((item: any) => item.type === "userMessage" && item.clientId === "contract-1"));
  } finally { await close(); }
});

test("a real goal runs until the model marks it complete through the extension's tool", { skip: notLive, timeout: 300_000 }, async () => {
  const { runtime, cwd, notifications, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    await runtime.request("thread/goal/set", { threadId: thread.id, objective: "Say the word DONE, then mark this goal complete." });
    const complete = () => notifications.some(([method, params]) => method === "thread/goal/updated" && params.goal.status === "complete");
    await waitFor(complete, 240_000, "the goal to complete");
    const goal = await runtime.request<any>("thread/goal/get", { threadId: thread.id });
    assert.equal(goal.goal.status, "complete", "the stored goal agrees");
  } finally { await close(); }
});

// The loop itself: a lap that ends on an ordinary reply must be continued. A goal finished in its
// first lap would pass the test above without the extension ever continuing anything.
test("a real goal is continued past a lap that ends on an ordinary reply", { skip: notLive, timeout: 300_000 }, async () => {
  const { runtime, cwd, notifications, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    await runtime.request("thread/goal/set", {
      threadId: thread.id,
      objective: "This goal takes exactly two replies. If you have not yet replied ONE in this conversation, reply "
        + "with only the word ONE and do NOT call any tool. Otherwise reply TWO and then mark this goal complete.",
    });
    const complete = () => notifications.some(([method, params]) => method === "thread/goal/updated" && params.goal.status === "complete");
    await waitFor(complete, 240_000, "the goal to complete");
    const goal = await runtime.request<any>("thread/goal/get", { threadId: thread.id });
    assert.equal(goal.goal.status, "complete");
    assert.ok(goal.goal.continuationCount >= 1, "the extension continued at least once");
  } finally { await close(); }
});
