import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AppError } from "../../src/core/errors.ts";
import { readAgentHistory, type LocalAgentStoreLike } from "../../src/cursor-host/history.ts";
import { LocalCursorHost, type CursorHostOptions } from "../../src/cursor-host/host.ts";
import { parsePromptLog } from "../../src/cursor-host/prompt-log.ts";
import type {
  CursorAgent, CursorFinishedShell, CursorModelSelection, CursorRun, CursorRunResult, CursorSdk,
  CursorShellState, CursorShellWatch, CursorStreamEvent, SteerAckOutcome,
} from "../../src/cursor-host/sdk.ts";
import { CursorRuntime, type CursorPluginClient } from "../../src/endpoints/cursor-runtime.ts";
import { NativeSessionState } from "../../src/sessions/native-session-state.ts";
import { workerConversationRows } from "../../src/webui/worker-conversation.ts";
import { normalize } from "../../src/webui/worker-stream.ts";
import { PluginProcess } from "../../src/plugins/process-host.ts";

// A background command that finishes after its turn wakes the worker in a turn of its own. The
// real host and runtime run here against a stand-in for the wrapper's `backgroundShells`.

const say = (text: string): CursorStreamEvent => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const user = (text: string): CursorStreamEvent => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });

class FakeRun implements CursorRun {
  readonly events: CursorStreamEvent[] = [];
  readonly startedAt = Date.now();
  status = "running";
  result = "";
  private queued: CursorStreamEvent[] = [];
  private wake: (() => void) | undefined;
  private readonly waiting: Promise<CursorRunResult>;
  private finish!: (result: CursorRunResult) => void;
  constructor(readonly id: string, readonly turnNumber: number, readonly model: CursorModelSelection | undefined) {
    this.waiting = new Promise((resolve) => { this.finish = resolve; });
  }
  push(event: CursorStreamEvent): void { this.events.push(event); this.queued.push(event); this.wake?.(); }
  end(status = "finished", text = "", reason = "model refused"): void {
    if (this.status !== "running") return;
    if (text) { this.push(say(text)); this.result = text; }
    this.status = status;
    this.wake?.();
    this.finish({ status, ...(status === "error" ? { error: { message: reason } } : {}) });
  }
  async *stream(): AsyncIterable<CursorStreamEvent> {
    for (;;) {
      while (this.queued.length > 0) yield this.queued.shift()!;
      if (this.status !== "running") return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
  mute = false;
  async steer(text: string): Promise<SteerAckOutcome> {
    if (this.mute) return await new Promise<never>(() => undefined);
    this.push(user(text));
    return "complete_delivered";
  }
  async cancel(): Promise<void> { this.end("cancelled"); }
  async wait(): Promise<CursorRunResult> { return await this.waiting; }
}

class FakeAgent implements CursorAgent {
  readonly agentId = "agent-1";
  readonly runs: FakeRun[] = [];
  readonly carried: CursorFinishedShell[][] = [];
  running: Array<{ id: string; title: string; startedAt: number }> = [];
  finished: CursorFinishedShell[] = [];
  listener: ((state: CursorShellState) => void) | undefined;
  deliveries = 0;
  refusals = 0;
  gate: Promise<void> | undefined;
  giveBack = false;
  stuck = false;
  closed = false;
  refuseSend = false;

  private start(model?: CursorModelSelection): FakeRun {
    const run = new FakeRun(`run-${this.runs.length + 1}`, this.runs.length + 1, model);
    this.runs.push(run);
    return run;
  }
  async send(_input: unknown, options?: { model?: CursorModelSelection }): Promise<CursorRun> {
    if (this.refuseSend) { await sleep(20); throw new Error("refused"); }
    this.carried.push(this.claim());
    return this.start(options?.model);
  }
  async summarize(): Promise<CursorRun> { return this.start(); }
  async resumeTurn(): Promise<CursorRun> { return this.start(); }

  private state(): CursorShellState { return { running: [...this.running], finished: [...this.finished] }; }
  private changed(): void { queueMicrotask(() => this.listener?.(this.state())); }
  private claim(): CursorFinishedShell[] {
    const out = this.finished;
    this.finished = [];
    if (out.length > 0) this.changed();
    return out;
  }
  spawn(id: string, title: string): void { this.running.push({ id, title, startedAt: Date.now() }); this.changed(); }
  exit(id: string, outcome: Partial<CursorFinishedShell> = {}): void {
    const shell = this.running.find((candidate) => candidate.id === id)!;
    this.running = this.running.filter((candidate) => candidate !== shell);
    this.finished.push({ id, title: shell.title, status: "success", ...outcome });
    this.changed();
  }
  watch(listener: (state: CursorShellState) => void): CursorShellWatch {
    this.listener = listener;
    return {
      state: () => this.state(),
      deliver: async (options) => {
        this.deliveries += 1;
        const finished = this.claim();
        if (finished.length === 0) return undefined;
        await this.gate;
        if (this.refusals > 0) {
          this.refusals -= 1;
          this.finished = [...finished, ...this.finished];
          this.changed();
          throw new Error("agent is busy");
        }
        const run = this.start(options?.model);
        run.push(user(""));
        if (this.giveBack) void run.wait().then(() => { this.finished = [...finished, ...this.finished]; this.changed(); });
        return { run, finished };
      },
      stop: async () => {
        this.finished = [];
        const stopped = this.stuck ? 0 : this.running.length;
        if (!this.stuck) this.running = [];
        this.changed();
        return { stopped, remaining: this.running.length };
      },
      close: () => { this.closed = true; this.listener = undefined; },
    };
  }
}

function storeOf(agent: FakeAgent, stateRoot: string): LocalAgentStoreLike {
  return {
    stateRoot,
    runs: { list: async () => ({
      items: agent.runs.map((run) => ({
        runId: run.id, agentId: agent.agentId, turnNumber: run.turnNumber, status: run.status,
        result: run.result || null, startedAt: run.startedAt,
      })),
    }) },
    runEvents: { list: async ({ runId }: { runId: string }) => ({
      items: (agent.runs.find((run) => run.id === runId)?.events ?? [])
        .map((message, index) => ({ payload: { message }, createdAt: Date.now() + index + 1_000 })),
    }) },
  } as LocalAgentStoreLike;
}

async function until(check: () => boolean, what = "condition"): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function setup(t: TestContext, options: Partial<CursorHostOptions> & { stock?: boolean } = {}) {
  const { stock, ...hostOptions } = options;
  const root = await mkdtemp(join(tmpdir(), "cursor-shells-"));
  const agent = new FakeAgent();
  const sdk: CursorSdk = {
    Agent: { create: async () => agent, resume: async () => agent },
    ...(stock ? {} : { backgroundShells: { watch: (_agent: CursorAgent, listener: (state: CursorShellState) => void) => agent.watch(listener) } }),
  };
  const reports: string[] = [];
  const host = new LocalCursorHost(sdk, {
    apiKey: "key", wakeDelayMs: 10, resumeDelaysMs: [5, 5], promptLogRoot: root,
    openStore: async () => storeOf(agent, join(root, "sdk-agent-store", "hash")),
    report: (line) => reports.push(line), ...hostOptions,
  });
  const wire = { exit: (() => undefined) as (reason: string) => void };
  const endpoint = new CursorRuntime({
    id: "cursor", model: "composer-2.5",
    createPlugin: (handlers): CursorPluginClient => {
      host.subscribe(handlers.onEvent);
      wire.exit = handlers.onExit;
      const plugin = {
        running: false,
        async start() { plugin.running = true; return { contentDigest: "d" }; },
        async stop() { plugin.running = false; await host.shutdown(); },
        async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
          const call = (host as unknown as Record<string, (...args: unknown[]) => Promise<T>>)[method]!;
          try { return await call.apply(host, [...params]); } catch (error) {
            // What `PluginProcess` makes of every code it does not pass on.
            if (error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY") throw error;
            throw new AppError("ENDPOINT_UNAVAILABLE", (error as Error).message);
          }
        },
      };
      return plugin;
    },
  });
  const native = new NativeSessionState();
  const identity = { endpointId: "cursor", threadId: "agent-1", mappingId: "m" };
  native.register(identity, 1);
  const notes: Array<{ method: string; params: any }> = [];
  endpoint.onNotification((method, params) => {
    notes.push({ method, params });
    native.observe("cursor", 1, method, params);
  });
  await endpoint.start();
  await endpoint.request("thread/start", { cwd: "/w" });
  t.after(async () => { await endpoint.shutdownRuntime(); await rm(root, { recursive: true, force: true }); });

  const threadId = "agent-1";
  const of = (method: string) => notes.filter((note) => note.method === method).map((note) => note.params);
  const start = (id: string, extra: Record<string, unknown> = {}) =>
    endpoint.request("turn/start", { threadId, clientUserMessageId: id, input: [{ type: "text", text: `ask ${id}` }], ...extra });
  const ended = (id: string) => until(() => of("turn/completed").some((note) => note.turn.id === id), `end of ${id}`);
  const woke = async (id = "run-2"): Promise<FakeRun> => {
    await until(() => of("turn/started").some((note) => note.turn.id === id), `start of ${id}`);
    return agent.runs.find((run) => run.id === id)!;
  };
  // An owner's turn that leaves one command running and ends.
  const launch = async (extra: Record<string, unknown> = {}) => {
    await start("t1", extra);
    agent.spawn("11", "Build the app");
    agent.runs[0]!.end("finished", "Started.");
    await ended("t1");
  };
  const view = async () => (await endpoint.request<{ thread: any }>("thread/read", { threadId })).thread;
  const history = async (sortDirection = "asc") => (await endpoint.request<{ data: any[] }>("thread/turns/list", { threadId, sortDirection })).data;
  const stop = () => endpoint.request("thread/tasks/stop", { threadId });
  return { root, agent, host, endpoint, notes, of, start, ended, woke, launch, view, history, stop, wire, reports, threadId, native: () => native.view(identity)! };
}

test("a command left running keeps the worker active after its turn", async (t) => {
  const w = await setup(t);
  await w.start("t1");
  w.agent.spawn("11", "Build the app");
  w.agent.runs[0]!.push({ type: "tool_call", call_id: "c1", name: "task", status: "running", args: { description: "Look" } });
  await until(() => w.of("thread/tasks/updated").length === 2);
  assert.deepEqual(w.of("thread/tasks/updated").at(-1), {
    threadId: "agent-1", background: 1, subagents: 1, agents: [{ description: "Look", model: undefined }],
    descriptions: ["Look", "Build the app"],
  });
  assert.deepEqual(w.of("thread/status/changed"), [], "a running turn speaks for itself");
  assert.equal((await w.view()).nativeActivity, undefined);

  w.agent.runs[0]!.end("finished", "Started.");
  await w.ended("t1");
  assert.equal(w.of("thread/tasks/updated").at(-1).background, 1);
  const activity = { backgroundTasks: 1, subagents: 0 };
  assert.deepEqual(w.of("thread/status/changed").at(-1), { threadId: "agent-1", status: { type: "active" }, nativeActivity: activity });
  assert.deepEqual([(await w.view()).status, (await w.view()).nativeActivity], [{ type: "active" }, activity]);
  assert.deepEqual([w.native().status, w.native().activeTurnId, w.native().backgroundWork], ["active", null, true]);
  const report = await w.host.quiesce();
  assert.equal(report.reason, "background_tasks");
  assert.equal(report.sessions[0]!.backgroundTasks[0]!.kind, "background");
});

test("a finished command wakes the worker in a turn of its own", async (t) => {
  const w = await setup(t);
  await w.launch({ model: "other-model" });
  w.notes.length = 0;
  w.agent.exit("11");
  const run = await w.woke();
  assert.deepEqual(run.model, { id: "other-model" }, "the owner's model carries over");
  assert.deepEqual(w.notes.filter((note) => note.method !== "thread/tasks/updated"), [
    { method: "turn/started", params: { threadId: "agent-1", turn: { id: "run-2", status: "inProgress" } } },
    { method: "thread/status/changed", params: { threadId: "agent-1", status: { type: "active", activeFlags: [] } } },
    { method: "item/completed", params: { threadId: "agent-1", turnId: "run-2", item: {
      type: "userMessage", id: "run-2:request", selfStarted: true,
      content: [{ type: "text", text: 'Background command "Build the app" finished.', text_elements: [] }],
    } } },
  ]);
  assert.equal(w.native().activeTurnId, "run-2");
  run.end("finished", "The build passed.");
  await w.ended("run-2");
  assert.deepEqual(w.of("turn/completed")[0].turn, {
    id: "run-2", status: "completed", itemsView: "full",
    items: [{ type: "agentMessage", id: "run-2:0", text: "The build passed.", phase: "final_answer" }],
  });
  assert.equal(w.native().status, "idle");
  assert.equal(w.of("thread/tasks/updated").at(-1).background, 0);
  assert.equal((await w.host.quiesce()).empty, true);
});

test("commands that finish together share one turn, after the turn they finished in", async (t) => {
  const w = await setup(t);
  await w.start("t1");
  w.agent.spawn("1", "Tests");
  w.agent.spawn("2", "Server");
  w.agent.exit("1", { status: "error", detail: "exit_code=2" });
  w.agent.exit("2", { status: "aborted", detail: "signal=SIGTERM" });
  await sleep(40);
  assert.equal(w.agent.deliveries, 0);
  w.agent.runs[0]!.end();
  await w.woke();
  assert.equal(w.agent.deliveries, 1);
  assert.equal(w.of("item/completed").at(-1).item.content[0].text,
    'Background command "Tests" failed (exit_code=2).\nBackground command "Server" was stopped (signal=SIGTERM).');
});

test("history shows the same turn, and a steer into it stays the owner's", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.agent.exit("11");
  const run = await w.woke();
  await w.endpoint.request("turn/steer", { threadId: "agent-1", expectedTurnId: "run-2", clientUserMessageId: "s1", input: [{ type: "text", text: "and deploy" }] });
  run.end("finished", "Deployed.");
  await w.ended("run-2");
  const dir = join(w.root, "agent-transcripts", "agent-1");
  await mkdir(dir, { recursive: true });
  const line = (role: string, text: string) => JSON.stringify({ role, message: { content: [{ type: "text", text }] } });
  await writeFile(join(dir, "agent-1.jsonl"), [
    line("user", "<user_query>ask t1</user_query>"), line("assistant", "Started."),
    line("user", "<user_query>Briefly inform the user about the task result and perform any follow-up actions (if needed).</user_query>"),
    line("user", "<user_query>and deploy</user_query>"), line("assistant", "Deployed."),
  ].join("\n"));
  await sleep(20);
  const turns = await w.history();
  const items = turns[1].items;
  assert.equal(turns[1].id, "run-2");
  assert.deepEqual(items.map((item: any) => [item.id, item.text, item.selfStarted, item.clientId]), [
    ["run-2:request", 'Background command "Build the app" finished.', true, undefined],
    ["run-2:request:1", "and deploy", undefined, "s1"],
    ["run-2:0", "Deployed.", undefined, undefined],
  ]);
  assert.equal(workerConversationRows([turns[1]])[0]!.role, "event");
  const live = w.notes.find((note) => note.params.item?.selfStarted)!;
  assert.match(JSON.stringify(normalize(live.method, live.params)), /"selfStarted":true/u);
});

test("an owner's message that loses the race is told which turn won", async (t) => {
  const w = await setup(t);
  await w.launch();
  let release!: () => void;
  w.agent.gate = new Promise((resolve) => { release = resolve; });
  w.agent.exit("11");
  await until(() => w.agent.deliveries === 1);
  const sending = w.start("t2");
  release();
  const busy = (error: AppError) => {
    assert.equal(error.code, "SESSION_BUSY");
    assert.deepEqual(error.details, { definite: true, runningTurnId: "run-2" });
    return true;
  };
  await assert.rejects(sending, busy);
  await assert.rejects(w.start("t3"), busy);
  w.agent.runs[1]!.end("finished", "Done.");
  await w.ended("run-2");
  assert.equal(w.of("turn/completed").at(-1).turn.items[0].text, "Done.");
  await w.start("t2");
  assert.equal(w.agent.runs.length, 3, "the refused message can be sent again");
});

test("an owner's message goes ahead when the turn it raced never started", async (t) => {
  const w = await setup(t);
  await w.launch();
  let release!: () => void;
  w.agent.gate = new Promise((resolve) => { release = resolve; });
  w.agent.refusals = 1;
  w.agent.exit("11");
  await until(() => w.agent.deliveries === 1);
  const sending = w.start("t2");
  release();
  await sending;
  assert.equal(w.agent.carried[1]!.length, 1);
});

for (const how of ["interrupted", "failed"] as const) {
  test(`after a turn is ${how}, results wait for the owner's next message`, async (t) => {
    const w = await setup(t);
    await w.start("t1");
    w.agent.spawn("1", "One");
    w.agent.spawn("2", "Two");
    if (how === "interrupted") await w.endpoint.request("turn/interrupt", { threadId: "agent-1", turnId: "t1" });
    else w.agent.runs[0]!.end("error");
    await w.ended("t1");
    assert.equal(w.native().backgroundWork, true, "running commands can still be stopped");
    assert.equal(w.native().heldBackgroundWork, true);
    assert.equal((await w.view()).nativeActivity.held, true);
    w.agent.exit("1");
    w.agent.exit("2");
    await until(() => w.native().status === "idle");
    await sleep(40);
    assert.equal(w.agent.deliveries, 0);
    await w.start("t2");
    assert.equal(w.agent.carried[1]!.length, 2);
    w.agent.spawn("3", "Three");
    w.agent.runs[1]!.end();
    await w.ended("t2");
    assert.equal(w.native().heldBackgroundWork, undefined);
    w.agent.exit("3");
    await w.woke("run-3");
  });
}

test("a refused start is retried, then left for the owner's next message", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.agent.refusals = 1;
  w.agent.exit("11");
  const run = await w.woke();
  w.agent.spawn("12", "Secret title");
  run.end();
  await w.ended("run-2");
  w.agent.refusals = 99;
  w.agent.exit("12");
  await until(() => w.native().status === "idle");
  assert.equal(w.agent.deliveries, 5);
  assert.equal(w.reports.filter((line) => line.includes("background command")).length, 1);
  assert.ok(!w.reports.some((line) => line.includes("Secret title")));
});

