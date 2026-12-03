import assert from "node:assert/strict";
import test from "node:test";
import { CursorRuntime } from "../../src/endpoints/cursor-runtime.ts";
import type { AcpClient, AcpSession, AcpUpdate } from "../../src/cursor-acp/client.ts";
import type { AppError } from "../../src/core/errors.ts";

// A stand-in for `cursor-agent acp`, driven by the test. Everything the runtime is allowed to
// ask of the transport goes through here, so a method the runtime invents shows up as a failure
// rather than as a silently absent call.
class FakeAcp {
  running = true;
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  readonly prompts = new Map<string, { resolve(reason: string): void; reject(error: Error): void }>();
  sessions: Array<{ sessionId: string; cwd?: string }> = [];
  models: AcpSession["models"] = {
    currentModelId: "composer-1",
    availableModels: [{ modelId: "composer-1", name: "Composer" }, { modelId: "grok-4.7", name: "Grok" }],
  };
  replay: Array<{ kind: string; text: string }> = [];
  private counter = 0;
  constructor(private readonly onUpdate: (update: AcpUpdate) => void) {}

  async start(): Promise<{ contentDigest: string }> { return { contentDigest: "digest" }; }
  async stop(): Promise<void> { this.running = false; }
  get contentDigest(): string { return "digest"; }

  async newSession(cwd: string): Promise<AcpSession> {
    this.calls.push({ method: "newSession", args: [cwd] });
    const sessionId = `session-${++this.counter}`;
    this.sessions.push({ sessionId, cwd });
    return { sessionId, ...(this.models === undefined ? {} : { models: this.models }) };
  }

  // Lets a test hold a load open so two of them can interleave.
  gate?: Promise<void>;

  async loadSession(sessionId: string, cwd: string): Promise<AcpSession> {
    this.calls.push({ method: "loadSession", args: [sessionId, cwd] });
    // The real server replays the conversation as ordinary updates BEFORE the call returns.
    for (const entry of this.replay) {
      this.onUpdate({ sessionId, update: { sessionUpdate: entry.kind, content: { type: "text", text: entry.text } } });
    }
    if (this.gate) await this.gate;
    return { sessionId, ...(this.models === undefined ? {} : { models: this.models }) };
  }

  async listSessions(): Promise<Array<{ sessionId: string; cwd?: string }>> { return this.sessions; }
  async setModel(sessionId: string, modelId: string): Promise<void> { this.calls.push({ method: "setModel", args: [sessionId, modelId] }); }
  async setMode(sessionId: string, modeId: string): Promise<void> { this.calls.push({ method: "setMode", args: [sessionId, modeId] }); }

  async prompt(sessionId: string, blocks: ReadonlyArray<Record<string, unknown>>): Promise<string> {
    this.calls.push({ method: "prompt", args: [sessionId, blocks] });
    return await new Promise<string>((resolve, reject) => { this.prompts.set(sessionId, { resolve, reject }); });
  }

  cancel(sessionId: string): void {
    this.calls.push({ method: "cancel", args: [sessionId] });
    this.prompts.get(sessionId)?.resolve("cancelled");
    this.prompts.delete(sessionId);
  }

  settle(sessionId: string, stopReason: string): void {
    this.prompts.get(sessionId)?.resolve(stopReason);
    this.prompts.delete(sessionId);
  }

  emit(sessionId: string, update: Record<string, unknown>): void { this.onUpdate({ sessionId, update }); }
  onUpdateListener(): () => void { return () => undefined; }
}

async function started(options: { model?: string; mode?: string } = {}): Promise<{
  endpoint: CursorRuntime; acp: FakeAcp; notes: Array<{ method: string; params: unknown }>;
}> {
  let acp!: FakeAcp;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    ...options,
    createClient: (handlers) => {
      acp = new FakeAcp(handlers.onUpdate);
      return acp as unknown as AcpClient;
    },
  });
  const notes: Array<{ method: string; params: unknown }> = [];
  endpoint.onNotification((method, params) => { notes.push({ method, params }); });
  await endpoint.start();
  return { endpoint, acp, notes };
}

test("a thread is an acp session: start returns its id and the configured model is applied", async () => {
  const { endpoint, acp } = await started({ model: "grok-4.7", mode: "ask" });
  const view = await endpoint.request<{ thread: { id: string; cwd: string }; model: string }>(
    "thread/start", { cwd: "/work/repo" },
  );
  assert.equal(view.thread.id, "session-1");
  assert.equal(view.thread.cwd, "/work/repo");
  assert.equal(view.model, "grok-4.7");
  assert.deepEqual(acp.calls.map((call) => call.method), ["newSession", "setModel", "setMode"]);
});

