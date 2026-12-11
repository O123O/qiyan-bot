import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { PiRuntime, splitModel, thinkingLevels, type PiProcessLike } from "../../src/endpoints/pi-runtime.ts";
import type { PiEvent, PiProcessOptions } from "../../src/pi/rpc-process.ts";
import { sessionDir, turnsOf, type PiEntry } from "../../src/pi/session-file.ts";

// An in-memory `pi`: records every command, answers from a table the test can override, and lets the
// test push events as Pi would.
class FakePi implements PiProcessLike {
  readonly commands: Array<Record<string, unknown>> = [];
  running = false;
  closed = false;
  answers: Record<string, (command: Record<string, unknown>) => unknown> = {
    get_state: () => ({ model: { provider: "nv", id: "m/a", contextWindow: 1000 }, thinkingLevel: "medium" }),
    set_model: (command) => ({ provider: command.provider, id: command.modelId, contextWindow: 2000 }),
    prompt: (command) => (String(command.message).startsWith("/") ? { disposition: "handled" } : { disposition: "started" }),
    get_available_models: () => ({ models: [
      { provider: "nv", id: "m/a", name: "Model A", contextWindow: 1000, reasoning: true, thinkingLevelMap: { off: null, low: "l", medium: "m", high: "h" } },
      { provider: "nv", id: "m/b", contextWindow: 500, reasoning: false },
    ] }),
    clear_queue: () => ({ steering: [], followUp: [] }),
  };
  constructor(readonly options: PiProcessOptions) {}
  async start(): Promise<void> { this.running = true; }
  async request<T>(command: Record<string, unknown> & { type: string }): Promise<T> {
    if (!this.running) throw new AppError("ENDPOINT_UNAVAILABLE", "not running");
    this.commands.push(command);
    const answer = this.answers[command.type];
    return (answer ? answer(command) : undefined) as T;
  }
  async close(): Promise<void> { this.running = false; this.closed = true; }
  emit(event: PiEvent): void { this.options.onEvent(event); }
  die(reason = "exit_1"): void { this.running = false; this.options.onExit(reason); }
  sent(): string[] {
    return this.commands.map((command) => (command.type === "prompt" ? `prompt:${command.message}` : command.type === "steer" ? `steer:${command.message}` : String(command.type)));
  }
}

const assistant = (text: string, extra: Record<string, unknown> = {}) =>
  ({ role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 1, totalTokens: 16 }, ...extra });

async function setup(overrides: Partial<ConstructorParameters<typeof PiRuntime>[0]> = {}) {
  const agentDir = await mkdtemp(join(tmpdir(), "qiyan-pi-agent-"));
  const processes: FakePi[] = [];
  const notifications: Array<[string, any]> = [];
  const lost: string[] = [];
  let configure: (pi: FakePi) => void = () => undefined;
  const runtime = new PiRuntime({
    id: "pi", command: "pi", extensionPath: "/ext.mjs", agentDir, env: {},
    createProcess: (options) => { const pi = new FakePi(options); configure(pi); processes.push(pi); return pi; },
    onThreadRuntimeLost: (threadId) => lost.push(threadId),
    ...overrides,
  });
  runtime.onNotification((method, params) => notifications.push([method, params]));
  await runtime.start();
  const started = async (cwd = "/proj") => {
    const view = await runtime.request<any>("thread/start", { cwd, threadSource: "op-1" });
    return { threadId: view.thread.id as string, view, pi: processes.at(-1)! };
  };
  return { runtime, processes, notifications, lost, agentDir, started, configure: (fn: (pi: FakePi) => void) => { configure = fn; } };
}

const methods = (notifications: Array<[string, any]>) => notifications.map(([method]) => method);

test("a model is named <provider>/<modelId>, split at the first slash", () => {
  assert.deepEqual(splitModel("nvidia-inference/gcp/google/x"), { provider: "nvidia-inference", id: "gcp/google/x" });
  assert.throws(() => splitModel("noslash"), (error: unknown) => error instanceof AppError && error.code === "CONFIGURATION_ERROR");
  assert.deepEqual(thinkingLevels({ provider: "p", id: "i", reasoning: true, thinkingLevelMap: { off: null, low: "x", high: "y" } }), ["low", "high"]);
  assert.deepEqual(thinkingLevels({ provider: "p", id: "i", reasoning: false }), []);
});

