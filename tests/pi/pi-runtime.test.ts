import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError, observedOutcome } from "../../src/core/errors.ts";
import { PiRuntime, splitModel, thinkingLevels, type PiProcessLike } from "../../src/endpoints/pi-runtime.ts";
import type { PiEvent, PiProcessOptions } from "../../src/pi/rpc-process.ts";
import { sessionDir, turnsOf, type PiEntry } from "../../src/pi/session-file.ts";
import { normalize } from "../../src/webui/worker-stream.ts";
import { workerConversationRows } from "../../src/webui/worker-conversation.ts";
import { workerItemMessageId } from "../../webui-client/src/worker-chat-stream.ts";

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
    get_commands: () => ({ commands: [{ name: "goal", source: "extension" }, { name: "qiyan-turn", source: "extension" }] }),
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

test("no pi starts while its rules_file cannot be read", async () => {
  const { processes, started } = await setup({ rulesFile: join(tmpdir(), "qiyan-no-such-rules.md") });
  await assert.rejects(started(), (error: unknown) => error instanceof AppError && error.code === "CONFIGURATION_ERROR");
  assert.equal(processes.length, 0);
});

test("starting a worker starts its pi on a session QiYan names, with the extension, and reports its settings", async () => {
  const rulesFile = join(await mkdtemp(join(tmpdir(), "qiyan-pi-rules-")), "rules.md");
  await writeFile(rulesFile, "Be brief.\n");
  const { runtime, started, agentDir } = await setup({ model: "nv/m/b", rulesFile });
  const { threadId, view, pi } = await started();
  const args = pi.options.args;
  assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
  assert.ok(args.includes("--approve"));
  assert.equal(args[args.indexOf("--session-id") + 1], threadId);
  assert.equal(args[args.indexOf("--session-dir") + 1], sessionDir(agentDir, "/proj"));
  assert.equal(args[args.indexOf("-e") + 1], "/ext.mjs");
  assert.equal(args[args.indexOf("--append-system-prompt") + 1], rulesFile);
  assert.deepEqual(pi.sent(), ["set_steering_mode", "get_commands", "get_state", "set_model"]);
  assert.equal(pi.options.env.MYPI_SCHEDULES, "1", "mypi fires schedules: QiYan keeps the process running for them");
  assert.equal(pi.options.env.MYPI_GOAL_LAP_RUNS, "1", "each goal lap is a run of its own");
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

test("the owner's interrupt aborts, then pauses an active goal; with no goal it only aborts", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  await runtime.request("turn/interrupt", { threadId, turnId: "t-1" });
  assert.deepEqual(pi.sent().slice(-1), ["abort"]);
  pi.emit({ type: "agent_settled", aborted: true });
  pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "mypi-goal", data: { goalId: "g", objective: "o", status: "active", laps: 0 } } });
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "go" });
  await runtime.request("turn/interrupt", { threadId, turnId: "t-2" });
  assert.deepEqual(pi.sent().slice(-2), ["abort", "prompt:/goal pause interrupted by the owner"]);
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
    if (message.startsWith("/goal set ")) {
      pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "mypi-goal", data: { goalId: "g1", objective: message.slice(10), status: "active", laps: 0, updatedAt: 5 } } });
    }
    return message.startsWith("/") ? { disposition: "handled" } : { disposition: "started" };
  };
  const answer = await runtime.request<any>("thread/goal/set", { threadId, objective: "ship it", effort: "high" });
  assert.deepEqual(answer.goal, { objective: "ship it", status: "active", goalId: "g1", continuationCount: 0, updatedAt: 5 });
  const sent = pi.sent();
  assert.equal(sent[sent.indexOf("prompt:/goal set ship it") + 1], "set_thinking_level");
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
    { type: "custom", customType: "mypi-goal", data: { goalId: "g", objective: "o", status: "paused", laps: 2, updatedAt: 9 } },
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

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settleTicks = async () => { for (let index = 0; index < 10; index += 1) await tick(); };

test("a steer whose turn ends before it is sent is withdrawn, and the caller told to send it as a new turn", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/qiyan-steer c-1")) pi.emit({ type: "agent_settled", aborted: false });
    return String(command.message).startsWith("/") ? { disposition: "handled" } : { disposition: "started" };
  };
  await assert.rejects(runtime.request("turn/steer", { threadId, input: "late", clientUserMessageId: "c-1" }),
    (error: unknown) => error instanceof AppError && error.code === "OPERATION_CONFLICT");
  assert.deepEqual(pi.sent().slice(-2), ["prompt:/qiyan-steer c-1", "prompt:/qiyan-steer cancel c-1"]);
  assert.ok(!pi.sent().includes("steer:late"));
  await runtime.closeConnection();
});