test("results a finished turn hands back do not wake the worker forever", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.agent.giveBack = true;
  w.agent.exit("11");
  for (const id of ["run-2", "run-3"]) { (await w.woke(id)).end(); await w.ended(id); }
  await until(() => w.native().status === "idle");
  await sleep(40);
  assert.equal(w.agent.deliveries, 2);
});

test("a wakeup waits for compaction", async (t) => {
  const w = await setup(t);
  await w.launch();
  const compacting = w.endpoint.request("thread/compact/start", { threadId: "agent-1" });
  await until(() => w.agent.runs.length === 2);
  w.agent.exit("11");
  await sleep(40);
  assert.equal(w.agent.deliveries, 0);
  w.agent.runs[1]!.end();
  await compacting;
  await w.woke("run-3");
});

test("stopping background work ends the commands and wakes nobody", async (t) => {
  const w = await setup(t, { wakeDelayMs: 60 });
  await w.launch();
  w.agent.spawn("12", "Other");
  w.agent.exit("12");
  await sleep(10);
  assert.deepEqual(await w.stop(), { stopped: 2, remaining: 0 });
  assert.equal(w.native().status, "idle");
  await sleep(100);
  assert.equal(w.agent.deliveries, 0);
  assert.deepEqual(await w.stop(), { stopped: 0, remaining: 0 });
});

