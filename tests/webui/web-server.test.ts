import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { WebBus } from "../../src/webui/web-bus.ts";
import { createWebServer } from "../../src/webui/web-server.ts";
import { assistantTranscript, listSessions, workerDeliveryNickname, type WebReadsDeps } from "../../src/webui/web-reads.ts";
import type { WebGoalControlInput } from "../../src/webui/web-goal-control.ts";

const TOKEN = "test-token-abc";

const reads: WebReadsDeps = {
  // No database here, so reads run directly; production wraps these in one transaction.
  readBatch: (action) => action(),
  nativeSession: () => ({ availability: "ready", status: "idle", activeTurnId: null, backgroundWork: false, endpointGeneration: 1, lifecycleRevision: 1, receiveSequence: 1, observedAt: 1 }),
  registrySnapshot: () => ({ version: 3, assistant: { endpoint: "assistant-local", thread_id: "a", project_dir: "/a", mapping_id: "m", lifecycle_state: "managed" }, sessions: {
    payments: { endpoint: "local", thread_id: "t1", project_dir: "/p", mapping_id: "m1", lifecycle_state: "managed" },
  } } as never),
  dashboardSnapshot: () => ({ version: 3, sessions: {
    payments: { identity: { thread_id: "t1", endpoint: "local", project_dir: "/p" }, auto_session_info: { last_sent: null, last_worker_event: null, model: { current: "gpt-5", pending: null }, reasoning_effort: { current: "high", pending: null }, token_usage: null, goal: { objective: "ship it", status: "active", token_budget: null }, observed_at: null }, manager_notes: {} },
  } } as never),
  assistantSession: () => ({
    nickname: "assistant", mappingId: "assistant-mapping", endpoint: "assistant-local", provider: "codex",
    projectDir: "/a", lifecycleState: "managed", nativeStatus: "active", activeTurnId: "assistant-turn",
    model: "gpt-5.4", effort: "xhigh", host: "test-host", goal: null,
  }),
  readWorkerTurns: async (_endpoint, _thread, _mapping, limit, cursor) => {
    const all = [
      { id: "u:turn-0:u0", turnId: "turn-0", body: "do the thing", completedAt: 999, terminalStatus: "completed", turnOrder: 0, itemOrder: 0, role: "you" as const, clientId: "client-u0" },
      { id: "a:turn-0:a0", turnId: "turn-0", body: "final 0", completedAt: 1_000, terminalStatus: "completed", turnOrder: 0, itemOrder: 1, phase: "final_answer" },
      { id: "a:turn-1:a1", turnId: "turn-1", body: "final 1", completedAt: 1_001, terminalStatus: "completed", turnOrder: 1, itemOrder: 0, phase: "final_answer" },
    ];
    const end = cursor ? Number(cursor) : all.length;
    const start = Math.max(0, end - limit);
    return {
      messages: all.slice(start, end), hasOlder: start > 0, ...(start > 0 ? { nextCursor: String(start) } : {}),
      openTurnIds: [], terminalTurnIds: [...new Set(all.slice(start, end).map((message) => message.turnId))],
    };
  },
  listOwnerConversation: (before, limit) => {
    const convo = [{ id: "s1", role: "you" as const, body: "hi there", at: 500 }, { id: "f0", role: "assistant" as const, body: "final 0", at: 1000 }, { id: "f1", role: "assistant" as const, body: "final 1", at: 1001 }];
    const older = convo.filter((m) => before === undefined || m.at <= before); // inclusive cursor
    return older.slice(Math.max(0, older.length - limit));
  },
  provider: () => "codex",
  host: () => "test-host",
};

// A Codex session reads its history from a rollout whose location the provider has to report.
// One that resumes WITHOUT a location keeps a healthy-looking status while its history cannot be
// read and it does not actually work — and "idle" then reads as a session at rest rather than a
// session that is unusable, which is the opposite of what the reader needs to know.
test("a codex session whose history cannot be located is reported unavailable, not idle", () => {
  const unreadable: WebReadsDeps = { ...reads, historyReadable: () => false };
  const readable: WebReadsDeps = { ...reads, historyReadable: () => true };

  const hidden = listSessions(unreadable).find((session) => session.nickname === "payments");
  const shown = listSessions(readable).find((session) => session.nickname === "payments");

  assert.equal(hidden?.nativeStatus, "unavailable");
  assert.equal(shown?.nativeStatus, "idle", "a locatable session still reports its real status");
});

// Which providers the check applies to is decided by the wiring, not here: Claude reads its own
// transcript and is never asked. A reader given no opinion must therefore report the plain
// status rather than inventing one.
test("a session with no readability opinion reports its plain status", () => {
  const session = listSessions(reads).find((entry) => entry.nickname === "payments");

  assert.equal(session?.nativeStatus, "idle");
});

// The endpoint's runtime was reclaimed and replaced, so the cached native view describes a
// generation that no longer exists. Observed on polyphe: codex was restarted into a listener
// unreachable from every channel but its own, and three workers went on reporting `idle` from
// the generation before it — the manager read a dead endpoint as three resting workers.
test("a session whose endpoint has moved to a new generation is not reported idle", () => {
  const moved: WebReadsDeps = { ...reads, endpointGeneration: () => 2 };
  const matched: WebReadsDeps = { ...reads, endpointGeneration: () => 1 };

  const stale = listSessions(moved).find((session) => session.nickname === "payments");
  const current = listSessions(matched).find((session) => session.nickname === "payments");

  assert.equal(stale?.nativeStatus, null, "a status from a runtime that is gone is not a status");
  assert.equal(stale?.activeTurnId, null, "and its turn is withheld with it");
  assert.equal(current?.nativeStatus, "idle", "the live generation still reports its real status");
});

// An endpoint that cannot be asked at all reports -1, which matches no recorded view. That has to
// read as "unknown" and not as the last thing we happened to see.
test("a session whose endpoint cannot be asked for its generation is not reported idle", () => {
  const unreachable: WebReadsDeps = { ...reads, endpointGeneration: () => -1 };

  assert.equal(listSessions(unreachable).find((session) => session.nickname === "payments")?.nativeStatus, null);
});

interface ServerCalls {
  inputs: Array<{ text: string; target?: string; clientInputId?: string; echoInAssistant?: boolean }>;
  goals: WebGoalControlInput[];
  interrupts: string[];
}

