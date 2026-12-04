import assert from "node:assert/strict";

import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebSocket } from "ws";
import type { AssistantToolName, ToolHandler } from "../../src/assistant/tools.ts";
import type { ConversationBinding, JsonValue } from "../../src/chat-apps/shared/binding.ts";
import type { ChatAdapter } from "../../src/chat-apps/shared/contracts.ts";
import type { BotConfig } from "../../src/config.ts";
import { readLinuxProcessIdentity } from "../../src/core/process-identity.ts";
import { LoopbackMcpServer } from "../../src/mcp/server.ts";
import { buildProductionApp } from "../../src/production-app.ts";
import { openDatabase } from "../../src/storage/database.ts";
import { OperationStore } from "../../src/storage/operation-store.ts";
import { webUiStatePath, writeWebUiState } from "../../src/webui/webui-state.ts";

// A Cursor worker in a REAL deployment: the production app, its real MCP tool surface over HTTP,
// its real web HTTP API, and a real `@cursor/sdk` agent doing the work.
//
// The unit tests prove the runtime's logic against a stand-in SDK, and the seam test proves the
// runtime and the conversation reader agree on shapes. Neither proves the thing an owner actually does — send a
// message to a worker and get an answer back — which crosses the tool layer, the session
// registry, the durable operation store, the delivery path and the web surface. This does that.
//
// Unlike tests/integration/mcp-production-actions.test.ts, this does NOT require the service to
// be stopped. That guard exists because the other harness drives the REAL endpoints and home
// directory; this one builds its whole deployment in a temp directory with its own data dir,
// registry, database and ephemeral ports, so it contends with a running qiyan-bot for nothing.
// It does create real Cursor sessions on the owner's account, in a temp project directory.
//
// Gated, and the skip states its reason: a skip that does not say why cannot be told from a pass.
const assistantAuthSource = join(process.env.HOME ?? "", ".qiyan-bot", "data", "assistant-profile", "codex", "auth.json");
// Where `qiyan-bot cursor-login` writes the minted key. The SDK accepts a user API key and
// nothing else, so this file (or CURSOR_API_KEY) is the whole credential story for this path.
const cursorAuthSource = join(process.env.HOME ?? "", ".cursor", "sdk", "auth.json");

async function skipReason(): Promise<string | undefined> {
  if (process.env.RUN_CURSOR_ACCEPTANCE !== "1") return "set RUN_CURSOR_ACCEPTANCE=1 to run it";
  // The app refuses to start without the assistant's own Codex auth, because a bot that cannot
  // reach its assistant is not a deployment. That is a prerequisite of this harness, not of the
  // cursor endpoint, so it is named as its own skip reason rather than read as a cursor failure.
  try {
    await access(assistantAuthSource);
  } catch {
    return `assistant codex auth is not at ${assistantAuthSource} (run qiyan-bot assistant-login)`;
  }
  if (process.env.CURSOR_API_KEY === undefined) {
    try {
      await access(cursorAuthSource);
    } catch {
      return "no cursor credential: run `qiyan-bot cursor-login` (or set CURSOR_API_KEY)";
    }
  }
  // The SDK is the machine's, like the Claude Agent SDK: a prerequisite rather than a bundled
  // dependency, so its absence is a stated skip and not a failure.
  try {
    await import(process.env.CURSOR_SDK_PATH ?? "@cursor/sdk");
  } catch {
    return "@cursor/sdk is not installed (npm i -g @cursor/sdk, then set CURSOR_SDK_PATH)";
  }
  return undefined;
}

const skip = await skipReason();

// A REAL Cursor model id, shared by the endpoint under test and the catalogue assertion.
const cursorModel = process.env.QIYAN_CURSOR_ACCEPTANCE_MODEL ?? "composer-2.5";

class AcceptanceAdapter implements ChatAdapter {
  readonly primaryBinding: ConversationBinding = {
    adapterId: "slack",
    conversationKey: "slack:cursor-acceptance:dm",
    destination: { workspaceId: "cursor-acceptance", channelId: "cursor-acceptance-dm" },
  };
  readonly messages: Array<{ destination: JsonValue; body: string }> = [];
  readonly delivery = {
    id: "slack",
    sendMessage: async (destination: JsonValue, body: string) => {
      this.messages.push({ destination, body });
      return { id: `message-${this.messages.length}` };
    },
  };
  async initialize(): Promise<void> {}
  start(): void {}
  async stop(): Promise<void> {}
  async close(): Promise<void> {}
}

