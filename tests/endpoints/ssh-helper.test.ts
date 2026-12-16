import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync, unlinkSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import {
  REMOTE_HELPER_SHA256,
  REMOTE_LAUNCHER_SHA256,
  REMOTE_CLAUDE_HOST_SHA256,
  REMOTE_CLAUDE_HOST_LAUNCHER_SHA256,
  REMOTE_APP_SERVER_PROXY_READY,
  REMOTE_CLAUDE_HOST_PROXY_READY,
  SshRemoteClient,
  encodeRemoteArgument,
  parseRemoteHelperResponse,
  validateInstalledHelperPath,
} from "../../src/endpoints/ssh-runtime.ts";
import { openReadyProcessStream, runBoundedProcess } from "../../src/endpoints/ssh-process.ts";
import { RemoteClaudeHost } from "../../src/claude-host/transport.ts";

const helperPath = new URL("../../assets/remote/qiyan-ssh-helper.mjs", import.meta.url);
const launcherPath = new URL("../../assets/remote/qiyan-app-server-launcher.sh", import.meta.url);
const claudeHostPath = new URL("../../assets/remote/qiyan-claude-host.mjs", import.meta.url);
const claudeHostLauncherPath = new URL("../../assets/remote/qiyan-claude-host-launcher.sh", import.meta.url);

// The pins are written by scripts/build.mjs from the assets themselves, so this asserts the
// build was run — not that someone pasted the right sha. Maintaining them by hand made a
// version bump silently poisonous: the Claude host embeds APP_VERSION, so bumping changed its
// bytes, and requireDigest verifies the WHOLE bundle at once — one stale pin fails every SSH
// endpoint, Codex included. v1.0.0 shipped exactly that.
test("packaged remote assets match their pinned digests", async () => {
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest(await readFile(helperPath)), REMOTE_HELPER_SHA256);
  assert.equal(digest(await readFile(launcherPath)), REMOTE_LAUNCHER_SHA256);
  assert.equal(digest(await readFile(claudeHostPath)), REMOTE_CLAUDE_HOST_SHA256);
  assert.equal(digest(await readFile(claudeHostLauncherPath)), REMOTE_CLAUDE_HOST_LAUNCHER_SHA256);
});

// The Claude host asset is generated, so a source change that is not rebuilt would ship a
// stale host — and `npm pack` rebuilds it during packaging, which would then contradict the
// digest pinned in src. Reproduce the build and require the committed bytes to match.
test("the packaged Claude host asset is the current build of its source", async (t) => {
  const target = join(await mkdtemp(join(tmpdir(), "qiyan-claude-host-build-")), "qiyan-claude-host.mjs");
  t.after(() => rm(dirname(target), { recursive: true, force: true }));

  await runBoundedProcess(process.execPath, ["scripts/build.mjs", "--claude-host", target], {
    timeoutMs: 120_000, maxOutputBytes: 1024 * 1024,
  });

  assert.equal(
    (await readFile(target)).equals(await readFile(claudeHostPath)),
    true,
    "run `npm run build` and commit assets/remote/qiyan-claude-host.mjs (and repin REMOTE_CLAUDE_HOST_SHA256)",
  );
});

// A remote Claude turn now runs inside the long-lived host, so the per-turn `claude -p`
// dispatch surface must be gone from what we ship: a leftover op is a second, divergent
// lifecycle a worker could still be driven through.
test("the packaged helper ships no per-turn Claude dispatch surface", async () => {
  const helper = await readFile(helperPath, "utf8");
  for (const removed of [
    "dispatch-claude-turn", "inspect-claude-turn", "watch-claude-turn", "interrupt-claude-turn",
    "configure-claude-thread", "release-claude-thread",
    "start-claude-runtime", "inspect-claude-runtime", "stop-claude-runtime", "watch-claude-runtime",
    "claude-watch.fifo", "qiyan-claude.mjs", "qiyan-claude-runtime-launcher.sh",
  ]) {
    assert.equal(helper.includes(removed), false, `helper still carries ${removed}`);
  }
  const staged = await readdir(new URL("../../assets/remote/", import.meta.url));
  assert.deepEqual(
    staged.filter((entry) => entry.startsWith("qiyan-claude")).sort(),
    ["qiyan-claude-host-launcher.sh", "qiyan-claude-host.mjs"],
  );
});

test("installed helper locators accept normalized fallback and shared paths", () => {
  assert.doesNotThrow(() => validateInstalledHelperPath("/tmp/qiyan-1000/abcdef0123456789abcdef01/qiyan-ssh-helper.mjs"));
  assert.doesNotThrow(() => validateInstalledHelperPath("/run/user/1000/qiyan-bot/abcdef0123456789abcdef01/qiyan-ssh-helper.mjs"));
  assert.throws(
    () => validateInstalledHelperPath("/run/user/1000/qiyan-bot/../abcdef0123456789abcdef01/qiyan-ssh-helper.mjs"),
    /invalid/u,
  );
});

test("the helper uses explicit shared tmux sockets, retains legacy inspection, and disables user tmux config", async () => {
  const helper = await readFile(helperPath, "utf8");
  assert.match(helper, /"-S", paths\.tmuxSocketPath, "-f", "\/dev\/null"/u);
  assert.match(helper, /tmuxMode === "legacy"/u);
  assert.match(helper, /"-L", "qiyan-bot", "-f", "\/dev\/null"/u);
  assert.doesNotMatch(helper, /kill-server/u);
  assert.doesNotMatch(helper, /shell:\s*true/u);
  assert.match(helper, /command -v codex; command -v tmux; command -v tail/u);
  const launcher = await readFile(launcherPath, "utf8");
  assert.match(launcher, /QIYAN_RUNTIME_TOKEN/u);
  assert.match(helper, /processHasToken/u);
});

test("preflight selects a private XDG runtime and falls back when it is no longer private", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const xdg = await mkdtemp(join(tmpdir(), "qiyan-remote-xdg-"));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  await chmod(xdg, 0o700);
  const preflight = async () => {
    const result = await runBoundedProcess("env", [`XDG_RUNTIME_DIR=${xdg}`, process.execPath, helperPath.pathname, "preflight"], {
      timeoutMs: 5_000, maxOutputBytes: 64 * 1024,
    });
    return parseRemoteHelperResponse<{ runtimeBase: string }>(result.stdout, "preflight");
  };

  assert.equal((await preflight()).runtimeBase, `${xdg}/qiyan-bot`);
  await chmod(xdg, 0o755);
  assert.equal((await preflight()).runtimeBase, `/tmp/qiyan-${uid}`);
});