async function withServer(
  run: (base: string, calls: ServerCalls, bus: WebBus, uploadsDir: string, staticDir: string) => Promise<void>,
  readsOverride: WebReadsDeps = reads,
): Promise<void> {
  const bus = new WebBus();
  const calls: ServerCalls = { inputs: [], goals: [], interrupts: [] };
  const staticDir = await mkdtemp(join(tmpdir(), "qiyan-webui-"));
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>ok</title>");
  const uploadsDir = await mkdtemp(join(tmpdir(), "qiyan-webui-up-"));
  const server = createWebServer({
    host: "127.0.0.1", port: 0, token: TOKEN, staticDir, bus, reads: readsOverride,
    files: {
      projectDir: (nickname) => nickname === "localworker" ? uploadsDir : undefined,
      fileTarget: (nickname) => nickname === "localworker" ? { transport: "local", projectDir: uploadsDir } : undefined,
      userHome: uploadsDir,
      maxFileBytes: 1024,
    },
    uploads: { dir: uploadsDir, maxBytes: 1024, ttlMs: 1e9 },
    submitInput: async (text, target, clientInputId, echoInAssistant) => {
      calls.inputs.push({ text, ...(target ? { target } : {}), ...(clientInputId ? { clientInputId } : {}), ...(echoInAssistant ? { echoInAssistant } : {}) });
      return { ok: true, ...(clientInputId ? { clientUserMessageId: `to:web:${clientInputId}` } : {}) };
    },
    controlGoal: async (input) => { calls.goals.push(input); return { ok: true }; },
    interruptSession: async (nickname) => { calls.interrupts.push(nickname); return { ok: true }; },
    openGoalAdmission: () => {}, closeGoalAdmission: () => {}, waitForGoalControls: async () => {},
    report: () => {},
  });
  const { url } = await server.start();
  const base = url.slice(0, url.indexOf("/?"));
  try { await run(base, calls, bus, uploadsDir, staticDir); } finally { await server.stop(); }
}

test("the server handle is restartable: start → stop → start re-listens and re-serves WS", async () => {
  const bus = new WebBus();
  const staticDir = await mkdtemp(join(tmpdir(), "qiyan-webui-"));
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>ok</title>");
  const server = createWebServer({
    host: "127.0.0.1", port: 0, token: TOKEN, staticDir, bus, reads,
    files: { projectDir: () => undefined, fileTarget: () => undefined, maxFileBytes: 1024 },
    submitInput: async () => ({ ok: true }), controlGoal: async () => ({ ok: true }),
    interruptSession: async () => ({ ok: true }),
    openGoalAdmission: () => {}, closeGoalAdmission: () => {}, waitForGoalControls: async () => {}, report: () => {},
  });
  const httpBase = (u: string) => u.slice(0, u.indexOf("/?"));

  const first = await server.start();
  assert.equal((await fetch(`${httpBase(first.url)}/api/sessions?token=${TOKEN}`)).status, 200);
  await server.stop();

  const second = await server.start();
  const base2 = httpBase(second.url);
  assert.equal((await fetch(`${base2}/api/sessions?token=${TOKEN}`)).status, 200, "re-listens after a stop");
  // A closed ws.Server can't handleUpgrade — this proves stop()/start() recreated it.
  const ws = new WebSocket(`${base2.replace("http", "ws")}/ws?token=${TOKEN}`);
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  ws.close();
  await server.stop();
});

test("server shutdown closes goal admission and drains an admitted goal request", async () => {
  const bus = new WebBus();
  const staticDir = await mkdtemp(join(tmpdir(), "qiyan-webui-"));
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>ok</title>");
  let release!: () => void;
  let active!: Promise<void>;
  let activeDone!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const server = createWebServer({
    host: "127.0.0.1", port: 0, token: TOKEN, staticDir, bus, reads,
    files: { projectDir: () => undefined, fileTarget: () => undefined, maxFileBytes: 1024 },
    submitInput: async () => ({ ok: true }),
    interruptSession: async () => ({ ok: true }),
    controlGoal: async () => {
      events.push("goal:start");
      active = new Promise<void>((resolve) => { activeDone = resolve; });
      await held;
      events.push("goal:done");
      activeDone();
      return { ok: true };
    },
    openGoalAdmission: () => { events.push("admission:open"); },
    closeGoalAdmission: () => { events.push("admission:close"); },
    waitForGoalControls: async () => { events.push("goal:wait"); await active; events.push("goal:drained"); },
    report: () => {},
  });
  const { url } = await server.start();
  const base = url.slice(0, url.indexOf("/?"));
  const request = fetch(`${base}/api/sessions/payments/goal?token=${TOKEN}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: crypto.randomUUID(), action: "pause" }),
  }).catch(() => undefined);
  while (!events.includes("goal:start")) await new Promise<void>((resolve) => setImmediate(resolve));
  let stopped = false;
  const stopping = server.stop().then(() => { stopped = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.deepEqual(events.slice(0, 4), ["admission:open", "goal:start", "admission:close", "goal:wait"]);
  release();
  await stopping;
  await request;
  assert.deepEqual(events.slice(-2), ["goal:done", "goal:drained"]);
});

test("requires the token on every route", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${base}/api/sessions?token=wrong`)).status, 401);
    assert.equal((await fetch(`${base}/api/sessions?token=${TOKEN}`)).status, 200);
  });
});

test("serves the session list but never reads worker history without an active subscription", async () => {
  await withServer(async (base) => {
    const list = await (await fetch(`${base}/api/sessions?token=${TOKEN}`)).json();
    assert.deepEqual(list.sessions.map((s: { nickname: string }) => s.nickname), ["payments"]);
    assert.deepEqual(list.assistant, {
      nickname: "assistant", mappingId: "assistant-mapping", endpoint: "assistant-local", provider: "codex",
      projectDir: "/a", lifecycleState: "managed", nativeStatus: "active", activeTurnId: "assistant-turn",
      model: "gpt-5.4", effort: "xhigh", host: "test-host", goal: null,
    });
    assert.equal(list.sessions[0].mappingId, "m1");
    assert.equal(list.sessions[0].provider, "codex");
    assert.equal(list.sessions[0].model, "gpt-5");
    assert.equal(list.sessions[0].effort, "high");
    assert.equal(list.sessions[0].host, "test-host");
    assert.deepEqual(list.sessions[0].goal, { objective: "ship it", status: "active" });

    assert.equal((await fetch(`${base}/api/sessions/payments/messages?count=5&token=${TOKEN}`)).status, 409);
    assert.equal((await fetch(`${base}/api/sessions/nope/messages?token=${TOKEN}`)).status, 409);
  });
});

test("serves the assistant's persisted two-sided history, merged by time", async () => {
  await withServer(async (base) => {
    const h = await (await fetch(`${base}/api/assistant/messages?limit=5&token=${TOKEN}`)).json();
    // user prompt @500 sorts before the agent finals @1000/@1001
    assert.deepEqual(h.messages, [
      { id: "s1", role: "you", body: "hi there", at: 500 },
      { id: "f0", role: "assistant", body: "final 0", at: 1000 },
      { id: "f1", role: "assistant", body: "final 1", at: 1001 },
    ]);
    assert.equal(h.hasOlder, false);
  });
});