test("a steer that reaches pi as its run settles runs as its own turn, once, and says so", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  let queued: string[] = [];
  pi.answers.steer = (command) => {
    queued = [String(command.message)];
    pi.emit({ type: "queue_update", steering: queued, followUp: [] });
    pi.emit({ type: "agent_settled", aborted: false });
    return undefined;
  };
  pi.answers.clear_queue = () => { const steering = queued; queued = []; return { steering, followUp: [] }; };
  const answer = await runtime.request<any>("turn/steer", { threadId, input: "late", clientUserMessageId: "c-1" });
  await settleTicks();
  assert.equal(answer.turnId, "c-1", "reported under the turn it really went into");
  assert.equal(pi.sent().filter((sent) => sent === "prompt:late").length, 1);
  assert.equal(notifications.filter(([method, params]) => method === "turn/started" && params.turn.id === "c-1").length, 1);
  // The caller's retry of the same message as a new turn is that turn, not a second one.
  const retried = await runtime.request<any>("turn/start", { threadId, clientUserMessageId: "c-1", input: "late" });
  assert.equal(retried.turn.id, "c-1");
  assert.equal(pi.sent().filter((sent) => sent === "prompt:late").length, 1);
  await runtime.closeConnection();
});

test("steers queued for a turn the owner interrupted are dropped, not carried into the next turn", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  await runtime.request("turn/steer", { threadId, input: "more", clientUserMessageId: "c-1" });
  pi.emit({ type: "queue_update", steering: ["more"], followUp: [] });
  pi.emit({ type: "agent_settled", aborted: true });
  await settleTicks();
  assert.equal(pi.sent().at(-1), "clear_queue");
  assert.equal(notifications.filter(([method]) => method === "turn/started").length, 1);
  await runtime.closeConnection();
});

test("a goal whose run cannot start is paused with the reason before the failure is reported", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => (String(command.message).startsWith("/") ? { disposition: "handled" } : { disposition: "queued" });
  await assert.rejects(runtime.request("thread/goal/set", { threadId, objective: "ship it" }),
    (error: unknown) => error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY");
  assert.match(pi.sent().at(-1)!, /^prompt:\/goal pause the goal's run could not start: pi handled the message/u);
  await runtime.closeConnection();
});

test("an unanswered prompt stops the worker's pi rather than leave it running a turn QiYan let go", async () => {
  const { runtime, started, notifications, lost, processes } = await setup();
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    throw new AppError("OPERATION_UNCERTAIN", "pi did not answer prompt");
  };
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" }),
    (error: unknown) => error instanceof AppError && error.code === "OPERATION_UNCERTAIN");
  assert.equal(pi.closed, true);
  assert.ok(!methods(notifications).includes("turn/started"));
  assert.deepEqual(lost, []);
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "go" });
  assert.equal(processes.length, 2);
  await runtime.closeConnection();
});

test("a pi that dies before its turn was announced reports no turn end and asks for no resume", async () => {
  const { runtime, started, notifications, lost } = await setup();
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    pi.die();
    throw new AppError("OPERATION_UNCERTAIN", "pi exited before answering prompt");
  };
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" }));
  assert.ok(!methods(notifications).includes("turn/completed"));
  assert.deepEqual(lost, []);
  await runtime.closeConnection();
});

test("a compaction that failed is not an item", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.emit({ type: "agent_start" });
  pi.emit({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, errorMessage: "too small" });
  pi.emit({ type: "compaction_end", reason: "threshold", result: { summary: "s" }, aborted: false });
  const compactions = notifications.filter(([method, params]) => method === "item/completed" && params.item.type === "contextCompaction");
  assert.deepEqual(compactions.map(([, params]) => params.item.id), ["t-1:compaction:0"]);
  await runtime.closeConnection();
});

test("a worker's model survives its pi being replaced before the session wrote anything", async () => {
  const { runtime, started, processes } = await setup({ model: "nv/m/b", idleReapMs: 10 });
  const { threadId } = await started();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  const second = processes[1]!;
  assert.ok(second.commands.some((command) => command.type === "set_model" && command.modelId === "m/b"),
    "the new process is put back on the model QiYan applied");
  assert.equal((await runtime.request<any>("thread/read", { threadId })).model, "nv/m/b");
  await runtime.closeConnection();
});

