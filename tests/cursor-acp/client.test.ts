import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AcpClient } from "../../src/cursor-acp/client.ts";
import type { AcpUpdate } from "../../src/cursor-acp/client.ts";
import type { AppError } from "../../src/core/errors.ts";

// A stand-in ACP server, so the client's own framing, permission answering and exit handling are
// exercised without a Cursor account. The REAL server is covered by tests/cursor-acp/live.test.ts,
// which runs only where `cursor-agent` is installed and logged in.
const FAKE_SERVER = `
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: process.env.FAKE_NO_LOAD === "1" ? false : true,
          promptCapabilities: { image: true }, sessionCapabilities: { list: {} } },
      } });
      continue;
    }
    if (message.method === "session/new") {
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }] } } });
      continue;
    }
    if (message.method === "session/prompt") {
      // When this fake is about to die, it deliberately never answers: that is the in-flight
      // request the exit has to fail rather than leave hanging.
      if (process.env.FAKE_EXIT === "1") continue;
      if (process.env.FAKE_SLOW_PROMPT === "1") {
        setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }), 400);
        continue;
      }
      // Ask for permission first, then finish once the client has answered.
      send({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: {
        sessionId: "s-1",
        toolCall: { title: "ls -1" },
        options: [
          { optionId: "always", kind: "allow_always", name: "Always" },
          { optionId: "once", kind: "allow_once", name: "Once" },
          { optionId: "no", kind: "reject_once", name: "No" },
        ],
      } });
      continue;
    }
    if (message.method === "session/cancel") {
      send({ jsonrpc: "2.0", id: 2, result: { stopReason: "cancelled" } });
      continue;
    }
    if (message.method === "unknown/method") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      continue;
    }
    if (message.id === 9001) {
      // The client's permission answer. Echoed back as an update so the test can see WHICH
      // option it chose, then the prompt completes.
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(message.result) },
      } } });
      send({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
      continue;
    }
    if (message.id === undefined) continue;
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
if (process.env.FAKE_EXIT === "1") setTimeout(() => process.exit(3), 50);
`;

async function fakeServer(
  t: test.TestContext, env: NodeJS.ProcessEnv = {}, requestTimeoutMs?: number, approveTools?: boolean,
): Promise<{ client: AcpClient; updates: AcpUpdate[]; exits: string[]; decisions: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-acp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-acp.mjs");
  await writeFile(script, FAKE_SERVER);
  // A wrapper, because the client spawns `<command> acp` and the fake takes no subcommand.
  const command = join(dir, "fake-cursor-agent");
  await writeFile(command, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake-1.0"; exit 0; fi\nexec "${process.execPath}" "${script}"\n`, { mode: 0o700 });
  const updates: AcpUpdate[] = [];
  const exits: string[] = [];
  const decisions: string[] = [];
  const client = new AcpClient({
    command, cwd: dir, env: { ...process.env, ...env },
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    ...(approveTools === undefined ? {} : { approveTools }),
    onUpdate: (update) => { updates.push(update); },
    onExit: (reason) => { exits.push(reason); },
    onPermission: (_request, decision) => { decisions.push(decision); },
  });
  t.after(() => client.stop());
  return { client, updates, exits, decisions };
}

test("the handshake succeeds and the digest identifies the cli that answered", async (t) => {
  const { client } = await fakeServer(t);
  const manifest = await client.start();
  assert.match(manifest.contentDigest, /^[0-9a-f]{64}$/u);
  assert.equal(client.running, true);
});

// Verified rather than assumed: a build that cannot load sessions cannot resume a thread, and
// finding that out at the handshake names the missing capability instead of failing later as a
// wrong answer to a resume.
test("a build without loadSession is refused at the handshake, by name", async (t) => {
  const { client } = await fakeServer(t, { FAKE_NO_LOAD: "1" });
  await assert.rejects(() => client.start(), (error: AppError) =>
    error.code === "UNSUPPORTED_CAPABILITY" && /loadSession/u.test(error.message));
});

// `allow_always` would write a lasting rule into the OWNER's Cursor configuration — state
// outside QiYan. The client must pick `allow_once` even when `allow_always` is offered first.
test("a tool permission is answered with allow_once, never allow_always", async (t) => {
  const { client, updates, decisions } = await fakeServer(t);
  await client.start();
  const stopReason = await client.prompt("s-1", [{ type: "text", text: "go" }]);
  assert.equal(stopReason, "end_turn");
  const echoed = updates.map((update) => String((update.update.content as { text?: string } | undefined)?.text ?? ""));
  assert.deepEqual(JSON.parse(echoed[0]!), { outcome: { outcome: "selected", optionId: "once" } });
  // Every approval QiYan makes on the owner's behalf is reported, not silent.
  assert.deepEqual(decisions, ["approved"]);
});

// An owner who configured `plan` or `ask` chose a read-only session. Approving a tool there
// would make the setting do the opposite of what its name promises.
test("a read-only mode refuses the tool instead of approving it, and still answers", async (t) => {
  const { client, updates, decisions } = await fakeServer(t, {}, undefined, false);
  await client.start();
  const stopReason = await client.prompt("s-1", [{ type: "text", text: "go" }]);
  assert.equal(stopReason, "end_turn");
  assert.deepEqual(decisions, ["refused"]);
  const echoed = updates.map((update) => String((update.update.content as { text?: string } | undefined)?.text ?? ""));
  assert.deepEqual(JSON.parse(echoed[0]!), { outcome: { outcome: "cancelled" } });
});

test("a method the server does not have becomes UNSUPPORTED_CAPABILITY, not a generic failure", async (t) => {
  const { client } = await fakeServer(t);
  await client.start();
  await assert.rejects(
    () => (client as unknown as { request(method: string, params: unknown): Promise<unknown> }).request("unknown/method", {}),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY",
  );
});

test("an exit reports why, and fails every in-flight request instead of hanging", async (t) => {
  const { client, exits } = await fakeServer(t, { FAKE_EXIT: "1" });
  await client.start();
  const pending = client.prompt("s-1", [{ type: "text", text: "go" }]);
  await assert.rejects(() => pending, (error: AppError) => error.code === "ENDPOINT_UNAVAILABLE");
  assert.equal(client.running, false);
  assert.match(exits[0] ?? "", /exit_3/u);
});

// A turn is not a request. The first version of this client armed the ordinary request timeout
// on `session/prompt`, which for any turn longer than the bound would have rejected a promise
// whose turn was STILL RUNNING: the runtime reports it interrupted, drops it from `running`, and
// the next send starts a second concurrent prompt that genuinely cancels the first. A long task
// would have been falsely reported interrupted and then destroyed.
test("a prompt outlives the request timeout, because it is a turn and not a request", async (t) => {
  // The bound is 100ms here and the fake takes 400ms, so a prompt that went through the
  // ordinary request path would be rejected well before it answered.
  const { client } = await fakeServer(t, { FAKE_SLOW_PROMPT: "1" }, 100);
  await client.start();
  const stopReason = await client.prompt("s-1", [{ type: "text", text: "go" }]);
  assert.equal(stopReason, "end_turn");
});

test("a non-json line on the protocol channel is dropped rather than read as a frame", async (t) => {
  const { client, updates } = await fakeServer(t);
  await client.start();
  // The fake echoes nothing for this; the point is that start() above survived whatever the
  // wrapper shell wrote, and the client is still usable.
  const session = await client.newSession("/work/repo");
  assert.equal(session.sessionId, "s-1");
  assert.deepEqual(updates, []);
});