test("derives persisted worker presentation only from trusted delivery kinds and keeps routing separate", () => {
  assert.equal(workerDeliveryNickname("worker_final", "[payments] shipped"), "payments");
  assert.equal(workerDeliveryNickname("collection", "[retired · failed] old result"), "retired");
  assert.equal(workerDeliveryNickname("assistant_final", "[payments] text QiYan wrote"), undefined);
  assert.equal(workerDeliveryNickname("worker_warning", "[payments] warning"), undefined);

  const page = assistantTranscript({
    ...reads,
    listOwnerConversation: () => [
      { id: "current", role: "assistant", body: "[payments] shipped", at: 1, deliveryKind: "worker_final" },
      { id: "old", role: "assistant", body: "[retired] archived", at: 2, deliveryKind: "collection" },
      { id: "qiyan", role: "assistant", body: "[payments] this is QiYan", at: 3, deliveryKind: "assistant_final" },
    ],
  }, 10);
  assert.deepEqual(page.messages, [
    { id: "current", role: "assistant", body: "[payments] shipped", at: 1, worker: "payments", origin: "payments" },
    { id: "old", role: "assistant", body: "[retired] archived", at: 2, worker: "retired" },
    { id: "qiyan", role: "assistant", body: "[payments] this is QiYan", at: 3 },
  ]);
});

test("legacy queue acknowledgements are absent from the Web transcript", () => {
  const page = assistantTranscript({
    ...reads,
    listOwnerConversation: () => [
      { id: "you", role: "you", body: "status?", at: 1 },
      { id: "queued:web:1", role: "assistant", body: "[system] queued", at: 2, deliveryKind: "queue_notice" },
      { id: "reply", role: "assistant", body: "working", at: 3, deliveryKind: "assistant_final" },
    ],
  }, 10);

  assert.deepEqual(page.messages.map((message) => message.id), ["you", "reply"]);
});

test("paginates older messages with an inclusive before cursor (no same-ms skip)", async () => {
  await withServer(async (base) => {
    const page1 = await (await fetch(`${base}/api/assistant/messages?limit=2&token=${TOKEN}`)).json();
    assert.deepEqual(page1.messages.map((m: { body: string }) => m.body), ["final 0", "final 1"]);
    assert.equal(page1.hasOlder, true); // a full page came back ⇒ maybe older
    const oldest = page1.messages[0].at; // 1000
    // Inclusive cursor re-returns the boundary row "final 0" (the client dedups it by id) so nothing
    // sharing the boundary millisecond is skipped; the older "hi there" is reachable.
    const page2 = await (await fetch(`${base}/api/assistant/messages?limit=2&before=${oldest}&token=${TOKEN}`)).json();
    assert.deepEqual(page2.messages.map((m: { body: string }) => m.body), ["hi there", "final 0"]);
    assert.deepEqual(page2.messages.map((m: { id: string }) => m.id), ["s1", "f0"]);
  });
});

test("POST /api/input forwards text and target to submitInput", async () => {
  await withServer(async (base, calls) => {
    const clientInputId = crypto.randomUUID();
    const sent = await (await fetch(`${base}/api/input?token=${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello", target: "payments", clientInputId, echoInAssistant: true }) })).json();
    await fetch(`${base}/api/input?token=${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi assistant" }) });
    assert.deepEqual(sent, { ok: true, clientUserMessageId: `to:web:${clientInputId}` });
    assert.deepEqual(calls.inputs, [{ text: "hello", target: "payments", clientInputId, echoInAssistant: true }, { text: "hi assistant" }]);
    assert.equal((await fetch(`${base}/api/input?token=${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "missing id", target: "payments" }) })).status, 400);
    assert.equal((await fetch(`${base}/api/input?token=${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "bad id", target: "payments", clientInputId: "not-a-uuid" }) })).status, 400);
    assert.equal((await fetch(`${base}/api/input?token=${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "bad echo", echoInAssistant: true }) })).status, 400);
    assert.equal((await fetch(`${base}/api/input?token=${TOKEN}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 400);
  });
});

test("POST /api/sessions/:nickname/goal strictly validates and dispatches path-authoritative goal controls", async () => {
  await withServer(async (base, calls) => {
    const setId = crypto.randomUUID();
    const set = await fetch(`${base}/api/sessions/payments/goal?token=${TOKEN}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: setId, action: "set", objective: "  ship the release  " }),
    });
    assert.equal(set.status, 200);
    const pauseId = crypto.randomUUID();
    assert.equal((await fetch(`${base}/api/sessions/payments/goal?token=${TOKEN}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: pauseId, action: "pause" }),
    })).status, 200);
    assert.deepEqual(calls.goals, [
      { requestId: setId, nickname: "payments", action: "set", objective: "ship the release" },
      { requestId: pauseId, nickname: "payments", action: "pause" },
    ]);

    const invalid = [
      { requestId: "not-a-uuid", action: "pause" },
      { requestId: crypto.randomUUID(), action: "set", objective: "" },
      { requestId: crypto.randomUUID(), action: "set", objective: "x".repeat(16_001) },
      { requestId: crypto.randomUUID(), action: "pause", objective: "not allowed" },
      { requestId: crypto.randomUUID(), action: "unknown" },
      { requestId: crypto.randomUUID(), action: "cancel", nickname: "other-authority" },
      { requestId: crypto.randomUUID(), action: "cancel", extra: true },
    ];
    for (const body of invalid) {
      const response = await fetch(`${base}/api/sessions/payments/goal?token=${TOKEN}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    assert.equal(calls.goals.length, 2, "invalid commands never reach goal control");
  });
});

test("SPA fallback serves routes but 404s file-extension paths", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/some-route?token=${TOKEN}`)).status, 200);   // route → SPA
    assert.equal((await fetch(`${base}/home/x/notes.md?token=${TOKEN}`)).status, 404); // file path → not the SPA
  });
});

test("streams any readable raw file with a browser Content-Type; 404s a nonexistent path; token-gated", async () => {
  await withServer(async (base, _calls, _bus, uploadsDir) => {
    await writeFile(join(uploadsDir, "page.html"), "<h1>hi</h1>");
    const abs = encodeURIComponent(join(uploadsDir, "page.html")); // any readable absolute path (owner-only preview)
    // An executable preview bounces once to shed ?token= from the URL its scripts can read. A
    // browser carries the just-set cookie through the hop; node's fetch has no cookie jar, so the
    // cookie is supplied by hand here. The bounce itself is asserted in its own test below.
    const r = await fetch(`${base}/api/raw?path=${abs}`, { headers: { cookie: `qiyan_web_token=${TOKEN}` } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /text\/html/);
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /^sandbox /u);               // still sandboxed...
    assert.match(csp, /allow-scripts/u);           // ...but a document, not a screenshot
    assert.doesNotMatch(csp, /allow-same-origin/u); // never: that would hand it the real origin
    assert.equal(await r.text(), "<h1>hi</h1>");
    // existence + regular-file are still enforced: a nonexistent path → 404
    assert.equal((await fetch(`${base}/api/raw?path=${encodeURIComponent(join(uploadsDir, "nope.txt"))}&token=${TOKEN}`)).status, 404);
    // de-confinement: a readable file OUTSIDE every project/upload root streams 200 (owner-only preview)
    const outsideDir = await mkdtemp(join(tmpdir(), "qiyan-outside-"));
    await writeFile(join(outsideDir, "notes.txt"), "outside-local\n");
    const o = await fetch(`${base}/api/raw?path=${encodeURIComponent(join(outsideDir, "notes.txt"))}&token=${TOKEN}`);
    assert.equal(o.status, 200);
    assert.equal(await o.text(), "outside-local\n");
    // a CRLF-in-filename download must NOT crash locally (header injection guarded, like remote)
    await writeFile(join(outsideDir, "e\r\nvil.txt"), "x");
    const crlf = await fetch(`${base}/api/raw?path=${encodeURIComponent(join(outsideDir, "e\r\nvil.txt"))}&download=1&token=${TOKEN}`);
    assert.equal(crlf.status, 200);
    assert.doesNotMatch(crlf.headers.get("content-disposition") ?? "", /[\r\n]/);
    assert.equal((await fetch(`${base}/api/raw?path=${abs}`)).status, 401); // still token-gated
  });
});