test("every shared runtime operation re-attests its XDG root", async (t) => {
  const xdg = await mkdtemp(join(tmpdir(), "qiyan-remote-attest-"));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  await chmod(xdg, 0o700);
  const runtimeDir = `${xdg}/qiyan-bot/${randomBytes(12).toString("hex")}`;
  const helper = await readFile(helperPath);
  const launcher = await readFile(launcherPath);
  const claudeHost = await readFile(claudeHostPath);
  const claudeHostLauncher = await readFile(claudeHostLauncherPath);
  const bootstrap = Buffer.from(JSON.stringify({
    runtimeDir,
    helperBase64: helper.toString("base64url"),
    helperSha256: REMOTE_HELPER_SHA256,
    launcherBase64: launcher.toString("base64url"),
    launcherSha256: REMOTE_LAUNCHER_SHA256,
    claudeHostBase64: claudeHost.toString("base64url"),
    claudeHostSha256: REMOTE_CLAUDE_HOST_SHA256,
    claudeHostLauncherBase64: claudeHostLauncher.toString("base64url"),
    claudeHostLauncherSha256: REMOTE_CLAUDE_HOST_LAUNCHER_SHA256,
  }), "utf8");
  await runBoundedProcess("env", [`XDG_RUNTIME_DIR=${xdg}`, process.execPath, helperPath.pathname, "bootstrap"], {
    input: bootstrap, timeoutMs: 15_000, maxOutputBytes: 64 * 1024,
  });
  await chmod(xdg, 0o755);
  const inspect = encodeRemoteArgument(JSON.stringify({ runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit" }));
  await assert.rejects(
    runBoundedProcess("env", [`XDG_RUNTIME_DIR=${xdg}`, `${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", inspect], {
      timeoutMs: 5_000, maxOutputBytes: 64 * 1024,
    }),
    /failed/u,
  );
});

test("forced stop tolerates vanished runtime directories without recreating them", async (t) => {
  const xdg = await mkdtemp(join(tmpdir(), "qiyan-remote-missing-"));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  await chmod(xdg, 0o700);
  const base = join(xdg, "qiyan-bot");
  const runtimeDir = join(base, randomBytes(12).toString("hex"));
  const request = { runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit" };
  for (const missing of ["base", "leaf"]) {
    if (missing === "leaf") await mkdir(base, { mode: 0o700 });
    const result = await runBoundedProcess("env", [
      `XDG_RUNTIME_DIR=${xdg}`, process.execPath, helperPath.pathname, "stop",
      encodeRemoteArgument(JSON.stringify({ ...request, force: true })),
    ], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });
    assert.deepEqual(parseRemoteHelperResponse(result.stdout, "stop"), {
      stopped: true, destroyedIdentity: null, survivors: "unknown: no identity to signal from",
    });
    await assert.rejects(stat(runtimeDir), { code: "ENOENT" });
    if (missing === "base") await assert.rejects(stat(base), { code: "ENOENT" });
    await assert.rejects(runBoundedProcess("env", [
      `XDG_RUNTIME_DIR=${xdg}`, process.execPath, helperPath.pathname, "stop",
      encodeRemoteArgument(JSON.stringify(request)),
    ], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 }));
  }
  const forceStop = () => runBoundedProcess("env", [
    `XDG_RUNTIME_DIR=${xdg}`, process.execPath, helperPath.pathname, "stop",
    encodeRemoteArgument(JSON.stringify({ ...request, force: true })),
  ], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });
  await chmod(base, 0o755);
  await assert.rejects(forceStop(), /invalid runtime directory|unsafe runtime directory/u);
  await chmod(base, 0o700);
  const outside = await mkdtemp(join(tmpdir(), "qiyan-remote-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, runtimeDir);
  await assert.rejects(forceStop(), /unsafe runtime directory/u);
});

test("an unsafe XDG replacement cannot execute cached helper bytes", async (t) => {
  const xdg = await mkdtemp(join(tmpdir(), "qiyan-trusted-helper-"));
  t.after(() => rm(xdg, { recursive: true, force: true }));
  await chmod(xdg, 0o700);
  const endpointHash = randomBytes(12).toString("hex");
  const runtimeDir = `${xdg}/qiyan-bot/${endpointHash}`;
  const controlPath = join(xdg, "control", "master");
  const helper = await readFile(helperPath);
  const launcher = await readFile(launcherPath);
  const remote = new SshRemoteClient({
    plan: {
      alias: "local-fixture",
      destination: { hostname: "localhost", user: "fixture", port: 22 },
      commonArgs: [],
      controlPath,
      ownsControlMaster: true,
    },
    helperSource: helper,
    run: async (_command, args, options) => {
      const alias = args.lastIndexOf("local-fixture");
      assert.notEqual(alias, -1);
      return runBoundedProcess("env", [
        `XDG_RUNTIME_DIR=${xdg}`,
        "sh", "-c", args.slice(alias + 1).join(" "),
      ], options);
    },
  });
  await remote.bootstrap({
    runtimeDir,
    helper,
    launcher,
    claudeHost: await readFile(claudeHostPath),
    claudeHostLauncher: await readFile(claudeHostLauncherPath),
  });
  const upload = Buffer.from("trusted-program-upload");
  const uploadSha = createHash("sha256").update(upload).digest("hex");
  const uploaded = await remote.invokeTransfer<{ path: string }>("write-file", [JSON.stringify({
    runtimeDir, size: upload.byteLength, sha256: uploadSha,
  })], { input: Readable.from([upload]), maxOutputBytes: 64 * 1024 }, join(runtimeDir, "qiyan-ssh-helper.mjs"));
  assert.equal(await readFile(uploaded.path, "utf8"), upload.toString());
  const marker = join(xdg, "cached-helper-executed");
  const installedHelper = join(runtimeDir, "qiyan-ssh-helper.mjs");
  await writeFile(installedHelper, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(marker)}, "executed");`,
    'process.stdout.write(`qiyan-helper-v1:{"status":"absent"}\\n`);',
  ].join("\n"), { mode: 0o700 });
  await chmod(xdg, 0o755);

  await assert.rejects(remote.invoke("inspect", [JSON.stringify({
    runtimeDir, session: `qiyan-${endpointHash}`, tmuxMode: "explicit",
  })], installedHelper), /failed|unsafe|invalid/iu);
  await assert.rejects(stat(marker));
});

test("the fallback rejects an untrusted-writable non-sticky temporary root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-unsafe-fallback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o777);
  const source = await readFile(helperPath, "utf8");
  const rewritten = source.replace('const root = "/tmp";', `const root = ${JSON.stringify(root)};`);
  assert.notEqual(rewritten, source);
  const mockedHelper = join(root, "qiyan-ssh-helper.mjs");
  await writeFile(mockedHelper, rewritten, { mode: 0o700 });

  await assert.rejects(
    runBoundedProcess("env", ["-u", "XDG_RUNTIME_DIR", process.execPath, mockedHelper, "preflight"], {
      timeoutMs: 5_000, maxOutputBytes: 64 * 1024,
    }),
    /failed/u,
  );
});

test("the remote app-server launcher retains one bounded owner-only diagnostic generation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-launcher-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "codex"), [
    "#!/bin/sh",
    "printf 'stdout marker\\n'",
    "printf 'stderr marker\\n' >&2",
    "printf 'filter=%s\\n' \"$RUST_LOG\"",
    "printf 'args=%s\\n' \"$*\"",
    "",
  ].join("\n"), { mode: 0o700 });
  const token = "0123456789abcdef0123456789abcdef";
  const socketPath = join(root, "app-server.sock");
  const identityPath = join(root, "identity.json");
  const logPath = join(root, "app-server.log");
  const previousLogPath = join(root, "app-server.previous.log");
  await writeFile(logPath, Buffer.alloc(1024 * 1024 + 1, "x"), { mode: 0o644 });

  const launch = async () => {
    const result = await runBoundedProcess("env", [
      `PATH=${bin}:${process.env.PATH ?? ""}`,
      "sh", launcherPath.pathname, token, socketPath, identityPath, "unix",
    ], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });
    assert.equal(result.stdout.byteLength, 0);
    assert.equal(result.stderr.byteLength, 0);
  };

  await launch();
  assert.equal((await stat(previousLogPath)).size, 1024 * 1024);
  assert.equal((await stat(previousLogPath)).mode & 0o777, 0o600);
  assert.equal((await readFile(logPath, "utf8")).match(/stdout marker/gu)?.length, 1);

  await launch();
  const log = await readFile(logPath, "utf8");
  const previousLog = await readFile(previousLogPath, "utf8");
  assert.equal(log.match(/stdout marker/gu)?.length, 1);
  assert.equal(log.match(/stderr marker/gu)?.length, 1);
  assert.equal(previousLog.match(/stdout marker/gu)?.length, 1);
  assert.equal(previousLog.match(/stderr marker/gu)?.length, 1);
  // Errors only. The log lives on tmpfs and is rotated only when the launcher next starts, so
  // nothing caps it while the app-server runs: at info level every request logged an enter and
  // an exit span, and one runtime wrote 3.1 GB in under five minutes before being killed.
  assert.match(log, /filter=error/u);
  assert.doesNotMatch(log, /codex_app_server_transport/u);
  assert.doesNotMatch(log, /filter=.*(?:^|,)warn(?:,|$)/mu);
  assert.doesNotMatch(log, /filter=.*codex_app_server=info/u);
  assert.match(log, /args=app-server --listen unix:\/\//u);
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);
});

test("the launcher serves a WebSocket generation on loopback and is told only the digest", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-launcher-ws-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "codex"), ["#!/bin/sh", "printf 'args=%s\\n' \"$*\"", ""].join("\n"), { mode: 0o700 });
  const token = "0123456789abcdef0123456789abcdef";
  const secret = "s".repeat(64);
  const digest = createHash("sha256").update(secret).digest("hex");
  const launch = async (...extra: string[]) => await runBoundedProcess("env", [
    `PATH=${bin}:${process.env.PATH ?? ""}`,
    "sh", launcherPath.pathname, token, join(root, "app-server.sock"), join(root, "identity.json"), ...extra,
  ], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });

  await launch("ws", digest);
  const log = await readFile(join(root, "app-server.log"), "utf8");
  assert.match(log, /--listen ws:\/\/127\.0\.0\.1:0/u);
  assert.match(log, /--ws-auth capability-token/u);
  // The digest authenticates and is not a secret; the token itself must never reach a
  // world-readable /proc/<pid>/cmdline on a shared login node.
  assert.match(log, new RegExp(`--ws-token-sha256 ${digest}`, "u"));
  assert.doesNotMatch(log, new RegExp(secret, "u"));
  assert.doesNotMatch(log, /--ws-token-file/u);

  // The listener is an explicit argument, never inferred: under `set -eu` an empty variable is how
  // an inference becomes a silently unauthenticated listener.
  for (const bad of [[], ["ws"], ["ws", "nothex"], ["ws", digest.slice(0, 63)], ["other", digest]]) {
    await assert.rejects(launch(...bad), (error: unknown) => error instanceof Error && /exit 64/u.test(error.message));
  }
});

test("the helper emits one versioned response frame", async () => {
  const argument = encodeRemoteArgument(JSON.stringify({ action: "home" }));
  const result = await runBoundedProcess(process.execPath, [helperPath.pathname, "workspace", argument], {
    timeoutMs: 5_000,
    maxOutputBytes: 64 * 1024,
  });
  assert.match(result.stdout.toString("utf8"), /^\nqiyan-helper-v1:\{.*\}\n$/u);
});

test("the helper returns a bounded filtered rollout slice", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-rollout-helper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threadId = "019f0000-0000-7000-8000-000000000001";
  const path = join(root, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  await writeFile(path, [
    JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<subagent_notification>hidden</subagent_notification>" }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "visible prompt", images: [] } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "hidden" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "visible" }] } }),
    JSON.stringify({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "turn-1" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }),
    "",
  ].join("\n"), { mode: 0o600 });
  const argument = encodeRemoteArgument(JSON.stringify({ path, threadId, maxBytes: 8 * 1024 * 1024 }));
  const result = await runBoundedProcess(process.execPath, [helperPath.pathname, "read-rollout-slice", argument], {
    timeoutMs: 5_000, maxOutputBytes: 1024 * 1024,
  });
  const slice = parseRemoteHelperResponse<{ rows: Array<{ line: string }> }>(result.stdout, "read-rollout-slice");
  assert.equal(slice.rows.length, 5);
  assert.equal(slice.rows.some((item) => item.line.includes("hidden")), false);
});