test("starting a worker starts its pi on a session QiYan names, with the extension, and reports its settings", async () => {
  const { runtime, started, agentDir } = await setup({ model: "nv/m/b", rulesFile: "/rules.md" });
  const { threadId, view, pi } = await started();
  const args = pi.options.args;
  assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
  assert.ok(args.includes("--approve"));
  assert.equal(args[args.indexOf("--session-id") + 1], threadId);
  assert.equal(args[args.indexOf("--session-dir") + 1], sessionDir(agentDir, "/proj"));
  assert.equal(args[args.indexOf("-e") + 1], "/ext.mjs");
  assert.equal(args[args.indexOf("--append-system-prompt") + 1], "/rules.md");
  assert.deepEqual(pi.sent(), ["set_steering_mode", "get_state", "set_model"]);
  assert.equal(view.thread.threadSource, "op-1");
  assert.equal(view.model, "nv/m/b");
  assert.equal(view.reasoningEffort, "medium");
  await runtime.closeConnection();
});

test("a turn sends its settings, then its marker, then its prompt -- and is announced before its first word", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  // Events in the same chunk as the prompt's response arrive before turn/start can announce it.
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hel" } });
    return { disposition: "started" };
  };
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: [{ type: "text", text: "hi" }], model: "nv/m/b", effort: "high" });
  assert.deepEqual(pi.sent().slice(-4), ["set_model", "set_thinking_level", "prompt:/qiyan-turn t-1", "prompt:hi"]);
  const order = methods(notifications);
  assert.ok(order.indexOf("turn/started") < order.indexOf("item/agentMessage/delta"));
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "again" }),
    (error: unknown) => error instanceof AppError && error.code === "SESSION_BUSY");
  await runtime.closeConnection();
});

test("each message that says something is one item, and settling makes them the final answer", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.emit({ type: "message_end", message: { role: "user", content: "go" } });
  pi.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "one" } });
  pi.emit({ type: "message_end", message: assistant("one") });
  pi.emit({ type: "message_end", message: assistant("", { stopReason: "toolUse" }) });
  pi.emit({ type: "message_end", message: assistant("two") });
  pi.emit({ type: "agent_settled", aborted: false });
  const completed = notifications.filter(([method]) => method === "turn/completed").map(([, params]) => params);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].turn.status, "completed");
  assert.deepEqual(completed[0].turn.items.map((item: any) => [item.id, item.text, item.phase]),
    [["t-1:0", "one", "final_answer"], ["t-1:1", "two", "final_answer"]]);
  assert.ok(methods(notifications).includes("thread/tokenUsage/updated"));
  await runtime.closeConnection();
});

test("a failed turn ends with the reason; an aborted one offers nothing as the answer", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.emit({ type: "message_end", message: assistant("partial") });
  pi.emit({ type: "message_end", message: assistant("", { stopReason: "error", errorMessage: "quota exceeded" }) });
  pi.emit({ type: "agent_settled", aborted: false });
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "go" });
  pi.emit({ type: "message_end", message: assistant("half", { stopReason: "aborted" }) });
  pi.emit({ type: "agent_settled", aborted: true });
  const [failed, aborted] = notifications.filter(([method]) => method === "turn/completed").map(([, params]) => params.turn);
  assert.equal(failed.status, "interrupted");
  assert.deepEqual(failed.items.map((item: any) => [item.id, item.text]), [["t-1:0", "partial"], ["t-1:failure", "This turn failed: quota exceeded."]]);
  assert.equal(aborted.status, "interrupted");
  assert.equal(aborted.items[0].phase, "response");
  await runtime.closeConnection();
});