test("a turn still ends when its pi dies and a replacement starts before the loss is reported", async () => {
  const { runtime, started, notifications, lost, processes } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.running = false; // exited; its output still draining, so the loss is not reported yet
  await runtime.request("turn/interrupt", { threadId, turnId: "t-1" }).catch(() => undefined);
  assert.equal(processes.length, 2, "the interrupt started a replacement");
  pi.options.onExit("exit_1");
  assert.ok(notifications.some(([method, params]) => method === "turn/completed" && params.turn.id === "t-1"));
  assert.deepEqual(lost, [threadId]);
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "go" });
  await runtime.closeConnection();
});

test("a steer in flight when the owner's interrupt ends its turn is taken back, not run", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.answers.steer = () => { pi.emit({ type: "agent_settled", aborted: true }); return undefined; };
  await assert.rejects(runtime.request("turn/steer", { threadId, input: "more", clientUserMessageId: "c-1" }),
    (error: unknown) => error instanceof AppError && error.code === "OPERATION_CONFLICT");
  await settleTicks();
  assert.ok(pi.sent().includes("prompt:/qiyan-steer cancel c-1"));
  assert.equal(notifications.filter(([method]) => method === "turn/started").length, 1);
  await runtime.closeConnection();
});

test("a steer Pi rewrote before queueing is still rescued under its own id", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  let queued: string[] = [];
  pi.answers.steer = () => {
    queued = ["expanded skill text"];
    pi.emit({ type: "agent_settled", aborted: false });
    return undefined;
  };
  pi.answers.clear_queue = () => { const steering = queued; queued = []; return { steering, followUp: [] }; };
  const answer = await runtime.request<any>("turn/steer", { threadId, input: "/skill:x", clientUserMessageId: "c-1" });
  assert.equal(answer.turnId, "c-1");
  await runtime.closeConnection();
});

test("a turn that finished as its pi exited reads as finished, though a replacement already started", async () => {
  const { runtime, started, notifications, lost } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.running = false;
  await runtime.request("thread/name/set", { threadId, name: "x" });
  pi.emit({ type: "message_end", message: assistant("the answer") });
  pi.emit({ type: "agent_settled", aborted: false });
  pi.options.onExit("exit_0");
  const completed = notifications.filter(([method]) => method === "turn/completed").map(([, params]) => params.turn);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].status, "completed");
  assert.equal(completed[0].items[0].phase, "final_answer");
  assert.deepEqual(lost, []);
  await runtime.closeConnection();
});

test("a steer in flight across the owner's interrupt is refused, and a new turn's queue is left alone", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.answers.steer = async () => {
    pi.emit({ type: "agent_settled", aborted: true });
    await runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "next" });
    return undefined;
  };
  // The interrupt's discard cleared it from Pi's queue: it is in no turn, so the caller is told to resend.
  await assert.rejects(runtime.request("turn/steer", { threadId, input: "more", clientUserMessageId: "c-1" }),
    (error: unknown) => error instanceof AppError && error.code === "OPERATION_CONFLICT");
  await settleTicks();
  assert.ok(pi.sent().includes("prompt:/qiyan-steer cancel c-1"));
  assert.ok(!pi.sent().slice(pi.sent().indexOf("prompt:next")).includes("clear_queue"), "t-2's queue is left alone");
  await runtime.closeConnection();
});

// ---- Revision 3: runs mypi starts by itself, and keeping a worker's pi running for them ----------

const selfMarker = (turnId: string, customType = "mypi-scheduled-prompt") =>
  ({ type: "entry_appended", entry: { type: "custom", customType: "qiyan.turn", data: { turnId, self: true, customType } } });
const busyError = () => new AppError("OPERATION_FAILED", "pi prompt: Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");

test("a run mypi starts by itself is a turn under its marker's id, delivered like any other", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  pi.emit(selfMarker("s-1"));
  pi.emit({ type: "agent_start" });
  pi.emit({ type: "message_end", message: assistant("CI is green") });
  pi.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(notifications.find(([method]) => method === "turn/started")?.[1].turn.id, "s-1");
  const completed = notifications.find(([method]) => method === "turn/completed")![1];
  assert.equal(completed.turn.id, "s-1");
  assert.deepEqual(completed.turn.items.map((item: any) => [item.id, item.text, item.phase]), [["s-1:0", "CI is green", "final_answer"]]);
  await runtime.closeConnection();
});

test("the owner's message steers into a run mypi started, and its id is the steer's", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  pi.emit(selfMarker("s-1"));
  pi.emit({ type: "agent_start" });
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" }),
    (error: unknown) => error instanceof AppError && error.code === "SESSION_BUSY" && error.details?.runningTurnId === "s-1" && error.details?.definite === true);
  const answer = await runtime.request<any>("turn/steer", { threadId, clientUserMessageId: "c-1", input: "also lint", expectedTurnId: "s-1" });
  assert.equal(answer.turnId, "s-1");
  assert.deepEqual(pi.sent().slice(-2), ["prompt:/qiyan-steer c-1", "steer:also lint"]);
  await runtime.closeConnection();
});

