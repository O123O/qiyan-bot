import assert from "node:assert/strict";
import test from "node:test";
import { AppError, observedOutcome } from "../../src/core/errors.ts";
import { turnNoLongerSteerable } from "../../src/app-server/pool.ts";
import { CursorRuntime, type CursorPluginClient } from "../../src/endpoints/cursor-runtime.ts";
import type { CursorSessionEvent } from "../../src/cursor-host/session.ts";
import { normalize } from "../../src/webui/worker-stream.ts";
import { workerConversationRows } from "../../src/webui/worker-conversation.ts";
import { workerItemMessageId } from "../../webui-client/src/worker-chat-stream.ts";

const DIGEST = `sha256:${"d".repeat(64)}`;

class FakePlugin implements CursorPluginClient {
  readonly calls: Array<{ method: string; params: readonly unknown[] }> = [];
  running = false;
  models: Array<{ id: string; displayName?: string }> = [{ id: "composer-2.5" }];
  steerOutcome: { outcome: "delivered" | "queued" | "resend"; followUpTurnId?: string } = { outcome: "delivered" };
  // When set, a steer is answered only once this settles: Cursor answers when the turn can take
  // the text, which is minutes later when the turn is inside a subagent.
  steerGate: Promise<void> | undefined;
  readonly requestOptions: Array<{ method: string; options: unknown }> = [];
  acceptSend = true;
  sendError: Error | undefined;
  // What the SDK's local store holds. `undefined` stands for a host built without one, which
  // is the only case the runtime is allowed to answer from its in-memory record.
  historyTurns: unknown[] | undefined;
  historyError: Error | undefined;
  compactError: Error | undefined;
  // Fired at the START of a `history` read, so a test can land an event while the read is in
  // flight -- which is the only way to reproduce a store read a compaction overtakes.
  onHistory: (() => void) | undefined;
  agentPage: { items: unknown[]; nextCursor?: string } = { items: [] };
  traceEntries: Array<{ atMs?: number; text: string }> | undefined;
  goalAnswer: unknown;
  // The model acting on a `/goal` prompt: called with the prompt's text when one arrives as a turn
  // or as a steer, so a test can change what the checkpoint says in response.
  onGoalCommand: ((text: string) => void) | undefined;
  private agents = 0;

  constructor(private readonly emit: (event: CursorSessionEvent) => void) {}

  async start(): Promise<{ contentDigest: string }> { this.running = true; return { contentDigest: DIGEST }; }
  async stop(): Promise<void> { this.running = false; }

  async request<T>(method: string, params: readonly unknown[] = [], options?: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (options !== undefined) this.requestOptions.push({ method, options });
    switch (method) {
      case "open": return undefined as T;
      case "agentId": { this.agents += 1; return `agent-${this.agents}` as unknown as T; }
      case "send": {
        if (this.sendError) throw this.sendError;
        if (typeof params[2] === "string" && params[2].startsWith("/goal")) this.onGoalCommand?.(params[2]);
        return this.acceptSend as unknown as T;
      }
      case "compact": {
        if (this.compactError) throw this.compactError;
        return undefined as T;
      }
      case "trace": return (this.traceEntries ?? []) as unknown as T;
      case "goal": return this.goalAnswer as unknown as T;
      case "history": {
        this.onHistory?.();
        if (this.historyError) throw this.historyError;
        if (!this.historyTurns) {
          throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
        }
        return this.historyTurns as T;
      }
      case "models": return this.models as unknown as T;
      case "agents": return this.agentPage as unknown as T;
      case "steer": {
        if (this.steerGate) await this.steerGate;
        if (typeof params[1] === "string" && params[1].startsWith("/goal")) this.onGoalCommand?.(params[1]);
        return this.steerOutcome as unknown as T;
      }
      case "interrupt": return undefined as T;
      case "close": return undefined as T;
      case "quiesce": return { empty: true, sessions: [] } as T;
      default: return undefined as T;
    }
  }

  // Lets a test play the plugin's side of a turn.
  say(sessionId: string, text: string): void {
    this.emit({ type: "content/assistant", sessionId, at: 0, message: { content: text } });
  }
  finish(sessionId: string, uuid: string, status: "completed" | "failed" | "interrupted" = "completed", runId?: string): void {
    this.emit({ type: "turn/completed", sessionId, at: 0, uuid, status, ...(runId ? { runId } : {}) });
  }
  // A tool the model ran. The SDK reports each call at least twice -- "running", then
  // "completed" -- and only the first frame is a message boundary.
  tool(sessionId: string, callId: string, status = "running", name = "read"): void {
    this.emit({ type: "content/tool", sessionId, at: 0, callId, name, status });
  }
  think(sessionId: string, text: string, at = 0): void {
    this.emit({ type: "content/thinking", sessionId, at, text });
  }
  emitRaw(event: unknown): void { this.emit(event as CursorSessionEvent); }
}

async function runtime(options: { goalConfirmMs?: number; goalEndedGraceMs?: number; steerConfirmMs?: number; now?: () => number } = {}): Promise<{ endpoint: CursorRuntime; plugin: FakePlugin; notes: Array<{ method: string; params: any }>; owner: Array<{ method: string; params: any }> }> {
  const notes: Array<{ method: string; params: any }> = [];
  // The owner's own messages, published as the runtime sends them, kept apart: the tests below
  // read `notes` as the worker's side of the stream.
  const owner: Array<{ method: string; params: any }> = [];
  let plugin!: FakePlugin;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    model: "composer-1",
    goalConfirmMs: options.goalConfirmMs ?? 200,
    goalConfirmPollMs: 5,
    goalSettleLookMs: 5,
    goalEndedGraceMs: options.goalEndedGraceMs ?? 5,
    ...(options.now ? { now: options.now } : {}),
    ...(options.steerConfirmMs === undefined ? {} : { steerConfirmMs: options.steerConfirmMs }),
    createPlugin: (handlers) => { plugin = new FakePlugin(handlers.onEvent); return plugin; },
  });
  endpoint.onNotification((method, params) => ((params as any)?.item?.type === "userMessage" ? owner : notes).push({ method, params }));
  await endpoint.start();
  return { endpoint, plugin, notes, owner };
}

function sessionIdOf(plugin: FakePlugin): string {
  const open = plugin.calls.find((call) => call.method === "open");
  return (open?.params[0] as { sessionId: string }).sessionId;
}

// The thread id IS the Cursor agent id, so the durable identity is Cursor's own and QiYan stores
// no mapping that could drift from it.
test("starting a thread creates an agent and uses its id as the thread id", async () => {
  const { endpoint, plugin } = await runtime();

  const started = await endpoint.request<{ thread: { id: string; cwd: string } }>("thread/start", { cwd: "/work/repo" });

  assert.equal(started.thread.id, "agent-1");
  assert.equal(started.thread.cwd, "/work/repo");
  const open = plugin.calls.find((call) => call.method === "open")!;
  assert.deepEqual(open.params[0], { sessionId: sessionIdOf(plugin), cwd: "/work/repo", model: "composer-1" });
});

test("resuming reopens the same agent rather than creating a second one", async () => {
  const { endpoint, plugin } = await runtime();

  await endpoint.request("thread/resume", { threadId: "agent-existing", cwd: "/work/repo" });

  const open = plugin.calls.find((call) => call.method === "open")!;
  assert.equal((open.params[0] as { agentId?: string }).agentId, "agent-existing");
  assert.equal(plugin.calls.some((call) => call.method === "agentId"), false, "nothing new was created to ask the id of");
});

test("a turn is announced, streamed and settled with the caller's own id", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);

  const turn = await endpoint.request<{ turn: { id: string } }>("turn/start", {
    threadId, clientUserMessageId: "ctx:call", input: [{ text: "hello" }],
  });
  assert.equal(turn.turn.id, "ctx:call", "the caller's id, so correlation is exact rather than inferred");
  assert.deepEqual(notes.at(-1), { method: "turn/started", params: { threadId, turn: { id: "ctx:call", status: "inProgress" } } });

  plugin.say(session, "the answer is 42");
  plugin.finish(session, "ctx:call", "completed");

  const completed = notes.find((note) => note.method === "turn/completed")!;
  assert.equal(completed.params.turn.id, "ctx:call");
  assert.equal(completed.params.turn.status, "completed");
  assert.deepEqual(completed.params.turn.items.map((item: any) => [item.text, item.phase]),
    [["the answer is 42", "final_answer"]]);
  assert.equal(notes.at(-1)?.method, "thread/status/changed");
});

// Cursor streams TOKEN-LEVEL deltas, not messages: one short answer arrived as 66 parts in a
// real run. Completing an item per part published one message per fragment -- the owner's panel
// showed "Hi! How can I" and "help you today?" as two separate messages of a single turn. A
// delta streams into ONE open item. What ends that item is a tool call or the turn settling --
// never a fragment boundary -- so an uninterrupted answer is still exactly one message.
test("streamed deltas become one message, not one message per fragment", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "hi" }] });

  plugin.say(session, "Hi! How can I");
  plugin.say(session, " help you today?");

  assert.deepEqual(
    notes.filter((note) => note.method === "item/agentMessage/delta")
      .map((note) => [note.params.itemId, note.params.delta]),
    [["t1:0", "Hi! How can I"], ["t1:0", " help you today?"]],
    "both fragments stream into the same open item",
  );
  assert.equal(notes.some((note) => note.method === "item/completed"), false,
    "nothing is completed while the answer is still arriving");

  plugin.finish(session, "t1", "completed");

  const completions = notes.filter((note) => note.method === "item/completed");
  assert.equal(completions.length, 1, "one message for an uninterrupted answer, whatever the fragment count");
  assert.deepEqual(completions[0]!.params.item,
    { type: "agentMessage", id: "t1:0", text: "Hi! How can I help you today?", phase: "final_answer" });
  // The terminal carries the same single item, so a client that rebuilds from it agrees with
  // the one that followed the stream.
  const completed = notes.find((note) => note.method === "turn/completed")!;
  assert.deepEqual(completed.params.turn.items, [completions[0]!.params.item]);
});