test("a command that will not stop is reported", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.agent.stuck = true;
  assert.deepEqual(await w.stop(), { stopped: 0, remaining: 1 });
  assert.equal(w.native().backgroundWork, true);
});

for (const phase of ["starting", "running"] as const) {
  test(`stopping background work also ends a wakeup that is ${phase}`, async (t) => {
    const w = await setup(t);
    await w.launch();
    let release!: () => void;
    if (phase === "starting") w.agent.gate = new Promise((resolve) => { release = resolve; });
    w.agent.exit("11");
    if (phase === "running") await w.woke();
    else await until(() => w.agent.deliveries === 1);
    const stopping = w.stop();
    await sleep(5);
    release?.();
    assert.deepEqual(await stopping, { stopped: 1, remaining: 0 });
    await w.ended("run-2");
    assert.equal(w.of("turn/completed").at(-1).turn.status, "interrupted");
    assert.equal(w.native().status, "idle");
  });
}

test("closing the session stops watching", async (t) => {
  const w = await setup(t, { wakeDelayMs: 40 });
  await w.launch();
  w.agent.exit("11");
  await sleep(10);
  await w.endpoint.request("thread/unsubscribe", { threadId: "agent-1" });
  await sleep(80);
  assert.equal(w.agent.closed, true);
  assert.equal(w.agent.deliveries, 0);
});