test("the helper keeps the same rollout lines as the local reader, and reports where whole lines start", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-rollout-helper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threadId = "019f0000-0000-7000-8000-000000000004";
  const path = join(root, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const lines = [
    JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: { type: "UserMessage", content: [{ type: "text", text: "owner" }] } } }),
    JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: { type: "AgentMessage", id: "msg_1", content: [{ type: "Text", text: "twin" }] } } }),
    JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: { type: "AgentMessage", id: "call_1", delivery: "async", content: [{ type: "Text", text: "async" }] } } }),
    "",
  ];
  await writeFile(path, lines.join("\n"), { mode: 0o600 });
  const read = async (maxBytes: number) => parseRemoteHelperResponse<{ start: number; lineStart: number; rows: Array<{ line: string }> }>((await runBoundedProcess(
    process.execPath, [helperPath.pathname, "read-rollout-slice", encodeRemoteArgument(JSON.stringify({ path, threadId, maxBytes }))],
    { timeoutMs: 5_000, maxOutputBytes: 1024 * 1024 },
  )).stdout, "read-rollout-slice");
  const whole = await read(8 * 1024 * 1024);
  assert.deepEqual(whole.rows.map((row) => row.line), [lines[0], lines[1], lines[2], lines[3]]);
  assert.equal(whole.lineStart, 0);
  // A slice starting mid-line reports the start of the next whole line.
  const total = Buffer.byteLength(lines.join("\n"));
  const partial = await read(total - 5);
  assert.equal(partial.start, 5);
  assert.equal(partial.lineStart, Buffer.byteLength(lines[0]!) + 1);
});

test("the helper reports a permitted never-materialized rollout as empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-rollout-helper-"));
  const threadId = "019f0000-0000-7000-8000-000000000003";
  const path = join(root, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
  const argument = encodeRemoteArgument(JSON.stringify({
    path, threadId, maxBytes: 8 * 1024 * 1024, allowMissing: true,
  }));

  const result = await runBoundedProcess(process.execPath, [helperPath.pathname, "read-rollout-slice", argument], {
    timeoutMs: 5_000, maxOutputBytes: 1024 * 1024,
  });
  assert.deepEqual(parseRemoteHelperResponse(result.stdout, "read-rollout-slice"), {
    device: "unmaterialized", inode: threadId, size: 0, start: 0, end: 0, lineStart: 0, rows: [],
  });
});

test("the helper establishes a frame boundary after output without a trailing newline", async () => {
  const argument = encodeRemoteArgument(JSON.stringify({ action: "home" }));
  const result = await runBoundedProcess("sh", [
    "-c", "printf remote-shell-banner; exec \"$@\"", "sh", process.execPath, helperPath.pathname, "workspace", argument,
  ], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });

  assert.doesNotThrow(() => parseRemoteHelperResponse(result.stdout, "workspace"));
});

test("the helper proxies App Server bytes without response framing", async (t) => {
  const fixture = await proxyFixture(t);
  const stream = await openReadyProcessStream(process.execPath, [
    helperPath.pathname,
    "proxy-app-server",
    encodeRemoteArgument(JSON.stringify(fixture.request)),
  ], { readyMarker: REMOTE_APP_SERVER_PROXY_READY, timeoutMs: 2_000, maxPreludeBytes: 64 * 1024 });
  const received = once(stream.output, "data");

  stream.input.write("websocket-upgrade-bytes");

  assert.equal(String((await received)[0]), "websocket-upgrade-bytes");
  await stream.close();
});

test("the helper proxies through a private Codex daemon socket link", async (t) => {
  const fixture = await proxyFixture(t, (socket) => socket.pipe(socket), true);
  const stream = await openReadyProcessStream(process.execPath, [
    helperPath.pathname,
    "proxy-app-server",
    encodeRemoteArgument(JSON.stringify(fixture.request)),
  ], { readyMarker: REMOTE_APP_SERVER_PROXY_READY, timeoutMs: 2_000, maxPreludeBytes: 64 * 1024 });
  const received = once(stream.output, "data");

  stream.input.write("daemon-socket-bytes");

  assert.equal(String((await received)[0]), "daemon-socket-bytes");
  await stream.close();
});

test("the helper rejects a socket link outside the private Codex daemon directory", async (t) => {
  const fixture = await proxyFixture(t);
  const socketPath = String(fixture.request.runtimeDir) + "/app-server.sock";
  const outsidePath = join(await mkdtemp(join(tmpdir(), "qiyan-untrusted-socket-")), "socket");
  t.after(() => rm(dirname(outsidePath), { recursive: true, force: true }));
  await rm(socketPath);
  await symlink(outsidePath, socketPath);

  await assert.rejects(
    openReadyProcessStream(process.execPath, [
      helperPath.pathname,
      "proxy-app-server",
      encodeRemoteArgument(JSON.stringify(fixture.request)),
    ], { readyMarker: REMOTE_APP_SERVER_PROXY_READY, timeoutMs: 2_000, maxPreludeBytes: 64 * 1024 }),
    /before readiness|closed before readiness/u,
  );
});

test("the helper rejects an App Server socket replacement before readiness or byte copying", async (t) => {
  let accepted: Socket | undefined;
  let receivedBytes = 0;
  const replacement = createServer();
  const fixture = await proxyFixture(t, (socket, socketPath) => {
    accepted = socket;
    socket.on("data", (chunk) => { receivedBytes += Buffer.byteLength(chunk); });
    unlinkSync(socketPath);
    replacement.listen(socketPath);
  });
  t.after(async () => {
    accepted?.destroy();
    if (replacement.listening) await closeNetServer(replacement);
  });

  await assert.rejects(
    openReadyProcessStream(process.execPath, [
      helperPath.pathname,
      "proxy-app-server",
      encodeRemoteArgument(JSON.stringify(fixture.request)),
    ], { readyMarker: REMOTE_APP_SERVER_PROXY_READY, timeoutMs: 2_000, maxPreludeBytes: 64 * 1024 }),
    /before readiness|closed before readiness/u,
  );
  assert.equal(receivedBytes, 0);
});

test("helper response parsing fails closed without exposing output", () => {
  const invalid = /SSH inspect helper returned an invalid response/u;
  assert.throws(() => parseRemoteHelperResponse(Buffer.from("remote output only"), "inspect"), invalid);
  assert.throws(() => parseRemoteHelperResponse(Buffer.from('\nqiyan-helper-v1:{"ok":true}\nqiyan-helper-v1:{"ok":true}\n'), "inspect"), invalid);
  assert.throws(() => parseRemoteHelperResponse(Buffer.from("\nqiyan-helper-v1:{secret}\n"), "inspect"), invalid);
  try {
    parseRemoteHelperResponse(Buffer.from("\nqiyan-helper-v1:{secret}\n"), "inspect");
    assert.fail("malformed helper response should fail");
  } catch (error) {
    assert.equal(String(error).includes("secret"), false);
  }
});

async function proxyFixture(
  t: test.TestContext,
  onConnection: (socket: Socket, socketPath: string) => void = (socket) => socket.pipe(socket),
  daemonLink = false,
): Promise<{ request: Record<string, unknown> }> {
  const uid = process.getuid?.();
  assert.ok(uid);
  const base = `/tmp/qiyan-${uid}`;
  const runtimeDir = `${base}/${randomBytes(12).toString("hex")}`;
  await mkdir(base, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  await chmod(base, 0o700);
  await mkdir(runtimeDir, { mode: 0o700 });
  const token = randomBytes(16).toString("hex");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    detached: true,
    env: { ...process.env, QIYAN_RUNTIME_TOKEN: token },
    stdio: "ignore",
  });
  assert.ok(holder.pid);
  let processState: { processGroupId: number; linuxStartTime: string } | undefined;
  for (let attempt = 0; attempt < 100 && !processState; attempt += 1) {
    processState = await readLinuxProcessState(holder.pid);
    if (!processState) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(processState);
  const expected = {
    kind: "ssh",
    token,
    pid: holder.pid,
    linuxStartTime: processState.linuxStartTime,
    processGroupId: processState.processGroupId,
  };
  await writeFile(`${runtimeDir}/identity.json`, `${JSON.stringify(expected)}\n`, { mode: 0o600 });
  const socketPath = `${runtimeDir}/app-server.sock`;
  const daemonSocketPath = daemonLink
    ? join(`/tmp/codex-daemon-${uid}`, randomBytes(32).toString("hex"))
    : socketPath;
  if (daemonLink) await mkdir(dirname(daemonSocketPath), { mode: 0o700, recursive: true });
  const server = createServer((socket) => onConnection(socket, socketPath));
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(daemonSocketPath, resolve));
  await chmod(daemonSocketPath, 0o600);
  if (daemonLink) await symlink(daemonSocketPath, socketPath);
  t.after(async () => {
    try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* already stopped */ }
    await once(holder, "exit").catch(() => undefined);
    if (server.listening) await closeNetServer(server);
    await rm(runtimeDir, { recursive: true, force: true });
    if (daemonLink) await rm(daemonSocketPath, { force: true });
  });
  return {
    request: {
      runtimeDir,
      session: `qiyan-${runtimeDir.slice(-24)}`,
      tmuxMode: "explicit",
      expected,
    },
  };
}