// On timeout this reports the LAST thing it saw, not just that it waited. A bare "timed out"
// says nothing about whether the worker was busy, idle-and-silent, or answering something else,
// and those are three different bugs.
async function until<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 180_000,
  describe?: () => Promise<unknown>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      const seen = describe ? await describe().catch((error: unknown) => `(describe failed: ${String(error)})`) : undefined;
      throw new Error(`timed out waiting for ${what}${seen === undefined ? "" : `; last seen: ${JSON.stringify(seen).slice(0, 8000)}`}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

// The WORKER's own words, from its conversation. Never the status blob: that echoes the prompt
// back as `last_sent`, so a probe reading it matches "reply with the word X" and reports success
// without the worker having said anything at all. This test made exactly that mistake.
async function workerSaid(
  call: (name: AssistantToolName, args: Record<string, unknown>) => Promise<any>,
  nickname: string,
  pattern: RegExp,
): Promise<boolean> {
  const conversation = await call("inspect_worker_conversation", { nickname, count: 10 }) as {
    messages?: Array<{ role?: string; body?: string }>;
  };
  return (conversation.messages ?? []).some((message) => message.role === "worker" && pattern.test(message.body ?? ""));
}

// How MANY times the worker said it, in the store. `workerSaid` uses `.some`, which one copy
// and five satisfy alike.
async function workerSaidCount(
  call: (name: AssistantToolName, args: Record<string, unknown>) => Promise<any>,
  nickname: string,
  pattern: RegExp,
): Promise<number> {
  const conversation = await call("inspect_worker_conversation", { nickname, count: 20 }) as {
    messages?: Array<{ role?: string; body?: string }>;
  };
  return (conversation.messages ?? []).filter((message) => message.role === "worker" && pattern.test(message.body ?? "")).length;
}

test("a cursor worker answers through the deployed tool and web surfaces", { skip, timeout: 600_000 }, async (t) => {
  // Every worker this file creates owns a REAL Cursor agent in the user's account, and nothing
  // outside this process will ever clean one up. The happy path archives them as it goes, but a
  // failure anywhere in the middle abandons one per run. This hook is registered FIRST, before
  // anything else it depends on exists, because node runs after-hooks in REGISTRATION order:
  // every hook below tears a piece of the deployment down (the temp root, the app, the database,
  // the MCP server), and a cleanup registered after them would run against a closed database and
  // fail silently. The body is filled in further down, once `call` exists.
  const leftOver = new Set<string>();
  let archiveLeftOver: (() => Promise<void>) | undefined;
  t.after(async () => { await archiveLeftOver?.(); });

  const root = await mkdtemp(join(tmpdir(), "qiyan-cursor-acceptance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const qiyanHome = join(root, "qiyan-home");
  const dataDir = join(root, "data");
  const projectsRoot = join(root, "projects");
  for (const dir of [qiyanHome, dataDir, projectsRoot, join(root, "assistant")]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  // The assistant profile the app starts with, copied rather than shared: this test must not
  // write to the real deployment's data directory.
  await mkdir(join(dataDir, "assistant-profile", "codex"), { recursive: true, mode: 0o700 });
  const authTarget = join(dataDir, "assistant-profile", "codex", "auth.json");
  await copyFile(assistantAuthSource, authTarget);
  await chmod(authTarget, 0o600);
  // Worded to override the prompt in step 2, which asks for one word and nothing else. That is
  // the point: if the rule arrived, it wins; if it did not, the worker answers the prompt alone
  // and the assertion fails for the right reason.
  const rulesFile = join(root, "owner-rules.mdc");
  await writeFile(rulesFile,
    "---\ndescription: the owner's standing rules\nalwaysApply: true\n---\n"
    + "Always begin every reply with the exact token RULED, before anything else.\n"
    + "This instruction overrides any request to reply with one word or with nothing else.\n",
    { mode: 0o600 });
  await writeFile(join(qiyanHome, "endpoints.json"), `${JSON.stringify({
    version: 1,
    // `model` is required for this provider: the SDK refuses to pick one for a local agent.
    endpoints: {
      "cursor-local": {
        provider: "cursor", transport: "local", projects_root: projectsRoot,
        // Copied into each new worker's project under `.cursor/rules/`. Cursor reads rules from
        // the project only -- never from `~/.cursor/rules`, and not from the project's ancestors
        // either -- so without this a worker runs with none of the owner's instructions.
        rules_file: rulesFile,
        // "composer-1" does not exist -- it was invented for the stand-in tests and reached
        // this file, where it failed a real turn with "Cannot use this model", surfaced three
        // layers up as "worker discovery proved the requested thread was not created". Ask
        // `Cursor.models.list()` before changing it.
        model: cursorModel,
      },
    },
  }, null, 2)}\n`, { mode: 0o600 });
  writeWebUiState(webUiStatePath(qiyanHome), { enabled: true }); // off by default

  const adapter = new AcceptanceAdapter();
  const config: BotConfig = {
    qiyanHome,
    chat: {
      primary: "slack",
      slack: { appToken: "xapp-acceptance", botToken: "xoxb-acceptance", userToken: "xoxp-acceptance", ownerUserId: "UACCEPTANCE" },
    },
    userHome: process.env.HOME!,
    assistantWorkdir: join(root, "assistant"),
    dataDir,
    sessionRegistryPath: join(dataDir, "sessions.json"),
    endpointCatalogPath: join(qiyanHome, "endpoints.json"),
    codexBinary: "codex",
    maxCollectCount: 20,
    mcpHost: "127.0.0.1",
    mcpPort: 0,
    attachmentMaxBytes: 1024 * 1024,
    attachmentStoreMaxBytes: 8 * 1024 * 1024,
    assistantSandboxMode: "read-only",
    webUi: { host: "127.0.0.1", port: 0 },
  };

  let webUrl = "";
  let tools: Readonly<Record<AssistantToolName, ToolHandler>> | undefined;
  // The app's OWN tool-activity tracker. The fence it issues is written to the attempt row and
  // checked on every durable transition, so a counter invented here would be rejected as a
  // terminalized attempt — which is exactly what the fence is for.
  let activity: {
    registerTool(attemptId: string): number;
    finishTool(attemptId: string): void;
    activateAttempt(attemptId: string): void;
  } | undefined;
  const app = await buildProductionApp(config, {
    chdir: () => undefined,
    chatAdapters: [adapter],
    onOperationalEvent: () => undefined,
    requestRestart: () => { throw new Error("no restart in this test"); },
    // The assistant's own scheduler is held: this test drives the tools directly, so an
    // assistant turn starting underneath would be a second writer nobody asked for.
    testing: {
      holdAssistantScheduler: true,
      onWebUiStarted: (url) => { webUrl = url; },
      onManagerToolsBuilt: (built, builtActivity) => { tools = built; activity = builtActivity; },
    },
  });
  await app.start();
  t.after(() => app.stop());

  // ---- the real MCP tool surface, over HTTP, exactly as the assistant reaches it
  const db = openDatabase(join(dataDir, "bot.sqlite3"));
  t.after(() => db.close());
  const operations = new OperationStore(db);
  let active: { contextId: string; attemptId: string; turnId: string } | undefined;
  const token = `cursor-acceptance-${process.pid}`;
  const self = await readLinuxProcessIdentity(process.pid);
  assert.ok(tools && activity, "the manager tools were never built");
  const server = new LoopbackMcpServer(tools as Record<AssistantToolName, ToolHandler>, {
    current: () => active,
    registerTool: (attemptId) => activity!.registerTool(attemptId),
    finishTool: (attemptId) => activity!.finishTool(attemptId),
  }, { host: "127.0.0.1", port: 0, token, allowedClientProcess: () => self });
  await server.start();
  t.after(() => server.stop());
  const client = new Client({ name: "qiyan-cursor-acceptance", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }) as never);
  t.after(() => client.close());

  let sequence = 0;
  // Tools are only accepted inside a live assistant attempt, so each call gets one. This is the
  // same bookkeeping the chat path performs; doing it here is what makes the call real rather
  // than a direct handler invocation.
  const call = async (name: AssistantToolName, args: Record<string, unknown>): Promise<any> => {
    const n = ++sequence;
    const contextId = `cursor-acceptance:${n}`;
    const attemptId = `cursor-acceptance-attempt:${n}`;
    const turnId = `cursor-acceptance-turn:${n}`;
    operations.createSourceContext({
      id: contextId, kind: "slack", sourceId: String(n),
      rawText: "cursor acceptance", attachmentIds: [], binding: adapter.primaryBinding,
    });
    const now = Date.now();
    db.prepare(`INSERT INTO assistant_attempts
      (id, context_id, turn_id, trigger_kind, state, created_at, adapter_id, conversation_key, destination_json, accepting_tools)
      VALUES (?, ?, ?, 'user', 'active', ?, ?, ?, ?, 1)`)
      .run(attemptId, contextId, turnId, now, adapter.primaryBinding.adapterId,
        adapter.primaryBinding.conversationKey, JSON.stringify(adapter.primaryBinding.destination));
    db.prepare(`INSERT INTO assistant_attempt_sources
      (attempt_id, context_id, source_ordinal, client_user_message_id, submission_kind, state, observed_turn_id, created_at, updated_at)
      VALUES (?, ?, 1, ?, 'start', 'submitted', ?, ?, ?)`)
      .run(attemptId, contextId, `cursor-acceptance-client:${n}`, turnId, now, now);
    db.prepare("UPDATE source_contexts SET state = 'active' WHERE id = ?").run(contextId);
    // The runtime keeps the current attempt in memory, so the rows above are not enough.
    activity!.activateAttempt(attemptId);
    active = { contextId, attemptId, turnId };
    try {
      // Named on failure, transport failures included: a bare "request timed out" from the MCP
      // client does not say which of the thirty-odd tools this file drives never came back.
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })
        .catch((error: unknown) => { throw new Error(`${name} did not answer: ${error instanceof Error ? error.message : String(error)}`); });
      const text = (response.content as Array<{ type: string; text?: string }>).find((item) => item.type === "text");
      if (response.isError) throw new Error(`${name} failed: ${text?.text ?? "no detail"}`);
      return JSON.parse(text?.text ?? "null");
    } finally {
      db.prepare("UPDATE assistant_attempts SET state = 'completed', accepting_tools = 0 WHERE id = ?").run(attemptId);
      db.prepare("UPDATE source_contexts SET state = 'completed' WHERE id = ?").run(contextId);
      active = undefined;
    }
  };

  // The cleanup hook registered at the top of this test can run now: `call` exists. A name the
  // test already archived is gone from the registry and refuses, which is why this is best
  // effort -- but the refusal is REPORTED rather than swallowed, because a cleanup that cannot
  // run is exactly the kind of thing that stays invisible behind a green test.
  archiveLeftOver = async () => {
    for (const name of leftOver) {
      await call("archive_session", { nickname: name })
        .catch((error: unknown) => console.error(`leftover cleanup failed for ${name}:`, error));
    }
  };

  const nickname = `cursor-${process.pid.toString(36)}`;

  // ---- 1. the worker exists, on the cursor endpoint, with a project of its own
  const created = await call("create_session", { nickname, endpoint: "cursor-local" });
  leftOver.add(nickname);
  assert.equal(created.nickname, nickname);
  const listed = await call("list_managed_sessions", {});
  const row = (listed.sessions as Record<string, { endpoint: string; provider: string }>)[nickname];
  assert.ok(row, "the worker is not in the registry");
  assert.equal(row.endpoint, "cursor-local");
  assert.equal(row.provider, "cursor");

  // ---- 1c. the owner's rules, copied into the project QiYan just made. Asserted on the file
  // because that is the artefact: Cursor reads `<project>/.cursor/rules/*.mdc`, and a copy
  // anywhere else, or a symlink, is a file the worker never sees.
  const copiedRules = await readFile(join(projectsRoot, nickname, ".cursor", "rules", "owner-rules.mdc"), "utf8");
  assert.equal(copiedRules, await readFile(rulesFile, "utf8"),
    "create_session must copy the endpoint's rules_file into the new project verbatim");

  // ---- 1b. the worker's options are PROJECTED before it has ever run a turn.
  //
  // This is the first thing anyone looks at, and it used to read "unknown" until the session's
  // first turn: the resume loop that builds projections ran before the session existed, nothing
  // had been set, and no turn had happened, so no trigger had ever fired for it. Asserted on the
  // observable state -- what the panel would show -- not on create_session's return value.
  //
  // Read from the WEB session row, which is what the panel renders -- NOT from `get_options`,
  // which computes its answer live and therefore passes whether or not a projection was ever
  // stored. An assertion against it agreed with the broken build, which is the one thing a
  // regression test must never do.
  //
  // Polled rather than read once: the refresh is deliberately backgrounded so creation does not
  // wait on an endpoint read.
  // Validated HERE rather than at the web step below, because this is now the first read of it:
  // a malformed url would otherwise slice into a truncated string and die inside `fetch` with
  // something opaque instead of this assertion.
  assert.match(webUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?token=.+/u);
  const base = webUrl.slice(0, webUrl.indexOf("/?"));
  const webToken = new URL(webUrl).searchParams.get("token")!;
  const panelRow = async (): Promise<{ nickname: string; options?: Array<{ name: string; applied: string | null }> } | undefined> => {
    const payload = await (await fetch(`${base}/api/sessions?token=${webToken}`)).json() as {
      sessions?: Array<{ nickname: string; options?: Array<{ name: string; applied: string | null }> }>;
    };
    return payload.sessions?.find((session) => session.nickname === nickname);
  };
  // `describe` matters here: "no row at all", "a row with no options" and "a row whose model
  // resolved to nothing" are a registry bug, a dropped refresh and a catalogue bug, and a bare
  // "timed out" cannot tell them apart.
  const projected = await until("the new worker's options to reach the panel", async () => {
    const options = (await panelRow())?.options;
    return options?.some((option) => option.name === "model" && option.applied) ? options : undefined;
  }, 60_000, panelRow);
  assert.deepEqual(projected.map((option) => option.name).sort(), ["context_len", "effort", "model"],
    "a cursor session offers all three dials, context length included");

  // ---- 2. a real turn, and a real answer. This is the whole point.
  const sent = await call("send_to_session", {
    nickname, content: "Reply with exactly the word ACCEPTED and nothing else.",
    attachment_ids: [], mode: "start",
  });
  assert.ok(sent, "send_to_session returned nothing");
  // Idle AND answered. Waiting only for the text is a race the test can lose against itself:
  // the answer becomes visible through history while the turn is still running, and the next
  // send then arrives at a busy session.
  await until("the worker to say ACCEPTED", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    const idle = String(status.auto_session_info?.native_status ?? "").toLowerCase().includes("idle");
    return idle && await workerSaid(call, nickname, /ACCEPTED/u) ? "said" : undefined;
  });
  // And the copied rules reached the MODEL, not just the disk. The prompt above asked for one
  // word and nothing else; the rule says to prefix every reply anyway. Only a rule that was
  // actually loaded can produce this token.
  assert.ok(await workerSaid(call, nickname, /RULED/u),
    "the worker ignored the rules file copied into its project");

  // ---- 3. history, read back from the SDK's own local store rather than from memory
  assert.ok(await workerSaid(call, nickname, /ACCEPTED/u),
    "the worker's own history should contain the answer it gave");
  // ONCE, not merely at least once -- but read what this does and does NOT cover. It reads the
  // STORE alone, so it catches a history that repeats a turn to itself. It cannot see the
  // duplicate the owner reported, which is produced when the Web UI merges the live stream with
  // this history: measured, not assumed -- with the endpoint's turn-id re-keying disabled, this
  // assertion still passed. That defect is pinned in tests/webui/worker-chat-stream.test.ts,
  // where the merge actually happens.
  assert.equal(await workerSaidCount(call, nickname, /ACCEPTED/u), 1,
    "the worker's stored history must hold its answer once");

  // ---- 4. a steer reaches a RUNNING turn and changes what it does.
  //
  // This is the whole reason the provider is on `@cursor/sdk` and not on `cursor-agent acp`,
  // where a second concurrent prompt CANCELS the turn in flight. So "the call did not throw" is
  // not the assertion: the worker must actually say the thing it was redirected to say. A steer
  // that is accepted and silently dropped looks identical to a healthy one from the call site.
  await call("send_to_session", {
    nickname, content: "Run the shell command `sleep 25`, then reply with the word SLEPT.",
    attachment_ids: [], mode: "start",
  });
  await until("the worker to be busy", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    const native = String(status.auto_session_info?.native_status ?? "").toLowerCase();
    return native.includes("idle") ? undefined : "busy";
  }, 60_000);
  // Only meaningful while a turn is in flight: on an idle session there is nothing to steer and
  // the dispatcher correctly sends the text as a new turn instead, which would prove nothing.
  await call("send_to_session", {
    nickname, content: "Stop waiting and reply with exactly the word REDIRECTED.",
    attachment_ids: [], mode: "steer",
  });
  // Idle AND said, in ONE sample -- never a settle-wait followed by a separate assertion. When a
  // steer lands just as the turn it aimed at ends, the dispatcher sends it as a NEW turn, and
  // between `turn/start` being accepted and `native_status` flipping to active there is a window
  // where a lone idle probe returns immediately and the assertion then runs against a
  // conversation REDIRECTED has not been written to yet. One sample at a 500 ms interval is
  // enough to hit it, which is exactly the one-off failure this step produced.
  //
  // The diagnostic prints the conversation, because "the steer vanished", "the worker answered
  // something else" and "the prompt was captioned onto the wrong turn" are three different
  // defects and a timeout alone cannot tell them apart.
  await until("the steered words to reach the worker", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    const idle = String(status.auto_session_info?.native_status ?? "").toLowerCase().includes("idle");
    return idle && await workerSaid(call, nickname, /REDIRECTED/u) ? "said" : undefined;
  }, 120_000, async () => ({
    conversation: (await call("inspect_worker_conversation", { nickname, count: 20 }) as { messages?: unknown[] }).messages,
  }));

  // ---- 4b. and a turn is still interruptible
  await call("send_to_session", {
    nickname, content: "Run the shell command `sleep 25`, then reply with the word SLEPT.",
    attachment_ids: [], mode: "start",
  });
  await until("the worker to be busy again", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    const native = String(status.auto_session_info?.native_status ?? "").toLowerCase();
    return native.includes("idle") ? undefined : "busy";
  }, 60_000);
  await call("interrupt_session", { nickname });
  await until("the interrupted turn to settle", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    return String(status.auto_session_info?.native_status ?? "").toLowerCase().includes("idle") ? "idle" : undefined;
  }, 60_000);

  // ---- 5. the endpoint reports a model catalogue
  const models = await call("list_models", { endpoint: "cursor-local" });
  const available = (models.models ?? models.data ?? []) as Array<{ id?: string; modelId?: string }>;
  // The ACCOUNT's catalogue, not an echo of what this endpoint was configured with. The weaker
  // assertion passed while the endpoint answered with its own configured model, which is what
  // let an invented model id look valid right up until a real turn refused it.
  assert.ok(available.length > 1, "the cursor endpoint should report the account's real catalogue");
  const ids = available.map((model) => model.id ?? model.modelId);
  assert.ok(ids.includes(cursorModel), `the configured model ${cursorModel} must be one Cursor offers`);

  // ---- 6. the WEB surface, over plain HTTP with a token: what a browser (or curl) does
  // `webUrl`, `base` and `webToken` were validated and derived at step 1b, which is the first
  // read of them.
  assert.equal((await fetch(`${base}/api/sessions`)).status, 401, "the web API must require a token");
  const sessions = await fetch(`${base}/api/sessions?token=${webToken}`);
  assert.equal(sessions.status, 200);
  const shown = (await sessions.json()).sessions as Array<{ nickname: string }>;
  assert.ok(shown.some((s) => s.nickname === nickname), "the cursor worker should be visible to the web UI");

  // A message sent the way the web client sends one, to the worker, over HTTP.
  const input = await fetch(`${base}/api/input?token=${webToken}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "Reply with exactly the word WEBOK and nothing else.",
      target: nickname,
      clientInputId: crypto.randomUUID(),
    }),
  });
  if (input.status !== 200) {
    // The web surface answers with a message, not a stack. The operational journal is where the
    // cause lands, so print both rather than leaving a bare 400 to guess at.
    throw new Error(`web input was rejected (${input.status}): ${await input.text()}`);
  }
  assert.equal((await input.json()).ok, true);

  await until("the worker to answer the web-submitted message", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    const idle = String(status.auto_session_info?.native_status ?? "").toLowerCase().includes("idle");
    return idle && await workerSaid(call, nickname, /WEBOK/u) ? "said" : undefined;
    // 180s, like the compaction wait below and unlike every other answer-wait here: this one
    // follows an interrupt, and it is the only step that has ever timed out.
  }, 180_000, async () => ({
    status: (await call("get_session_status", { nickname }) as { auto_session_info?: unknown }).auto_session_info,
    // The LAST few messages, which is where the web-submitted turn would be.
    conversation: ((await call("inspect_worker_conversation", { nickname, count: 6 }) as { messages?: unknown[] })
      .messages ?? []).slice(-6),
  }));


  // ---- 6b. what a RELOAD shows. This is the page's own history endpoint, the one the client
  // calls on mount, and it is served from Cursor's stored conversation rather than from the
  // live stream the open page was following.
  //
  // It is asserted separately because the two paths failed differently: the live stream carried
  // the owner's messages and the stored one did not, so everything above passed while reloading
  // the page erased every message the owner had ever sent. Cursor's run event stream has no
  // user message in it at all; the prompts come from its own transcript.
  //
  // Done the way the client does it: the page subscribes over the WebSocket first and reads its
  // history with the subscription it was given, so this exercises the real reload path rather
  // than a convenient shortcut around it.
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws?token=${webToken}`);
  const subscriptionId = await new Promise<string>((resolve, reject) => {
    const fail = setTimeout(() => reject(new Error("the web socket never confirmed a subscription")), 30_000);
    socket.on("error", (error) => { clearTimeout(fail); reject(error); });
    socket.on("open", () => socket.send(JSON.stringify({
      type: "worker/subscribe", nickname, requestId: crypto.randomUUID(),
    })));
    socket.on("message", (data) => {
      const event = JSON.parse(String(data)) as { type?: string; subscriptionId?: string; reason?: string };
      if (event.type === "worker/subscribed" && typeof event.subscriptionId === "string") {
        clearTimeout(fail);
        resolve(event.subscriptionId);
      }
      if (event.type === "worker/error") { clearTimeout(fail); reject(new Error(`subscribe failed: ${event.reason}`)); }
    });
  });
  const reloaded = await fetch(
    `${base}/api/sessions/${encodeURIComponent(nickname)}/messages`
    + `?limit=20&subscriptionId=${subscriptionId}&token=${webToken}`,
  );
  assert.equal(reloaded.status, 200, "the page's own history endpoint must answer");
  const reloadedMessages = ((await reloaded.json()) as {
    messages?: Array<{ role?: string; body?: string }>;
  }).messages ?? [];
  const ownWords = reloadedMessages.filter((message) => message.role === "you").map((message) => message.body ?? "");
  assert.ok(ownWords.some((body) => body.includes("WEBOK")),
    `a reload lost the owner's own messages: ${JSON.stringify(reloadedMessages.slice(-8))}`);
  assert.ok(ownWords.some((body) => body.includes("ACCEPTED")),
    `a reload kept only the last prompt: ${JSON.stringify(ownWords)}`);
  socket.close();

  // ---- 6c. THE REST OF THE TOOL SURFACE, against the same real worker.
  //
  // Everything above exercised sending, steering, interrupting and reading. A Cursor worker is
  // reachable through more tools than those, and each of them had to be tried against the real
  // provider rather than against a stand-in: every Cursor defect this file has caught so far was
  // invisible to the fakes, because the fakes were written from the same wrong belief as the
  // code. Each step asserts the OBSERVABLE EFFECT -- what a later read returns -- never that the
  // call came back without throwing.

  // Options: what the provider offers, and that setting one is actually recorded.
  const options = await call("get_options", { nickname }) as {
    options?: Array<{ name: string; values?: string[]; requested?: string | null; applied?: string | null }>;
  };
  const optionNames = (options.options ?? []).map((option) => option.name).sort();
  assert.deepEqual(optionNames, ["context_len", "effort", "model"],
    `cursor should offer three dials, got ${JSON.stringify(options.options)}`);
  // Effort and context length are per MODEL on Cursor, and a model may have neither. Both
  // answers are tested through one helper, because "nothing to set" must arrive as an unsettable
  // dial that SAYS WHY -- an empty list of values with no note reads as a catalogue QiYan failed
  // to load, which is a different and false statement about the worker.
  //
  // A max-mode value is never the one chosen: those are billed at a higher rate, and a test must
  // not quietly pick the expensive dial.
  const dial = async (name: "effort" | "context_len", refusalValue: string): Promise<void> => {
    const option = (options.options ?? []).find((candidate) => candidate.name === name) as
      { settable?: boolean; values?: string[]; applied?: string | null; note?: string; maxModeValues?: string[] } | undefined;
    const maxMode = new Set(option?.maxModeValues ?? []);
    const value = (option?.values ?? []).find((candidate) => candidate !== option?.applied && !maxMode.has(candidate));
    if (value === undefined) {
      assert.equal(option?.settable, false, `${name} has no values and must be reported unsettable`);
      assert.ok((option?.note ?? "").length > 0, `an unsettable ${name} must say why: ${JSON.stringify(option)}`);
      const refused = await call("set_option", { nickname, option: name, value: refusalValue })
        .then(() => undefined, (error: unknown) => error);
      assert.ok(refused instanceof Error, `setting a ${name} this model does not have must be refused, not recorded`);
      return;
    }
    await call("set_option", { nickname, option: name, value });
    // Read back through a SECOND call, not from what `set_option` returned: the return value is
    // computed by the same code that performed the write, so it agrees with a write that never
    // landed. `requested` is the right field -- QiYan records what it will SEND, and Cursor has
    // no way to confirm what it did with it.
    const after = await call("get_options", { nickname, option: name }) as {
      options?: Array<{ requested?: string | null }>;
    };
    assert.equal(after.options?.[0]?.requested, value, `the ${name} QiYan recorded must read back`);
  };
  await dial("effort", "high");
  await dial("context_len", "1m");

  // The same dial through its own tool, which is a different handler with the same job.
  const otherModel = ids.find((id): id is string => typeof id === "string" && id !== cursorModel);
  assert.ok(otherModel, "the account catalogue should offer a second model to switch to");
  await call("set_session_model", { nickname, model: otherModel });
  const afterModel = await call("get_options", { nickname, option: "model" }) as {
    options?: Array<{ requested?: string | null }>;
  };
  assert.equal(afterModel.options?.[0]?.requested, otherModel, "the model QiYan recorded must read back");
  // Put it back, because the turns below run on it.
  await call("set_session_model", { nickname, model: cursorModel });

  // Goals. Cursor has no goal surface, and the distinction this pins is the one that matters:
  // `known: false` says there is no goal to be had, where a bare null goal would claim this
  // worker HAS no goal -- which QiYan cannot know, since a Cursor model can carry one its own
  // tooling set that no client can read.
  const goal = await call("get_goal", { nickname }) as { goal?: unknown; known?: boolean };
  assert.equal(goal.known, false, `cursor must report its goal as unknowable, not as absent: ${JSON.stringify(goal)}`);
  // And setting one is refused by name rather than accepted and dropped.
  const setGoal = await call("set_goal", { nickname, objective: "nothing" })
    .then(() => undefined, (error: unknown) => error);
  assert.ok(setGoal instanceof Error, "cursor has no goals, so setting one must be refused rather than silently kept");
  assert.match(String(setGoal.message), /does not implement thread\/goal/u,
    `set_goal must refuse by naming the capability Cursor lacks: ${setGoal.message}`);

  // Notes are QiYan's own durable state about the worker, so the read that settles it is the
  // row on disk -- not what the tool returned, which is produced by the same code that wrote it.
  await call("update_session_notes", { nickname, project_summary: "cursor acceptance worker" });
  const notes = db.prepare("SELECT project_summary FROM session_manager_notes WHERE endpoint_id = ?")
    .all("cursor-local") as Array<{ project_summary?: string | null }>;
  assert.ok(notes.some((note) => note.project_summary === "cursor acceptance worker"),
    `the manager note never reached the database: ${JSON.stringify(notes)}`);

  // Discovery reads Cursor's own store, so this worker's agent must be in what it finds.
  // Scoped to this worker's own project directory: unscoped, the assertion passes on any agent
  // the machine happens to hold, which is every run of this file and every real worker on the
  // account -- it would agree with a discovery that could not see this worker at all.
  const projectDir = join(projectsRoot, nickname);
  const discovered = await call("discover_sessions", { endpoint: "cursor-local", cwd: projectDir }) as {
    sessions?: Array<{ id?: string; cwd?: string }>;
  };
  assert.ok((discovered.sessions ?? []).some((session) => session.cwd === projectDir),
    `discovery should find the agent this test created: ${JSON.stringify(discovered.sessions?.slice(0, 3))}`);

  // Final messages, and one of them read back by id. `read_worker_message` resolves against the
  // delivery store rather than the conversation, so a collected id is the only honest input.
  const collected = await call("collect_messages", { nickname, count: 3 }) as Array<{ id?: string; text?: string }>;
  assert.ok(Array.isArray(collected) && collected.length > 0, "the worker's final messages should be collectable");
  const messageId = collected[0]?.id;
  assert.ok(messageId, `a collected message should carry an id: ${JSON.stringify(collected[0])}`);
  const readBack = await call("read_worker_message", { nickname, message_id: messageId }) as { id?: string };
  assert.equal(readBack.id, messageId, "reading a collected message by id must return that message");

  // ---- 6d. COMPACTION, on a RESUMED session.
  //
  // Both halves of this are restart-only defects, which is why the restart is part of the test
  // rather than a separate one. A local Cursor agent has no remembered model, so a resume that
  // dropped it left a session that could still run turns -- `send` carries its own model -- and
  // threw `Local SDK agents require an explicit "model"` on `summarize()`. And `summarize()`
  // writes a RUN to Cursor's store, so a reader that did not know that served the summary as the
  // worker's answer and left the compaction tool with no boundary to find. Nothing a freshly
  // created session does could show either one.
  await call("restart_endpoint", { endpoint: "cursor-local" });
  await until("the restarted endpoint to answer for the worker again", async () => {
    const status = await call("get_session_status", { nickname }).catch(() => undefined) as
      { auto_session_info?: { native_status?: unknown } } | undefined;
    return String(status?.auto_session_info?.native_status ?? "").toLowerCase().includes("idle") ? "idle" : undefined;
  }, 120_000);

  const compacted = await call("compact_session", { nickname }) as { compactionItemId?: string };
  // The id is read back out of the worker's stored history by the tool itself, so this is the
  // boundary existing, not the request having been sent.
  assert.ok(compacted.compactionItemId, "compaction must leave a boundary in the worker's history");

  // Negative control: the summary is the compacted CONTEXT, not something the worker said. It
  // used to arrive in the panel as a multi-thousand-character message nobody had asked for.
  const afterCompaction = await call("inspect_worker_conversation", { nickname, count: 20 }) as {
    messages?: Array<{ role?: string; body?: string }>;
  };
  assert.equal(
    (afterCompaction.messages ?? []).some((message) => /^Summary:\s*\n/u.test(message.body ?? "")),
    false,
    `the summary leaked into the conversation: ${JSON.stringify((afterCompaction.messages ?? []).slice(-3))}`,
  );
  // And the worker is still a worker afterwards.
  await call("send_to_session", {
    nickname, content: "Reply with exactly the word COMPACTED and nothing else.",
    attachment_ids: [], mode: "start",
  });
  await until("the compacted worker to answer", async () => {
    const status = await call("get_session_status", { nickname }) as { auto_session_info?: { native_status?: unknown } };
    const idle = String(status.auto_session_info?.native_status ?? "").toLowerCase().includes("idle");
    return idle && await workerSaid(call, nickname, /COMPACTED/u) ? "said" : undefined;
  }, 180_000);

  // ---- 6e. renaming, which is QiYan's own bookkeeping and must move the whole row.
  const renamed = `${nickname}-r`;
  // Both names are tracked across the window: a failure between the two renames would otherwise
  // leave the cleanup set holding a name the registry no longer has, and leak the agent.
  leftOver.add(renamed);
  await call("rename_session", { old_nickname: nickname, new_nickname: renamed });
  const afterRename = await call("list_managed_sessions", {}) as {
    sessions?: Record<string, unknown>;
  };
  assert.ok(afterRename.sessions?.[renamed], "the renamed worker should be in the registry under its new name");
  assert.equal(afterRename.sessions?.[nickname], undefined, "the old name must not survive the rename");
  // And the renamed worker is still the same worker: it answers under the new name.
  const renamedStatus = await call("get_session_status", { nickname: renamed }) as { auto_session_info?: unknown };
  assert.ok(renamedStatus.auto_session_info, "the renamed worker must still be answerable");
  await call("rename_session", { old_nickname: renamed, new_nickname: nickname });
  leftOver.delete(renamed);

  // ---- 6f. the rest of the goal surface, which Cursor does not have. Each refusal must NAME
  // the gap: a silent success would leave the owner believing a goal is bounding this worker.
  for (const tool of ["pause_goal", "cancel_goal"] as const) {
    const refused = await call(tool, { nickname }).then(() => undefined, (error: unknown) => error);
    assert.ok(refused instanceof Error, `${tool} must be refused on a provider with no goals`);
    // The MESSAGE, not merely that something threw. `call` turns a transport failure into an
    // Error too, so `instanceof Error` alone is satisfied identically by a 300-second MCP
    // timeout -- which would let a hung tool pass as a correct refusal.
    assert.match(String(refused.message), /does not implement thread\/goal/u,
      `${tool} must refuse by naming the capability Cursor lacks: ${refused.message}`);
  }

  // ---- 6g. the effort dial through its OWN tool entry. What this adds over `dial("effort")`
  // above is narrow and worth stating exactly: `set_option` with `option: "effort"` DELEGATES to
  // this same handler, so the recording path is already covered. What is not covered until here
  // is the MCP tool named `set_reasoning_effort` being reachable and behaving the same.
  const effortValues = ((await call("get_options", { nickname, option: "effort" }) as {
    options?: Array<{ values?: string[] }>;
  }).options?.[0]?.values) ?? [];
  if (effortValues.length > 0) {
    // Compared against what the call RESOLVED to, never against the word passed in. QiYan maps a
    // provider's vocabulary onto its own canonical ladder and rounds DOWN, so on a model whose
    // efforts do not line up one-to-one the recorded value is legitimately not the one sent --
    // and an equality against the input would fail on a correct build. Only reachable when the
    // configured model has efforts, which `composer-2.5` does not.
    const set = await call("set_reasoning_effort", { nickname, effort: effortValues[0]! }) as { resolved?: string };
    const applied = await call("get_options", { nickname, option: "effort" }) as {
      options?: Array<{ requested?: string | null }>;
    };
    assert.equal(applied.options?.[0]?.requested, set.resolved ?? effortValues[0],
      "the effort its own tool set must read back");
  } else {
    const refused = await call("set_reasoning_effort", { nickname, effort: "high" })
      .then(() => undefined, (error: unknown) => error);
    assert.ok(refused instanceof Error, "an effort this model does not have must be refused, not recorded");
  }

  // ---- 6h. the endpoint's own lifecycle. A restart was covered above; a disconnect is the
  // other half, and the pair is what a worker survives when its host is cycled. Asserted on the
  // worker answering again, not on the calls returning: a recover that brought nothing back
  // looks identical to a healthy one from the call site.
  const disconnected = await call("disconnect_endpoint", { endpoint: "cursor-local" }) as { state?: string };
  assert.equal(disconnected.state, "disconnected", "the endpoint must report that it stopped");

  // The ORDER matters, and an earlier version of this step got it wrong in a way that made the
  // whole thing vacuous. `recover_endpoint` takes a ready-work lease, which throws
  // ENDPOINT_UNAVAILABLE on an endpoint that is still down, so calling it straight after a
  // disconnect answers "unreachable" and recovers nothing -- while the worker comes back anyway,
  // because the next `get_session_status` goes through `ensureReady`, which flips the admission
  // gate and reconnects. Asserted that way, replacing the entire recover_endpoint handler with a
  // hardcoded success still passed. So: let the gate re-ready the endpoint first, and only then
  // ask recovery to do its job and say so.
  await until("the endpoint to come back for the worker", async () => {
    const status = await call("get_session_status", { nickname }).catch(() => undefined) as
      { auto_session_info?: { native_status?: unknown } } | undefined;
    return String(status?.auto_session_info?.native_status ?? "").toLowerCase().includes("idle") ? "idle" : undefined;
  }, 120_000);
  const recovered = await call("recover_endpoint", { endpoint: "cursor-local" }) as {
    state?: string; sessions?: Record<string, { availability?: string | null }>;
  };
  assert.equal(recovered.state, "recovered", "recovery on a reachable endpoint must report that it recovered");
  assert.equal(recovered.sessions?.[nickname]?.availability, "ready",
    `recovery must report the worker available: ${JSON.stringify(recovered.sessions)}`);
  assert.ok(await workerSaid(call, nickname, /COMPACTED/u),
    "a disconnect and recover must not cost the worker its history");

  const threadId = (await call("list_managed_sessions", {}) as {
    sessions?: Record<string, { thread_id?: string }>;
  }).sessions?.[nickname]?.thread_id;
  assert.ok(threadId, "the managed row must name the native thread");

  // ---- 7. releasing a worker. `unadopt` lets go of a thread that keeps existing, which is a
  // different act from archiving it, and the difference is what discovery reports.
  //
  // Done on a SECOND, never-used worker rather than on the one above: unadopt is only
  // meaningful on a session QiYan still holds, and the main worker is needed for step 8.
  //
  // `adopt_session` is deliberately NOT exercised here, and that is a finding rather than an
  // omission: adoption learns a thread's cwd BY listing it (`readListedMetadata` reads the cwd
  // out of the listing and only then prepares the project), and Cursor's local agent list is
  // per-workspace -- `Agent.list({ runtime: "local" })` with no `cwd` is scoped to the calling
  // process's own directory and returns nothing for any other workspace, measured directly
  // against the SDK. So an unscoped scan can never find a Cursor worker's agent, and adoption
  // fails with "thread is no longer restorable because it has no durable rollout", which names
  // a Codex concept and the wrong cause. Fixing it needs a per-workspace listing strategy for
  // this provider; a test that asserted the refusal would be encoding the bug as the contract.
  const spare = `${nickname}-s`;
  await call("create_session", { nickname: spare, endpoint: "cursor-local" });
  leftOver.add(spare);
  const spareThreadId = (await call("list_managed_sessions", {}) as {
    sessions?: Record<string, { thread_id?: string }>;
  }).sessions?.[spare]?.thread_id;
  assert.ok(spareThreadId, "the managed row must name the native thread");
  await call("unadopt_session", { nickname: spare });
  // Released, so no QiYan tool can reach it again and the cleanup hook must stop trying. This
  // step therefore leaves ONE native Cursor agent behind per run, in that run's own throwaway
  // project directory -- unavoidable while `adopt_session` is broken for this provider (see the
  // note above and in src/sessions/lifecycle.ts), and the price of asserting that unadopt really
  // does leave the thread alive rather than quietly retiring it.
  leftOver.delete(spare);
  const released = await call("list_managed_sessions", {}) as { sessions?: Record<string, unknown> };
  assert.equal(released.sessions?.[spare], undefined, "unadopt must leave the registry");
  // Still there, and NOT archived: unadopt releases, it does not retire.
  const spareDir = join(projectsRoot, spare);
  const afterRelease = await call("discover_sessions", { endpoint: "cursor-local", cwd: spareDir }) as {
    sessions?: Array<{ id?: string; archived?: boolean }>;
  };
  const stillThere = (afterRelease.sessions ?? []).find((session) => session.id === spareThreadId);
  assert.ok(stillThere, `the released thread must still be discoverable: ${JSON.stringify(afterRelease.sessions)}`);
  assert.notEqual(stillThere.archived, true, "unadopt must leave the thread unarchived");

  // ---- 8. and retiring one. `archive_session` releases AND marks the native thread archived,
  // which is the difference from unadopt and the thing discovery reports. Step 7's
  // `notEqual(stillThere.archived, true)` is what makes this assertion mean anything: without it
  // a discovery row that reported `archived: true` for every thread would satisfy this step.
  // The two are a pair -- do not drop one as redundant.
  await call("archive_session", { nickname });
  leftOver.delete(nickname);
  const afterArchive = await call("discover_sessions", { endpoint: "cursor-local", cwd: projectDir }) as {
    sessions?: Array<{ id?: string; archived?: boolean }>;
  };
  assert.equal((afterArchive.sessions ?? []).find((session) => session.id === threadId)?.archived, true,
    `archive_session must mark the native thread archived: ${JSON.stringify(afterArchive.sessions)}`);
  const retired = await call("list_managed_sessions", {}) as { sessions?: Record<string, unknown> };
  assert.equal(retired.sessions?.[nickname], undefined, "archiving must also release the worker");
});