test("a prompt refused because mypi started a run first reports that run and names it to the caller", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => {
    const message = String(command.message);
    if (message.startsWith("/")) return { disposition: "handled" };
    pi.emit(selfMarker("s-1"));
    pi.emit({ type: "agent_start" });
    throw busyError();
  };
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" }),
    (error: unknown) => error instanceof AppError && error.code === "SESSION_BUSY" && error.details?.runningTurnId === "s-1");
  assert.deepEqual(notifications.filter(([method]) => method === "turn/started").map(([, params]) => params.turn.id), ["s-1"]);
  assert.ok(pi.sent().includes("prompt:/qiyan-turn"), "the refused prompt's pending id is withdrawn");
  pi.emit({ type: "message_end", message: assistant("done") });
  pi.emit({ type: "agent_settled", aborted: false });
  assert.equal(notifications.find(([method]) => method === "turn/completed")?.[1].turn.id, "s-1");
  await runtime.closeConnection();
});

test("a prompt refused by a compaction that then ends with no run starts after all", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  let refusals = 0;
  pi.answers.prompt = (command) => {
    const message = String(command.message);
    if (message.startsWith("/")) return { disposition: "handled" };
    if (refusals++ === 0) throw new AppError("OPERATION_FAILED", "pi prompt: Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
    return { disposition: "started" };
  };
  pi.answers.get_state = () => ({ isStreaming: false, isCompacting: false });
  const answer = await runtime.request<any>("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  assert.equal(answer.turn.id, "t-1");
  assert.deepEqual(notifications.filter(([method]) => method === "turn/started").map(([, params]) => params.turn.id), ["t-1"]);
  await runtime.closeConnection();
});

test("a compaction Pi refuses failed outright: nothing happened", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  pi.answers.compact = () => { throw new AppError("OPERATION_FAILED", "pi compact: Nothing to compact (session too small)"); };
  const error = await runtime.request("thread/compact/start", { threadId }).then(() => undefined, (caught: unknown) => caught);
  assert.ok(error instanceof AppError && /Nothing to compact/u.test(error.message));
  assert.equal(observedOutcome(error), "no_effect");
  // A failure that may come after the entry's write is left uncertain.
  pi.answers.compact = () => { throw new AppError("OPERATION_FAILED", "pi compact: Compaction failed: provider error"); };
  const later = await runtime.request("thread/compact/start", { threadId }).then(() => undefined, (caught: unknown) => caught);
  assert.ok(later instanceof AppError);
  assert.equal(observedOutcome(later), undefined);
  await runtime.closeConnection();
});

test("a compaction Pi runs before a turn's run starts belongs to the turn before", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.emit({ type: "agent_start" });
  pi.emit({ type: "agent_settled", aborted: false });
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-2", input: "go" });
  pi.emit({ type: "compaction_end", reason: "threshold", result: { summary: "s" }, aborted: false });
  pi.emit({ type: "agent_start" });
  const compactions = notifications.filter(([method, params]) => method === "item/completed" && params.item.type === "contextCompaction");
  assert.deepEqual(compactions.map(([, params]) => [params.turnId, params.item.id]), [["t-1", "t-1:compaction:0"]]);
  await runtime.closeConnection();
});

test("mypi's notices reach the owner, except the answers to QiYan's own goal commands", async () => {
  const notices: string[] = [];
  const { runtime, started } = await setup({ onWorkerNotice: (_threadId, text) => notices.push(text) });
  const { threadId, pi } = await started();
  pi.emit({ type: "extension_ui_request", id: "n1", method: "notify", message: "Schedule s1 created", notifyType: "info" });
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/goal")) pi.emit({ type: "extension_ui_request", id: "n2", method: "notify", message: "No active goal.", notifyType: "info" });
    return { disposition: "handled" };
  };
  pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "mypi-goal", data: { goalId: "g", objective: "o", status: "active", laps: 0 } } });
  await runtime.request("thread/goal/set", { threadId, status: "paused" });
  assert.deepEqual(notices, ["Schedule s1 created"]);
  await runtime.closeConnection();
});