// Found by the deployment test, not by this file: `thread/start` always carries a creation
// nonce and `requireFreshThread` rejects a thread that does not echo it, so a runtime that
// ignored it could not create a single session in a real deployment -- while every stand-in
// test passed, because the stand-in never asked for it.
test("a thread echoes the creation nonce it was started with", async () => {
  const { endpoint } = await started();
  const view = await endpoint.request<{ thread: { threadSource: string | null } }>(
    "thread/start", { cwd: "/work/repo", ephemeral: false, threadSource: "operation-42" },
  );
  assert.equal(view.thread.threadSource, "operation-42");
  const read = await endpoint.request<{ thread: { threadSource: string | null } }>(
    "thread/read", { threadId: "session-1" },
  );
  assert.equal(read.thread.threadSource, "operation-42");
});

// A thread this process did not create has no nonce to echo, and `null` says exactly that
// rather than implying it was created by someone whose nonce happens not to match.
test("a resumed thread reports no creation nonce rather than a wrong one", async () => {
  const { endpoint } = await started();
  await endpoint.request("thread/resume", { threadId: "session-old", cwd: "/work/repo" });
  const read = await endpoint.request<{ thread: { threadSource: string | null } }>(
    "thread/read", { threadId: "session-old" },
  );
  assert.equal(read.thread.threadSource, null);
});

test("an endpoint with no configured model leaves the account default alone", async () => {
  const { endpoint, acp } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  assert.deepEqual(acp.calls.map((call) => call.method), ["newSession"]);
  // Reported from what the session said, not from a value QiYan invented.
  const models = await endpoint.request<{ data: Array<{ id: string }> }>("model/list", {});
  assert.deepEqual(models.data.map((model) => model.id), ["composer-1", "grok-4.7"]);
});

test("resume replays history into thread/turns/list without republishing it as live output", async () => {
  const { endpoint, acp, notes } = await started();
  acp.replay = [
    { kind: "user_message_chunk", text: "first question" },
    { kind: "agent_message_chunk", text: "first answer" },
    { kind: "user_message_chunk", text: "second question" },
    { kind: "agent_message_chunk", text: "second answer" },
  ];
  await endpoint.request("thread/resume", { threadId: "session-old", cwd: "/work/repo" });

  // The replay must NOT reach the owner as new messages: that is the whole reason the runtime
  // tracks a replaying flag.
  assert.deepEqual(notes.filter((note) => note.method === "item/completed"), []);

  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ text: string }> }>; nextCursor: null }>(
    "thread/turns/list", { threadId: "session-old", limit: 10, sortDirection: "asc" },
  );
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.data.map((turn) => turn.items.map((item) => item.text)), [
    ["first question", "first answer"],
    ["second question", "second answer"],
  ]);
});

// The replay flag is per THREAD, not per runtime. Nothing serializes two loads, and a single
// shared flag would be cleared by whichever finished first — after which the other thread's
// remaining replay would be republished to the owner as brand-new messages.
test("two interleaved resumes keep their own history and publish neither as live output", async () => {
  const { endpoint, acp, notes } = await started();
  let open!: () => void;
  acp.gate = new Promise<void>((resolve) => { open = resolve; });

  acp.replay = [{ kind: "user_message_chunk", text: "alpha question" }];
  const first = endpoint.request("thread/resume", { threadId: "thread-a", cwd: "/work/a" });
  acp.replay = [{ kind: "user_message_chunk", text: "beta question" }];
  const second = endpoint.request("thread/resume", { threadId: "thread-b", cwd: "/work/b" });
  open();
  await Promise.all([first, second]);

  for (const [threadId, expected] of [["thread-a", "alpha question"], ["thread-b", "beta question"]] as const) {
    const page = await endpoint.request<{ data: Array<{ items: Array<{ text: string }> }> }>(
      "thread/turns/list", { threadId },
    );
    assert.deepEqual(page.data.map((turn) => turn.items.map((item) => item.text)), [[expected]]);
  }
  assert.deepEqual(notes.filter((note) => note.method === "item/completed"), []);
});