async function readLinuxProcessState(pid: number): Promise<{ processGroupId: number; linuxStartTime: string } | undefined> {
  let raw: string;
  try { raw = await readFile(`/proc/${pid}/stat`, "utf8"); } catch { return undefined; }
  const close = raw.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = raw.slice(close + 2).trim().split(/\s+/u);
  const processGroupId = Number(fields[2]);
  const linuxStartTime = fields[19];
  return Number.isSafeInteger(processGroupId) && processGroupId > 1 && /^\d+$/u.test(linuxStartTime ?? "")
    ? { processGroupId, linuxStartTime: linuxStartTime! }
    : undefined;
}

async function closeNetServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// A runtime's debris can outlive it and refuse to die: a process wedged in uninterruptible I/O
// on a stalled filesystem keeps the dead server's process group open, and a SIGKILL aimed at it
// merely sits pending. `stop` used to call that a failure, so the endpoint could never be
// reclaimed and never restarted — locked out by wreckage that would never go away.
//
// Nothing here can wedge a process in real uninterruptible I/O, so this pins the ownership half
// of the same trap: a group member that carries no token (a recycled pgid, or a descendant that
// re-execed with a scrubbed environment) must not turn reclaim into a hard failure either.
test("a stop reclaims a dead runtime whose surviving group members cannot be proven ours", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  // A live process in its own group, holding NO runtime token: exactly the shape of a recycled
  // pgid. The recorded "server" pid is this group's leader but is long dead.
  const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-survivor.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const identity = {
    kind: "ssh", token: "b".repeat(32), pid: survivor.pid, linuxStartTime: "1", processGroupId: survivor.pid,
  };
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });

  const stopArg = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit", expected: identity,
  }));
  const stopped = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop", stopArg],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });

  assert.equal(parseRemoteHelperResponse<{ stopped: boolean }>(stopped.stdout, "stop").stopped, true,
    "reclaim completes rather than failing on debris it cannot prove or reap");
  // And the tombstone is gone, so the next inspect reports `absent` and a fresh runtime starts.
  await assert.rejects(stat(`${runtimeDir}/identity.json`));
});

// What "the restart kills the old things, including the tmux session" means, asserted rather than
// assumed: the supervisor is gone afterwards. Nothing checked that before -- the suite's only
// `has-session` assertion asserted one SURVIVES.
//
// Named for the session on purpose. An earlier version of this test claimed to cover a
// token-carrying descendant that "SIGKILL cannot reach because it is not in that group", which was
// false twice over: a `detached` child's pgid IS `identity.processGroupId`, so the group SIGTERM
// reaps it, and the survivors branch is therefore never entered. That branch stays uncovered --
// reaching it needs a token-carrying group member that outlives SIGKILL, i.e. genuine
// uninterruptible I/O, which cannot be produced from a test. Which is why the session teardown was
// moved OUT of it: the irreversible half now runs on every path and this test does reach it.
test("a stop tears down the supervising session, not just the process group", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  const token = "c".repeat(32);
  // A token-carrying process standing in for the runtime, so `stop` gets past its identity proof
  // and does real work rather than refusing at the door.
  const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: token },
  });
  t.after(() => { try { process.kill(survivor.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const identity = {
    kind: "ssh", token, pid: survivor.pid, linuxStartTime: "1", processGroupId: survivor.pid,
  };
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });

  // A REAL supervising session, because "the restart kills the old tmux session" is the whole
  // point and nothing asserted it. It is also the case that used to be refused outright: the old
  // gate demanded the supervisor already be gone before it would finish a stop, so a live session
  // over unreapable debris failed every attempt, forever, with the session still standing.
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  const tmuxSocket = `${runtimeDir}/tmux.sock`;
  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", tmuxSocket, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });
  // runBoundedProcess rejects on a non-zero exit, so "does the session exist" is the resolution.
  const hasSession = async (): Promise<boolean> => tmux("has-session", "-t", session).then(() => true, () => false);
  assert.equal(await hasSession(), true, "the supervisor is up before the stop");

  const stopArg = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session, tmuxMode: "explicit", expected: identity,
  }));
  const stopped = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop", stopArg],
    { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });

  const result = parseRemoteHelperResponse<{ stopped: boolean; survivors?: number }>(stopped.stdout, "stop");
  assert.equal(result.stopped, true, "the reclaim completes");
  assert.equal(result.survivors, undefined, "with nothing left of the group — the SIGTERM reached it");
  assert.equal(await hasSession(), false,
    "and the old supervisor is gone, which is what starting freshly requires");
  await assert.rejects(stat(`${runtimeDir}/identity.json`), "and the tombstone is cleared, so a fresh runtime can start");
});

// The endpoint that could not be repaired for four days: a tmux session still alive over an
// app-server that had died. `inspect` answered `{status:"unhealthy", supervised:true, identity}`
// for that AND for a runtime still booting, so the caller could only refuse both -- and refusing
// the first is a dead end, because `start` will not touch an unhealthy runtime either.
//
// Run against real processes, a real tmux session and a real stale socket inode, because every
// fact here is a claim about the operating system: whether a recorded pid is still that process,
// and whether anything is bound to a socket file that outlived its listener.
test("inspect separates a dead server under a live session from one that is still alive", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  const tmuxSocket = `${runtimeDir}/tmux.sock`;
  const socketPath = `${runtimeDir}/app-server.sock`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", tmuxSocket, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });

  // A stale socket INODE with nothing bound to it: the ordinary shape a crashed server leaves,
  // and the reason `stat` cannot answer this question. Written by a child that is SIGKILLed, so
  // nothing gets the chance to unlink it.
  const binder = spawn(process.execPath, ["-e",
    `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"));`
    + `process.on("SIGTERM", () => {});`], { stdio: ["ignore", "pipe", "ignore"] });
  await once(binder.stdout, "data");
  binder.kill("SIGKILL");
  await once(binder, "exit");
  assert.equal((await stat(socketPath)).isSocket(), true, "the socket file outlives its listener");

  const inspect = async (identity: unknown) => {
    await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });
    const argument = encodeRemoteArgument(JSON.stringify({ runtimeDir, session, tmuxMode: "explicit" }));
    const run = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", argument],
      { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
    return parseRemoteHelperResponse<{
      status: string; supervised?: boolean; serverAlive?: boolean; socketListening?: boolean; sessionAgeMs?: number;
    }>(run.stdout, "inspect");
  };
  const processFacts = (pid: number) => {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/u);
    return { processGroupId: Number(fields[2]), linuxStartTime: fields[19]! };
  };

  // 1. The dead server. Its recorded process is gone; its session and its socket file are not.
  const corpse = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await once(corpse, "exit");
  const dead = await inspect({
    kind: "ssh", token: "d".repeat(32), pid: corpse.pid, linuxStartTime: "1", processGroupId: corpse.pid,
  });
  assert.equal(dead.status, "unhealthy");
  assert.equal(dead.supervised, true, "the session really is still there");
  assert.equal(dead.serverAlive, false, "and the recorded process really is gone");
  assert.equal(dead.socketListening, false, "nothing is bound to the socket the crash left behind");
  assert.ok((dead.sessionAgeMs ?? -1) >= 0, "with an age to bound the boot race against");

  // 2. The same three facts for a runtime whose process IS alive -- a boot that has not bound
  // its socket yet is the case the reclaim must never touch, and it differs ONLY in serverAlive.
  const token = "e".repeat(32);
  const alive = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: token } });
  t.after(() => { try { process.kill(alive.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const booting = await inspect({ kind: "ssh", token, pid: alive.pid, ...processFacts(alive.pid!) });
  assert.equal(booting.status, "unhealthy", "still unhealthy: it is not serving yet");
  assert.equal(booting.serverAlive, true, "but it is alive, and must not be reclaimed");
  // And the corroborating facts are not gathered for it. `start` polls inspect every 50ms while a
  // runtime boots, and the launcher writes identity.json BEFORE it execs codex -- so for the whole
  // of codex's startup this branch is the hot one, and a socket connect plus a `tmux` fork per
  // iteration would buy an answer that cannot change while the recorded process is alive.
  assert.equal(booting.socketListening, undefined, "a live server is not probed further");
  assert.equal(booting.sessionAgeMs, undefined);
});

// The same guarantee for the other provider, run against a real tmux session. It matters at least
// as much here: Claude runs Bash tools, so a command it started can outlive the host holding its
// process group open, and the four-day wedge -- a live session over a dead server that nothing
// would ever kill -- was reachable on this path too.
test("stopping a Claude host tears down its supervising session", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  const tmuxSocket = `${runtimeDir}/tmux.sock`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", tmuxSocket, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });
  const hasSession = async (): Promise<boolean> => tmux("has-session", "-t", session).then(() => true, () => false);
  assert.equal(await hasSession(), true, "the supervisor is up before the stop");

  const token = "d".repeat(32);
  const host = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: token },
  });
  t.after(() => { try { process.kill(host.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const identity = { kind: "ssh", token, pid: host.pid, linuxStartTime: "1", processGroupId: host.pid };
  await writeFile(`${runtimeDir}/claude-host-identity.json`, JSON.stringify(identity), { mode: 0o600 });

  const stopArg = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session, tmuxMode: "explicit", expected: identity,
  }));
  const stopped = await runBoundedProcess(process.execPath,
    [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop-claude-host", stopArg],
    { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });

  assert.equal(parseRemoteHelperResponse<{ stopped: boolean }>(stopped.stdout, "stop-claude-host").stopped, true);
  assert.equal(await hasSession(), false,
    "and the old supervisor is gone, which is what starting freshly requires");
  await assert.rejects(stat(`${runtimeDir}/claude-host-identity.json`), "the tombstone is cleared too");
});