test("a worker's pi is kept running while mypi has schedules or background work, and reaped after", async () => {
  const { runtime, started } = await setup({ idleReapMs: 10 });
  const { pi } = await started();
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "1 schedule, next 15:30" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pi.closed, false, "a schedule keeps it");
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule" });
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks", statusText: "b1" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pi.closed, false, "background work keeps it");
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pi.closed, true, "reaped once nothing keeps it");
  await runtime.closeConnection();
});

test("an idle worker's pi that dies while it has schedules is started again, within the loss bound", async () => {
  const { runtime, started, processes, lost } = await setup();
  const { pi } = await started();
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "1 schedule" });
  pi.die();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(processes.length, 2, "started again");
  assert.equal(processes[1]!.running, true);
  assert.deepEqual(lost, [], "no turn was lost, so no recovery message");
  await runtime.closeConnection();
});

test("a resumed worker with a live schedule has its pi started; one without stays cold", async () => {
  const { runtime, processes, agentDir } = await setup();
  const schedule = (owner: string, extra: Record<string, unknown> = {}) =>
    ({ type: "custom", customType: "mypi-schedule", data: { id: "s1", owner, recurring: true, cron: "*/5 * * * *", ...extra } });
  await writeSession(agentDir, "/proj", "s-live", [schedule("s-live")]);
  await writeSession(agentDir, "/proj", "s-gone", [schedule("s-gone"), schedule("s-gone", { removed: true })]);
  await runtime.request("thread/resume", { threadId: "s-gone", cwd: "/proj" });
  await runtime.request("thread/resume", { threadId: "s-live", cwd: "/proj" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(processes.length, 1);
  assert.equal(processes[0]!.options.args[processes[0]!.options.args.indexOf("--session-id") + 1], "s-live");
  await runtime.closeConnection();
});

test("a goal command is refused, unsent, when the worker's pi has no mypi", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.closeConnection();
  const second = await setup();
  second.configure((fake) => { fake.answers.get_commands = () => ({ commands: [{ name: "qiyan-turn" }] }); });
  const { threadId: bare, pi: barePi } = await second.started();
  await assert.rejects(second.runtime.request("thread/goal/set", { threadId: bare, objective: "ship it" }),
    (error: unknown) => error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY" && /mypi/u.test(error.message));
  assert.ok(!barePi.sent().some((entry) => entry.startsWith("prompt:/goal")));
  void threadId; void pi;
  await second.runtime.closeConnection();
});

test("an objective starting with \"up\" is sent without the verb mypi would misread", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("thread/goal/set", { threadId, objective: "up the test coverage" }).catch(() => undefined);
  assert.ok(pi.sent().includes("prompt:/goal up the test coverage"));
  await runtime.closeConnection();
});

test("a run mypi started while QiYan's prompt was refused ends when its pi dies", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    pi.emit(selfMarker("s-1"));
    pi.emit({ type: "agent_start" });
    throw busyError();
  };
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" }));
  pi.die();
  assert.equal(notifications.find(([method]) => method === "turn/completed")?.[1].turn.id, "s-1");
  await runtime.closeConnection();
});

test("a status mypi sets while a start fails is kept", async () => {
  const { runtime, started } = await setup({ idleReapMs: 10 });
  const { threadId, pi } = await started();
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "1 schedule" });
    throw new AppError("OPERATION_FAILED", "pi prompt: something else");
  };
  await assert.rejects(runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(pi.closed, false, "the schedule still keeps it");
  await runtime.closeConnection();
});

test("a steer sent while a turn is claimed but not yet started waits for its marker", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    return gate.then(() => ({ disposition: "started" }));
  };
  const starting = runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const steering = runtime.request<any>("turn/steer", { threadId, clientUserMessageId: "c-1", input: "also", expectedTurnId: "t-1" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(!pi.sent().includes("prompt:/qiyan-steer c-1"), "not written before the turn's prompt");
  release();
  await starting;
  assert.equal((await steering).turnId, "t-1");
  assert.deepEqual(pi.sent().slice(-4), ["prompt:/qiyan-turn t-1", "prompt:go", "prompt:/qiyan-steer c-1", "steer:also"]);
  await runtime.closeConnection();
});

test("a stranded steer refused by a compaction that ends with no run still starts its own turn", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  let queued: string[] = [];
  pi.answers.steer = () => { queued = ["late"]; pi.emit({ type: "agent_settled", aborted: false }); return undefined; };
  pi.answers.clear_queue = () => { const steering = queued; queued = []; return { steering, followUp: [] }; };
  let refusals = 0;
  pi.answers.prompt = (command) => {
    if (String(command.message).startsWith("/")) return { disposition: "handled" };
    if (refusals++ === 0) throw new AppError("OPERATION_FAILED", "pi prompt: Cannot submit a prompt while compaction is in progress.");
    return { disposition: "started" };
  };
  pi.answers.get_state = () => ({ isStreaming: false, isCompacting: false });
  const answer = await runtime.request<any>("turn/steer", { threadId, input: "late", clientUserMessageId: "c-1" });
  assert.equal(answer.turnId, "c-1");
  assert.ok(notifications.some(([method, params]) => method === "turn/started" && params.turn.id === "c-1"));
  await runtime.closeConnection();
});