test("a turn streams its text and settles completed; end_turn is not a failure", async () => {
  const { endpoint, acp, notes } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  const start = await endpoint.request<{ turn: { id: string; status: string } }>(
    "turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: [{ type: "text", text: "hi" }] },
  );
  assert.equal(start.turn.status, "inProgress");
  acp.emit("session-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
  acp.settle("session-1", "end_turn");
  await new Promise((resolve) => setImmediate(resolve));

  const completed = notes.find((note) => note.method === "turn/completed")?.params as {
    turn: { id: string; status: string; items: Array<{ text: string; phase: string }> };
  };
  assert.equal(completed.turn.id, "ctx:1");
  assert.equal(completed.turn.status, "completed");
  assert.deepEqual(completed.turn.items, [{ type: "agentMessage", id: "ctx:1:0", text: "hello", phase: "final_answer" }]);
});

// The agent stopping itself is a turn that ended with nothing more to say. Reporting it as
// interrupted would put a false "your work was cut short" in front of the owner.
test("no_progress_resume_guard settles as completed, not interrupted", async () => {
  const { endpoint, acp, notes } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "hi" });
  acp.settle("session-1", "no_progress_resume_guard");
  await new Promise((resolve) => setImmediate(resolve));
  const completed = notes.find((note) => note.method === "turn/completed")?.params as { turn: { status: string } };
  assert.equal(completed.turn.status, "completed");
});

// The finding that decided the whole transport: a second concurrent prompt CANCELS the first.
// Found by the deployment test: history served ONLY the session/load replay, so a worker that
// had just answered reported an empty transcript until QiYan restarted and resumed it.
test("a turn that runs here joins the thread's own history", async () => {
  const { endpoint, acp } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", {
    threadId: "session-1", clientUserMessageId: "ctx:1",
    input: [{ type: "text", text: "what is the answer" }],
  });
  acp.emit("session-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "forty-two" } });
  acp.settle("session-1", "end_turn");
  await new Promise((resolve) => setImmediate(resolve));

  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ text: string; phase: string }> }> }>(
    "thread/turns/list", { threadId: "session-1" },
  );
  assert.deepEqual(page.data.map((turn) => turn.items.map((item) => `${item.phase}:${item.text}`)), [
    ["request:what is the answer", "final_answer:forty-two"],
  ]);
});

// An interrupted turn still happened. A transcript that keeps the answer but drops the question
// is worse than one that shows both.
test("an interrupted turn still records what was asked", async () => {
  const { endpoint, acp } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "a question" });
  await endpoint.request("turn/interrupt", { threadId: "session-1", turnId: "ctx:1" });
  await new Promise((resolve) => setImmediate(resolve));
  const page = await endpoint.request<{ data: Array<{ items: Array<{ text: string }> }> }>(
    "thread/turns/list", { threadId: "session-1" },
  );
  assert.deepEqual(page.data.map((turn) => turn.items.map((item) => item.text)), [["a question"]]);
});

test("a second turn is refused rather than queued, because a concurrent prompt cancels the first", async () => {
  const { endpoint, acp } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "one" });
  await assert.rejects(
    () => endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:2", input: "two" }),
    (error: AppError) => error.code === "SESSION_BUSY",
  );
  assert.equal(acp.calls.filter((call) => call.method === "prompt").length, 1);
});

test("steer is refused with OPERATION_CONFLICT so the dispatcher sends it as its own turn", async () => {
  const { endpoint } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "one" });
  await assert.rejects(
    () => endpoint.request("turn/steer", { threadId: "session-1", input: "actually, do this" }),
    (error: AppError) => error.code === "OPERATION_CONFLICT",
  );
});

test("interrupt cancels, and the running prompt's own cancelled result settles the turn once", async () => {
  const { endpoint, acp, notes } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "one" });
  await endpoint.request("turn/interrupt", { threadId: "session-1", turnId: "ctx:1" });
  await new Promise((resolve) => setImmediate(resolve));
  const terminals = notes.filter((note) => note.method === "turn/completed");
  assert.equal(terminals.length, 1);
  assert.equal((terminals[0]!.params as { turn: { status: string } }).turn.status, "interrupted");
});

// The sequence the deployment test exercises and nothing else did: a turn, an interrupt, then
// the NEXT turn. The second turn's words must be its own.
test("the turn after an interrupt keeps its own answer", async () => {
  const { endpoint, acp, notes } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "first" });
  await endpoint.request("turn/interrupt", { threadId: "session-1", turnId: "ctx:1" });
  await new Promise((resolve) => setImmediate(resolve));

  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:2", input: "second" });
  acp.emit("session-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WEBOK" } });
  acp.settle("session-1", "end_turn");
  await new Promise((resolve) => setImmediate(resolve));

  const terminals = notes.filter((note) => note.method === "turn/completed")
    .map((note) => note.params as { turn: { id: string; status: string; items?: Array<{ text: string }> } });
  assert.deepEqual(terminals.map((terminal) => terminal.turn.id), ["ctx:1", "ctx:2"]);
  assert.equal(terminals[1]!.turn.status, "completed");
  assert.deepEqual(terminals[1]!.turn.items?.map((item) => item.text), ["WEBOK"]);
});