// The invariant the file states and nothing checked: a process group is only signalled while a
// surviving member still carries our token. A pgid recycled onto unrelated work looks identical
// in `identity.json`, which describes a runtime that died days ago -- so an ungated signal takes
// the worker's own processes with it. This is not hypothetical: hoisting the teardown tempted
// exactly that edit, and it went in and came back out.
//
// Reproduced with a real process in its own group that carries NO token, which is what a recycled
// pgid looks like from `stop`'s side.
test("a stop never signals a process group with no surviving member of its own", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-bystander.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const alive = (): boolean => { try { process.kill(bystander.pid!, 0); return true; } catch { return false; } };
  assert.equal(alive(), true, "the bystander is running before the stop");

  // The dead runtime's recorded identity, whose pgid the kernel has since handed to the bystander.
  const identity = {
    kind: "ssh", token: "e".repeat(32), pid: bystander.pid, linuxStartTime: "1",
    processGroupId: bystander.pid,
  };
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });

  const stopArg = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session, tmuxMode: "explicit", expected: identity,
  }));
  const stopped = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop", stopArg],
    { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });

  assert.equal(parseRemoteHelperResponse<{ stopped: boolean }>(stopped.stdout, "stop").stopped, true,
    "the reclaim still completes — there is nothing of ours left to reap");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(alive(), true,
    "and the unrelated process group is untouched: no member carried our token, so it was never ours");
});

// The identity proof stays ABOVE the teardown, and that ordering is the whole safety argument for
// moving the teardown up: two bot instances share one ledger, so a stop aimed at the other one's
// runtime must refuse before touching anything at all. Only what happens AFTER this proof passes
// was moved.
test("a stop that refuses over a mismatched identity touches nothing", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  const tmuxSocket = `${runtimeDir}/tmux.sock`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", tmuxSocket, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });

  // Valid in every respect, so the ONLY thing the refusal can be about is the token mismatch
  // below. `validIdentity` rejects pid or pgid under 2, and an identity that fails validation
  // would take the same early throw for a different reason and prove nothing.
  const identity = { kind: "ssh", token: "f".repeat(32), pid: 4242, linuxStartTime: "1", processGroupId: 4242 };
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });
  // A DIFFERENT identity: the other bot instance's runtime, which this one must not touch.
  const stopArg = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session, tmuxMode: "explicit",
    expected: { ...identity, token: "0".repeat(32) },
  }));

  await assert.rejects(runBoundedProcess(process.execPath,
    [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop", stopArg], { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 }));
  assert.equal(await tmux("has-session", "-t", session).then(() => true, () => false), true,
    "an unproven identity kills nothing — that refusal is above the teardown, and must stay there");
  await stat(`${runtimeDir}/identity.json`);
});

test("the packaged helper bootstraps owner-only assets and inspects an absent isolated session", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  const helper = await readFile(helperPath);
  const launcher = await readFile(launcherPath);
  const claudeHost = await readFile(claudeHostPath);
  const claudeHostLauncher = await readFile(claudeHostLauncherPath);
  const bootstrap = Buffer.from(JSON.stringify({
    runtimeDir,
    helperBase64: helper.toString("base64url"),
    helperSha256: REMOTE_HELPER_SHA256,
    launcherBase64: launcher.toString("base64url"),
    launcherSha256: REMOTE_LAUNCHER_SHA256,
    claudeHostBase64: claudeHost.toString("base64url"),
    claudeHostSha256: REMOTE_CLAUDE_HOST_SHA256,
    claudeHostLauncherBase64: claudeHostLauncher.toString("base64url"),
    claudeHostLauncherSha256: REMOTE_CLAUDE_HOST_LAUNCHER_SHA256,
  }), "utf8");
  await runBoundedProcess(process.execPath, [helperPath.pathname, "bootstrap"], {
    input: bootstrap,
    timeoutMs: 15_000,
    maxOutputBytes: 64 * 1024,
  });
  assert.equal((await stat(runtimeDir)).mode & 0o777, 0o700);
  assert.equal((await stat(`${runtimeDir}/qiyan-ssh-helper.mjs`)).mode & 0o777, 0o700);
  assert.equal((await stat(`${runtimeDir}/qiyan-app-server-launcher.sh`)).mode & 0o777, 0o700);
  assert.equal((await stat(`${runtimeDir}/qiyan-claude-host.mjs`)).mode & 0o777, 0o700);
  assert.equal((await stat(`${runtimeDir}/qiyan-claude-host-launcher.sh`)).mode & 0o777, 0o700);
  const inspectArg = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit",
  }));
  const inspected = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", inspectArg], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });
  assert.deepEqual(parseRemoteHelperResponse(inspected.stdout, "inspect"), { status: "absent", supervised: false });

  // The launcher rotates the runtime log only when it STARTS, then execs the server — so no
  // process remains to rotate a log that is already running, and one grew to 3.1 GB in under
  // five minutes in /run/user, which is RAM. The probe caps it, which is safe rather than
  // clever: the launcher redirects with `>>`, so the server's descriptor is O_APPEND and its
  // next write lands at offset 0 after a truncate.
  const runtimeLog = `${runtimeDir}/app-server.log`;
  await writeFile(runtimeLog, Buffer.alloc(65 * 1024 * 1024, 0x61));
  const capped = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", inspectArg], { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  assert.deepEqual(parseRemoteHelperResponse(capped.stdout, "inspect"), { status: "absent", supervised: false });
  const cappedLog = await readFile(runtimeLog, "utf8");
  assert.match(cappedLog, /^--- qiyan: capped 68157440 bytes at .+ ---\n$/u,
    "an oversized log is emptied, and says so: one that merely became small is indistinguishable from a quiet one");

  await writeFile(runtimeLog, "recent errors worth keeping");
  const kept = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", inspectArg], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });
  assert.deepEqual(parseRemoteHelperResponse(kept.stdout, "inspect"), { status: "absent", supervised: false });
  assert.equal(await readFile(runtimeLog, "utf8"), "recent errors worth keeping", "a log under the cap is left alone");

  const source = `${runtimeDir}/report.txt`;
  await writeFile(source, "descriptor-safe");
  const rootState = await stat(runtimeDir, { bigint: true });
  const rootIdentity = { rootDevice: rootState.dev.toString(10), rootInode: rootState.ino.toString(10) };
  const readArg = encodeRemoteArgument(JSON.stringify({ path: source, root: runtimeDir, ...rootIdentity, maxBytes: 1024 }));
  const read = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "read-file", readArg], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 });
  assert.equal(Buffer.from(parseRemoteHelperResponse<{ dataBase64: string }>(read.stdout, "read-file").dataBase64, "base64").toString(), "descriptor-safe");
  await symlink(source, `${runtimeDir}/report-link.txt`);
  const linkArg = encodeRemoteArgument(JSON.stringify({ path: `${runtimeDir}/report-link.txt`, root: runtimeDir, ...rootIdentity, maxBytes: 1024 }));
  await assert.rejects(
    runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "read-file", linkArg], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 }),
    /failed/u,
  );
  const rootLink = `${runtimeDir}/root-link`;
  await symlink(runtimeDir, rootLink, "dir");
  const replacedRootArg = encodeRemoteArgument(JSON.stringify({
    path: `${rootLink}/report.txt`, root: rootLink, ...rootIdentity, maxBytes: 1024,
  }));
  await assert.rejects(
    runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "read-file", replacedRootArg], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 }),
    /failed/u,
  );

  const outside = `${runtimeDir}/outside`;
  const swappedParent = `${runtimeDir}/swapped-parent`;
  await mkdir(outside);
  await symlink(outside, swappedParent, "dir");
  const mkdirArg = encodeRemoteArgument(JSON.stringify({ action: "mkdir", path: `${swappedParent}/escaped`, recursive: true, mode: 0o700 }));
  await assert.rejects(
    runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "workspace", mkdirArg], { timeoutMs: 5_000, maxOutputBytes: 64 * 1024 }),
    /failed/u,
  );
  await assert.rejects(stat(`${outside}/escaped`));

  const upload = Buffer.from("streamed-upload");
  const uploadSha = createHash("sha256").update(upload).digest("hex");
  const uploadArg = encodeRemoteArgument(JSON.stringify({ runtimeDir, size: upload.byteLength, sha256: uploadSha }));
  const written = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "write-file", uploadArg], {
    timeoutMs: 5_000, maxOutputBytes: 64 * 1024, input: Readable.from([upload]),
  });
  const uploaded = parseRemoteHelperResponse<{ path: string; size: number; sha256: string }>(written.stdout, "write-file");
  assert.equal(uploaded.path, `${runtimeDir}/files/${uploadSha}`);
  assert.equal(await readFile(uploaded.path, "utf8"), "streamed-upload");
  assert.equal((await stat(uploaded.path)).mode & 0o777, 0o600);
});