// Measured against a real run that narrates between reads. Three runs of text, each ended by a
// tool call, and the SDK publishes no message id -- so the tool call is the only thing that says
// "that sentence is finished":
//
//   assistant x12  "Narrating step one, then reading `alpha.txt`."
//   tool_call      glob  running -> completed
//   tool_call      read  running -> completed
//   assistant x8   "Step two: reading beta.txt now."
//   tool_call      read  running -> completed
//   assistant x56  "Step three: here are both files..."
//
// Keyed on one open item per turn, that was ONE message delivered when the turn ended. On a
// worker measured mid-incident, the turn ran thirteen minutes and the owner saw nothing after
// the first sentence.
test("each run of text is its own message, published when the model moves on", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });

  plugin.say(session, "Narrating step one,");
  plugin.say(session, " then reading alpha.txt.");
  plugin.tool(session, "call-1", "running", "glob");

  // Published NOW -- not at settle. This is the whole point: the owner reads it while the
  // worker is still working.
  const first = notes.filter((note) => note.method === "item/completed");
  assert.equal(first.length, 1);
  assert.deepEqual(first[0]!.params.item,
    { type: "agentMessage", id: "t1:0", text: "Narrating step one, then reading alpha.txt.", phase: "response" });

  plugin.tool(session, "call-1", "completed", "glob");
  plugin.tool(session, "call-2", "running", "read");
  plugin.tool(session, "call-2", "completed", "read");
  assert.equal(notes.filter((note) => note.method === "item/completed").length, 1,
    "a tool call with no text since the last one closes nothing");

  plugin.say(session, "Step two: reading beta.txt now.");
  plugin.tool(session, "call-3", "running", "read");
  plugin.say(session, "Step three: here are both files.");

  // The second message streams into its OWN item, so the panel never appends it to the first.
  assert.deepEqual(
    notes.filter((note) => note.method === "item/agentMessage/delta").map((note) => note.params.itemId),
    ["t1:0", "t1:0", "t1:1", "t1:2"],
  );

  plugin.finish(session, "t1", "completed");
  const items = notes.find((note) => note.method === "turn/completed")!.params.turn.items;
  assert.deepEqual(items.map((item: any) => [item.id, item.text, item.phase]), [
    // EVERY one of them, not just the last. `final_answer` is what the relay delivers on, and
    // Cursor has no commentary: marking only the closing sentence would have left the owner's
    // chat with "here are both files" and neither of the two sentences that led to it.
    ["t1:0", "Narrating step one, then reading alpha.txt.", "final_answer"],
    ["t1:1", "Step two: reading beta.txt now.", "final_answer"],
    ["t1:2", "Step three: here are both files.", "final_answer"],
  ]);
});

// The gate is the CALL ID, not the status. Measured on a real run, one `glob` call reported
// "running" TWICE -- so "status === running" is not "the first frame of this call", and text
// that arrived between the two frames would have been closed by the second and published as a
// message of its own, cutting one sentence in half.
test("a repeated frame of one call is not a second boundary", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });

  plugin.tool(session, "call-1", "running", "glob");
  plugin.say(session, "One sentence");
  plugin.tool(session, "call-1", "running", "glob");
  plugin.say(session, ", still one sentence.");
  plugin.finish(session, "t1", "completed");

  const items = notes.find((note) => note.method === "turn/completed")!.params.turn.items;
  assert.deepEqual(items.map((item: any) => [item.id, item.text]),
    [["t1:0", "One sentence, still one sentence."]]);
});

// The status line. NOT an item: it is never stored, never re-read on reload and never
// delivered to chat -- a long turn produces ~89 of these and only the newest means anything.
test("what the worker is doing now is published as a status, not as a message", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });

  plugin.think(session, "**Gathering Information**", 1000);
  plugin.think(session, "**Analyzing Mismatch Script**", 5000);

  assert.deepEqual(
    notes.filter((note) => note.method === "thread/status/updated")
      .map((note) => [note.params.turnId, note.params.text, note.params.atMs]),
    [["t1", "**Gathering Information**", 1000], ["t1", "**Analyzing Mismatch Script**", 5000]],
  );
  // Nothing became an item, so nothing reaches history or the relay.
  assert.equal(notes.some((note) => note.method === "item/completed"), false);

  plugin.finish(session, "t1", "completed");
  const turn = notes.find((note) => note.method === "turn/completed")!.params.turn;
  assert.deepEqual(turn.items ?? [], [], "and the finished turn carries no trace of it");
});

// A status with no turn to hang it off would be a worker that looks busy forever.
test("a status outside a running turn is dropped", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "go" }] });
  plugin.finish(session, "t1", "completed");

  plugin.think(session, "still thinking?", 9000);

  assert.equal(notes.some((note) => note.method === "thread/status/updated"), false);
});

// The trace is asked for by the turn id the PANEL holds, which is the id QiYan allocated when
// this process ran the turn -- and the store files that turn under its own run id. Asking the
// store for the panel's id would read a run that does not exist, or worse, a neighbour's.
test("a turn's reasoning is fetched by the id the store actually files it under", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });
  plugin.say(session, "done");
  plugin.finish(session, "t1", "completed", "run-7");
  assert.ok(notes.some((note) => note.method === "turn/completed"));

  plugin.traceEntries = [{ atMs: 4000, text: "**Gathering Information**" }];
  const result = await endpoint.request<{ entries: unknown[] }>("thread/turn/trace", { threadId, turnId: "t1" });

  assert.deepEqual(result.entries, [{ atMs: 4000, text: "**Gathering Information**" }]);
  // Scoped to this worker's own agent: the thread id IS the Cursor agent id, and the host
  // refuses a run that does not belong to it.
  assert.deepEqual(plugin.calls.filter((call) => call.method === "trace").map((call) => [call.params[0], call.params[1]]),
    [[threadId, "run-7"]]);
});

// The goal is the host's reading of the agent's own checkpoint, asked for under the agent id the
// thread IS, from the cwd the thread was opened in.
test("a goal is read from the host for exactly this agent", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;

  plugin.goalAnswer = { goal: { objective: "ship it", status: "active", goalId: "g", continuationCount: 2 }, known: true };
  assert.deepEqual(await endpoint.request("thread/goal/get", { threadId }), { goal: { objective: "ship it", status: "active", goalId: "g", continuationCount: 2 }, known: true });
  assert.deepEqual(plugin.calls.filter((call) => call.method === "goal").map((call) => call.params), [[threadId, "/w"]]);

  plugin.goalAnswer = { goal: null, known: true };
  assert.deepEqual(await endpoint.request("thread/goal/get", { threadId }), { goal: null, known: true });

  // An answer that is not a reading is a failure with a reason, never "no goal".
  plugin.goalAnswer = undefined;
  await assert.rejects(() => endpoint.request("thread/goal/get", { threadId }), (error: AppError) => {
    assert.equal(error.code, "OPERATION_FAILED");
    return true;
  });
  plugin.goalAnswer = { goal: { objective: 7 }, known: true };
  await assert.rejects(() => endpoint.request("thread/goal/get", { threadId }), /malformed goal/u);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
const goalNotes = (notes: Array<{ method: string; params: any }>) => notes
  .filter((note) => note.method.startsWith("thread/goal/"))
  .map((note) => note.method === "thread/goal/cleared" ? "cleared" : `${note.params.goal.status}:${note.params.goal.objective}`);

// Cursor publishes no goal event, so the runtime looks -- and tells the panel only what CHANGED,
// in the shape Codex uses natively, so the dashboard shows a Cursor goal the way it shows theirs.
test("a goal the model sets mid-turn reaches the panel without anyone asking", async () => {
  let clock = 1_000_000;
  const { endpoint, plugin, notes } = await runtime({ now: () => clock });
  await endpoint.request("thread/resume", { threadId: "agent-q", cwd: "/w" });
  await settle();
  assert.deepEqual(goalNotes(notes), [], "an unreadable goal is not reported as none");

  plugin.goalAnswer = { goal: null, known: true };
  await endpoint.request("turn/start", { threadId: "agent-q", clientUserMessageId: "t1", input: [{ text: "go" }] });
  const session = sessionIdOf(plugin);
  clock += 20_000;
  plugin.think(session, "planning");
  await settle();
  assert.deepEqual(goalNotes(notes), ["cleared"]);

  // The model creates one. Inside the throttle window the worker's activity does not re-read...
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  clock += 5_000;
  plugin.think(session, "creating a goal");
  await settle();
  assert.deepEqual(goalNotes(notes), ["cleared"]);
  // ...after it, the next sign of life does, and the goal is announced once.
  clock += 20_000;
  plugin.tool(session, "call-1");
  await settle();
  clock += 20_000;
  plugin.think(session, "still working");
  await settle();
  assert.deepEqual(goalNotes(notes), ["cleared", `active:${GOAL_A.objective}`]);
  assert.equal(notes.findLast((note) => note.method === "thread/goal/updated")?.params.turnId, "t1");

  // A turn ending always looks, whatever the clock says.
  plugin.goalAnswer = { goal: { ...GOAL_A, status: "paused" }, known: true };
  plugin.finish(session, "t1");
  await settle();
  assert.deepEqual(goalNotes(notes), ["cleared", `active:${GOAL_A.objective}`, `paused:${GOAL_A.objective}`]);
  assert.equal(notes.findLast((note) => note.method === "thread/goal/updated")?.params.turnId, null);
});

const GOAL_A = { objective: "eliminate the mismatch", status: "active", goalId: "aaaaaaaa-0000-4000-8000-000000000001", continuationCount: 2 };
const GOAL_B = { objective: "ship what the user asked", status: "active", goalId: "bbbbbbbb-0000-4000-8000-000000000002", continuationCount: 0 };
const goalTexts = (plugin: FakePlugin) => plugin.calls
  .filter((call) => call.method === "send" || call.method === "steer")
  .map((call) => (call.method === "send" ? call.params[2] : call.params[1]) as string)
  .filter((text) => text.startsWith("/goal"))
  // The `/goal` line the owner recognises; the explicit instruction after it is checked once, below.
  .map((text) => text.split("\n")[0]!);

// Cursor has no client call for a goal, so a set IS a prompt -- proven by the checkpoint showing a
// goal that was not there before. Not by the objective: the model stores its own restatement.
test("a goal is set by prompting the worker and proven by a new goal id, not by the wording", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = { goal: GOAL_B, known: true }; };

  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, objective: "ship what I asked", status: "active" });

  assert.deepEqual(goalTexts(plugin), ["/goal ship what I asked"]);
  assert.deepEqual(result.goal, GOAL_B, "the goal as Cursor holds it, restated objective and all");
});