test("browses the service user's filesystem from home or an absolute path", async () => {
  await withServer(async (base, _calls, _bus, home) => {
    await writeFile(join(home, "home.txt"), "home\n");
    const initial = await (await fetch(`${base}/api/filesystem?token=${TOKEN}`)).json();
    assert.equal(initial.kind, "dir");
    assert.equal(initial.path, home);
    assert.ok(initial.entries.some((entry: { name: string }) => entry.name === "home.txt"));

    const outside = await mkdtemp(join(tmpdir(), "qiyan-owner-outside-"));
    await writeFile(join(outside, "outside.txt"), "outside\n");
    const absolute = await (await fetch(`${base}/api/filesystem?path=${encodeURIComponent(outside)}&token=${TOKEN}`)).json();
    assert.equal(absolute.path, outside);
    assert.deepEqual(absolute.entries.map((entry: { name: string }) => entry.name), ["outside.txt"]);
  });
});

test("uploads a file into the owner filesystem without overwriting it", async () => {
  await withServer(async (base, _calls, _bus, home) => {
    const path = join(home, "explorer-upload.txt");
    const first = await fetch(`${base}/api/filesystem?path=${encodeURIComponent(path)}&token=${TOKEN}`, {
      method: "PUT", body: "browser bytes",
    });
    assert.equal(first.status, 201);
    assert.equal(await readFile(path, "utf8"), "browser bytes");
    const duplicate = await fetch(`${base}/api/filesystem?path=${encodeURIComponent(path)}&token=${TOKEN}`, {
      method: "PUT", body: "replacement",
    });
    assert.equal(duplicate.status, 400);
    assert.equal(await readFile(path, "utf8"), "browser bytes");

    const workerPath = join(home, "worker-upload.txt");
    const worker = await fetch(`${base}/api/files/localworker?path=worker-upload.txt&token=${TOKEN}`, {
      method: "PUT", body: "worker bytes",
    });
    assert.equal(worker.status, 201);
    assert.equal(await readFile(workerPath, "utf8"), "worker bytes");

    const oversized = await fetch(`${base}/api/filesystem?path=${encodeURIComponent(join(home, "too-large.bin"))}&token=${TOKEN}`, {
      method: "PUT", body: Buffer.alloc(1025),
    });
    assert.equal(oversized.status, 413);
    await assert.rejects(readFile(join(home, "too-large.bin")));
  });
});