// The whole remote Claude chain, with only the Claude CLI and the Agent SDK stubbed: the
// helper resolves the SDK and launches the packaged host under tmux, the launcher's identity
// describes the host process itself, and the proxied socket carries a real session whose turn
// completes. Everything between QiYan and the SDK is the production code path.
test("the remote Claude host serves proxied sessions from one supervised process", async (t) => {
  const xdg = await mkdtemp(join(tmpdir(), "qiyan-claude-host-xdg-"));
  const stubRoot = await mkdtemp(join(tmpdir(), "qiyan-claude-host-sdk-"));
  const cwd = await mkdtemp(join(tmpdir(), "qiyan-claude-host-cwd-"));
  t.after(() => Promise.all([
    rm(xdg, { recursive: true, force: true }),
    rm(stubRoot, { recursive: true, force: true }),
    rm(cwd, { recursive: true, force: true }),
  ]));
  await chmod(xdg, 0o700);
  const runtimeDir = `${xdg}/qiyan-bot/${randomBytes(12).toString("hex")}`;
  // The names QiYan derives for one endpoint: the Claude host and the Codex app-server share
  // this runtime directory and its tmux server, so they must not answer to the same session.
  const session = `qiyan-claude-${runtimeDir.slice(-24)}`;
  const codexSession = `qiyan-${runtimeDir.slice(-24)}`;
  const helper = await readFile(helperPath);
  const launcher = await readFile(launcherPath);
  const claudeHost = await readFile(claudeHostPath);
  const claudeHostLauncher = await readFile(claudeHostLauncherPath);
  const bootstrap = Buffer.from(JSON.stringify({
    runtimeDir,
    helperBase64: helper.toString("base64url"),
    helperSha256: REMOTE_HELPER_SHA256,
    launcherBase64: launcher.toString("base64url"),
    launcherSha256: REMOTE_LAUNCHER_SHA256,
    claudeHostBase64: claudeHost.toString("base64url"),
    claudeHostSha256: REMOTE_CLAUDE_HOST_SHA256,
    claudeHostLauncherBase64: claudeHostLauncher.toString("base64url"),
    claudeHostLauncherSha256: REMOTE_CLAUDE_HOST_LAUNCHER_SHA256,
  }), "utf8");
  await runBoundedProcess("env", [`XDG_RUNTIME_DIR=${xdg}`, process.execPath, helperPath.pathname, "bootstrap"], {
    input: bootstrap, timeoutMs: 30_000, maxOutputBytes: 64 * 1024,
  });

  // `npm root -g` must name a directory called node_modules for Node's own resolver to look
  // inside it, which is exactly the shape of a real global prefix.
  const globalRoot = join(stubRoot, "node_modules");
  const sdkDir = join(globalRoot, "@anthropic-ai", "claude-agent-sdk");
  await mkdir(sdkDir, { recursive: true });
  await writeFile(join(sdkDir, "package.json"), JSON.stringify({
    name: "@anthropic-ai/claude-agent-sdk", version: "0.3.220", type: "module", main: "sdk.mjs",
  }));
  await writeFile(join(sdkDir, "sdk.mjs"), [
    'export const VERSION = "9.9.9-stub";',
    "export function query({ prompt, options }) {",
    "  const pending = []; const waiters = []; let ended = false;",
    "  const push = (value) => { const waiter = waiters.shift(); if (waiter) waiter({ value, done: false }); else pending.push(value); };",
    "  void (async () => { for await (const message of prompt) {",
    "    push({ type: 'assistant', uuid: 'assistant-' + message.uuid, message: { content: [{ type: 'text', text: 'echo:' + message.message.content }] } });",
    "    push({ type: 'result', subtype: 'success', user_message_uuid: message.uuid, cwd: options.cwd });",
    "  } })();",
    "  return {",
    "    async interrupt() {}, async setModel() {}, async setPermissionMode() {},",
    "    async applyFlagSettings() {}, async stopTask() {},",
    "    async supportedModels() { return []; }, async initializationResult() { return {}; },",
    "    close() { ended = true; for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true }); },",
    "    [Symbol.asyncIterator]() { return { next: async () => {",
    "      const ready = pending.shift();",
    "      if (ready !== undefined) return { value: ready, done: false };",
    "      if (ended) return { value: undefined, done: true };",
    "      return await new Promise((resolve) => waiters.push(resolve));",
    "    } }; },",
    "  };",
    "}",
  ].join("\n"));

  const wrapperDir = join(xdg, "bin");
  await mkdir(wrapperDir);
  await writeFile(join(wrapperDir, "claude"), "#!/bin/sh\nprintf '2.9.9 (Claude Code)\\n'\n", { mode: 0o700 });
  await writeFile(join(wrapperDir, "npm"), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(globalRoot)}\n`, { mode: 0o700 });
  const capabilityShell = join(wrapperDir, "shell");
  await writeFile(capabilityShell, [
    "#!/bin/sh",
    'if [ "$1" = "-lc" ]; then',
    "  shift",
    '  exec /bin/bash -c "$1"',
    "fi",
    'exec /bin/bash "$@"',
  ].join("\n"), { mode: 0o700 });

  const installed = join(runtimeDir, "qiyan-ssh-helper.mjs");
  const base = { runtimeDir, session, tmuxMode: "explicit" as const };
  const environment = [
    `XDG_RUNTIME_DIR=${xdg}`,
    `PATH=${wrapperDir}:${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  ];
  const invoke = async <T>(operation: string, value: unknown, timeoutMs = 60_000): Promise<T> => {
    try {
      const result = await runBoundedProcess("env", [
        ...environment, process.execPath, installed, operation, encodeRemoteArgument(JSON.stringify(value)),
      ], { timeoutMs, maxOutputBytes: 64 * 1024 });
      return parseRemoteHelperResponse<T>(result.stdout, operation);
    } catch (error) {
      const log = await readFile(join(runtimeDir, "claude-host.log"), "utf8").catch(() => "<no host log>");
      throw new Error(`${operation} failed: ${log}`, { cause: error });
    }
  };

  // Stand in for the endpoint's Codex app-server generation: same runtime directory, same
  // tmux server, the name SshRuntime derives. A Claude host that answered to it would read
  // this live session as its own unhealthy host and refuse to activate for good.
  const tmux = (...args: string[]): Promise<unknown> => runBoundedProcess(
    "tmux", ["-S", join(runtimeDir, "tmux.sock"), "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 },
  );
  await tmux("new-session", "-d", "-s", codexSession, "sleep 120");
  t.after(() => tmux("kill-session", "-t", codexSession).catch(() => undefined));
  assert.deepEqual(await invoke("inspect-claude-host", base), { status: "absent", supervised: false },
    "the co-resident Codex session is not mistaken for a Claude host");

  let identity: { token: string; pid: number } | undefined;
  t.after(async () => {
    if (identity) await invoke("stop-claude-host", { ...base, expected: identity }, 15_000).catch(() => undefined);
    await rm(runtimeDir, { recursive: true, force: true });
  });
  const token = randomBytes(16).toString("hex");
  const started = await invoke<{ identity: any }>("start-claude-host", {
    ...base, shell: capabilityShell, token,
  });
  identity = started.identity;
  // `exec` in the launcher is what makes the recorded identity describe the server itself.
  assert.match(
    (await readFile(`/proc/${started.identity.pid}/cmdline`, "utf8")).replaceAll("\0", " "),
    /qiyan-claude-host\.mjs --socket .*claude\.sock/u,
  );
  assert.equal(
    (await readFile(`/proc/${started.identity.pid}/environ`, "utf8")).split("\0").includes(`QIYAN_RUNTIME_TOKEN=${token}`),
    true,
  );
  const socketState = await stat(join(runtimeDir, "claude.sock"));
  assert.equal(socketState.isSocket(), true);
  assert.equal(socketState.mode & 0o777, 0o600);
  assert.deepEqual(await invoke("inspect-claude-host", base), { status: "healthy", identity: started.identity, supervised: true });

  const stream = await openReadyProcessStream("env", [
    ...environment, process.execPath, installed,
    "proxy-claude-host", encodeRemoteArgument(JSON.stringify({ ...base, expected: started.identity })),
  ], { readyMarker: REMOTE_CLAUDE_HOST_PROXY_READY, timeoutMs: 15_000, maxPreludeBytes: 64 * 1024 });
  const client = new RemoteClaudeHost(async () => ({
    input: stream.input, output: stream.output, close: () => { void stream.close(); },
  }));
  t.after(async () => { await client.shutdown(); await stream.close(); });

  const status = await client.hostStatus();
  assert.equal(status.sdkVersion, "9.9.9-stub", "the host imported the SDK at the resolved path");
  assert.equal(status.claudeVersion, "2.9.9", "the host probed the Claude CLI on the worker's PATH");
  assert.equal(status.runtimeGeneration, token);

  const events: any[] = [];
  client.subscribe((event: unknown) => events.push(event));
  await client.open({ sessionId: "11111111-2222-3333-4444-555555555555", mode: "create", cwd });
  assert.equal(await client.send("11111111-2222-3333-4444-555555555555", "turn-1", "hello host"), true);
  const completed = await waitFor(() => events.find((event) => event.type === "turn/completed"));
  assert.equal(completed.uuid, "turn-1");
  assert.equal(
    events.find((event) => event.type === "content/assistant")?.message.message.content[0].text,
    "echo:hello host",
  );

  await invoke("stop-claude-host", { ...base, expected: started.identity }, 15_000);
  identity = undefined;
  assert.deepEqual(await invoke("inspect-claude-host", base), { status: "absent", supervised: false });
  await assert.rejects(stat(join(runtimeDir, "claude.sock")));
  // Stopping the Claude host must leave the Codex generation — and the tmux socket serving
  // it — alone; unlinking that socket would strand a live app-server QiYan can no longer
  // reach or stop.
  await tmux("has-session", "-t", codexSession);
  assert.equal((await stat(join(runtimeDir, "tmux.sock"))).isSocket(), true);
});

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for a host event");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("published packages include every remote runtime asset", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { files: string[] };
  assert.ok(manifest.files.includes("assets/remote/qiyan-ssh-helper.mjs"));
  assert.ok(manifest.files.includes("assets/remote/qiyan-app-server-launcher.sh"));
  assert.ok(manifest.files.includes("assets/remote/qiyan-claude-host.mjs"));
  assert.ok(manifest.files.includes("assets/remote/qiyan-claude-host-launcher.sh"));
});