test("a set the checkpoint never shows is reported pending, not done", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 30 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };

  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, objective: "replace it" });

  assert.deepEqual(result.goal, { objective: "replace it", status: "pending" }, "the old goal is still the goal");
});

// A goal that is driving a run can only be reached inside that run.
test("a goal command to a working worker is steered into its running turn", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: thread.id, clientUserMessageId: "t1", input: [{ text: "work" }] });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = { goal: { ...GOAL_A, status: "complete" }, known: true }; };

  const result = await endpoint.request<{ goal: unknown }>("thread/goal/clear", { threadId: thread.id });

  assert.deepEqual(plugin.calls.filter((call) => call.method === "steer").map((call) => (call.params[1] as string).split("\n")[0]), ["/goal clear"]);
  assert.deepEqual(result.goal, { ...GOAL_A, status: "complete" });
});

// The model's goal tool can set `complete` and nothing like "cleared"; that IS Cursor's cancel.
test("a cancel ends the goal as complete, and is reported clearing until it has", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 30 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };

  const unconfirmed = await endpoint.request<{ goal: unknown }>("thread/goal/clear", { threadId: thread.id });
  assert.deepEqual(unconfirmed.goal, { ...GOAL_A, status: "clearing" }, "still pursued until the checkpoint says otherwise");

  // Nothing to stop: answered without spending a model call.
  plugin.goalAnswer = { goal: { ...GOAL_A, status: "complete" }, known: true };
  await endpoint.request("thread/goal/clear", { threadId: thread.id });
  plugin.goalAnswer = { goal: null, known: true };
  assert.deepEqual(await endpoint.request("thread/goal/clear", { threadId: thread.id }), { goal: null });
  assert.deepEqual(goalTexts(plugin), ["/goal clear"], "only the live goal was sent a clear");
});

// The backend pauses an idle goal by itself, often within a few continuations of a resume -- so a
// resume that worked can read `paused` again a moment later. Being continued again is the proof.
test("a resume is proven by the goal being continued again, not only by reading active", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: { ...GOAL_A, status: "paused" }, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = { goal: { ...GOAL_A, status: "paused", continuationCount: 5 }, known: true }; };

  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, status: "active" });

  assert.deepEqual(goalTexts(plugin), ["/goal resume"]);
  assert.deepEqual(result.goal, { ...GOAL_A, status: "paused", continuationCount: 5 });
});

test("what Cursor cannot do is refused with the reason, before anything is sent", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };

  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, status: "paused" }),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY" && /pauses an idle goal by itself/u.test(error.message));
  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, objective: "x", tokenBudget: 5 }),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY" && /token budget/u.test(error.message));
  plugin.goalAnswer = { goal: null, known: true };
  // Refused with a no-effect code: nothing was sent, so the operation can end failed, not uncertain.
  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, status: "active" }),
    (error: AppError) => error.code === "CONFIGURATION_ERROR" && /no goal to resume/u.test(error.message));
  // Only a paused goal was ever resumed by prompt; a finished one is not reopened on a guess.
  plugin.goalAnswer = { goal: { ...GOAL_A, status: "complete" }, known: true };
  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, status: "active" }),
    (error: AppError) => error.code === "CONFIGURATION_ERROR" && /is complete/u.test(error.message));
  // `/goal clear the cache` is the clear command to the model, whatever the caller meant.
  for (const objective of ["clear the cache", "Resume training", "stop-the-leak"]) {
    await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, objective }),
      (error: AppError) => error.code === "CONFIGURATION_ERROR" && /reads as a command/u.test(error.message));
  }
  assert.deepEqual(goalTexts(plugin), []);
});

// An active goal that a turn is working on needs no resume.
test("a resume of an active goal that a turn is working on sends nothing", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: thread.id, clientUserMessageId: "t1", input: [{ text: "work" }] });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  assert.deepEqual(await endpoint.request("thread/goal/set", { threadId: thread.id, status: "active" }), { goal: GOAL_A });
  assert.deepEqual(goalTexts(plugin), []);
});

// What a restart leaves: the goal still `active`, and no turn for the backend to continue it in.
test("a resume of an active goal with no turn running starts one, proven by a new continuation", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = { goal: { ...GOAL_A, continuationCount: 3 }, known: true }; };

  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, status: "active" });

  assert.deepEqual(plugin.calls.filter((call) => call.method === "send").map((call) => (call.params[2] as string).split("\n")[0]), ["/goal resume"]);
  assert.match(plugin.calls.find((call) => call.method === "send")!.params[2] as string, /still active, but no turn was working on it/u);
  assert.deepEqual(result.goal, { ...GOAL_A, continuationCount: 3 });
});

// A turn that finishes the goal before its lap ends sends no continuation; the resume still worked.
test("an idle active goal that the started turn completes is a resume that worked", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = { goal: { ...GOAL_A, status: "complete" }, known: true }; };
  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, status: "active" });
  assert.deepEqual(result.goal, { ...GOAL_A, status: "complete" });
});

test("an idle active goal the backend has not continued yet is reported pending", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 30 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, status: "active" });
  assert.deepEqual(result.goal, { ...GOAL_A, status: "pending" });
});

// A turn this process never ran carries the STORE's id already -- that is what the history read
// served when there was nothing to re-key it to -- so it is used as-is.
test("a turn this process never ran is asked for under the id it was served with", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });

  plugin.traceEntries = [];
  await endpoint.request("thread/turn/trace", { threadId: started.thread.id, turnId: "run-from-yesterday" });

  assert.deepEqual(plugin.calls.filter((call) => call.method === "trace").map((call) => call.params[1]),
    ["run-from-yesterday"]);
});

test("a message already published is not doubled by the turn ending", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });

  plugin.say(session, "first");
  plugin.tool(session, "call-1");
  plugin.say(session, "second");
  plugin.finish(session, "t1", "completed");

  const completions = notes.filter((note) => note.method === "item/completed");
  // Re-emitted at settle with the SAME id and text, which a consumer upserts. The terminal has
  // to carry the whole turn, so the alternative -- emitting only what settling closed -- would
  // hand a client rebuilding from the terminal a turn missing its first message.
  assert.deepEqual(completions.map((note) => [note.params.item.id, note.params.item.text]),
    [["t1:0", "first"], ["t1:0", "first"], ["t1:1", "second"]]);
});

test("a tool call before anything is said publishes no empty message", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });

  // The measured ordering: sixteen thinking events and a tool call before the first word.
  plugin.tool(session, "call-1");
  assert.equal(notes.some((note) => note.method === "item/completed"), false);

  plugin.say(session, "done");
  plugin.finish(session, "t1", "completed");
  assert.deepEqual(
    notes.filter((note) => note.method === "item/completed").map((note) => note.params.item.id),
    ["t1:0"],
    "and the first thing actually said is still the turn's first message",
  );
});

// The SDK runs one turn per agent. A queue here would be QiYan's own invention, and one the
// dispatcher could not observe.
test("a second turn on a busy thread is refused rather than queued", async () => {
  const { endpoint } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });

  await assert.rejects(() => endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t2", input: [{ text: "b" }],
  }), (error: AppError) => {
    assert.equal(error.code, "SESSION_BUSY");
    return true;
  });
});

// revert_to_followup means the text did NOT reach the running turn. OPERATION_CONFLICT is the
// code the pool reads as "no longer steerable", which makes the caller send it as its own turn —
// exactly what the SDK means. Reporting it as delivered would drop the user's message.
test("a steer the run refused is reported as not steerable, not as delivered", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });

  assert.deepEqual(
    await endpoint.request("turn/steer", { threadId: started.thread.id, input: [{ text: "also check tests" }] }),
    { turnId: "t1" },
  );

  // The SDK states that ownership stays with the caller here, so the text MUST be re-sent — an
  // earlier reading of this as "the SDK will deliver it" would have dropped the steer entirely.
  plugin.steerOutcome = { outcome: "resend" };
  await assert.rejects(() => endpoint.request("turn/steer", {
    threadId: started.thread.id, input: [{ text: "late thought" }],
  }), (error: AppError) => {
    assert.equal(error.code, "OPERATION_CONFLICT");
    assert.equal(turnNoLongerSteerable(error), true, "so the dispatcher sends it as its own turn");
    return true;
  });
});

