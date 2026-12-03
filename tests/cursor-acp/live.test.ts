import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { AcpClient } from "../../src/cursor-acp/client.ts";
import { CursorRuntime } from "../../src/endpoints/cursor-runtime.ts";

// The real thing: `cursor-agent acp` on this machine, with this machine's login. Everything
// else about this provider is tested against a stand-in, which cannot prove the server actually
// behaves the way the runtime assumes — above all that a second concurrent prompt CANCELS the
// first, which is the finding the whole transport choice rests on.
//
// Skipped, with the reason stated, when the CLI is absent or not logged in. A skip that does not
// say why is indistinguishable from a pass.
async function liveReason(): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("cursor-agent", ["status"], { timeout: 30_000 });
    if (!/Logged in/iu.test(stdout)) return "cursor-agent is installed but not logged in (`cursor-agent login`)";
    return undefined;
  } catch {
    return "cursor-agent is not installed on this machine";
  }
}

const skip = await liveReason();

// A session with a turn that is genuinely still running when this resolves.
//
// A fixed sleep is not enough and the first version of these tests was wrong because of it: a
// short prompt can finish inside it, and then the test measures a turn that already ended and
// reports `end_turn` as if cancellation had failed. The turn is made long by having the agent
// run `sleep`, and `started` resolves on the first update for the session, which is the server
// saying the turn is under way.
async function busySession(t: test.TestContext, dir: string): Promise<{
  client: AcpClient; running: { sessionId: string; prompt: Promise<string>; started: Promise<void> };
}> {
  let announce!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  const client = new AcpClient({
    cwd: dir,
    onUpdate: () => { announce(); },
    onExit: () => undefined,
  });
  t.after(() => client.stop());
  await client.start();
  const session = await client.newSession(dir);
  const prompt = client.prompt(session.sessionId, [{
    type: "text",
    text: "Run the shell command `sleep 25` and then reply with the word DONE. Do not do anything else.",
  }]);
  return { client, running: { sessionId: session.sessionId, prompt, started } };
}

test("live: the handshake advertises the capabilities this integration depends on", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = new AcpClient({ cwd: dir, onUpdate: () => undefined, onExit: () => undefined });
  t.after(() => client.stop());
  const manifest = await client.start();
  assert.match(manifest.contentDigest, /^[0-9a-f]{64}$/u);

  // A session reports the account's own catalogue, which is what `model/list` answers with.
  const session = await client.newSession(dir);
  assert.ok(session.sessionId.length > 0);
  assert.ok((session.models?.availableModels?.length ?? 0) > 0, "a session should report the account's models");
});

test("live: a turn runs, streams, and its history reloads in a fresh process", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const updates: string[] = [];
  const client = new AcpClient({
    cwd: dir,
    onUpdate: (update) => {
      if (update.update.sessionUpdate === "agent_message_chunk") {
        updates.push(String((update.update.content as { text?: string }).text ?? ""));
      }
    },
    onExit: () => undefined,
  });
  t.after(() => client.stop());
  await client.start();
  const session = await client.newSession(dir);
  const stopReason = await client.prompt(session.sessionId, [
    { type: "text", text: "Reply with exactly the word ALPHA and nothing else." },
  ]);
  assert.equal(stopReason, "end_turn");
  assert.match(updates.join(""), /ALPHA/u);

  // A SECOND process loads the same session and is replayed the conversation. This is the
  // provider's history, and it is why `thread/turns/list` can be answered at all.
  const replayed: string[] = [];
  const second = new AcpClient({
    cwd: dir,
    onUpdate: (update) => {
      const kind = update.update.sessionUpdate;
      if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
        replayed.push(String((update.update.content as { text?: string }).text ?? ""));
      }
    },
    onExit: () => undefined,
  });
  t.after(() => second.stop());
  await second.start();
  await second.loadSession(session.sessionId, dir);
  assert.match(replayed.join("\n"), /ALPHA/u, "session/load should replay the conversation");

  // And the session is listed, which is what `thread/list` answers with.
  const listed = await second.listSessions();
  assert.ok(listed.some((row) => row.sessionId === session.sessionId), "the session should be listed");
});

// The finding the transport choice rests on. If this ever stops being true, the runtime's
// SESSION_BUSY refusal becomes unnecessary caution rather than the thing preventing a concurrent
// prompt from destroying a running turn — so it is pinned here against the real server.
test("live: a second concurrent prompt cancels the first", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, running } = await busySession(t, dir);

  const first = running.prompt;
  await running.started;
  const second = await client.prompt(running.sessionId, [{ type: "text", text: "Reply with exactly: BETA" }]);
  assert.equal(await first, "cancelled", "a concurrent prompt must cancel the running turn");
  assert.equal(second, "end_turn");
});

test("live: a cancel notification ends the running turn", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, running } = await busySession(t, dir);
  await running.started;
  client.cancel(running.sessionId);
  assert.equal(await running.prompt, "cancelled");
});

// A cancelled session must still take the next turn. If it did not, an interrupt would be a
// one-way door: the worker would look idle and silently never answer again.
test("live: a session accepts a new turn after a cancel", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { client, running } = await busySession(t, dir);
  await running.started;
  client.cancel(running.sessionId);
  assert.equal(await running.prompt, "cancelled");

  const after = await client.prompt(running.sessionId, [
    { type: "text", text: "Reply with exactly the word AFTER and nothing else." },
  ]);
  assert.equal(after, "end_turn", "a cancelled session must still accept the next turn");
});

// End to end through the endpoint surface the dispatcher actually calls, rather than through
// the client underneath it.
test("live: the endpoint runs a turn and reports its terminal", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const endpoint = new CursorRuntime({
    id: "cursor-live",
    createClient: (handlers) => new AcpClient({ cwd: dir, onUpdate: handlers.onUpdate, onExit: handlers.onExit }),
  });
  t.after(() => endpoint.closeConnection());
  await endpoint.start();
  const view = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: dir });
  const threadId = view.thread.id;

  const settled = new Promise<{ status: string; text: string }>((resolve) => {
    endpoint.onNotification((method, params) => {
      if (method !== "turn/completed") return;
      const turn = (params as { turn: { status: string; items?: Array<{ text: string }> } }).turn;
      resolve({ status: turn.status, text: (turn.items ?? []).map((item) => item.text).join("") });
    });
  });
  await endpoint.request("turn/start", {
    threadId, clientUserMessageId: "live:1",
    input: [{ type: "text", text: "Reply with exactly the word GAMMA and nothing else." }],
  });
  const result = await settled;
  assert.equal(result.status, "completed");
  assert.match(result.text, /GAMMA/u);
  assert.equal((await endpoint.quiesce()).empty, true, "the endpoint should be swappable once the turn settles");
});