test("the remote workspace helper returns a structured missing-path error", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-remote-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = join(root, "missing");
  const argument = encodeRemoteArgument(JSON.stringify({ action: "realpath", path: missing }));

  const result = await runBoundedProcess(process.execPath, [helperPath.pathname, "workspace", argument], {
    timeoutMs: 5_000,
    maxOutputBytes: 64 * 1024,
  });

  assert.deepEqual(parseRemoteHelperResponse(result.stdout, "workspace"), { error: { code: "ENOENT" } });
  assert.equal(result.stderr.byteLength, 0);
});

test("a WebSocket generation is healthy by its own listener, and dead proves it is not serving", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);
  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", `${runtimeDir}/tmux.sock`, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });

  // The token file is the listener kind AND the credential. A WebSocket generation creates no
  // socket file at all, so nothing else distinguishes it.
  const secret = "c".repeat(64);
  await writeFile(`${runtimeDir}/app-server.token`, `${secret}\n`, { mode: 0o600 });

  // Stands in for codex on ws://127.0.0.1:0 — a loopback listener answering /readyz unauthenticated.
  const serve = (token: string) => spawn(process.execPath, ["-e",
    'const s=require("http").createServer((q,r)=>{r.writeHead(q.url==="/readyz"?200:404);r.end()});'
    + 's.listen(0,"127.0.0.1",()=>console.log("up"));setInterval(()=>{},1000);'],
    { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, QIYAN_RUNTIME_TOKEN: token } });
  const processFacts = (pid: number) => {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/u);
    return { processGroupId: Number(fields[2]), linuxStartTime: fields[19]! };
  };
  const inspect = async (identity: unknown) => {
    await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });
    const argument = encodeRemoteArgument(JSON.stringify({ runtimeDir, session, tmuxMode: "explicit" }));
    const run = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", argument],
      { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
    return parseRemoteHelperResponse<{ status: string; token?: string; serverAlive?: boolean; socketListening?: boolean }>(run.stdout, "inspect");
  };

  const token = "f".repeat(32);
  const server = serve(token);
  t.after(() => { try { process.kill(server.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await once(server.stdout, "data");
  const identity = { kind: "ssh", token, pid: server.pid, ...processFacts(server.pid!) };

  const healthy = await inspect(identity);
  assert.equal(healthy.status, "healthy", "a derivable ready loopback listener is what health means here");
  assert.equal(healthy.token, secret, "and the token comes back, because a healthy runtime never calls start");

  // Only this pid's descriptors are scanned. A listener held by anyone else is not our port, so
  // the runtime is unhealthy even though its recorded process is alive and well.
  const stranger = serve("a".repeat(32));
  t.after(() => { try { process.kill(stranger.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await once(stranger.stdout, "data");
  const idle = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: token } });
  t.after(() => { try { process.kill(idle.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const foreign = await inspect({ kind: "ssh", token, pid: idle.pid, ...processFacts(idle.pid!) });
  assert.equal(foreign.status, "unhealthy", "someone else's listener is not this runtime's port");

  // The reclaim case. `unservingSupervisor` requires socketListening to be literally false —
  // omission means "not proven" — so a dead WebSocket generation that merely stayed silent would
  // be unreclaimable forever, which is the wedge this whole change exists to end.
  process.kill(server.pid!, "SIGKILL");
  await once(server, "exit");
  const dead = await inspect(identity);
  assert.equal(dead.status, "unhealthy");
  assert.equal(dead.serverAlive, false);
  assert.equal(dead.socketListening, false, "a dead runtime proves it is not serving; it does not merely omit the fact");
});

test("a capability token that cannot be used refuses the proxy instead of connecting without it", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);
  // World-readable: a token anyone on a 219-user login node could have read is not a credential.
  await writeFile(`${runtimeDir}/app-server.token`, `${"c".repeat(64)}\n`, { mode: 0o644 });
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify({
    kind: "ssh", token: "f".repeat(32), pid: process.pid, linuxStartTime: "1", processGroupId: process.pid,
  }), { mode: 0o600 });

  const argument = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit",
    expected: { kind: "ssh", token: "f".repeat(32), pid: process.pid, linuxStartTime: "1", processGroupId: process.pid },
  }));
  await assert.rejects(runBoundedProcess(process.execPath,
    [`${runtimeDir}/qiyan-ssh-helper.mjs`, "proxy-app-server", argument],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 }));
});

test("start serves the listener it is told to, and never decides for itself", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const base = `/tmp/qiyan-${uid}`;
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(tmpdir(), "qiyan-start-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "codex"), [
    "#!/bin/sh",
    'case "$*" in',
    '  *ws://*) exec node -e \'const s=require("http").createServer((q,r)=>{r.writeHead(q.url==="/readyz"?200:404);r.end()});s.listen(0,"127.0.0.1");setInterval(()=>{},1000);\' ;;',
    "esac",
    "sleep 600",
    "",
  ].join("\n"), { mode: 0o700 });
  // Handles `-lc` itself rather than delegating: a real login shell re-sources the profile and
  // would put the system codex back in front of the stub.
  const shell = join(root, "login-shell");
  await writeFile(shell, ["#!/bin/sh", `PATH=${bin}:$PATH`, "export PATH", "shift", 'exec /bin/sh -c "$1"', ""].join("\n"), { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  const start = async (listener?: string) => {
    const runtimeDir = `${base}/${randomBytes(12).toString("hex")}`;
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);
    await cp(launcherPath, `${runtimeDir}/qiyan-app-server-launcher.sh`);
    await chmod(`${runtimeDir}/qiyan-app-server-launcher.sh`, 0o700);
    t.after(async () => {
      await runBoundedProcess("tmux", ["-S", `${runtimeDir}/tmux.sock`, "-f", "/dev/null", "kill-server"],
        { timeoutMs: 10_000, maxOutputBytes: 4096 }).catch(() => undefined);
      await rm(runtimeDir, { recursive: true, force: true });
    });
    const argument = encodeRemoteArgument(JSON.stringify({
      runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit", shell,
      token: randomBytes(16).toString("hex"), ...(listener === undefined ? {} : { listener }),
    }));
    return {
      runtimeDir,
      run: runBoundedProcess("env", [`PATH=${bin}:${process.env.PATH ?? ""}`,
        process.execPath, `${runtimeDir}/qiyan-ssh-helper.mjs`, "start", argument],
        { timeoutMs: 90_000, maxOutputBytes: 64 * 1024 }),
    };
  };

  const asked = await start("ws");
  const result = parseRemoteHelperResponse<{ identity: { pid: number }; token?: string }>((await asked.run).stdout, "start");
  assert.match(result.token ?? "", /^[a-f0-9]{64}$/u, "the generation is authenticated and its token comes back");
  assert.equal((await stat(`${asked.runtimeDir}/app-server.token`)).mode & 0o777, 0o600);
  const descriptors = await runBoundedProcess("sh", ["-c",
    `ls -l /proc/${result.identity.pid}/fd 2>/dev/null | grep -c socket`], { timeoutMs: 10_000, maxOutputBytes: 4096 });
  assert.ok(Number(descriptors.stdout.toString("utf8").trim()) > 0, "and it is the recorded process holding the listener");

  // Unasked, a stalled boot stays unix and fails as before. `start` runs in the channel that
  // creates the app-server, where codex's daemon socket is always visible, so it can never see a
  // redirect and must never invent one.
  const unasked = await start();
  await assert.rejects(unasked.run, (error: unknown) =>
    error instanceof Error && /runtime did not become healthy/u.test(error.message));
  assert.equal(await stat(`${unasked.runtimeDir}/app-server.token`).then(() => true).catch(() => false), false);
  await assert.rejects((await start("sideways")).run);
});