test("a steer records its id first and joins the running turn", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await assert.rejects(runtime.request("turn/steer", { threadId, input: "x" }), (error: unknown) => error instanceof AppError && error.code === "SESSION_IDLE");
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  const answer = await runtime.request<any>("turn/steer", { threadId, input: "also", clientUserMessageId: "c-1", expectedTurnId: "t-1" });
  assert.equal(answer.turnId, "t-1");
  assert.deepEqual(pi.sent().slice(-2), ["prompt:/qiyan-steer c-1", "steer:also"]);
  await assert.rejects(runtime.request("turn/steer", { threadId, input: "x", expectedTurnId: "old" }),
    (error: unknown) => error instanceof AppError && error.code === "OPERATION_CONFLICT");
  await runtime.closeConnection();
});

test("a steer left queued when the run settles is run as its own turn, under its own id", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  await runtime.request("turn/steer", { threadId, input: "late words", clientUserMessageId: "c-9" });
  pi.answers.clear_queue = () => ({ steering: ["late words"], followUp: [] });
  pi.emit({ type: "queue_update", steering: ["late words"], followUp: [] });
  pi.emit({ type: "message_end", message: assistant("done") });
  pi.emit({ type: "agent_settled", aborted: false });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pi.sent().slice(-3), ["clear_queue", "prompt:/qiyan-turn c-9", "prompt:late words"]);
  assert.ok(notifications.some(([method, params]) => method === "turn/started" && params.turn.id === "c-9"));
  await runtime.closeConnection();
});

test("the owner's interrupt pauses the goal first, then aborts", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  await runtime.request("turn/interrupt", { threadId, turnId: "t-1" });
  assert.deepEqual(pi.sent().slice(-2), ["prompt:/qiyan-goal interrupt", "abort"]);
  await runtime.closeConnection();
});

test("a worker's pi dying mid-turn interrupts the turn and asks for recovery, a bounded number of times", async () => {
  const { runtime, started, notifications, lost, processes } = await setup();
  const { threadId } = await started();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await runtime.request("turn/start", { threadId, clientUserMessageId: `t-${attempt}`, input: "go" });
    processes.at(-1)!.die();
  }
  assert.equal(notifications.filter(([method, params]) => method === "turn/completed" && params.turn.status === "interrupted").length, 4);
  assert.deepEqual(lost, [threadId, threadId, threadId]);
  assert.equal(processes.length, 4, "each turn after a death starts a new pi on the same session");
  await runtime.closeConnection();
});

test("an idle worker's pi is reaped, and the next turn starts a new one", async () => {
  const { runtime, started, processes } = await setup({ idleReapMs: 10 });
  const { threadId, pi } = await started();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pi.closed, true);
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  assert.equal(processes.length, 2);
  await runtime.closeConnection();
});

test("setting a goal on an idle worker runs the command and starts a turn; the goal is announced", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => {
    const message = String(command.message);
    if (message.startsWith("/qiyan-goal set ")) {
      pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "qiyan.goal", data: { goalId: "g1", objective: message.slice(16), status: "active", continuations: 0, updatedAt: 5 } } });
    }
    return message.startsWith("/") ? { disposition: "handled" } : { disposition: "started" };
  };
  const answer = await runtime.request<any>("thread/goal/set", { threadId, objective: "ship it", effort: "high" });
  assert.deepEqual(answer.goal, { objective: "ship it", status: "active", goalId: "g1", continuationCount: 0, updatedAt: 5 });
  const sent = pi.sent();
  assert.equal(sent[sent.indexOf("prompt:/qiyan-goal set ship it") + 1], "set_thinking_level");
  assert.ok(sent.some((entry) => entry.startsWith("prompt:Work toward your goal")));
  assert.ok(notifications.some(([method, params]) => method === "thread/goal/updated" && params.goal.objective === "ship it"));
  await assert.rejects(runtime.request("thread/goal/set", { threadId, objective: "x", tokenBudget: 5 }),
    (error: unknown) => error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY");
  await runtime.closeConnection();
});

test("models come from a short-lived pi, with each model's thinking levels, and are cached", async () => {
  const { runtime, processes } = await setup({ model: "nv/m/a" });
  const first = await runtime.request<any>("model/list", {});
  await runtime.request("model/list", {});
  assert.equal(processes.length, 1);
  assert.ok(processes[0]!.options.args.includes("--no-session"));
  assert.equal(processes[0]!.closed, true);
  assert.deepEqual(first.data[0], {
    id: "nv/m/a", model: "nv/m/a", displayName: "Model A", hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "medium", isDefault: true, contextWindow: 1000,
  });
  assert.deepEqual(first.data[1].supportedReasoningEfforts, []);
  await runtime.closeConnection();
});