test("a lost host takes its background work with it", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.wire.exit("exit_1");
  assert.equal(w.native().status, "idle");
  assert.equal(w.of("thread/tasks/updated").at(-1).background, 0);
  await w.host.shutdown();
});

test("an SDK that cannot watch commands refuses the stop by name", async (t) => {
  const w = await setup(t, { stock: true });
  await assert.rejects(w.stop(), (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY");
});

test("a wakeup's transcript entry never captions another turn", async () => {
  const at = Date.UTC(2027, 0, 1, 12, 0);
  const notice = "Briefly inform the user about the task result and perform any follow-up actions (if needed).";
  const prompts = parsePromptLog(JSON.stringify({ runId: "w", text: "Notice.", atMs: at, notice: true }));
  const store = (runs: Array<Record<string, unknown>>, events: Record<string, unknown[]> = {}): LocalAgentStoreLike => ({
    runs: { list: async () => ({ items: runs.map((run, index) => ({ turnNumber: index + 1, startedAt: at, ...run })) as never }) },
    runEvents: { list: async ({ runId }) => ({ items: (events[runId] ?? []).map((message) => ({ payload: { message }, createdAt: at })) }) },
  });
  const shown = async (...args: Parameters<typeof readAgentHistory>) =>
    (await readAgentHistory(...args)).map((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.text));

  // Unanswered on both sides: the cancelled owner turn keeps its own prompt.
  assert.deepEqual(await shown(store([{ runId: "a", status: "cancelled" }, { runId: "w", status: "cancelled" }]), "x", {
    prompts, transcript: [{ request: "mine", answer: "", atMs: at }, { request: notice, answer: "", atMs: at }],
  }), [["mine"], ["Notice."]]);
  // The same answer twice, and a steer that arrived before any output.
  assert.deepEqual(await shown(store([{ runId: "w", status: "finished", result: "Done." }, { runId: "b", status: "cancelled" }], { w: [user("steer")] }), "x", {
    prompts, transcript: [{ request: notice, answer: "Done.", atMs: at }, { request: "steer", answer: "", atMs: at }, { request: "mine", answer: "", atMs: at }],
  }), [["Notice.", "steer"], ["mine"]]);
  // The fallback note, when Cursor refused the completion action.
  assert.deepEqual(await shown(store([{ runId: "w", status: "cancelled" }, { runId: "b", status: "cancelled" }]), "x", {
    prompts, transcript: [{ request: "[System note] These background shell commands have finished:\n- x", answer: "", atMs: at }, { request: "mine", answer: "", atMs: at }],
  }), [["Notice."], ["mine"]]);
  // A continuation folds into it.
  assert.deepEqual(await shown(store([
    { runId: "w", status: "error" }, { runId: "c", status: "finished", result: "Ok.", resume: '{"kind":"resume"}' },
  ]), "x", { prompts }), [["Notice."]]);
});

test("a rejected message does not strand a finished command", async (t) => {
  const w = await setup(t, { wakeDelayMs: 30 });
  await w.launch();
  w.agent.refuseSend = true;
  w.agent.exit("11");
  await assert.rejects(w.start("t2"));
  await w.woke();
});

test("a stop during a rejected message still holds the wakeup", async (t) => {
  const w = await setup(t, { wakeDelayMs: 30 });
  await w.launch();
  w.agent.refuseSend = true;
  w.agent.exit("11");
  const sending = assert.rejects(w.start("t2"));
  await w.endpoint.request("turn/interrupt", { threadId: "agent-1", turnId: "t2" });
  await sending;
  await sleep(80);
  assert.equal(w.agent.deliveries, 0);
  assert.equal(w.native().status, "idle");
});

test("a reopened worker shows the commands it left running", async (t) => {
  const w = await setup(t);
  await w.launch();
  await w.endpoint.request("thread/unsubscribe", { threadId: "agent-1" });
  w.notes.length = 0;
  const { thread } = await w.endpoint.request<{ thread: any }>("thread/resume", { threadId: "agent-1", cwd: "/w" });
  assert.deepEqual([thread.status, thread.nativeActivity], [{ type: "active" }, { backgroundTasks: 1, subagents: 0 }]);
  assert.deepEqual(w.of("thread/tasks/updated").at(-1).descriptions, ["Build the app"]);
  w.agent.exit("11");
  await w.woke();
});

test("a handoff inside a wakeup stays part of that turn", async (t) => {
  const w = await setup(t, { steerHandoffMs: 20 });
  await w.launch();
  w.agent.exit("11");
  const run = await w.woke();
  run.push(say("Checking."));
  run.mute = true;
  await w.endpoint.request("turn/steer", { threadId: "agent-1", expectedTurnId: "run-2", clientUserMessageId: "s1", input: [{ type: "text", text: "and deploy" }] });
  w.agent.runs[2]!.end("finished", "Deployed.");
  await w.ended("run-2");
  await sleep(20);
  const turns = await w.history("desc");
  assert.deepEqual(turns.map((turn) => turn.id), ["run-2", "t1"]);
  assert.deepEqual(turns[0].items.map((item: any) => [item.id, item.text, item.selfStarted, item.clientId]), [
    ["run-2:request", 'Background command "Build the app" finished.', true, undefined],
    ["run-2:0", "Checking.", undefined, undefined],
    ["run-2:request:1", "and deploy", undefined, "s1"],
    ["run-2:1", "Deployed.", undefined, undefined],
  ]);
});

test("a lost wait inside a wakeup continues the turn without repeating QiYan's note", async () => {
  const prompts = parsePromptLog([
    { runId: "w", text: "Notice.", atMs: 1, notice: true },
    { runId: "h", text: "and deploy", atMs: 2, continues: true },
    { runId: "l", text: "", atMs: 3, continues: true },
  ].map((record) => JSON.stringify(record)).join("\n"));
  const store: LocalAgentStoreLike = {
    runs: { list: async () => ({ items: [
      { runId: "w", turnNumber: 1, status: "error" }, { runId: "h", turnNumber: 2, status: "error" },
      { runId: "l", turnNumber: 3, status: "finished", result: "Ok." },
    ] }) },
    runEvents: { list: async () => ({ items: [] }) },
  };
  const turns = await readAgentHistory(store, "x", { prompts });
  assert.deepEqual(turns.map((turn) => [turn.id, turn.items.map((item) => item.id)]), [["w", ["w:request", "w:request:1", "w:0"]]]);
});

test("a message that races a wakeup is told so across the real plugin wire", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-wire-"));
  const sdkPath = join(root, "sdk.mjs");
  await writeFile(sdkPath, `
let runs = 0;
let listener;
let state = { running: [], finished: [] };
const set = (next) => { state = next; queueMicrotask(() => listener(state)); };
function run(open) {
  let end;
  const done = new Promise((resolve) => { end = resolve; });
  if (!open) end({ status: "finished" });
  return { id: "run-" + (++runs), async *stream() { await done; }, wait: () => done, cancel: async () => end({ status: "cancelled" }) };
}
const agent = { agentId: "agent-1", async send() {
  set({ running: [], finished: [{ id: "1", title: "Build", status: "success" }] });
  return run(false);
} };
export const Agent = { create: async () => agent, resume: async () => agent };
export const backgroundShells = { watch(_agent, onChange) {
  listener = onChange;
  return {
    state: () => state,
    async deliver() {
      const finished = state.finished;
      set({ running: [], finished: [] });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return { run: run(true), finished };
    },
    stop: async () => ({ stopped: 0, remaining: 0 }),
    close() {},
  };
} };
`);
  const asset = new URL("../../assets/qiyan-cursor-host.mjs", import.meta.url).pathname;
  const endpoint = new CursorRuntime({
    id: "cursor", model: "composer-2.5",
    createPlugin: (handlers) => new PluginProcess({
      id: "cursor", command: process.execPath, args: [asset, "--sdk", sdkPath, "--self", asset],
      env: { CURSOR_API_KEY: "key_test", HOME: root, PATH: process.env.PATH ?? "" },
      onEvent: (event) => handlers.onEvent(event as never), onExit: handlers.onExit,
    }),
  });
  t.after(async () => { await endpoint.shutdownRuntime(); await rm(root, { recursive: true, force: true }); });
  let ended = false;
  endpoint.onNotification((method) => { if (method === "turn/completed") ended = true; });
  await endpoint.start();
  await endpoint.request("thread/start", { cwd: "/w" });
  const start = (id: string) => endpoint.request("turn/start", { threadId: "agent-1", clientUserMessageId: id, input: [{ type: "text", text: "go" }] });
  await start("t1");
  await until(() => ended);
  await sleep(800);
  await assert.rejects(start("t2"), (error: AppError) => {
    assert.equal(error.code, "SESSION_BUSY");
    assert.deepEqual(error.details, { definite: true, runningTurnId: "run-2" });
    return true;
  });
});

test("a resumed wakeup stays one turn even when the store does not mark the run as resumed", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.agent.exit("11");
  const run = await w.woke();
  run.push(say("Checking."));
  run.end("error", "", "[internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR");
  await until(() => w.agent.runs.length === 3);
  w.agent.runs[2]!.end("finished", "Built.");
  await w.ended("run-2");
  await sleep(20);
  assert.deepEqual((await w.history("desc")).map((turn) => turn.id), ["run-2", "t1"]);
});

test("two stored runs of one wakeup never share a turn id", async (t) => {
  const w = await setup(t);
  await w.launch();
  w.agent.exit("11");
  (await w.woke()).end("error", "", "[internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR");
  await until(() => w.agent.runs.length === 3);
  w.agent.runs[2]!.end("finished", "Built.");
  await w.ended("run-2");
  await sleep(20);
  await rm(w.root, { recursive: true, force: true });
  await mkdir(w.root);
  assert.deepEqual((await w.history("desc")).map((turn) => turn.id), ["run-3", "run-2", "t1"]);
});