// Measured: a steer sent while a Cursor turn ran a `task` subagent was answered six minutes later.
// The caller holds the worker's lock while a steer waits, and a stop needs that lock, so a slow
// answer is reported as taken and settled when it comes -- not failed, which put a message Cursor
// had queued back in the owner's box, and the resend arrived twice.
test("a steer Cursor is slow to answer is reported as taken, and its answer is recorded when it comes", async () => {
  const { endpoint, plugin, owner } = await runtime({ steerConfirmMs: 10 });
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });
  let answer!: () => void;
  plugin.steerGate = new Promise((resolve) => { answer = resolve; });

  assert.deepEqual(
    await endpoint.request("turn/steer", { threadId: started.thread.id, clientUserMessageId: "to:web:2", input: [{ text: "also check tests" }] }),
    { turnId: "t1" },
  );
  assert.deepEqual(plugin.requestOptions, [{ method: "steer", options: { timeoutMs: null } }], "the plugin request itself has no limit");
  const steered = () => owner.filter(({ params }) => params.item.clientId === "to:web:2");
  assert.equal(steered().length, 0, "not shown as delivered before Cursor says so");

  answer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(steered().length, 1);
  assert.equal(steered()[0]!.params.turnId, "t1");
});

test("a steer Cursor answers late without taking it tells the owner to send it again", async () => {
  const { endpoint, plugin, notes, owner } = await runtime({ steerConfirmMs: 10 });
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });
  let answer!: () => void;
  plugin.steerGate = new Promise((resolve) => { answer = resolve; });
  plugin.steerOutcome = { outcome: "resend" };

  await endpoint.request("turn/steer", { threadId: started.thread.id, clientUserMessageId: "to:web:2", input: [{ text: "late thought" }] });
  answer();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(owner.filter(({ params }) => params.item.clientId === "to:web:2").length, 0);
  const notice = notes.find(({ method, params }) => method === "item/completed" && params.item.type === "agentMessage");
  assert.ok(notice, "the owner is told");
  assert.equal(notice.params.turnId, "t1");
  assert.equal(notice.params.item.unsettledClientId, "to:web:2");
  assert.match(notice.params.item.text, /"late thought" was not delivered.*send it again/u);
});

// No answer at all -- the plugin went away, or the turn ended first. Cursor may have taken the text,
// so the owner is told to look before resending, which would otherwise deliver it twice.
test("a steer that is never confirmed tells the owner to check before sending it again", async () => {
  const { endpoint, plugin, notes } = await runtime({ steerConfirmMs: 10 });
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });
  let fail!: (error: Error) => void;
  plugin.steerGate = new Promise((_, reject) => { fail = reject; });

  await endpoint.request("turn/steer", { threadId: started.thread.id, clientUserMessageId: "to:web:2", input: [{ text: "check the logs" }] });
  fail(new AppError("ENDPOINT_UNAVAILABLE", "plugin cursor exited (signal_SIGTERM)"));
  await new Promise((resolve) => setImmediate(resolve));

  const notice = notes.find(({ method, params }) => method === "item/completed" && params.item.type === "agentMessage");
  assert.ok(notice);
  assert.equal(notice.params.item.unsettledClientId, "to:web:2");
  assert.match(notice.params.item.text, /"check the logs" was not confirmed.*If it does not appear/u);
  assert.doesNotMatch(notice.params.item.text, /not delivered/u);
});

// A goal command's caller checks its effect on the turn it was steered into. One Cursor answers
// late may run as a follow-up instead, which would read as no effect and invite a resend.
test("a goal command Cursor is slow to confirm is reported uncertain, not taken", async () => {
  const { endpoint, plugin } = await runtime({ steerConfirmMs: 10 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: thread.id, clientUserMessageId: "t1", input: [{ text: "work" }] });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.steerGate = new Promise(() => {});

  await assert.rejects(() => endpoint.request("thread/goal/clear", { threadId: thread.id }), (error: AppError) => {
    assert.equal(error.code, "OPERATION_UNCERTAIN");
    return true;
  });
});

// A frame we failed to understand must not be turned into a terminal the owner acts on.
test("an unrecognised turn status is dropped, never collapsed into interrupted", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });

  plugin.finish(session, "t1", "something-new" as never);

  assert.equal(notes.some((note) => note.method === "turn/completed"), false);
  plugin.finish(session, "t1", "completed");
  assert.equal(notes.find((note) => note.method === "turn/completed")?.params.turn.status, "completed");
});

test("a frame that is not a session event is ignored", async () => {
  const { endpoint, plugin, notes } = await runtime();
  await endpoint.request("thread/start", { cwd: "/w" });
  const before = notes.length;

  plugin.emitRaw({ type: "not-a-thing", sessionId: sessionIdOf(plugin) });
  plugin.emitRaw({ type: "turn/completed" });

  assert.equal(notes.length, before);
});

test("steering a turn that has already finished is refused by name", async () => {
  const { endpoint } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });

  await assert.rejects(() => endpoint.request("turn/steer", {
    threadId: started.thread.id, input: [{ text: "anything" }],
  }), (error: AppError) => {
    assert.equal(error.code, "SESSION_IDLE");
    return true;
  });
});

// A caller waiting on a turn would otherwise wait out a request timeout to learn what the
// process exit already said.
test("a plugin that dies settles every turn it was running", async () => {
  const notes: Array<{ method: string; params: any }> = [];
  let plugin!: FakePlugin;
  let exit!: (reason: string) => void;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    model: "composer-1",
    createPlugin: (handlers) => { exit = handlers.onExit; plugin = new FakePlugin(handlers.onEvent); return plugin; },
  });
  const losses: string[] = [];
  endpoint.onUnavailable((kind) => losses.push(kind));
  endpoint.onNotification((method, params) => notes.push({ method, params }));
  await endpoint.start();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });

  exit("exit_1");

  assert.deepEqual(losses, ["runtime-lost"]);
  assert.equal(endpoint.lossReason, "exit_1", "the reason stays answerable");
  const completed = notes.find((note) => note.method === "turn/completed")!;
  assert.equal(completed.params.turn.status, "interrupted");
  assert.equal(endpoint.state, "unavailable");
});

test("closing the endpoint settles turns as interrupted rather than leaving them unanswered", async () => {
  const { endpoint, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }] });

  await endpoint.closeConnection();

  assert.equal(notes.find((note) => note.method === "turn/completed")?.params.turn.status, "interrupted");
});

// A retry of a send the plugin is still holding must not be counted as a second turn.
test("a send the plugin already accepted is not started twice", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.acceptSend = false;

  const turn = await endpoint.request<{ turn: { id: string } }>("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }],
  });

  assert.equal(turn.turn.id, "t1");
  assert.equal(notes.some((note) => note.method === "turn/started"), false);
});

test("a send that fails leaves the thread able to take the next one", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.sendError = new Error("transport died");

  await assert.rejects(() => endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }],
  }), /transport died/u);

  plugin.sendError = undefined;
  await endpoint.request("turn/start", { threadId: started.thread.id, clientUserMessageId: "t2", input: [{ text: "b" }] });
});

test("a thread this process never opened must be resumed, not silently created", async () => {
  const { endpoint } = await runtime();

  await assert.rejects(() => endpoint.request("thread/read", { threadId: "agent-unknown" }), (error: AppError) => {
    assert.equal(error.code, "THREAD_NOT_FOUND");
    return true;
  });
});

// History belongs to the plugin and is not served yet. Named, so nothing reads an empty answer
// as "this thread has no history".
test("the capabilities this provider lacks are refused by name", async () => {
  const { endpoint } = await runtime();

  // `thread/archive` used to be here. It is implemented now, so listing it would assert the
  // opposite of the truth; what still refuses are the capabilities Cursor genuinely lacks a
  // client entry point for.
  for (const method of ["thread/tasks/stop", "thread/name/set"]) {
    await assert.rejects(() => endpoint.request(method, { threadId: "agent-1" }), (error: AppError) => {
      assert.equal(error.code, "UNSUPPORTED_CAPABILITY");
      assert.match(error.message, new RegExp(method.replace("/", "\\/"), "u"));
      return true;
    });
  }
});

// The ACCOUNT's catalogue, asked of Cursor. Answering with the endpoint's own configured model
// made every configuration self-consistent: an invented id read back as "the one model this
// endpoint has", and was refused only later, by a real turn, at a layer that reported the
// failure as a thread that was never created.
test("the endpoint reports the account's model catalogue, not its own configuration", async () => {
  const { endpoint, plugin } = await runtime();
  plugin.models = [{ id: "composer-2.5" }, { id: "grok-4.7", displayName: "Grok" }];

  assert.deepEqual(await endpoint.request("model/list", {}), {
    data: [{ id: "composer-2.5" }, { id: "grok-4.7", displayName: "Grok" }],
    nextCursor: null,
  });
  assert.deepEqual(await endpoint.request("thread/list", {}), { data: [], nextCursor: null });
});

test("quiesce answers from the plugin, and reports empty once it is gone", async () => {
  const { endpoint } = await runtime();

  assert.deepEqual(await endpoint.quiesce(), { empty: true, sessions: [] });
  await endpoint.closeConnection();
  assert.deepEqual(await endpoint.quiesce(), { empty: true, sessions: [] });
});

test("requests before the endpoint is ready are refused", async () => {
  const endpoint = new CursorRuntime({
    id: "cursor-local", model: "composer-1",
    createPlugin: (handlers) => new FakePlugin(handlers.onEvent),
  });

  await assert.rejects(() => endpoint.request("thread/start", { cwd: "/w" }), (error: AppError) => {
    assert.equal(error.code, "ENDPOINT_UNAVAILABLE");
    return true;
  });
});

// Accepting a setting that can never be applied is the "looks like it worked" failure this
// project refuses: the owner is told the next turn will use a model it will not use.
// `send({ model })` is a documented SDK option and the agent keeps the new selection, so a
// per-turn model is APPLIED rather than refused. The previous version refused it, which was a
// limitation of this file and not of Cursor.
test("a per-turn model and a reasoning effort both reach the host", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });

  await endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1", input: [{ text: "a" }], model: "composer-2",
  });
  assert.deepEqual(plugin.calls.find((call) => call.method === "send")!.params[3], { model: "composer-2" });

  plugin.finish(sessionIdOf(plugin), "t1");

  // Effort used to be refused here, on the strength of one spelling of it in a model id. It is
  // settable through `ModelSelection.params`, and WHICH parameter carries it differs per model,
  // so the runtime forwards the owner's word and the host resolves it against the catalogue.
  await endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t2", input: [{ text: "b" }], effort: "high",
  });
  assert.deepEqual(plugin.calls.filter((call) => call.method === "send").at(-1)!.params[3], { effort: "high" });
});