test("dispatches a remote session's files over ssh (browse + raw stream + upload + create)", async () => {
  const { mkdtemp, chmod } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "qiyan-rsrv-"));
  const ssh = join(dir, "ssh");
  await writeFile(ssh, `#!/bin/bash\nif [ "$1" = "-G" ]; then printf 'hostname localhost\\nuser u\\nport 22\\ncontrolmaster no\\n'; exit 0; fi\ncmd="\${@: -1}"\nif [[ "$cmd" == *partial.txt* ]]; then printf partial; sleep 0.1; exit 5; fi\nexec bash -c "$cmd"\n`);
  await chmod(ssh, 0o755);
  const remoteRoot = await mkdtemp(join(tmpdir(), "qiyan-rroot-"));
  await writeFile(join(remoteRoot, "r.txt"), "remote-bytes\n");
  const sshRt = await mkdtemp(join(tmpdir(), "qiyan-rrt-"));

  const bus = new WebBus();
  const staticDir = await mkdtemp(join(tmpdir(), "qiyan-rstatic-"));
  await writeFile(join(staticDir, "index.html"), "ok");
  let connected = true;
  const server = createWebServer({
    host: "127.0.0.1", port: 0, token: TOKEN, staticDir, bus, reads,
    files: { projectDir: () => undefined, maxFileBytes: 4096, fileTarget: (n) => (n === "rworker" || n === "payments" ? { transport: "remote", projectDir: remoteRoot, host: "testhost" } : undefined) },
    remote: () => connected ? { sshBinary: ssh, sshRuntimeRoot: sshRt } : undefined,
    submitInput: async () => ({ ok: true }), controlGoal: async () => ({ ok: true }),
    interruptSession: async () => ({ ok: true }),
    openGoalAdmission: () => {}, closeGoalAdmission: () => {}, waitForGoalControls: async () => {}, report: () => {},
  });
  const { url } = await server.start();
  const base = url.slice(0, url.indexOf("/?"));
  try {
    const listing = await (await fetch(`${base}/api/files/rworker?token=${TOKEN}`)).json();
    assert.deepEqual(listing.entries?.map((e: { name: string }) => e.name), ["r.txt"]);
    const upload = await fetch(`${base}/api/files/rworker?path=${encodeURIComponent("new.txt")}&token=${TOKEN}`, {
      method: "PUT", body: "uploaded remotely\n",
    });
    assert.equal(upload.status, 201);
    assert.equal(await readFile(join(remoteRoot, "new.txt"), "utf8"), "uploaded remotely\n");
    const createdFile = await fetch(`${base}/api/fs?token=${TOKEN}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "mkfile", session: "rworker", path: "empty.txt" }),
    });
    assert.equal(createdFile.status, 201);
    assert.equal(await readFile(join(remoteRoot, "empty.txt"), "utf8"), "");
    const createdDirectory = await fetch(`${base}/api/fs?token=${TOKEN}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "mkdir", session: "rworker", path: "new-dir" }),
    });
    assert.equal(createdDirectory.status, 201);
    assert.equal((await stat(join(remoteRoot, "new-dir"))).isDirectory(), true);
    const duplicate = await fetch(`${base}/api/fs?token=${TOKEN}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "mkfile", session: "rworker", path: "empty.txt" }),
    });
    assert.equal(duplicate.status, 400);
    const executed = await (await fetch(`${base}/api/exec?token=${TOKEN}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: "rworker", command: "printf 'remote command\\n'; pwd" }),
    })).json();
    assert.equal(executed.exitCode, 0);
    assert.match(executed.stdout, /remote command/);
    assert.match(executed.stdout, new RegExp(`${remoteRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.equal(await (await fetch(`${base}/api/raw?session=rworker&path=r.txt&token=${TOKEN}`)).text(), "remote-bytes\n");
    // Owner-only preview streams ANY readable file over ssh (NOT confined to the project root): an
    // absolute path outside the root is served as-is.
    const outside = join(dir, "outside.txt"); await writeFile(outside, "outside-bytes\n");
    assert.equal(await (await fetch(`${base}/api/raw?session=rworker&path=${encodeURIComponent(outside)}&token=${TOKEN}`)).text(), "outside-bytes\n");
    // a nonexistent path still 404s (regular-file guard)
    assert.equal((await fetch(`${base}/api/raw?session=rworker&path=${encodeURIComponent(join(remoteRoot, "nope.txt"))}&token=${TOKEN}`)).status, 404);
    // a filename with CRLF + download=1 must NOT crash the server (header injection guarded)
    await writeFile(join(remoteRoot, "e\r\nvil.txt"), "x");
    const crlf = await fetch(`${base}/api/raw?session=rworker&path=${encodeURIComponent("e\r\nvil.txt")}&download=1&token=${TOKEN}`);
    assert.equal(crlf.status, 200);
    assert.doesNotMatch(crlf.headers.get("content-disposition") ?? "", /[\r\n]/);
    const preview = (path: string) => fetch(base + "/api/v1/conversations/worker:payments/preview?" +
      new URLSearchParams({ mappingId: "m1", path, download: "1" }), { headers: { authorization: "Bearer " + TOKEN } });
    assert.equal(await (await preview("r.txt")).text(), "remote-bytes\n");
    await assert.rejects(async () => (await preview("partial.txt")).text());
    const empty = await preview("empty.txt");
    assert.equal(empty.status, 200);
    assert.match(empty.headers.get("content-disposition")!, /attachment/);
    connected = false;
    assert.equal((await preview(outside)).status, 404);
  } finally { await server.stop(); }
});

test("WS upgrade requires the token and receives broadcasts", async () => {
  await withServer(async (base, _calls, bus) => {
    const wsUrl = base.replace("http", "ws");
    await assert.rejects(new Promise((resolve, reject) => { const s = new WebSocket(`${wsUrl}/ws`); s.on("open", resolve); s.on("error", reject); }));
    const got = await new Promise<string>((resolve, reject) => {
      const s = new WebSocket(`${wsUrl}/ws?token=${TOKEN}`);
      s.on("open", () => setTimeout(() => bus.broadcast({ type: "message", body: "live!", at: 1 }), 20));
      s.on("message", (data) => {
        const raw = String(data);
        if (JSON.parse(raw).type === "message") { resolve(raw); s.close(); }
      });
      s.on("error", reject);
    });
    assert.deepEqual(JSON.parse(got), { type: "message", body: "live!", at: 1 });
  });
});

test("session snapshots are event-driven and do no work without a WebSocket client", async () => {
  let snapshotReads = 0;
  let notify = () => {};
  const countedReads: WebReadsDeps = {
    ...reads,
    assistantSession: () => { snapshotReads += 1; return reads.assistantSession(); },
    onSessionsChanged: (listener) => { notify = listener; return () => { notify = () => {}; }; },
  };
  await withServer(async (base, _calls, bus) => {
    notify();
    assert.equal(snapshotReads, 0, "an inactive Web UI must not project session state");

    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
    const sessions = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("sessions snapshot timed out")), 1_500);
      ws.on("message", (raw) => {
        const event = JSON.parse(String(raw));
        if (event.type === "sessions") { clearTimeout(timer); resolve(); }
      });
      ws.on("error", reject);
    });
    await sessions;
    assert.ok(snapshotReads > 0);

    const second = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("second client sessions snapshot timed out")), 1_500);
      second.on("message", (raw) => {
        const event = JSON.parse(String(raw));
        if (event.type === "sessions") { clearTimeout(timer); resolve(); }
      });
      second.on("error", reject);
    });
    ws.close();
    await new Promise<void>((resolve) => ws.once("close", resolve));
    assert.equal(bus.size, 1);
    const readsWithOneClient = snapshotReads;
    notify();
    assert.equal(snapshotReads, readsWithOneClient + 1, "one native event projects one snapshot regardless of client count");

    second.close();
    await new Promise<void>((resolve) => second.once("close", resolve));
    assert.equal(bus.size, 0);
    const readsAfterClose = snapshotReads;
    notify();
    assert.equal(snapshotReads, readsAfterClose, "the last disconnect must stop session projection");
  }, countedReads);
});

test("worker history requires the exact active WS subscription and tab switching invalidates it", async () => {
  await withServer(async (base) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const requestId = crypto.randomUUID();
    const ack = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("subscription acknowledgement timed out")), 1_000);
      ws.on("message", (raw) => { const event = JSON.parse(String(raw)); if (event.type === "worker/subscribed") { clearTimeout(timer); resolve(event); } });
    });
    ws.send(JSON.stringify({ type: "worker/subscribe", nickname: "payments", requestId }));
    const subscribed = await ack;
    assert.equal(subscribed.requestId, requestId);
    assert.match(subscribed.subscriptionId, /^[0-9a-f-]{36}$/u);
    assert.equal(subscribed.mappingId, "m1");

    assert.equal((await fetch(`${base}/api/sessions/payments/messages?token=${TOKEN}`)).status, 409);
    const page = await (await fetch(`${base}/api/sessions/payments/messages?subscriptionId=${subscribed.subscriptionId}&token=${TOKEN}`)).json();
    assert.deepEqual(page.messages.map((message: { body: string }) => message.body), ["do the thing", "final 0", "final 1"]);
    assert.deepEqual(page.openTurnIds, []);
    assert.deepEqual(page.terminalTurnIds, ["turn-0", "turn-1"]);

    const newest = await (await fetch(`${base}/api/sessions/payments/messages?limit=2&subscriptionId=${subscribed.subscriptionId}&token=${TOKEN}`)).json();
    assert.deepEqual(newest.messages.map((message: { body: string }) => message.body), ["final 0", "final 1"]);
    assert.equal(newest.hasOlder, true);
    const older = await (await fetch(`${base}/api/sessions/payments/messages?limit=2&before=${encodeURIComponent(newest.nextCursor)}&subscriptionId=${subscribed.subscriptionId}&token=${TOKEN}`)).json();
    assert.deepEqual(older.messages.map((message: { body: string }) => message.body), ["do the thing"]);
    assert.equal(older.hasOlder, false);

    ws.send(JSON.stringify({ type: "worker/unsubscribe", requestId: crypto.randomUUID() }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await fetch(`${base}/api/sessions/payments/messages?subscriptionId=${subscribed.subscriptionId}&token=${TOKEN}`)).status, 409);
    ws.close();
  });
});

// The panel drops anything for a subscription id it has not been told yet, so the status line and
// task counts a panel is handed on arrival follow the reply. They are state, outside the numbered
// stream: they take no seq and no replay slot.
test("a new subscription is told its id before the status line and task counts it is handed", async () => {
  await withServer(async (base, _calls, bus) => {
    bus.recordWorkerTasks("local", "t1", { kind: "tasks-updated", background: 1, subagents: 2, descriptions: ["scan"] });
    bus.recordWorkerStatus("local", "t1", { kind: "status-updated", turnId: "turn-9", text: "thinking about the mismatch", atMs: 5 });
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const seen: any[] = [];
    const status = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the status line never arrived")), 1_000);
      ws.on("message", (raw) => {
        const message = JSON.parse(String(raw));
        if (!["worker/subscribed", "worker/event", "worker/state"].includes(message.type)) return;
        seen.push(message);
        if (seen.length === 3) { clearTimeout(timer); resolve(); }
      });
    });
    ws.send(JSON.stringify({ type: "worker/subscribe", nickname: "payments", requestId: crypto.randomUUID() }));
    await status;

    assert.deepEqual(seen.map((message) => message.type), ["worker/subscribed", "worker/state", "worker/state"]);
    assert.ok(seen.slice(1).every((message) => message.subscriptionId === seen[0].subscriptionId && message.seq === undefined));
    assert.equal(seen[0].latestSeq, 0);
    assert.deepEqual(seen[1].event, { kind: "tasks-updated", background: 1, subagents: 2, descriptions: ["scan"] });
    assert.deepEqual(seen[2].event, { kind: "status-updated", turnId: "turn-9", text: "thinking about the mismatch", atMs: 5 });
    ws.close();
  });
});

test("the QiYan foreground can subscribe to native assistant history", async () => {
  await withServer(async (base) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const requestId = crypto.randomUUID();
    const acknowledged = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("assistant subscription timed out")), 1_000);
      ws.on("message", (raw) => {
        const event = JSON.parse(String(raw));
        if (event.type === "worker/subscribed" && event.requestId === requestId) { clearTimeout(timer); resolve(event); }
      });
    });
    ws.send(JSON.stringify({ type: "worker/subscribe", nickname: "assistant", requestId }));
    const subscription = await acknowledged;
    assert.equal(subscription.mappingId, "assistant-mapping");

    const response = await fetch(`${base}/api/sessions/assistant/messages?limit=20&subscriptionId=${subscription.subscriptionId}&token=${TOKEN}`);
    assert.equal(response.status, 200);
    const page = await response.json() as any;
    assert.deepEqual(page.messages.map((message: any) => message.body), ["do the thing", "final 0", "final 1"]);
    ws.close();
  });
});

test("the WebSocket protocol resumes the foreground worker stream before replaying missed events", async () => {
  await withServer(async (base, _calls, bus) => {
    const open = async () => {
      const socket = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return socket;
    };
    const first = await open();
    const firstRequestId = crypto.randomUUID();
    const firstAck = new Promise<any>((resolve) => first.on("message", (raw) => {
      const event = JSON.parse(String(raw)); if (event.type === "worker/subscribed") resolve(event);
    }));
    first.send(JSON.stringify({ type: "worker/subscribe", nickname: "payments", requestId: firstRequestId }));
    const subscribed = await firstAck;
    bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "agent", delta: "one" });
    await new Promise<void>((resolve) => first.once("message", () => resolve()));
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    bus.publishWorker("local", "t1", { kind: "agent-message-delta", turnId: "turn", itemId: "agent", delta: "two" });

    const second = await open();
    const requestId = crypto.randomUUID();
    const received: any[] = [];
    const completed = new Promise<void>((resolve) => second.on("message", (raw) => {
      received.push(JSON.parse(String(raw)));
      if (received.some((event) => event.type === "worker/subscribed") && received.some((event) => event.type === "worker/event")) resolve();
    }));
    second.send(JSON.stringify({
      type: "worker/subscribe", nickname: "payments", requestId,
      resumeSubscriptionId: subscribed.subscriptionId, afterSeq: 1,
    }));
    await completed;
    const ack = received.find((event) => event.type === "worker/subscribed");
    const replay = received.find((event) => event.type === "worker/event");
    assert.equal(ack.resumed, true);
    assert.equal(ack.replayGap, false);
    assert.equal(ack.latestSeq, 2);
    assert.equal(replay.seq, 2);
    assert.equal(replay.event.delta, "two");
    assert.ok(received.indexOf(ack) < received.indexOf(replay));
    second.close();
  });
});

// The Web UI is a single inlined bundle. It was re-read from disk and re-sent whole on every
// request, so on an NFS home a page load cost seconds of blocked event loop and every API call
// queued behind it. Held in memory, revalidated, and compressed.
test("the Web UI bundle is compressed, revalidated, and read from disk only once", async () => {
  await withServer(async (base, _calls, _bus, _uploads, staticDir) => {
    // Realistically sized: a bundle is megabytes, and tiny files are deliberately not compressed.
    await writeFile(join(staticDir, "index.html"), `<!doctype html><title>ok</title><script>${"x".repeat(4096)}</script>`);
    const first = await fetch(`${base}/?token=${TOKEN}`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-encoding"), "gzip");
    assert.equal(first.headers.get("vary"), "accept-encoding");
    const etag = first.headers.get("etag");
    assert.ok(etag, "an entity tag is what makes a reload conditional");
    // The body still decodes to the real asset — fetch decompresses transparently.
    assert.match(await first.text(), /<!doctype html>/u);

    // A reload transfers nothing.
    const reload = await fetch(`${base}/?token=${TOKEN}`, { headers: { "if-none-match": etag } });
    assert.equal(reload.status, 304);
    assert.equal((await reload.text()).length, 0);

    // A client that cannot take gzip still gets a correct body.
    const plain = await fetch(`${base}/?token=${TOKEN}`, { headers: { "accept-encoding": "identity" } });
    assert.equal(plain.headers.get("content-encoding"), null);
    assert.match(await plain.text(), /<!doctype html>/u);

    // A route-like path serves the SPA from the same cache rather than re-reading it.
    const spa = await fetch(`${base}/some/route?token=${TOKEN}`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(spa.status, 200);
    assert.equal(spa.headers.get("etag"), etag);
  });
});

// A rebuilt asset has to be picked up without a restart, or a deploy serves the old UI.
test("a rebuilt Web UI asset invalidates the cached copy", async () => {
  await withServer(async (base, _calls, _bus, _uploads, staticDir) => {
    const before = await fetch(`${base}/?token=${TOKEN}`);
    const firstTag = before.headers.get("etag");
    await before.text();

    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>rebuilt</title>");
    const after = await fetch(`${base}/?token=${TOKEN}`);
    assert.notEqual(after.headers.get("etag"), firstTag, "mtime+size changed, so the cache must not answer");
    assert.match(await after.text(), /rebuilt/u);
  });
});

// The panel's stop button. Interrupting aborts the RUNNING work; anything already queued
// deliberately survives and runs next, which is what makes this the way past a worker blocked
// for minutes inside one long tool call.
test("the stop route interrupts exactly the named worker", async () => {
  await withServer(async (base, calls) => {
    const response = await fetch(`${base}/api/sessions/payments/interrupt?token=${TOKEN}`, { method: "POST" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(calls.interrupts, ["payments"], "the nickname from the path, and only once per request");
  });
});

test("v1 interrupts carry the displayed turn into dispatch and report a stale turn there", async (t) => {
  const turns: Array<string | undefined> = [];
  const server = createWebServer({
    host: "127.0.0.1", port: 0, token: TOKEN, staticDir: "", bus: new WebBus(),
    reads: {
      ...reads,
      nativeSession: (...args) => ({ ...reads.nativeSession(...args)!, status: "active", activeTurnId: "worker-turn" }),
    },
    files: { projectDir: () => undefined, fileTarget: () => undefined, maxFileBytes: 1 },
    submitInput: async () => ({ ok: true }), controlGoal: async () => ({ ok: true }),
    interruptSession: async (_nickname, turnId) => { turns.push(turnId); return { ok: false, stale: true }; },
    interruptAssistant: async (turnId) => { turns.push(turnId); return { ok: false, stale: true }; },
    openGoalAdmission() {}, closeGoalAdmission() {}, async waitForGoalControls() {}, report() {},
  });
  const { url } = await server.start();
  t.after(() => server.stop());
  for (const [conversation, turnId] of [["worker:payments", "worker-turn"], ["qiyan", "assistant-turn"]]) {
    const response = await fetch(new URL(`/api/v1/conversations/${conversation}/interrupt`, url), {
      method: "POST", headers: { Authorization: "Bearer " + TOKEN }, body: JSON.stringify({ turnId }),
    });
    assert.equal(turns.at(-1), turnId);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "stale");
  }
});

test("a failed stop reports the reason rather than a bare failure", async () => {
  const bus = new WebBus();
  const staticDir = await mkdtemp(join(tmpdir(), "qiyan-webui-"));
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>ok</title>");
  const server = createWebServer({
    host: "127.0.0.1", port: 0, token: TOKEN, staticDir, bus, reads,
    files: { projectDir: () => undefined, fileTarget: () => undefined, maxFileBytes: 1024 },
    submitInput: async () => ({ ok: true }),
    controlGoal: async () => ({ ok: true }),
    interruptSession: async () => ({ ok: false, error: "session is idle" }),
    openGoalAdmission: () => {}, closeGoalAdmission: () => {}, waitForGoalControls: async () => {},
    uploads: { dir: staticDir, maxBytes: 1024, ttlMs: 1e9 },
    report: () => {},
  });
  const { url } = await server.start();
  const base = url.slice(0, url.indexOf("/?"));
  try {
    const response = await fetch(`${base}/api/sessions/payments/interrupt?token=${TOKEN}`, { method: "POST" });
    assert.equal(response.status, 400, "a refused stop is not a success");
    assert.deepEqual(await response.json(), { ok: false, error: "session is idle" });
  } finally { await server.stop(); }
});

// The button itself: shown only for a busy worker, and one press is one interrupt.
test("the stop button is scoped to a busy worker and cannot double-fire", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  assert.match(source, /selected !== null && workerBusy && <button className="stop"/u, "only for a busy worker, never for QiYan");
  assert.match(source, /disabled=\{stopping\}/u, "disabled while the interrupt is in flight");
  assert.match(source, /if \(!selected \|\| stopping\) return;/u, "and guarded in the handler too");
  assert.match(source, /const workerBusy = selectedSession\?\.nativeStatus === "active";/u);
});

test("a previewed document never carries the token in the URL it can read", async () => {
  await withServer(async (base, _calls, _bus, uploadsDir) => {
    await writeFile(join(uploadsDir, "deck.html"), "<h1>deck</h1>");
    const abs = encodeURIComponent(join(uploadsDir, "deck.html"));

    // The document can run scripts now, and a script can read `location`. So the request that
    // carries ?token= must not be the one that renders: it sets the cookie and bounces.
    const hop = await fetch(`${base}/api/raw?path=${abs}&token=${TOKEN}`, { redirect: "manual" });
    assert.equal(hop.status, 302);
    assert.match(hop.headers.get("set-cookie") ?? "", /qiyan_web_token=/u);
    const location = hop.headers.get("location") ?? "";
    assert.doesNotMatch(location, /token/u);
    assert.match(location, /path=/u); // everything else survives the strip

    // The cookie alone serves it, so the bounce terminates rather than looping.
    const page = await fetch(`${base}${location}`, { headers: { cookie: `qiyan_web_token=${TOKEN}` } });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<h1>deck</h1>");
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /allow-scripts/u);
    assert.doesNotMatch(csp, /allow-same-origin/u);
    // The opener's own URL holds the token; the referrer must not hand it over.
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  });
});

test("only executable previews are bounced and sandboxed; bytes are served as bytes", async () => {
  await withServer(async (base, _calls, _bus, uploadsDir) => {
    await writeFile(join(uploadsDir, "notes.txt"), "plain");
    await writeFile(join(uploadsDir, "page.html"), "<h1>hi</h1>");
    const txt = encodeURIComponent(join(uploadsDir, "notes.txt"));
    const html = encodeURIComponent(join(uploadsDir, "page.html"));

    // A text file cannot execute and cannot read its own URL, so it is served directly.
    const plain = await fetch(`${base}/api/raw?path=${txt}&token=${TOKEN}`, { redirect: "manual" });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get("content-security-policy"), null);

    // A download is bytes on their way to disk, not a document: no bounce, and it stays an
    // attachment. Bouncing it would be a redirect in the middle of a file save.
    const saved = await fetch(`${base}/api/raw?path=${html}&download=1&token=${TOKEN}`, { redirect: "manual" });
    assert.equal(saved.status, 200);
    assert.match(saved.headers.get("content-disposition") ?? "", /^attachment/u);
  });
});

// The token reaches a preview through THREE channels, and the server can only close one of them.
// `Referrer-Policy` on the preview governs what the preview sends onward; the referrer it RECEIVES
// is chosen by whoever opened it. So the opener has to suppress it, and the token should not be in
// the opener's URL in the first place. A regression in any one of these re-opens the leak.
test("the token cannot reach a preview through the referrer or the address bar", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  // `noopener` alone does NOT suppress the referrer -- this is the exact mistake being guarded.
  assert.match(source, /window\.open\(url, "_blank", "noopener,noreferrer"\)/u, "a preview tab is opened without a referrer");

  await withServer(async (base) => {
    // The app page is the opener; its own policy is what decides the referrer it sends.
    const app = await fetch(`${base}/?token=${TOKEN}`);
    assert.equal(app.status, 200);
    assert.equal(app.headers.get("referrer-policy"), "no-referrer");

    // And on the 304, because a browser refreshes a STORED response's headers from it. A cached
    // bundle that revalidates must not end up stored without the policy it was first served with.
    const revalidated = await fetch(`${base}/?token=${TOKEN}`, { headers: { "if-none-match": app.headers.get("etag") ?? "" } });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get("referrer-policy"), "no-referrer");
  });
});

test("every executable preview is sandboxed, whatever shape it arrives in", async () => {
  await withServer(async (base, _calls, _bus, uploadsDir) => {
    const cookie = { cookie: `qiyan_web_token=${TOKEN}` };
    // SVG is the other executable type, and the one the client also routes into an <img>.
    await writeFile(join(uploadsDir, "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    const svg = await fetch(`${base}/api/raw?path=${encodeURIComponent(join(uploadsDir, "chart.svg"))}`, { headers: cookie });
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get("content-security-policy") ?? "", /^sandbox .*allow-scripts/u);
    assert.doesNotMatch(svg.headers.get("content-security-policy") ?? "", /allow-same-origin/u);
    assert.equal(svg.headers.get("referrer-policy"), "no-referrer");

    // An empty document still gets the guards: a header set only on the non-empty path is one
    // someone will later assume is always present.
    await writeFile(join(uploadsDir, "blank.html"), "");
    const blank = await fetch(`${base}/api/raw?path=${encodeURIComponent(join(uploadsDir, "blank.html"))}`, { headers: cookie });
    assert.equal(blank.status, 200);
    assert.match(blank.headers.get("content-security-policy") ?? "", /allow-scripts/u);

    // A download is bytes on their way to disk, but it is still HTML, and the header costs nothing
    // to keep. Note what it does NOT buy: response headers are not saved with the file, so opening
    // it later from the download list gives a file:// document with no CSP at all. What makes that
    // safe is that nothing on disk holds the token -- not this header.
    const saved = await fetch(`${base}/api/raw?path=${encodeURIComponent(join(uploadsDir, "blank.html"))}&download=1`, { headers: cookie });
    assert.match(saved.headers.get("content-security-policy") ?? "", /allow-scripts/u);
    assert.match(saved.headers.get("content-disposition") ?? "", /^attachment/u);
  });
});

// The trace route is the one place where a read is addressed by an id the client sends, so it is
// the one place where "the client asked for it" must not be enough. Each of these pins one arm of
// that gate; the route shipped once with only a shape check on the id, which accepted any
// well-formed UUID.
test("a turn's reasoning trace is readable only through a live subscription for that worker", async () => {
  const calls: Array<{ endpointId: string; threadId: string; turnId: string }> = [];
  let release = () => {};
  const traceReads: WebReadsDeps = {
    ...reads,
    readWorkerTrace: async (endpointId, threadId, turnId) => {
      calls.push({ endpointId, threadId, turnId });
      await new Promise<void>((resolve) => { release = resolve; });
      return [{ atMs: 7, text: "deciding what to read first" }];
    },
  };
  const subscribe = (bus: WebBus, mappingId: string): string =>
    bus.subscribe({} as never, { nickname: "payments", endpointId: "local", threadId: "t1", mappingId, requestId: "r1" }).subscriptionId;
  const url = (base: string, subscriptionId: string, turnId = "turn-9") =>
    `${base}/api/sessions/payments/trace?token=${TOKEN}&turnId=${turnId}&subscriptionId=${subscriptionId}`;

  await withServer(async (base, _calls, bus) => {
    // Well-formed, but nobody is subscribed under it.
    const stranger = await fetch(url(base, randomUUID()));
    assert.equal(stranger.status, 409, "a well-formed id that names no subscription is refused");

    // A real subscription, but for a session that has since been re-mapped: the registry's
    // mapping for `payments` is m1, so this one is stale and must not read.
    const stale = subscribe(bus, "m-old");
    assert.equal((await fetch(url(base, stale))).status, 409, "a stale mapping is refused");
    assert.deepEqual(calls, [], "neither refusal reached the reader");

    const live = subscribe(bus, "m1");
    // No turn asked about: answered, not errored, and still no read.
    const empty = await fetch(`${base}/api/sessions/payments/trace?token=${TOKEN}&subscriptionId=${live}`);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { entries: [] });
    assert.deepEqual(calls, []);

    // The real read: the worker it runs against comes from the subscription, not from the path.
    const first = fetch(url(base, live));
    while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(calls, [{ endpointId: "local", threadId: "t1", turnId: "turn-9" }]);

    // While that one is in flight a second click is refused rather than fanned out -- the read
    // walks a whole run through the worker's own SQLite driver.
    const busy = await fetch(url(base, live, "turn-10"));
    assert.equal(busy.status, 409, "a second concurrent trace read is refused");
    assert.equal(calls.length, 1, "the busy refusal did not start a second walk");

    release();
    const done = await first;
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { entries: [{ atMs: 7, text: "deciding what to read first" }] });

    // And the guard is released, so the next click works.
    const again = fetch(url(base, live, "turn-10"));
    while (calls.length === 1) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    assert.equal((await again).status, 200);
    assert.deepEqual(calls[1], { endpointId: "local", threadId: "t1", turnId: "turn-10" });
  }, traceReads);
});

test("a worker whose provider reports no reasoning answers an empty trace, not an error", async () => {
  await withServer(async (base, _calls, bus) => {
    const { subscriptionId } = bus.subscribe({} as never, {
      nickname: "payments", endpointId: "local", threadId: "t1", mappingId: "m1", requestId: "r1",
    });
    const response = await fetch(`${base}/api/sessions/payments/trace?token=${TOKEN}&turnId=t&subscriptionId=${subscriptionId}`);
    assert.equal(response.status, 200, "no readWorkerTrace is 'nothing to show', not a failure");
    assert.deepEqual(await response.json(), { entries: [] });
  });
});

// Checked on the way in AND on the way out. A trace walk is long: the panel can close or the
// session can be re-mapped while it runs, and the answer is only worth sending to a subscription
// the worker still has.
test("a trace read whose subscription dies mid-walk is refused rather than answered", async () => {
  let release = () => {};
  const slow: WebReadsDeps = {
    ...reads,
    readWorkerTrace: async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return [{ atMs: 1, text: "reasoning nobody is waiting for" }];
    },
  };
  await withServer(async (base, _calls, bus) => {
    const socket = {} as never;
    const { subscriptionId } = bus.subscribe(socket, {
      nickname: "payments", endpointId: "local", threadId: "t1", mappingId: "m1", requestId: "r1",
    });
    const pending = fetch(`${base}/api/sessions/payments/trace?token=${TOKEN}&turnId=turn-9&subscriptionId=${subscriptionId}`);
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the read start

    bus.unsubscribe(socket);
    release();
    const response = await pending;
    assert.equal(response.status, 409, "the subscription that asked for it is gone");
  }, slow);
});
