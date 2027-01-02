import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { digestFile } from "../../src/plugins/artifact.ts";
import { PLUGIN_PROTOCOL_VERSION } from "../../src/plugins/manifest.ts";
import { PluginProcess } from "../../src/plugins/process-host.ts";

// The built asset, not the source: this is what ships and what the runtime spawns.
const asset = resolve(dirname(fileURLToPath(import.meta.url)), "../../assets/qiyan-cursor-host.mjs");

// A stand-in for @cursor/sdk on disk, resolved by absolute path exactly as the real one is.
const FAKE_SDK = `
let runs = 0;
class Run {
  constructor(text) { this.id = "run-" + (++runs); this.text = text; this.done = false; this.events = []; }
  // A run whose text begins with "hold" stays open until it is cancelled, so a test can steer a
  // turn that is genuinely still running. Anything else settles at once.
  async *stream() {
    for (const event of this.events) yield event;
    if (this.events.length > 0) return;
    yield { type: "assistant", message: { content: "echo: " + this.text } };
    if (!this.text.startsWith("hold")) return;
    while (!this.done) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  async steer(text) {
    if (text.startsWith("late")) return "revert_to_followup";
    // The SDK names the run the follow-up starts when it can; a stand-in that never did would
    // hide the attribution this host now depends on.
    if (text.startsWith("queue")) return { outcome: "queued", run: { id: "run-followup" } };
    return "complete_delivered";
  }
  async cancel() { this.done = true; }
  // finished, the SDK's own success spelling on RunResultStatus -- not completed.
  async wait() { return { status: "finished" }; }
}
class Agent {
  // agentId, as @cursor/sdk spells it on SDKAgent -- not id.
  constructor(agentId) { this.agentId = agentId; }
  async send(input) { return new Run(typeof input === "string" ? input : input.text); }
  async summarize() {
    const run = new Run("summarize");
    run.events = [{ type: "summary", status: "completed" }];
    return run;
  }
  static async create(options) { Agent.created.push(options); return new Agent("agent-created"); }
  static async resume(agentId) { Agent.resumed.push(agentId); return new Agent(agentId); }
}
Agent.created = [];
Agent.resumed = [];
export { Agent };
// The wrapper's optional export, with one command always running.
export const backgroundShells = {
  watch() {
    let running = [{ id: "7", title: "Build", startedAt: 1 }];
    return {
      state: () => ({ running, finished: [] }),
      deliver: async () => undefined,
      stop: async () => { const stopped = running.length; running = []; return { stopped, remaining: 0 }; },
      close() {},
    };
  },
};
`;

async function plugin(): Promise<{ process: PluginProcess; events: Array<Record<string, unknown>> }> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-cursor-plugin-"));
  const sdkPath = join(dir, "sdk.mjs");
  await writeFile(sdkPath, FAKE_SDK, "utf8");
  const events: Array<Record<string, unknown>> = [];
  const stderr: string[] = [];
  const process_ = new PluginProcess({
    id: "cursor",
    command: process.execPath,
    args: [asset, "--sdk", sdkPath, "--self", asset],
    env: { CURSOR_API_KEY: "key_test", HOME: dir, PATH: process.env.PATH ?? "" },
    handshakeTimeoutMs: 15_000,
    requestTimeoutMs: 15_000,
    onEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    onStderr: (line) => stderr.push(line),
  });
  return { process: process_, events };
}

// The whole chain, end to end: the shipped bundle starts, loads an SDK from an absolute path,
// reads a key, and identifies itself before taking any traffic.
test("the built cursor plugin starts and attests to its own content", async () => {
  const { process: cursor } = await plugin();

  const manifest = await cursor.start();
  try {
    assert.equal(manifest.id, "cursor");
    assert.equal(manifest.protocolVersion, PLUGIN_PROTOCOL_VERSION);
    assert.equal(manifest.contentDigest, await digestFile(asset),
      "a plugin attests to what it actually is, so a substituted build cannot answer to a reviewed digest");
    assert.deepEqual(manifest.capabilities, { steer: true, cancel: true, resume: true });
  } finally {
    await cursor.stop();
  }
});

test("the built plugin opens a session, runs a turn and reports it settled", async () => {
  const { process: cursor, events } = await plugin();
  await cursor.start();
  try {
    await cursor.request("open", [{ sessionId: "s1", cwd: "/work/repo", model: "composer-1" }]);
    assert.equal(await cursor.request("agentId", ["s1"]), "agent-created");

    assert.equal(await cursor.request("send", ["s1", "turn-1", "hello"]), true);
    await waitFor(() => events.some((event) => event.type === "turn/completed"));

    const completed = events.find((event) => event.type === "turn/completed")!;
    assert.equal(completed.uuid, "turn-1");
    assert.equal(completed.status, "completed");
    const said = events.find((event) => event.type === "content/assistant") as { message: { content: string } };
    assert.equal(said.message.content, "echo: hello");
  } finally {
    await cursor.stop();
  }
});