// Found by the deployment test on the other transport, and this runtime had the same defect:
// `thread/start` always carries a creation nonce and `requireFreshThread` rejects a thread that
// does not echo it, so a runtime that ignored it could not create a session at all.
test("a thread echoes the creation nonce it was started with", async () => {
  const { endpoint } = await runtime();
  const started = await endpoint.request<{ thread: { id: string; threadSource: string | null } }>(
    "thread/start", { cwd: "/w", ephemeral: false, threadSource: "operation-42" },
  );
  assert.equal(started.thread.threadSource, "operation-42");
  const read = await endpoint.request<{ thread: { threadSource: string | null } }>(
    "thread/read", { threadId: started.thread.id },
  );
  assert.equal(read.thread.threadSource, "operation-42");
});

// An attachment reaches the agent as an image, not as the empty string. The previous version
// joined every non-text item away, so a photo vanished while the turn still looked healthy.
test("an attachment is carried as an image, and an item with no representation is refused", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });

  await endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1",
    input: [{ type: "text", text: "look" }, { type: "localImage", path: "/tmp/shot.png" }],
  });
  const sent = plugin.calls.find((call) => call.method === "send")!;
  assert.equal(sent.params[2], "look");
  assert.deepEqual(sent.params[3], { images: [{ path: "/tmp/shot.png" }] });

  await assert.rejects(() => endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t2", input: [{ type: "audio", data: "x" }],
  }), (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY");
});

// The live stream keys a turn by the id the CALLER allocated; the store files the same turn
// under Cursor's `run.runId`. The panel merges the two views by id, so while they disagreed it
// saw two turns and showed the owner every answer twice -- a whole duplicate conversation,
// which with the missing timestamps piled up at the top of the panel.
test("a stored turn this process ran is served under the turn id its live twin used", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "ctx:call", input: [{ text: "hi" }] });
  plugin.say(session, "the answer");
  plugin.finish(session, "ctx:call", "completed", "run-1");

  plugin.historyTurns = [{
    id: "run-1", status: "completed", startedAt: 1796338611829, completedAt: 1796338622663,
    items: [
      { type: "userMessage", id: "run-1:request", text: "hi", phase: "request", content: [{ type: "text", text: "hi" }] },
      { type: "agentMessage", id: "run-1:0", text: "the answer", phase: "final_answer" },
    ],
  }];
  const page = await endpoint.request<{ data: Array<{ id: string; startedAt?: number; completedAt?: number; items: Array<{ id: string }> }>; nextCursor: string | null }>(
    "thread/turns/list", { threadId },
  );

  assert.deepEqual(page.data.map((turn) => turn.id), ["ctx:call"], "the stored turn answers to the live turn's id");
  // The ITEM ids carry the turn id too, and the panel's row id is `a:<turnId>:<itemId>` -- so a
  // turn rewritten without its items would still render as a second row.
  assert.deepEqual(page.data[0]!.items.map((item) => item.id), ["ctx:call:request", "ctx:call:0"]);
  // And the run's own clocks survive the rewrite, because sorting by them is the other half.
  assert.equal(page.data[0]!.startedAt, 1796338611829);
  assert.equal(page.data[0]!.completedAt, 1796338622663);
});

// The store files the run as soon as it starts, so a panel that reads history mid-turn gets it.
// Re-keyed only at completion, that read came back under the run id, and the panel kept its
// half-written answer as a row of its own above the finished one -- until a page refresh.
test("a turn still running is served under its live id, from the moment it is accepted", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "ctx:live", input: [{ text: "hi" }] });
  plugin.emitRaw({ type: "turn/accepted", sessionId: session, at: 0, uuid: "ctx:live", runId: "run-live" });
  plugin.say(session, "Two separate points here: 1. Why");

  plugin.historyTurns = [{
    id: "run-live", status: "inProgress",
    items: [{ type: "agentMessage", id: "run-live:0", text: "Two separate points here: 1. Why", phase: "response" }],
  }];
  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ id: string }> }> }>("thread/turns/list", { threadId });

  assert.deepEqual(page.data.map((turn) => turn.id), ["ctx:live"]);
  assert.deepEqual(page.data[0]!.items.map((item) => item.id), ["ctx:live:0"]);
});

// The host resumes a turn whose connection to Cursor dropped as a second run under the same turn.
// The stored view files that run's answers apart from the cut-off one, so the live view starts a
// new message too, and both of the turn's runs are tied to it.
test("a turn resumed as a new run starts a new message, and both runs answer to the turn", async () => {
  const { endpoint, plugin, notes } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });
  plugin.emitRaw({ type: "turn/accepted", sessionId: session, at: 0, uuid: "t1", runId: "run-1" });
  plugin.say(session, "Before the drop");
  plugin.emitRaw({ type: "turn/accepted", sessionId: session, at: 0, uuid: "t1", runId: "run-2" });
  plugin.say(session, "After the resume");

  assert.deepEqual(
    notes.filter((note) => note.method === "item/agentMessage/delta").map((note) => note.params.itemId),
    ["t1:0", "t1:1"],
  );
  plugin.historyTurns = [{
    id: "run-1", status: "inProgress",
    items: [
      { type: "agentMessage", id: "run-1:0", text: "Before the drop", phase: "response" },
      { type: "agentMessage", id: "run-1:1", text: "After the resume", phase: "response" },
    ],
  }];
  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ id: string }> }> }>("thread/turns/list", { threadId });
  assert.deepEqual(page.data.map((turn) => turn.id), ["t1"]);
  assert.deepEqual(page.data[0]!.items.map((item) => item.id), ["t1:0", "t1:1"]);
});

// The accept names a turn by the id the caller allocated; one this thread is not running is not
// a turn it can vouch for, so it is not tied to anything.
test("an accept for a turn the thread is not running ties nothing", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  plugin.emitRaw({ type: "turn/accepted", sessionId: sessionIdOf(plugin), at: 0, uuid: "ctx:stranger", runId: "run-x" });
  plugin.historyTurns = [{ id: "run-x", status: "inProgress", items: [] }];
  const page = await endpoint.request<{ data: Array<{ id: string }> }>("thread/turns/list", { threadId });
  assert.deepEqual(page.data.map((turn) => turn.id), ["run-x"]);
});

// Only this process can know the mapping. A run from an earlier one keeps the store's id, which
// is correct rather than a shortfall: it has no live twin to collide with.
test("a stored turn this process never ran keeps the store's own id", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.historyTurns = [{
    id: "run-from-yesterday", status: "completed",
    items: [{ type: "agentMessage", id: "run-from-yesterday:0", text: "old answer", phase: "final_answer" }],
  }];

  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ id: string }> }> }>(
    "thread/turns/list", { threadId: started.thread.id },
  );

  assert.deepEqual(page.data.map((turn) => turn.id), ["run-from-yesterday"]);
  assert.deepEqual(page.data[0]!.items.map((item) => item.id), ["run-from-yesterday:0"]);
});

// The paging cursor is resolved against the UNREWRITTEN list, so it must stay the store's id.
// Rewriting it along with the rows would make the next page unresolvable and report it as an
// unknown cursor -- naming the wrong cause for a bug this rewrite introduced.
test("the paging cursor stays the store's id even when the rows are re-keyed", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "ctx:one", input: [{ text: "a" }] });
  plugin.finish(session, "ctx:one", "completed", "run-1");

  plugin.historyTurns = [
    { id: "run-1", status: "completed", items: [{ type: "agentMessage", id: "run-1:0", text: "first", phase: "final_answer" }] },
    { id: "run-2", status: "completed", items: [{ type: "agentMessage", id: "run-2:0", text: "second", phase: "final_answer" }] },
  ];

  const first = await endpoint.request<{ data: Array<{ id: string }>; nextCursor: string | null }>(
    "thread/turns/list", { threadId, limit: 1 },
  );
  assert.deepEqual(first.data.map((turn) => turn.id), ["ctx:one"], "the row is re-keyed");
  assert.equal(first.nextCursor, "run-1", "but the cursor is the store's id");

  const second = await endpoint.request<{ data: Array<{ id: string }> }>(
    "thread/turns/list", { threadId, limit: 1, cursor: first.nextCursor },
  );
  assert.deepEqual(second.data.map((turn) => turn.id), ["run-2"], "and it resolves the next page");
});

// Two runs mapped to one turn id would put two same-id turns in one page, and the panel merges
// by id -- so one of the owner's answers would vanish. Showing both unrewritten is the honest
// failure. (It takes a reused clientUserMessageId to get here, so this is a guard, not a path.)
test("two runs claiming one turn id do not collapse into a single row", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "ctx:dup", input: [{ text: "a" }] });
  plugin.finish(session, "ctx:dup", "completed", "run-1");
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "ctx:dup", input: [{ text: "b" }] });
  plugin.finish(session, "ctx:dup", "completed", "run-2");

  plugin.historyTurns = [
    { id: "run-1", status: "completed", items: [{ type: "agentMessage", id: "run-1:0", text: "first", phase: "final_answer" }] },
    { id: "run-2", status: "completed", items: [{ type: "agentMessage", id: "run-2:0", text: "second", phase: "final_answer" }] },
  ];

  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ text: string }> }> }>(
    "thread/turns/list", { threadId },
  );

  assert.equal(page.data.length, 2, "both turns are served");
  // WHICH one keeps the rewrite, not merely that the two ids differ: a set-size assertion is
  // equally happy with the guard inverted, or with re-keying switched off altogether.
  assert.deepEqual(page.data.map((turn) => turn.id), ["ctx:dup", "run-2"],
    "the first claimant keeps the turn id; the second is served under the store's own");
  assert.deepEqual(page.data.flatMap((turn) => turn.items.map((item) => item.text)), ["first", "second"]);
});