test("subagents are counted by quiesce and cleared when the turn that spawned them settles", async () => {
  const { endpoint, acp } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "one" });
  acp.emit("session-1", { sessionUpdate: "subagent_spawned", subagentSessionId: "sub-1", name: "reviewer", task: "review the diff" });
  let report = await endpoint.quiesce();
  assert.equal(report.empty, false);
  assert.deepEqual(report.sessions[0]!.backgroundTasks.map((task) => task.description), ["review the diff"]);

  // An unrecognised state retires the subagent rather than leaving it live forever. The
  // session is still reported, because its TURN is still running — that is a different reason.
  acp.emit("session-1", { sessionUpdate: "subagent_state_update", subagentSessionId: "sub-1", state: "finished" });
  report = await endpoint.quiesce();
  assert.deepEqual(report.sessions[0]!.backgroundTasks, []);

  // And a dropped state update cannot strand the session: settling the turn clears them.
  acp.emit("session-1", { sessionUpdate: "subagent_spawned", subagentSessionId: "sub-2", name: "other", task: "" });
  acp.settle("session-1", "end_turn");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await endpoint.quiesce()).empty, true);
});

test("an input item with no acp block is refused, never dropped", async () => {
  const { endpoint } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await assert.rejects(
    () => endpoint.request("turn/start", {
      threadId: "session-1", clientUserMessageId: "ctx:1",
      input: [{ type: "audio", data: "..." }],
    }),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY",
  );
});

test("an attachment becomes a block the agent can actually read", async () => {
  const { endpoint, acp } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", {
    threadId: "session-1", clientUserMessageId: "ctx:1",
    input: [{ type: "text", text: "look at this" }, { type: "localImage", path: "/tmp/shot.png" }],
  });
  const prompt = acp.calls.find((call) => call.method === "prompt")!;
  assert.deepEqual(prompt.args[1], [
    { type: "text", text: "look at this" },
    { type: "resource_link", uri: "file:///tmp/shot.png", name: "/tmp/shot.png" },
  ]);
});

test("thread/list answers from the server's own session list", async () => {
  const { endpoint } = await started();
  await endpoint.request("thread/start", { cwd: "/work/a" });
  await endpoint.request("thread/start", { cwd: "/work/b" });
  const list = await endpoint.request<{ data: Array<{ id: string; cwd: string }> }>("thread/list", {});
  assert.deepEqual(list.data.map((row) => row.id), ["session-1", "session-2"]);
});

// Each of these is absent from the ACP surface, verified against the CLI's own method table.
// They refuse BY NAME so nothing upstream reads a gap as a fact about the session.
test("capabilities ACP does not have are refused by name", async () => {
  const { endpoint } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  for (const method of [
    "thread/compact/start", "thread/archive", "thread/name/set",
    "thread/goal/get", "thread/goal/set", "thread/goal/clear", "thread/tasks/stop",
  ]) {
    await assert.rejects(
      () => endpoint.request(method, { threadId: "session-1" }),
      (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY" && error.message.includes(method),
      `${method} should refuse by name`,
    );
  }
});

test("a reasoning effort is refused: cursor encodes it in the model id", async () => {
  const { endpoint } = await started();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await assert.rejects(
    () => endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "hi", effort: "high" }),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY",
  );
});

test("losing the cli settles every running turn instead of leaving a caller waiting", async () => {
  let handlers!: { onUpdate(update: AcpUpdate): void; onExit(reason: string): void };
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    createClient: (given) => {
      handlers = given;
      return new FakeAcp(given.onUpdate) as unknown as AcpClient;
    },
  });
  const notes: Array<{ method: string; params: unknown }> = [];
  endpoint.onNotification((method, params) => { notes.push({ method, params }); });
  await endpoint.start();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", { threadId: "session-1", clientUserMessageId: "ctx:1", input: "one" });
  handlers.onExit("exit_1");
  assert.equal(endpoint.state, "unavailable");
  assert.equal(endpoint.lossReason, "exit_1");
  const completed = notes.find((note) => note.method === "turn/completed")?.params as { turn: { status: string } };
  assert.equal(completed.turn.status, "interrupted");
});
