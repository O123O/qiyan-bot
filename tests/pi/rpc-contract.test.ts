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
  const notices: string[] = [];
  const stderr: string[] = [];
  const runtime = new PiRuntime({
    id: "pi", command: "pi", extensionPath: extension, agentDir: join(root, "agent"),
    env: { ...process.env } as Record<string, string>,
    onStderr: (line) => stderr.push(line),
    onWorkerNotice: (_threadId, text) => notices.push(text),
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
  const completed = () => notifications.filter(([method]) => method === "turn/completed").map(([, params]) => params.turn);
  return { runtime, cwd, notifications, notices, completed, waitFor, close };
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

test("a real goal, mypi's, runs lap by lap as turns of their own until the model marks it complete", { skip: notLive, timeout: 300_000 }, async () => {
  const { runtime, cwd, notifications, completed, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    await runtime.request("thread/goal/set", {
      threadId: thread.id,
      objective: "This goal takes exactly two replies. If you have not yet replied ONE in this conversation, reply "
        + "with only the word ONE and do NOT call any tool. Otherwise reply TWO and then mark this goal complete.",
    });
    const complete = () => notifications.some(([method, params]) => method === "thread/goal/updated" && params.goal.status === "complete");
    await waitFor(complete, 240_000, "the goal to complete");
    await waitFor(() => completed().length >= 2 && !notifications.slice(-1).some(([method]) => method === "turn/started"), 60_000, "the last lap to settle");
    const goal = await runtime.request<any>("thread/goal/get", { threadId: thread.id });
    assert.equal(goal.goal.status, "complete", "the stored goal agrees");
    assert.ok(goal.goal.continuationCount >= 1, "mypi continued at least once");
    const turns = completed();
    assert.ok(turns.length >= 2, "each lap is a turn of its own");
    assert.equal(new Set(turns.map((turn: any) => turn.id)).size, turns.length);
    assert.ok(turns.every((turn: any) => turn.status === "completed"));
    const page = await runtime.request<any>("thread/turns/list", { threadId: thread.id, limit: 20, sortDirection: "asc" });
    assert.deepEqual(turns.map((turn: any) => turn.id).filter((id: string) => !page.data.some((stored: any) => stored.id === id)), [],
      "every lap is in the file under the id it was delivered with");
  } finally { await close(); }
});

test("a real schedule the model creates fires in its own turn, and the owner is told it was made", { skip: notLive, timeout: 300_000 }, async () => {
  const { runtime, cwd, notices, completed, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    await runtime.request("turn/start", {
      threadId: thread.id, clientUserMessageId: "contract-s",
      input: 'Call schedule_create with cron "* * * * *", recurring false, and prompt "Reply with exactly the word SCHEDULED-PING." Then reply OK.',
    });
    await waitFor(() => completed().some((turn: any) => turn.id === "contract-s"), 120_000, "the scheduling turn");
    assert.ok(notices.some((text) => /SCHEDULED-PING/u.test(text)), `the owner is shown the schedule: ${JSON.stringify(notices)}`);
    const fired = () => completed().find((turn: any) => turn.id !== "contract-s"
      && turn.items?.some((item: any) => /SCHEDULED-PING/u.test(item.text)));
    await waitFor(() => fired() !== undefined, 150_000, "the schedule's own turn");
    const page = await runtime.request<any>("thread/turns/list", { threadId: thread.id, limit: 20, sortDirection: "asc" });
    const stored = page.data.find((turn: any) => turn.id === fired().id);
    assert.ok(stored, "the schedule's turn is in the file under the same id");
    assert.match(stored.items.find((item: any) => item.type === "userMessage")?.text ?? "", /Scheduled prompt/u, "its request is the delivered prompt");
  } finally { await close(); }
});

test("a real background command's end starts a turn of its own", { skip: notLive, timeout: 300_000 }, async () => {
  const { runtime, cwd, completed, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    // The command outlasts the turn that starts it: one that ends while that turn still runs is
    // reported into it (correctly), and the model can take 10 s to reply.
    await runtime.request("turn/start", {
      threadId: thread.id, clientUserMessageId: "contract-b",
      input: "Run the command `sleep 30; echo BG-DONE` with bash in the background (run_in_background true), then reply STARTED and stop. When it finishes, reply with what it printed.",
    });
    await waitFor(() => completed().some((turn: any) => turn.id !== "contract-b"), 180_000, "the turn the command's end started");
    const after = completed().find((turn: any) => turn.id !== "contract-b");
    assert.ok(after.items.some((item: any) => /BG-DONE/u.test(item.text)), JSON.stringify(after.items));
  } finally { await close(); }
});

test("a real worker idle with a background command reads active, and the owner's stop ends it without a run", { skip: notLive, timeout: 300_000 }, async () => {
  const { runtime, cwd, completed, notifications, waitFor, close } = await harness();
  try {
    const { thread } = await runtime.request<any>("thread/start", { cwd });
    await runtime.request("turn/start", {
      threadId: thread.id, clientUserMessageId: "contract-s",
      input: "Run the command `sleep 120` with bash in the background (run_in_background true), then reply STARTED and stop.",
    });
    await waitFor(() => completed().some((turn: any) => turn.id === "contract-s"), 180_000, "the turn that started it");
    const view = await runtime.request<any>("thread/read", { threadId: thread.id });
    assert.equal(view.thread.status.type, "active");
    assert.equal(view.thread.nativeActivity?.backgroundTasks, 1);
    assert.deepEqual(await runtime.request<any>("thread/tasks/stop", { threadId: thread.id }), { stopped: 1, remaining: 0 });
    assert.equal((await runtime.request<any>("thread/read", { threadId: thread.id })).thread.status.type, "idle");
    const turns = notifications.filter(([method]) => method === "turn/started").length;
    await new Promise((done) => setTimeout(done, 5_000));
    assert.equal(notifications.filter(([method]) => method === "turn/started").length, turns, "the stop started no turn");
  } finally { await close(); }
});