// The store is authoritative: it is what survives this process. A host without one falls back
// to the in-memory record, and that fallback is the ONLY case where memory answers.
test("history comes from the sdk's own store when there is one", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.historyTurns = [{
    id: "run-1", status: "completed",
    items: [
      { type: "userMessage", id: "run-1:request", text: "from the store", phase: "request", content: [{ type: "text", text: "from the store" }] },
      { type: "agentMessage", id: "run-1:0", text: "stored answer", phase: "final_answer" },
    ],
  }];
  const page = await endpoint.request<{ data: Array<{ id: string; items: Array<{ text: string }> }> }>(
    "thread/turns/list", { threadId: started.thread.id },
  );
  assert.deepEqual(page.data.map((turn) => turn.id), ["run-1"]);
  assert.deepEqual(page.data[0]!.items.map((item) => item.text), ["from the store", "stored answer"]);
});

// A store that EXISTS and cannot be read is reported. "This worker has said nothing" and "QiYan
// could not find out" are different answers, and answering from memory would state the first
// when only the second is true.
test("an unreadable history store is reported, not replaced with the in-memory record", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.historyError = new AppError("OPERATION_FAILED", "cursor history is unreadable for agent-1");
  await assert.rejects(
    () => endpoint.request("thread/turns/list", { threadId: started.thread.id }),
    (error: AppError) => error.code === "OPERATION_FAILED",
  );
});

// The store is the ONLY source of a thread's transcript. A host without one refuses by name
// rather than serving whatever this process happens to remember: a second, in-process source
// existed here once, keyed turns by the clientUserMessageId while the store keys them by run id,
// and a page walk that crossed between the two produced an unresolvable cursor reported as an
// unknown cursor -- naming the wrong cause entirely.
test("a thread with no readable store refuses, rather than answering from memory", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1", input: [{ type: "text", text: "what is it" }],
  });
  const sessionId = (plugin.calls.find((call) => call.method === "open")!.params[0] as { sessionId: string }).sessionId;
  plugin.say(sessionId, "forty-two");
  plugin.finish(sessionId, "t1");
  await new Promise((resolve) => setImmediate(resolve));

  plugin.historyError = new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
  await assert.rejects(
    () => endpoint.request("thread/turns/list", { threadId: started.thread.id }),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY",
    "a missing store must surface, not fall back to an in-process transcript",
  );
});

// One store read serves a whole page walk: the reader pages with an RPC between pages, and
// re-reading cost (pages x runs) sqlite round trips on storage this project has already had the
// web UI stalled by. A turn starting or settling bumps the generation the cache is keyed on, so
// a stale page is impossible by construction rather than by expiry.
test("a page walk reads the store once, and a new turn invalidates it", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  plugin.historyTurns = Array.from({ length: 20 }, (_value, index) => ({
    id: `run-${index}`, status: "completed",
    items: [
      { type: "userMessage", id: `run-${index}:request`, text: `ask ${index}`, phase: "request", content: [{ type: "text", text: `ask ${index}` }] },
      { type: "agentMessage", id: `run-${index}:0`, text: `answer ${index}`, phase: "final_answer" },
    ],
  }));
  const reads = () => plugin.calls.filter((call) => call.method === "history").length;

  const first = await endpoint.request<{ nextCursor: string | null }>(
    "thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 1);
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc", cursor: first.nextCursor });
  assert.equal(reads(), 1, "the second page of one walk must not re-read the store");

  await endpoint.request("turn/start", {
    threadId, clientUserMessageId: "t1", input: [{ type: "text", text: "and now" }],
  });
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 2, "a turn starting must invalidate the cached transcript");
});

// A queued steer transfers ownership to a SEPARATE follow-up run. The id QiYan returns is
// written into `assistantDelegatedTurns` and `managedEpochs`, so reporting the running turn --
// or a null -- means a durable row keyed on something that is not the turn the owner's text
// runs as.
test("a queued steer reports the follow-up it will run as", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1", input: [{ type: "text", text: "go" }],
  });

  plugin.steerOutcome = { outcome: "queued", followUpTurnId: "run-followup" };
  const steered = await endpoint.request<{ turnId: string }>("turn/steer", {
    threadId: started.thread.id, input: [{ type: "text", text: "and also" }],
  });
  assert.equal(steered.turnId, "run-followup", "the follow-up's own id, not the running turn's");
});

// When Cursor does not name the follow-up, QiYan cannot say which turn the text becomes. That
// is an uncertain send, not a success carrying a field that is not true. OPERATION_UNCERTAIN is
// deliberately not proven-no-effect, so attachment holds stay retained: the text IS going to run.
test("a queued steer Cursor did not name is uncertain, not a success with no turn", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", {
    threadId: started.thread.id, clientUserMessageId: "t1", input: [{ type: "text", text: "go" }],
  });

  plugin.steerOutcome = { outcome: "queued" };
  await assert.rejects(
    () => endpoint.request("turn/steer", {
      threadId: started.thread.id, input: [{ type: "text", text: "and also" }],
    }),
    (error: AppError) => error.code === "OPERATION_UNCERTAIN" && /cannot correlate/u.test(error.message),
  );
});

// Listing and archiving are store operations on agents, not on live sessions, so neither needs
// one open. The list is mapped into the thread shape adoption reads -- `status.type` in
// particular, which adoption dereferences before it resumes anything.
test("the cursor endpoint lists the agents this machine holds, and archives one", async () => {
  const { endpoint, plugin } = await runtime();
  plugin.agentPage = {
    items: [
      { agentId: "a-1", cwd: "/repo", summary: "first", lastModified: 20, archived: false },
      { agentId: "a-2", cwd: "/repo", name: "named", createdAt: 10, archived: false },
    ],
    nextCursor: "page-2",
  };

  const page = await endpoint.request<{ data: Array<Record<string, unknown>>; nextCursor: string | null }>(
    "thread/list", { cwd: "/repo", archived: false, limit: 50 },
  );

  assert.equal(page.nextCursor, "page-2");
  assert.deepEqual(page.data[0], {
    id: "a-1", cwd: "/repo", updatedAt: 20, preview: "first", status: { type: "idle" }, turns: [],
  });
  // `createdAt` stands in when a row has never been modified, and `name` when it has no summary:
  // an adoption row with updatedAt 0 and an empty preview sorts as the oldest thread on the
  // machine, which is a claim about order the SDK never made.
  assert.equal(page.data[1]?.updatedAt, 10);
  assert.equal(page.data[1]?.preview, "named");
  assert.deepEqual(plugin.calls.at(-1), {
    method: "agents", params: [{ cwd: "/repo", archived: false, limit: 50 }],
  });

  await endpoint.request("thread/archive", { threadId: "a-1", cwd: "/repo" });
  assert.deepEqual(plugin.calls.at(-1), { method: "setArchived", params: ["a-1", true, "/repo"] });
  await endpoint.request("thread/unarchive", { threadId: "a-1", cwd: "/repo" });
  assert.deepEqual(plugin.calls.at(-1), { method: "setArchived", params: ["a-1", false, "/repo"] });
});

// COMPACTION CHANGES THE STORED CONVERSATION, so the cached transcript is stale the moment it
// happens -- and the tool that asked for the compaction reads history straight afterwards
// looking for the boundary as its evidence.
//
// The thread here has never had a turn in this process, which is every thread QiYan has resumed
// and not yet sent to. An earlier version bumped the generation only after finding a turn to
// hang the live notification off, so exactly those threads kept serving the page from before
// the boundary; the tool polled a stale transcript until it gave up and reported the compaction
// as still pending. Forever, as far as the owner could tell.
test("a compaction invalidates the cached transcript even with no turn to report it against", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  plugin.historyTurns = [
    { id: "run-0", status: "completed", items: [{ type: "agentMessage", id: "run-0:0", text: "answer", phase: "final_answer" }] },
  ];
  const reads = (): number => plugin.calls.filter((call) => call.method === "history").length;
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 1);

  plugin.emitRaw({ type: "session/compacted", sessionId: sessionIdOf(plugin), at: 1, trigger: "summary" });
  plugin.historyTurns = [
    ...plugin.historyTurns,
    { id: "run-1", status: "completed", items: [{ type: "contextCompaction", id: "run-1:compaction", text: "", phase: "completed" }] },
  ];
  const after = await endpoint.request<{ data: Array<{ id: string; items: Array<{ type: string }> }> }>(
    "thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 2, "a compaction must invalidate the cached transcript");
  assert.ok(after.data.some((turn) => turn.items.some((item) => item.type === "contextCompaction")),
    "the boundary must be visible to the next read");
});

// The `session/compacted` bump happens from INSIDE the summarize stream, before the run is
// terminal in Cursor's store. A reader landing in that window caches a page where the
// compaction run is still in progress -- and with nothing left to bump afterwards, that page
// stays "fresh" forever, so the thread reports a turn that has already finished as permanently
// open: the worker reads busy, and stop, swap and restart all target a run that is over.
//
// The plugin's `compact` request resolves only once the run has settled, so the bump after it
// is the one that can never cache a mid-flight page.
test("a compaction invalidates the cache again once the run has settled", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  plugin.historyTurns = [
    { id: "run-0", status: "completed", items: [{ type: "agentMessage", id: "run-0:0", text: "answer", phase: "final_answer" }] },
  ];
  const reads = (): number => plugin.calls.filter((call) => call.method === "history").length;
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 1);

  // The event arrives mid-stream, and a reader gets in before the run settles.
  plugin.emitRaw({ type: "session/compacted", sessionId: sessionIdOf(plugin), at: 1, trigger: "summary" });
  plugin.historyTurns = [
    ...plugin.historyTurns,
    { id: "run-1", status: "inProgress", items: [] },
  ];
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 2);

  // The dispatch returns only after the run settled, and the settled page must be served next.
  await endpoint.request("thread/compact/start", { threadId });
  plugin.historyTurns = [
    plugin.historyTurns[0]!,
    { id: "run-1", status: "completed", items: [{ type: "contextCompaction", id: "run-1:compaction", text: "", phase: "completed" }] },
  ];
  const settled = await endpoint.request<{ data: Array<{ status: string }> }>(
    "thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 3, "the settled compaction run must not be served from the mid-flight page");
  assert.equal(settled.data.some((turn) => turn.status === "inProgress"), false,
    "a compaction that has settled must not leave a turn reading as open");
});

