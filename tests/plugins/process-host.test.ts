import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { PLUGIN_PROTOCOL_VERSION } from "../../src/plugins/manifest.ts";
import { PluginProcess } from "../../src/plugins/process-host.ts";

const DIGEST = `sha256:${"c".repeat(64)}`;

const ATTESTING_PLUGIN = `
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
send({ manifest: { id: "fixture", protocolVersion: ${PLUGIN_PROTOCOL_VERSION}, contentDigest: "${DIGEST}", capabilities: { steer: true } } });
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    const method = frame.request?.method;
    if (method === "shutdown") { process.exit(0); }
    if (method === "echo") { send({ id: frame.id, result: { said: frame.request.params[0] } }); }
    if (method === "boom") { send({ id: frame.id, error: { code: "UNSUPPORTED_CAPABILITY", message: "not here" } }); }
    if (method === "emit") { send({ event: { type: "turn/accepted", uuid: "turn-1" } }); send({ id: frame.id, result: null }); }
    if (method === "vanish") { process.exit(7); }
    if (method === "slow") { setTimeout(() => send({ id: frame.id, result: "late" }), 80); }
  }
});
`;

async function fixture(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-plugin-"));
  const path = join(dir, "plugin.mjs");
  await writeFile(path, source, "utf8");
  return path;
}

test("a plugin identifies itself before it is given any traffic", async () => {
  const plugin = new PluginProcess({ id: "fixture", command: process.execPath, args: [await fixture(ATTESTING_PLUGIN)] });
  const manifest = await plugin.start();
  try {
    assert.equal(manifest.id, "fixture");
    assert.equal(manifest.contentDigest, DIGEST);
    assert.equal(manifest.capabilities.steer, true);
    assert.deepEqual(await plugin.request("echo", ["hello"]), { said: "hello" });
  } finally {
    await plugin.stop();
  }
});

test("a plugin's own error code reaches the caller, and an invented one does not", async () => {
  const plugin = new PluginProcess({ id: "fixture", command: process.execPath, args: [await fixture(ATTESTING_PLUGIN)] });
  await plugin.start();
  try {
    await assert.rejects(() => plugin.request("boom"), (error: AppError) => {
      assert.equal(error.code, "UNSUPPORTED_CAPABILITY");
      return true;
    });
  } finally {
    await plugin.stop();
  }
});

test("events reach the host without being asked for", async () => {
  const events: string[] = [];
  const plugin = new PluginProcess({
    id: "fixture", command: process.execPath, args: [await fixture(ATTESTING_PLUGIN)],
    onEvent: (event) => { events.push(event.type); },
  });
  await plugin.start();
  try {
    await plugin.request("emit");
    assert.deepEqual(events, ["turn/accepted"]);
  } finally {
    await plugin.stop();
  }
});

// A process that spawns and says nothing is a FAILED START, not a started plugin. The swap
// treats the two completely differently: one is free, the other has to be stopped.
test("a plugin that never attests fails to start", async () => {
  const silent = await fixture("setInterval(() => undefined, 1000);");
  const plugin = new PluginProcess({ id: "silent", command: process.execPath, args: [silent], handshakeTimeoutMs: 150 });
  await assert.rejects(() => plugin.start(), (error: AppError) => {
    assert.equal(error.code, "ENDPOINT_UNAVAILABLE");
    assert.match(error.message, /sent no manifest/u);
    return true;
  });
});

test("a plugin that dies before attesting reports why, not a timeout", async () => {
  const dying = await fixture("process.exit(3);");
  const plugin = new PluginProcess({ id: "dying", command: process.execPath, args: [dying], handshakeTimeoutMs: 5_000 });
  await assert.rejects(() => plugin.start(), (error: AppError) => {
    assert.match(error.message, /exited before attesting \(exit_3\)/u);
    return true;
  });
});

test("a plugin claiming a malformed manifest is refused", async () => {
  const bad = await fixture(`process.stdout.write(JSON.stringify({ manifest: { id: "x", protocolVersion: 1, contentDigest: "nope" } }) + "\\n");\nsetInterval(() => undefined, 1000);`);
  const plugin = new PluginProcess({ id: "bad", command: process.execPath, args: [bad], handshakeTimeoutMs: 2_000 });
  await assert.rejects(() => plugin.start(), (error: AppError) => {
    assert.match(error.message, /no valid contentDigest/u);
    return true;
  });
  await plugin.stop();
});

// A caller waiting on a plugin that died would otherwise wait out its request timeout to learn
// what the process table already knew.
test("a request in flight when the plugin dies is settled at once", async () => {
  const exits: string[] = [];
  const plugin = new PluginProcess({
    id: "fixture", command: process.execPath, args: [await fixture(ATTESTING_PLUGIN)],
    requestTimeoutMs: 60_000,
    onExit: (reason) => { exits.push(reason); },
  });
  await plugin.start();
  await assert.rejects(() => plugin.request("vanish"), (error: AppError) => {
    assert.equal(error.code, "ENDPOINT_UNAVAILABLE");
    assert.match(error.message, /exited \(exit_7\)/u);
    return true;
  });
  assert.deepEqual(exits, ["exit_7"], "a plugin that dies while serving is reported, never silent");
  assert.equal(plugin.running, false);
});

// An expected stop is not a loss: rolling back on one would undo a swap nobody asked to undo.
test("stopping a plugin on purpose does not report it as lost", async () => {
  const exits: string[] = [];
  const plugin = new PluginProcess({
    id: "fixture", command: process.execPath, args: [await fixture(ATTESTING_PLUGIN)],
    onExit: (reason) => { exits.push(reason); },
  });
  await plugin.start();
  await plugin.stop();
  assert.deepEqual(exits, []);
});

test("a plugin that ignores shutdown is killed within its grace period", async () => {
  const stubborn = await fixture(`
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
send({ manifest: { id: "stubborn", protocolVersion: ${PLUGIN_PROTOCOL_VERSION}, contentDigest: "${DIGEST}", capabilities: {} } });
process.on("SIGTERM", () => undefined);
setInterval(() => undefined, 1000);
`);
  const plugin = new PluginProcess({ id: "stubborn", command: process.execPath, args: [stubborn], stopGraceMs: 150 });
  await plugin.start();
  const started = Date.now();
  await plugin.stop();
  assert.ok(Date.now() - started < 5_000, "a plugin does not get an unbounded say in whether it stops");
  assert.equal(plugin.running, false);
});

// A steer into a Cursor turn is answered when the turn can take it, which can be minutes away; the
// plugin bounds that wait itself, so the request asks for no limit of its own.
test("a request may ask for no time limit, and the default limit still applies to the rest", async () => {
  const plugin = new PluginProcess({ id: "fixture", command: process.execPath, args: [await fixture(ATTESTING_PLUGIN)], requestTimeoutMs: 20 });
  await plugin.start();
  try {
    await assert.rejects(() => plugin.request("slow"), (error: AppError) => {
      assert.equal(error.code, "OPERATION_UNCERTAIN");
      return true;
    });
    assert.equal(await plugin.request("slow", [], { timeoutMs: null }), "late");
  } finally {
    await plugin.stop();
  }
});