test("the built plugin resumes an existing agent instead of creating a second one", async () => {
  const { process: cursor } = await plugin();
  await cursor.start();
  try {
    await cursor.request("open", [{ sessionId: "s1", cwd: "/w", model: "composer-1", agentId: "agent-existing" }]);

    assert.equal(await cursor.request("agentId", ["s1"]), "agent-existing");
  } finally {
    await cursor.stop();
  }
});

test("the built plugin normalises every steer outcome across the wire", async () => {
  const { process: cursor } = await plugin();
  await cursor.start();
  try {
    await cursor.request("open", [{ sessionId: "s1", cwd: "/w", model: "composer-1" }]);
    await cursor.request("send", ["s1", "turn-1", "hold for steering"]);

    // What the caller must do, across the real wire. The SDK's three outcomes stay three:
    // "delivered" (the running turn has it), "queued" (a separate follow-up will), and "resend"
    // (ownership stayed with us).
    assert.deepEqual(await cursor.request("steer", ["s1", "also check tests"]), { outcome: "delivered" });
    assert.deepEqual(await cursor.request("steer", ["s1", "late thought"]), { outcome: "resend" });
    // The queued form carries the follow-up run the server named, so the owner's text can be
    // attributed to the turn that will actually contain it.
    assert.deepEqual(await cursor.request("steer", ["s1", "queue this"]),
      { outcome: "queued", followUpTurnId: "run-followup" });
    await cursor.request("interrupt", ["s1"]);
  } finally {
    await cursor.stop();
  }
});

test("the built plugin answers quiesce in the shape the drain contract expects", async () => {
  const { process: cursor } = await plugin();
  await cursor.start();
  try {
    await cursor.request("open", [{ sessionId: "s1", cwd: "/w", model: "composer-1" }]);
    assert.equal((await cursor.request<{ reason?: string }>("quiesce")).reason, "background_tasks");
    assert.deepEqual(await cursor.request("stopBackgroundWork", ["s1"]), { stopped: 1, remaining: 0 });
    assert.deepEqual(await cursor.request("quiesce"), {
      empty: true,
      sessions: [{ sessionId: "s1", activity: "idle", inFlightTurns: [], unattributedTurn: false, backgroundTasks: [] }],
    });

    await cursor.request("send", ["s1", "turn-1", "hold while we look"]);
    const busy = await cursor.request<{ empty: boolean; reason?: string }>("quiesce");

    assert.equal(busy.empty, false, "a turn in flight is what a drain must not swap through");
    assert.equal(busy.reason, "turn_in_flight");
    await cursor.request("interrupt", ["s1"]);
  } finally {
    await cursor.stop();
  }
});

// A method the host does not implement must be refused by name, not answered with silence that
// the caller would wait out as a timeout.
test("the built plugin refuses what it does not implement, by name", async () => {
  const { process: cursor } = await plugin();
  await cursor.start();
  try {
    await assert.rejects(() => cursor.request("thread/turns/list", ["s1"]), (error: Error & { code?: string }) => {
      assert.equal(error.code, "UNSUPPORTED_CAPABILITY");
      assert.match(error.message, /does not implement thread\/turns\/list/u);
      return true;
    });
  } finally {
    await cursor.stop();
  }
});

// Without a key there is nothing to run turns with, and the operator needs to be told which
// login produces one — the Cursor CLI's own does not.
test("the built plugin fails closed and actionably with no API key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-cursor-nokey-"));
  const sdkPath = join(dir, "sdk.mjs");
  await writeFile(sdkPath, FAKE_SDK, "utf8");
  const stderr: string[] = [];
  const cursor = new PluginProcess({
    id: "cursor",
    command: process.execPath,
    args: [asset, "--sdk", sdkPath, "--self", asset],
    // HOME points at an empty directory, so the SDK's auth store is genuinely absent.
    env: { HOME: dir, PATH: process.env.PATH ?? "" },
    handshakeTimeoutMs: 15_000,
    onStderr: (line) => stderr.push(line),
  });

  await assert.rejects(() => cursor.start());

  assert.match(stderr.join("\n"), /qiyan-bot cursor-login/u);
  assert.match(stderr.join("\n"), /the Cursor CLI's own login does not produce one/u);
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for the plugin");
}

// Compaction over the real wire, manual half. The automatic half needs no caller and arrives on
// the same message.
test("the built plugin compacts on request", async () => {
  const { process: cursor, events } = await plugin();
  await cursor.start();
  try {
    await cursor.request("open", [{ sessionId: "s1", cwd: "/w", model: "composer-1" }]);

    await cursor.request("compact", ["s1"]);

    assert.equal(events.some((event) => event.type === "session/compacted"), true);
  } finally {
    await cursor.stop();
  }
});