// A compaction that THREW still changed the conversation, or may have. The `session/compacted`
// bump can already have landed from inside the stream, a concurrent reader can already have
// cached that mid-flight page, and the failure then leaves it pinned -- which is the one case
// where a stale "still in progress" page is both wrong and permanent.
test("a compaction that failed still invalidates the cached transcript", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  plugin.historyTurns = [{ id: "run-0", status: "completed", items: [] }];
  const reads = (): number => plugin.calls.filter((call) => call.method === "history").length;
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 1);

  plugin.compactError = new AppError("OPERATION_FAILED", "summarization failed");
  await assert.rejects(endpoint.request("thread/compact/start", { threadId }));
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 2, "a failed compaction must not leave the pre-compaction page pinned");
});

// The cache is keyed on the generation as it stood BEFORE the read, not after. Leases are not
// mutually exclusive, so a panel poll's store read can still be in flight when a compaction
// settles and bumps; filing that result under the post-bump key would pin the pre-compaction
// snapshot as fresh, and the tool looking for the boundary would poll it until it gave up.
test("a store read that a compaction overtakes is not cached as the current transcript", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  plugin.historyTurns = [{ id: "run-0", status: "completed", items: [] }];
  const reads = (): number => plugin.calls.filter((call) => call.method === "history").length;

  // The compaction lands while this read is in flight.
  plugin.onHistory = () => {
    plugin.onHistory = undefined;
    plugin.emitRaw({ type: "session/compacted", sessionId: sessionIdOf(plugin), at: 1, trigger: "summary" });
  };
  await endpoint.request("thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 1);

  plugin.historyTurns = [
    ...plugin.historyTurns,
    { id: "run-1", status: "completed", items: [{ type: "contextCompaction", id: "run-1:compaction", text: "", phase: "completed" }] },
  ];
  const after = await endpoint.request<{ data: Array<{ items: Array<{ type: string }> }> }>(
    "thread/turns/list", { threadId, limit: 12, sortDirection: "desc" });
  assert.equal(reads(), 2, "the overtaken read must not be filed under the post-compaction key");
  assert.ok(after.data.some((turn) => turn.items.some((item) => item.type === "contextCompaction")),
    "the boundary must be visible to the next read");
});

// Once `/goal` is delivered the worker may act on it, so a failure to READ the outcome cannot be
// reported as no effect -- THREAD_NOT_FOUND from a host that died would invite a second send.
test("a goal command whose outcome cannot be read after delivery is uncertain", async () => {
  const { endpoint, plugin } = await runtime();
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = undefined; };
  await assert.rejects(() => endpoint.request("thread/goal/clear", { threadId: thread.id }),
    (error: AppError) => error.code === "OPERATION_UNCERTAIN" && /was delivered/u.test(error.message));
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, objective: "ship it" }),
    (error: AppError) => error.code === "OPERATION_UNCERTAIN");
});

// A different goal appearing is the model starting other work, not the cancel that was asked for.
test("a cancel is not proven by a new goal taking the old one's place", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 30 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.onGoalCommand = () => { plugin.goalAnswer = { goal: GOAL_B, known: true }; };
  const result = await endpoint.request<{ goal: unknown }>("thread/goal/clear", { threadId: thread.id });
  assert.deepEqual(result.goal, { ...GOAL_A, status: "clearing" });
});

test("a resume not yet acted on is pending, not the paused goal as if nothing was asked", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 30 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: { ...GOAL_A, status: "paused" }, known: true };
  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, status: "active" });
  assert.deepEqual(result.goal, { ...GOAL_A, status: "pending" });
});

// After a command the panel shows what the command returned (here `pending`), so the watcher
// must report the next reading even when the goal itself did not change -- or `pending` stays.
test("after a goal command the next reading reaches the panel even if the goal is unchanged", async () => {
  let clock = 1_000_000;
  const { endpoint, plugin, notes } = await runtime({ goalConfirmMs: 30, now: () => clock });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  await endpoint.request("turn/start", { threadId: thread.id, clientUserMessageId: "t1", input: [{ text: "go" }] });
  const session = sessionIdOf(plugin);
  clock += 20_000;
  plugin.think(session, "working");
  await settle();
  assert.deepEqual(goalNotes(notes), [`active:${GOAL_A.objective}`]);

  await endpoint.request("thread/goal/set", { threadId: thread.id, objective: "replace it" });
  plugin.finish(session, "t1");
  await settle();
  assert.deepEqual(goalNotes(notes), [`active:${GOAL_A.objective}`, `active:${GOAL_A.objective}`]);
});

// A forced look that lands while a read is in flight may be about a change that read predates.
test("a forced goal look during an in-flight read is run again, not dropped", async () => {
  let clock = 1_000_000;
  const { endpoint, plugin, notes } = await runtime({ now: () => clock });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: null, known: true };
  await settle();
  await endpoint.request("turn/start", { threadId: thread.id, clientUserMessageId: "t1", input: [{ text: "go" }] });
  const session = sessionIdOf(plugin);
  // Hold the next read open, then end the turn (a forced look) while it is in flight.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = plugin.request.bind(plugin);
  let held = false;
  plugin.request = (async (method: string, params: readonly unknown[] = []) => {
    if (method === "goal" && !held) { held = true; const answer = plugin.goalAnswer; await gate; return answer; }
    return original(method, params);
  }) as typeof plugin.request;
  clock += 20_000;
  plugin.think(session, "working");
  plugin.goalAnswer = { goal: GOAL_A, known: true };
  plugin.finish(session, "t1");
  release();
  await settle();
  await settle();
  assert.equal(goalNotes(notes).at(-1), `active:${GOAL_A.objective}`);
});

// The measured failure: a model that read `/goal <objective>` as a task did the task, ended its
// turn, and created no goal. The turn ending with the checkpoint unchanged is the answer -- a
// failure with its reason, observed to have changed nothing -- not a `pending` that never resolves.
test("a goal command whose turn ends without acting on it fails with the reason", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 5_000 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: null, known: true };
  const finishCommandTurn = () => setImmediate(() => plugin.finish(sessionIdOf(plugin), plugin.calls.findLast((call) => call.method === "send")!.params[1] as string));
  plugin.onGoalCommand = finishCommandTurn;
  const started = Date.now();
  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, objective: "ship it" }), (error: AppError) => {
    assert.equal(error.code, "OPERATION_FAILED");
    assert.match(error.message, /did not set the goal; it may have acted on the text as an ordinary task/u);
    assert.equal(observedOutcome(error), "no_effect", "the goal was looked at and is unchanged");
    return true;
  });
  assert.ok(Date.now() - started < 2_000, "answered when the turn ended, not when the budget ran out");

  plugin.goalAnswer = { goal: GOAL_A, known: true };
  await assert.rejects(() => endpoint.request("thread/goal/clear", { threadId: thread.id }),
    (error: AppError) => /did not end the goal/u.test(error.message) && observedOutcome(error) === "no_effect");
});

// The checkpoint and the turn's end reach QiYan separately. A goal the model set in its last step
// can land just after the turn is seen to end: the grace read sees it, and the command succeeded.
test("a goal that lands just after its turn is seen to end still confirms the command", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 5_000, goalEndedGraceMs: 60 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: null, known: true };
  // Ended at once; the checkpoint with the goal lands 20ms later -- after any immediate read.
  plugin.onGoalCommand = () => setImmediate(() => {
    plugin.finish(sessionIdOf(plugin), plugin.calls.findLast((call) => call.method === "send")!.params[1] as string);
    setTimeout(() => { plugin.goalAnswer = { goal: GOAL_B, known: true }; }, 20);
  });
  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, objective: "ship it" });
  assert.deepEqual(result.goal, GOAL_B);
});

// A host that died and was reopened did not END the command's turn; it cut it off, and a resumed
// worker may still act on the command. That is uncertain, never "no effect".
test("a goal command whose session is replaced before confirming is uncertain, not no effect", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 5_000 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: null, known: true };
  plugin.onGoalCommand = () => setImmediate(() => {
    void endpoint.request("thread/unsubscribe", { threadId: thread.id })
      .then(() => endpoint.request("thread/resume", { threadId: thread.id, cwd: "/w" }));
  });
  await assert.rejects(() => endpoint.request("thread/goal/set", { threadId: thread.id, objective: "ship it" }), (error: AppError) => {
    assert.equal(error.code, "OPERATION_UNCERTAIN");
    assert.equal(observedOutcome(error), undefined);
    return true;
  });
});

// `/goal` is text, not a command Cursor parses; one model took `/goal <objective>` as a task. The
// prompt says which tool call it wants, in the wording measured on both models.
test("a goal command says plainly which goal tool call it wants", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 20 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: null, known: true };
  await endpoint.request("thread/goal/set", { threadId: thread.id, objective: "ship it" });
  const sent = plugin.calls.findLast((call) => call.method === "send")!.params[2] as string;
  assert.equal(sent, "/goal ship it\n\nThis is a goal command. Use your goal tool to make the objective above your goal now, "
    + "replacing any goal you already have, then work toward it.");
});