test("inspect reports a redirected socket, which only a later channel can see", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);
  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", `${runtimeDir}/tmux.sock`, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });

  // Alive and serving — from its own channel. This is the shape that makes the endpoint
  // unreachable forever, and the one unservingSupervisor can never reclaim, because the server is
  // not dead.
  const token = "f".repeat(32);
  const alive = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: token } });
  t.after(() => { try { process.kill(alive.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const raw = readFileSync(`/proc/${alive.pid}/stat`, "utf8");
  const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/u);
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify({
    kind: "ssh", token, pid: alive.pid, linuxStartTime: fields[19], processGroupId: Number(fields[2]),
  }), { mode: 0o600 });

  const inspect = async () => {
    const argument = encodeRemoteArgument(JSON.stringify({ runtimeDir, session, tmuxMode: "explicit" }));
    const run = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "inspect", argument],
      { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
    return parseRemoteHelperResponse<{ status: string; serverAlive?: boolean; socketRedirected?: boolean }>(run.stdout, "inspect");
  };

  // No socket yet is an ordinary boot, not a redirect.
  assert.equal((await inspect()).socketRedirected, undefined, "an absent socket is not evidence of anything");

  await symlink(`/tmp/codex-daemon-${uid}/${"b".repeat(64)}`, `${runtimeDir}/app-server.sock`);
  const redirected = await inspect();
  assert.equal(redirected.status, "unhealthy");
  assert.equal(redirected.serverAlive, true, "the server is alive, which is exactly why nothing else can reclaim it");
  assert.equal(redirected.socketRedirected, true);

  // A link of the same shape whose target resolves is the shared-/tmp host, where everything works.
  await rm(`${runtimeDir}/app-server.sock`);
  await mkdir(`/tmp/codex-daemon-${uid}`, { recursive: true, mode: 0o700 });
  const target = `/tmp/codex-daemon-${uid}/${"c".repeat(64)}`;
  await writeFile(target, "", { mode: 0o600 });
  t.after(() => rm(target, { force: true }));
  await symlink(target, `${runtimeDir}/app-server.sock`);
  assert.equal((await inspect()).socketRedirected, undefined, "a link that resolves is not a redirect");
});

test("a forced stop destroys by location, reports what it killed, and never refuses", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-${runtimeDir.slice(-24)}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);
  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", `${runtimeDir}/tmux.sock`, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });

  const stop = async (extra: Record<string, unknown>) => {
    const argument = encodeRemoteArgument(JSON.stringify({ runtimeDir, session, tmuxMode: "explicit", ...extra }));
    const run = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop", argument],
      { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });
    return parseRemoteHelperResponse<{
      stopped: boolean; destroyedIdentity: unknown; survivors?: unknown; serverSurvived?: boolean;
    }>(run.stdout, "stop");
  };
  const identityOf = (pid: number, token: string) => {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/u);
    return { kind: "ssh", token, pid, linuxStartTime: fields[19], processGroupId: Number(fields[2]) };
  };

  // 1. No identity at all — the case force exists for, and the one an identity-addressed stop can
  // only answer "I don't know" to.
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  const bare = await stop({ force: true });
  assert.equal(bare.stopped, true);
  assert.equal(bare.destroyedIdentity, null);
  // Never 0: there was nothing to signal from, and a zero would read as "clean" when it means
  // "did not look".
  assert.match(String(bare.survivors), /unknown/u);
  assert.equal(await tmux("has-session", "-t", session).then(() => true).catch(() => false), false, "the session is gone");

  // 2. An identity that does NOT match what the caller expects. Unforced this is
  // "runtime identity cannot be proven"; forced it is simply destroyed, and reported.
  const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: "c".repeat(32) } });
  t.after(() => { try { process.kill(victim.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const identity = identityOf(victim.pid!, "c".repeat(32));
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify(identity), { mode: 0o600 });
  await writeFile(`${runtimeDir}/app-server.token`, `${"d".repeat(64)}\n`, { mode: 0o600 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");

  const mismatched = { ...identity, token: "f".repeat(32) };
  await assert.rejects(stop({ expected: mismatched }), /identity cannot be proven/u);
  const destroyed = await stop({ force: true, expected: mismatched });
  assert.equal(destroyed.stopped, true);
  assert.deepEqual(destroyed.destroyedIdentity, identity, "a force says what it killed");
  for (const file of ["identity.json", "app-server.token", "app-server.sock"]) {
    assert.equal(await stat(`${runtimeDir}/${file}`).then(() => true).catch(() => false), false, `${file} removed`);
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await runBoundedProcess("sh", ["-c", `kill -0 ${victim.pid} 2>/dev/null && echo alive || echo gone`],
    { timeoutMs: 5_000, maxOutputBytes: 1024 }).then((r) => r.stdout.toString().trim()), "gone");
});

// The remote Claude host is the same shape with different names, and it had none of this: force
// was accepted by the client, sent over the wire, and then refused by the helper on an identity
// proof it never checked `force` against -- so a forced restart of a remote Claude endpoint could
// not work at all.
test("a forced stop of a Claude host destroys by location and never refuses", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  const session = `qiyan-claude-${randomBytes(6).toString("hex")}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);
  const tmux = (...args: string[]) => runBoundedProcess("tmux", ["-S", `${runtimeDir}/tmux.sock`, "-f", "/dev/null", ...args],
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  t.after(async () => { await tmux("kill-server").catch(() => undefined); });

  const stop = async (extra: Record<string, unknown>) => {
    const argument = encodeRemoteArgument(JSON.stringify({ runtimeDir, session, tmuxMode: "explicit", ...extra }));
    const run = await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop-claude-host", argument],
      { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });
    return parseRemoteHelperResponse<{
      stopped: boolean; destroyedIdentity: unknown; survivors?: unknown; serverSurvived?: boolean;
    }>(run.stdout, "stop-claude-host");
  };

  // No identity file at all: the case force exists for, and the one the proof can only answer
  // "cannot be proven" to.
  await tmux("new-session", "-d", "-s", session, "sleep 600");
  await assert.rejects(stop({ expected: { kind: "ssh", token: "a".repeat(32), pid: 1, linuxStartTime: "1", processGroupId: 1 } }),
    /Claude host identity cannot be proven/u);
  const bare = await stop({ force: true });
  assert.equal(bare.stopped, true);
  assert.equal(bare.destroyedIdentity, null);
  assert.match(String(bare.survivors), /unknown/u);
  assert.equal(await tmux("has-session", "-t", session).then(() => true).catch(() => false), false, "the session is gone");

  // An identity that does not match what the caller expects. Unforced this refuses; forced it is
  // destroyed, reported, and its files removed.
  const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: "c".repeat(32) } });
  t.after(() => { try { process.kill(victim.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const raw = readFileSync(`/proc/${victim.pid}/stat`, "utf8");
  const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/u);
  const identity = { kind: "ssh", token: "c".repeat(32), pid: victim.pid!, linuxStartTime: fields[19], processGroupId: Number(fields[2]) };
  await writeFile(`${runtimeDir}/claude-host-identity.json`, JSON.stringify(identity), { mode: 0o600 });
  await tmux("new-session", "-d", "-s", session, "sleep 600");

  const mismatched = { ...identity, token: "f".repeat(32) };
  await assert.rejects(stop({ expected: mismatched }), /Claude host identity cannot be proven/u);
  const destroyed = await stop({ force: true, expected: mismatched });
  assert.equal(destroyed.stopped, true);
  assert.deepEqual(destroyed.destroyedIdentity, identity, "a force says what it killed");
  assert.equal(await stat(`${runtimeDir}/claude-host-identity.json`).then(() => true).catch(() => false), false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await runBoundedProcess("sh", ["-c", `kill -0 ${victim.pid} 2>/dev/null && echo alive || echo gone`],
    { timeoutMs: 5_000, maxOutputBytes: 1024 }).then((r) => r.stdout.toString().trim()), "gone");
});

test("a forced stop never signals a process group carrying a foreign token", async (t) => {
  const uid = process.getuid?.();
  assert.ok(uid);
  const runtimeDir = `/tmp/qiyan-${uid}/${randomBytes(12).toString("hex")}`;
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await cp(helperPath, `${runtimeDir}/qiyan-ssh-helper.mjs`);

  // A process that is NOT ours, recorded under a pgid we claim. Force is permission to destroy this
  // endpoint's runtime, never permission to signal strangers — on a login node with hundreds of
  // users a recycled pgid is the difference between a reclaim and an outage.
  const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore", env: { ...process.env, QIYAN_RUNTIME_TOKEN: "e".repeat(32) } });
  t.after(() => { try { process.kill(stranger.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const raw = readFileSync(`/proc/${stranger.pid}/stat`, "utf8");
  const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/u);
  await writeFile(`${runtimeDir}/identity.json`, JSON.stringify({
    kind: "ssh", token: "a".repeat(32), pid: stranger.pid, linuxStartTime: fields[19], processGroupId: Number(fields[2]),
  }), { mode: 0o600 });

  const argument = encodeRemoteArgument(JSON.stringify({
    runtimeDir, session: `qiyan-${runtimeDir.slice(-24)}`, tmuxMode: "explicit", force: true,
  }));
  await runBoundedProcess(process.execPath, [`${runtimeDir}/qiyan-ssh-helper.mjs`, "stop", argument],
    { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await runBoundedProcess("sh", ["-c", `kill -0 ${stranger.pid} 2>/dev/null && echo alive || echo gone`],
    { timeoutMs: 5_000, maxOutputBytes: 1024 }).then((r) => r.stdout.toString().trim()), "alive",
    "a token we do not own is never signalled, even under force");
});