async function writeSession(agentDir: string, cwd: string, threadId: string, entries: Array<Record<string, unknown>>): Promise<void> {
  const dir = sessionDir(agentDir, cwd);
  await mkdir(dir, { recursive: true });
  let parent: string | null = null;
  const lines = [JSON.stringify({ type: "session", version: 3, id: threadId, cwd })];
  entries.forEach((entry, index) => {
    const id = `e${index}`;
    lines.push(JSON.stringify({ id, parentId: parent, timestamp: new Date(1000 + index).toISOString(), ...entry }));
    parent = id;
  });
  await writeFile(join(dir, `2026-01-01T00-00-00-000Z_${threadId}.jsonl`), `${lines.join("\n")}\n`);
}

test("a resumed worker reports its settings, goal and history from the file, starting no process", async () => {
  const { runtime, processes, agentDir, notifications } = await setup({ model: "nv/fallback" });
  await writeSession(agentDir, "/proj", "s-1", [
    { type: "model_change", provider: "nv", modelId: "m/z" },
    { type: "thinking_level_change", thinkingLevel: "high" },
    { type: "custom", customType: "qiyan.turn", data: { turnId: "t-1" } },
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" } },
    { type: "custom", customType: "qiyan.settled", data: { turnId: "t-1", aborted: false } },
    { type: "custom", customType: "qiyan.goal", data: { goalId: "g", objective: "o", status: "paused", continuations: 2, updatedAt: 9 } },
  ]);
  const view = await runtime.request<any>("thread/resume", { threadId: "s-1", cwd: "/proj" });
  assert.equal(view.model, "nv/m/z");
  assert.equal(view.reasoningEffort, "high");
  assert.ok(notifications.some(([method, params]) => method === "thread/goal/updated" && params.goal.status === "paused"));
  const page = await runtime.request<any>("thread/turns/list", { threadId: "s-1", limit: 10, sortDirection: "desc" });
  assert.deepEqual(page.data.map((turn: any) => [turn.id, turn.status, turn.items.map((item: any) => item.id)]),
    [["t-1", "completed", ["t-1:request", "t-1:0"]]]);
  const goal = await runtime.request<any>("thread/goal/get", { threadId: "s-1" });
  assert.equal(goal.goal.continuationCount, 2);
  const listed = await runtime.request<any>("thread/list", { cwd: "/proj" });
  assert.deepEqual(listed.data.map((row: any) => [row.id, row.preview, row.status.type]), [["s-1", "hi", "idle"]]);
  assert.equal(processes.length, 0);
  await runtime.closeConnection();
});

// The ids both views give one turn must be the same, or the panel shows every answer twice and the
// relay posts it twice under two keys. One sequence of messages, through both.
test("the live view and the stored view split a turn into the same items", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  const messages = [
    { role: "user", content: "go" },
    assistant("thinking aloud"),
    assistant("", { stopReason: "toolUse" }),
    { role: "toolResult", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: "a steer" },
    assistant("partial before a retry", { stopReason: "error", errorMessage: "flaky" }),
    assistant("the answer"),
  ];
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  for (const message of messages) pi.emit({ type: "message_end", message });
  pi.emit({ type: "agent_settled", aborted: false });
  const live = notifications.find(([method]) => method === "turn/completed")![1].turn.items
    .map((item: any) => [item.id, item.text, item.phase]);
  const entries: PiEntry[] = [
    { type: "custom", customType: "qiyan.turn", data: { turnId: "t-1" } },
    ...messages.map((message) => ({ type: "message", message })),
    { type: "custom", customType: "qiyan.settled", data: { turnId: "t-1", aborted: false } },
  ];
  const stored = turnsOf(entries)[0]!.items.filter((item) => item.type === "agentMessage")
    .map((item) => [item.id, item.text, item.phase]);
  assert.deepEqual(live, stored);
  await runtime.closeConnection();
});