// A Cursor setting applies only to the send it rides on. A goal command sent without the
// worker's pending settings ran on the agent's last model -- measured -- not the one chosen.
test("a goal command turn carries the worker's pending settings", async () => {
  const { endpoint, plugin } = await runtime({ goalConfirmMs: 20 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  plugin.goalAnswer = { goal: null, known: true };
  await endpoint.request("thread/goal/set", { threadId: thread.id, objective: "ship it", model: "composer-2.5", effort: "high", context_len: "1m" });
  assert.deepEqual(plugin.calls.findLast((call) => call.method === "send")!.params[3], { model: "composer-2.5", effort: "high", contextLen: "1m" });
});

// A steer queued as a follow-up has no turn whose end can be watched. If that worker is idle by
// the time the command returns `pending`, nothing else would look again: the runtime does.
test("a goal command on an idle worker is followed by one look of its own", async () => {
  const { endpoint, plugin, notes } = await runtime({ goalConfirmMs: 20 });
  const { thread } = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  await endpoint.request("turn/start", { threadId: thread.id, clientUserMessageId: "t1", input: [{ text: "work" }] });
  plugin.goalAnswer = { goal: null, known: true };
  plugin.steerOutcome = { outcome: "queued", followUpTurnId: "f1" };
  plugin.onGoalCommand = () => setImmediate(() => plugin.finish(sessionIdOf(plugin), "t1"));
  const result = await endpoint.request<{ goal: unknown }>("thread/goal/set", { threadId: thread.id, objective: "ship it" });
  assert.deepEqual(result.goal, { objective: "ship it", status: "pending" });
  const atReturn = goalNotes(notes).length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(goalNotes(notes).slice(atReturn), ["cleared"], "the reading after the command reaches the panel");
});

// The generation moves only when a turn starts or settles. A goal turn runs for hours while its
// replies, and the owner's messages sent into it, land in the store -- and the cache served the
// read from the turn's first minutes all day: each page refresh lost everything said since.
test("while a turn runs, a refresh reads the store again instead of serving the turn's first read", async () => {
  let clock = 1_000_000;
  const { endpoint, plugin } = await runtime({ now: () => clock });
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const reads = () => plugin.calls.filter((call) => call.method === "history").length;
  const ask = { type: "userMessage", id: "run-1:request", text: "go", phase: "request", content: [{ type: "text", text: "go" }] };
  plugin.historyTurns = [{ id: "run-1", status: "inProgress", items: [ask] }];
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });

  // One panel load walks its pages from one read.
  await endpoint.request("thread/turns/list", { threadId, limit: 1 });
  clock += 1_000;
  await endpoint.request("thread/turns/list", { threadId, limit: 1 });
  assert.equal(reads(), 1);

  // An hour on, the worker has replied -- and the refresh shows it.
  plugin.historyTurns = [{ id: "run-1", status: "inProgress", items: [
    ask, { type: "agentMessage", id: "run-1:0", text: "an hour of work", phase: "final_answer" },
  ] }];
  clock += 3_600_000;
  const page = await endpoint.request<{ data: Array<{ items: Array<{ text: string }> }> }>("thread/turns/list", { threadId });
  assert.equal(reads(), 2);
  assert.ok(page.data[0]!.items.some((item) => item.text === "an hour of work"));
});

// With nothing running nothing new can land, so the read stands until a turn starts.
test("an idle worker's history is still read once until a turn starts", async () => {
  let clock = 1_000_000;
  const { endpoint, plugin } = await runtime({ now: () => clock });
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const reads = () => plugin.calls.filter((call) => call.method === "history").length;
  plugin.historyTurns = [{ id: "run-1", status: "completed", items: [
    { type: "userMessage", id: "run-1:request", text: "hi", phase: "request", content: [{ type: "text", text: "hi" }] },
    { type: "agentMessage", id: "run-1:0", text: "hello", phase: "final_answer" },
  ] }];
  await endpoint.request("thread/turns/list", { threadId });
  clock += 3_600_000;
  await endpoint.request("thread/turns/list", { threadId });
  assert.equal(reads(), 1);
});

// The owner's messages come from a separate transcript file, and a read of it that succeeds with
// too little gives finished replies and no prompts at all. Cached, that served a panel missing
// the owner's half of the conversation for the rest of an hour-long turn.
test("a history with replies but no owner message is read again, not cached", async () => {
  const { endpoint, plugin } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const reads = () => plugin.calls.filter((call) => call.method === "history").length;
  const reply = { type: "agentMessage", id: "run-1:0", text: "the answer", phase: "final_answer" };

  plugin.historyTurns = [{ id: "run-1", status: "completed", items: [reply] }];
  await endpoint.request("thread/turns/list", { threadId });
  await endpoint.request("thread/turns/list", { threadId });
  assert.equal(reads(), 2, "a prompt-less history is not kept");

  plugin.historyTurns = [{ id: "run-1", status: "completed", items: [
    { type: "userMessage", id: "run-1:request", text: "hi", phase: "request", content: [{ type: "text", text: "hi" }] }, reply,
  ] }];
  await endpoint.request("thread/turns/list", { threadId });
  await endpoint.request("thread/turns/list", { threadId });
  assert.equal(reads(), 3, "a whole one is cached as before");
});

// The parity contract (docs/development/webui-single-timeline-design.md §1): every message the panel
// sees live -- the owner's prompt, a steer, the worker's replies -- has the id, role, body and send
// id the re-keyed stored view gives it. The stored turn is in the shape `readAgentHistory` builds:
// keyed by run id, owner messages `run:request` and `run:request:n`, replies `run:n`. A steer Cursor
// queued as a follow-up run is its own stored turn, whose prompt carries the steer's send id.
test("Cursor live items and re-keyed history give each message the same id, role, body and send id", async () => {
  const { endpoint, plugin, notes, owner } = await runtime();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  const session = sessionIdOf(plugin);

  await endpoint.request("turn/start", { threadId, clientUserMessageId: "to:web:1", input: [{ text: "review the PR" }] });
  plugin.emitRaw({ type: "turn/accepted", sessionId: session, at: 0, uuid: "to:web:1", runId: "run-1" });
  plugin.say(session, "reading the diff");
  plugin.tool(session, "call-1");
  await endpoint.request("turn/steer", { threadId, clientUserMessageId: "to:web:2", input: [{ text: "check lint too" }], expectedTurnId: "to:web:1" });
  plugin.say(session, "lint is clean");
  plugin.finish(session, "to:web:1", "completed", "run-1");
  plugin.steerOutcome = { outcome: "queued", followUpTurnId: "run-2" };
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "to:web:3", input: [{ text: "and the docs" }] });
  plugin.emitRaw({ type: "turn/accepted", sessionId: session, at: 0, uuid: "to:web:3", runId: "run-3" });
  await endpoint.request("turn/steer", { threadId, clientUserMessageId: "to:web:4", input: [{ text: "skip the changelog" }] });
  plugin.say(session, "docs updated");
  plugin.finish(session, "to:web:3", "completed", "run-3");

  const seen = new Set<string>();
  const live = [...owner, ...notes].flatMap(({ method, params }) => {
    const event = normalize(method, params);
    if (event?.kind !== "item-completed") return [];
    const role = event.item.type === "user-message" ? "you" : "worker";
    const id = workerItemMessageId(role, event.item.id);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, role, body: event.item.text, ...(event.item.type === "user-message" && event.item.clientId ? { clientId: event.item.clientId } : {}) }];
  });

  const user = (id: string, text: string) => ({ type: "userMessage", id, text, phase: "request", content: [{ type: "text", text }] });
  const said = (id: string, text: string) => ({ type: "agentMessage", id, text, phase: "final_answer" });
  plugin.historyTurns = [
    { id: "run-1", status: "completed", items: [user("run-1:request", "review the PR"), said("run-1:0", "reading the diff"), user("run-1:request:1", "check lint too"), said("run-1:1", "lint is clean")] },
    { id: "run-3", status: "completed", items: [user("run-3:request", "and the docs"), said("run-3:0", "docs updated")] },
    { id: "run-2", status: "completed", items: [user("run-2:request", "skip the changelog")] },
  ];
  const page = await endpoint.request<{ data: unknown[] }>("thread/turns/list", { threadId, limit: 10, sortDirection: "asc" });
  const reloaded = workerConversationRows(page.data).map((row) => ({
    id: row.id, role: row.role, body: row.body, ...(row.clientId ? { clientId: row.clientId } : {}),
  }));

  const byId = (rows: Array<{ id: string }>) => [...rows].sort((left, right) => left.id.localeCompare(right.id));
  // The follow-up's prompt is not live (Cursor starts that run itself), so it is only in history,
  // carrying the steer's send id that pairs it with the pending bubble.
  assert.deepEqual(byId(reloaded.filter((row) => row.id !== "u:run-2:request")), byId(live));
  assert.deepEqual(reloaded.find((row) => row.id === "u:run-2:request"),
    { id: "u:run-2:request", role: "you", body: "skip the changelog", clientId: "to:web:4" });
});

test("Cursor task details reach the worker stream without internal task identifiers", async () => {
  const { endpoint, plugin, notes } = await runtime();
  await endpoint.request("thread/start", { cwd: "/w" });
  plugin.emitRaw({ type: "task/set", sessionId: sessionIdOf(plugin), at: 2, tasks: [
    { taskId: "a", startedAt: 1, model: "small" },
    { taskId: "b", startedAt: 2, description: "Review", model: "large" },
  ] });
  assert.deepEqual(normalize(notes.at(-1)!.method, notes.at(-1)!.params), {
    kind: "tasks-updated", background: 0, subagents: 2, descriptions: ["Review"],
    agents: [{ model: "small" }, { description: "Review", model: "large" }],
  });
  await endpoint.closeConnection();
});