test("an archived worker's pi is closed and discovery lists it only as archived, until a resume revives it", async () => {
  const tombstones = new Set<string>();
  const archives = {
    add: (endpointId: string, threadId: string) => { tombstones.add(`${endpointId}/${threadId}`); },
    has: (endpointId: string, threadId: string) => tombstones.has(`${endpointId}/${threadId}`),
    remove: (endpointId: string, threadId: string) => { tombstones.delete(`${endpointId}/${threadId}`); },
  };
  const { runtime, agentDir } = await setup({ archives });
  await writeSession(agentDir, "/proj", "s-1", [{ type: "message", message: { role: "user", content: "hi" } }]);
  await runtime.request("thread/resume", { threadId: "s-1", cwd: "/proj" });
  await runtime.request("thread/archive", { threadId: "s-1" });
  assert.deepEqual((await runtime.request<any>("thread/list", { cwd: "/proj" })).data, []);
  assert.deepEqual((await runtime.request<any>("thread/list", { cwd: "/proj", archived: true })).data.map((row: any) => row.id), ["s-1"]);
  await assert.rejects(runtime.request("turn/start", { threadId: "s-1", clientUserMessageId: "t-1", input: "go" }));
  await runtime.request("thread/resume", { threadId: "s-1", cwd: "/proj" });
  assert.deepEqual((await runtime.request<any>("thread/list", { cwd: "/proj" })).data.map((row: any) => row.id), ["s-1"]);
  await runtime.closeConnection();
});

test("a worker running a turn is not archived", async () => {
  const { runtime, started } = await setup({ archives: { add: () => assert.fail("tombstoned"), has: () => false, remove: () => undefined } });
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  await assert.rejects(runtime.request("thread/archive", { threadId }), (error: unknown) => error instanceof AppError && error.code === "SESSION_BUSY");
  assert.equal(pi.closed, false);
  await runtime.closeConnection();
});

test("a worker with background work and no turn reads active, and the owner's stop ends it through mypi", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks", statusText: "1 subagent running, 2 background commands" });
  const view = await runtime.request<any>("thread/read", { threadId });
  assert.equal(view.thread.status.type, "active");
  assert.deepEqual(view.thread.nativeActivity, { backgroundTasks: 2, subagents: 1 });
  assert.deepEqual(notifications.at(-1), ["thread/status/changed", { threadId, status: { type: "active" }, nativeActivity: { backgroundTasks: 2, subagents: 1 } }]);
  const notices: string[] = [];
  pi.answers.prompt = (command) => {
    if (command.message === "/tasks stop all") {
      pi.emit({ type: "extension_ui_request", id: "n", method: "notify", message: "Stopped b1, b2, a1." });
      setTimeout(() => pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks" }), 20);
    }
    return { disposition: "handled" };
  };
  const stopped = await runtime.request<any>("thread/tasks/stop", { threadId });
  assert.deepEqual(stopped, { stopped: 3, remaining: 0 });
  assert.deepEqual(notices, []);
  assert.equal((await runtime.request<any>("thread/read", { threadId })).thread.status.type, "idle");
  assert.deepEqual(notifications.at(-1), ["thread/status/changed", { threadId, status: { type: "idle" } }]);
  assert.deepEqual(await runtime.request<any>("thread/tasks/stop", { threadId }), { stopped: 0, remaining: 0 });
  assert.ok(!pi.sent().some((sent) => sent.startsWith("prompt:/goal")), "no goal, nothing paused");
  await runtime.closeConnection();
});

test("stopping background work pauses an active goal waiting on it", async () => {
  const { runtime, started } = await setup();
  const { threadId, pi } = await started();
  pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "mypi-goal", data: { goalId: "g", objective: "o", status: "active", laps: 1 } } });
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks", statusText: "1 background command" });
  pi.answers.prompt = (command) => {
    if (command.message === "/tasks stop all") pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks" });
    return { disposition: "handled" };
  };
  assert.deepEqual(await runtime.request<any>("thread/tasks/stop", { threadId }), { stopped: 1, remaining: 0 });
  assert.equal(pi.sent().at(-1), "prompt:/goal pause stopped by the owner");
  await runtime.closeConnection();
});

test("background work beside a running turn is the turn's, and a turn's end leaves the worker active while it runs", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  pi.emit({ type: "agent_start" });
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks", statusText: "1 background command" });
  assert.equal((await runtime.request<any>("thread/read", { threadId })).thread.nativeActivity, undefined);
  pi.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(notifications.at(-1), ["thread/status/changed", { threadId, status: { type: "active" }, nativeActivity: { backgroundTasks: 1, subagents: 0 } }]);
  pi.die();
  assert.deepEqual(notifications.filter(([method]) => method === "thread/status/changed").at(-1), ["thread/status/changed", { threadId, status: { type: "idle" } }]);
  await runtime.closeConnection();
});

test("the panel's task counter follows mypi's tasks line, during a turn too, back to zero", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "go" });
  const tasks = () => notifications.filter(([method]) => method === "thread/tasks/updated").map(([, params]) => params);
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks", statusText: "2 subagents running, 1 background command" });
  assert.deepEqual(tasks().at(-1), { threadId, background: 1, subagents: 2, descriptions: [] }, "counted while the turn runs");
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks" });
  assert.deepEqual(tasks().at(-1), { threadId, background: 0, subagents: 0, descriptions: [] }, "cleared when mypi clears the line");
  await runtime.closeConnection();
});

test("mypi's schedule line reaches the panel with the task counts: how many, and when the next is due", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  const tasks = () => notifications.filter(([method]) => method === "thread/tasks/updated").map(([, params]) => params);
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "1 schedule, next Wed 2026-12-23 01:56" });
  assert.deepEqual(tasks().at(-1), {
    threadId, background: 0, subagents: 0, descriptions: [], schedules: 1, nextScheduledAt: new Date(2026, 11, 23, 1, 56).getTime(),
  }, "the time is read as local time, as mypi wrote it");
  pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus", statusKey: "tasks", statusText: "1 background command" });
  assert.deepEqual(tasks().at(-1), {
    threadId, background: 1, subagents: 0, descriptions: [], schedules: 1, nextScheduledAt: new Date(2026, 11, 23, 1, 56).getTime(),
  }, "a task change keeps the schedule");
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "2 schedules" });
  assert.deepEqual(tasks().at(-1), { threadId, background: 1, subagents: 0, descriptions: [], schedules: 2 }, "a line with no time still counts");
  const count = tasks().length;
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "2 schedules" });
  assert.equal(tasks().length, count, "an unchanged line is not re-sent");
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule" });
  assert.deepEqual(tasks().at(-1), { threadId, background: 1, subagents: 0, descriptions: [] }, "cleared when mypi clears the line");
  pi.emit({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "schedule", statusText: "1 schedule, next Wed 2026-12-23 01:56" });
  pi.die();
  assert.deepEqual(tasks().at(-1), { threadId, background: 0, subagents: 0, descriptions: [] }, "a schedule dies with its process");
  await runtime.closeConnection();
});

// The parity contract (docs/development/webui-single-timeline-design.md §1): every message the panel
// sees live -- the owner's prompt and steer, the worker's replies, mypi's own messages -- has the id,
// role, body and send id a reload of the session file gives it, and owner and worker rows the same
// native time. A run mypi started is included: its id comes from its marker on both sides.
test("Pi live items and reloaded history give each message the same id, role, body, send id and time", async () => {
  const { runtime, started, notifications, agentDir } = await setup();
  const { threadId, pi } = await started();
  const at = (n: number) => 1_700_000_000_000 + n;
  const prompt = { role: "user", content: "review the PR", timestamp: at(1) };
  const first = assistant("started a reviewer", { timestamp: at(2) });
  // An image-only steer has no text to show, but it is still an owner message: numbering must count it
  // on both sides, or every later steer's id differs.
  const image = { role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }], timestamp: at(2.5) };
  const steer = { role: "user", content: "check lint too", timestamp: at(3) };
  const report = { role: "custom", customType: "mypi-agent", content: "[Subagent r1 finished.] nothing found", display: true, timestamp: at(4) };
  const hidden = { role: "custom", customType: "prompt-update", content: "tools changed", display: false, timestamp: at(5) };
  const answer = assistant("all clean", { timestamp: at(6) });
  const scheduled = { role: "custom", customType: "mypi-scheduled-prompt", content: "[Scheduled prompt] check CI", display: true, timestamp: at(7) };
  const ci = assistant("CI is green", { timestamp: at(8) });

  await runtime.request("turn/start", { threadId, clientUserMessageId: "t-1", input: "review the PR" });
  for (const message of [prompt, first]) pi.emit({ type: "message_end", message });
  pi.emit({ type: "message_end", message: image });
  await runtime.request("turn/steer", { threadId, clientUserMessageId: "c-1", input: "check lint too", expectedTurnId: "t-1" });
  for (const message of [steer, report, hidden, answer]) pi.emit({ type: "message_end", message });
  pi.emit({ type: "agent_settled", aborted: false });
  pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "qiyan.turn", data: { turnId: "s-1", self: true, customType: "mypi-scheduled-prompt" } } });
  pi.emit({ type: "agent_start" });
  for (const message of [scheduled, ci]) pi.emit({ type: "message_end", message });
  pi.emit({ type: "agent_settled", aborted: false });

  // A turn's settle re-publishes its replies with their final phase; the panel upserts by id, and
  // keeps the time it first saw.
  const seen = new Set<string>();
  const live = notifications.flatMap(([method, params]) => {
    const event = normalize(method, params);
    if (event?.kind !== "item-completed") return [];
    const role = event.item.type === "agent-message" ? "worker" : event.item.selfStarted ? "event" : "you";
    const id = workerItemMessageId(role, event.item.id);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{
      id, role, body: event.item.text,
      ...(event.item.type === "user-message" && event.item.clientId ? { clientId: event.item.clientId } : {}),
      ...(role === "event" ? {} : { at: event.atMs }),
    }];
  });

  const entry = (message: Record<string, unknown>) => message.role === "custom"
    ? { type: "custom_message", customType: message.customType, content: message.content, display: message.display,
      timestamp: new Date(message.timestamp as number).toISOString() }
    : { type: "message", message };
  await writeSession(agentDir, "/proj", threadId, [
    { type: "custom", customType: "qiyan.turn", data: { turnId: "t-1" } },
    entry(prompt), entry(first), entry(image),
    { type: "custom", customType: "qiyan.steer", data: { clientId: "c-1" } },
    entry(steer), entry(report), entry(hidden), entry(answer),
    { type: "custom", customType: "qiyan.settled", data: { turnId: "t-1", aborted: false } },
    { type: "custom", customType: "qiyan.turn", data: { turnId: "s-1", self: true, customType: "mypi-scheduled-prompt" } },
    entry(scheduled), entry(ci),
    { type: "custom", customType: "qiyan.settled", data: { turnId: "s-1", aborted: false } },
  ]);
  const page = await runtime.request<{ data: unknown[] }>("thread/turns/list", { threadId, limit: 10, sortDirection: "asc", itemsView: "summary" });
  const reloaded = workerConversationRows(page.data).map((row) => ({
    id: row.id, role: row.role, body: row.body, ...(row.clientId ? { clientId: row.clientId } : {}),
    ...(row.role === "event" ? {} : { at: row.completedAt }),
  }));

  assert.deepEqual(live.map((row) => row.role), ["you", "worker", "you", "event", "worker", "event", "worker"],
    "the hidden prompt update is not shown; mypi's visible messages are notices, not the owner's");
  assert.deepEqual(reloaded, live);
  await runtime.closeConnection();
});

test("Pi task details track queued and resolved models, protecting other sessions and private fields", async () => {
  const { runtime, started, notifications } = await setup();
  const { threadId, pi } = await started();
  const count = (n: number) => pi.emit({ type: "extension_ui_request", id: "t", method: "setStatus",
    statusKey: "tasks", statusText: n ? n + " subagents running, 1 background command" : "" });
  const child = (id: string, status: string, model: string, owner = threadId) =>
    pi.emit({ type: "entry_appended", entry: { type: "custom", customType: "mypi-agent",
      data: { id, label: "Review " + id, status, model, owner, task: "private", file: "private" } } });
  const latest = () => notifications.filter(([m]) => m === "thread/tasks/updated").at(-1)![1];
  child("b", "running", "other", "another");
  child("a", "queued", "small");
  count(1);
  assert.deepEqual(latest().agents, [{ description: "Review a", model: "small" }]);
  child("a", "running", "provider/small");
  assert.deepEqual(latest().agents, [{ description: "Review a", model: "provider/small" }]);
  count(2);
  child("b", "running", "provider/large");
  assert.equal(latest().agents.length, 2);
  count(1);
  child("a", "done", "provider/small");
  assert.deepEqual(latest().agents, [{ description: "Review b", model: "provider/large" }]);
  assert.equal(JSON.stringify(latest()).includes("private"), false);
  count(0);
  assert.equal(latest().agents, undefined);
  await runtime.closeConnection();
});
