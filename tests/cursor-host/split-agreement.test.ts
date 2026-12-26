import assert from "node:assert/strict";
import test from "node:test";
import { LocalCursorHost } from "../../src/cursor-host/host.ts";
import { readAgentHistory, type LocalAgentStoreLike } from "../../src/cursor-host/history.ts";
import type {
  CursorAgent, CursorRun, CursorRunResult, CursorSdk, CursorStreamEvent, SteerAckOutcome,
} from "../../src/cursor-host/sdk.ts";
import type { CursorSessionEvent } from "../../src/cursor-host/session.ts";
import { CursorRuntime, type CursorPluginClient } from "../../src/endpoints/cursor-runtime.ts";

// THE INVARIANT THIS FILE EXISTS FOR.
//
// A Cursor turn is split into messages twice, by two different pieces of code reading two
// different records of the same turn: `project()` in endpoints/cursor-runtime.ts splits the
// LIVE stream, and `answerTexts` in cursor-host/history.ts splits the STORED events a reload
// reads back. The relay's delivery id and the final-message key are built from the item ids
// those two produce, so the whole no-double-post guarantee rests on them agreeing.
//
// Everything else that holds the agreement is a comment or a pair of hand-written fixtures,
// one on each side -- change one splitter's rule and both sides' own tests still pass. This
// test drives ONE sequence of SDK messages down BOTH paths and compares what comes out, so
// the agreement is checked rather than asserted.

// The sequence. A turn that narrates between tool calls, with the SDK's measured duplicate
// frames: `glob` reports "running" twice and "completed" twice for one call.
const TURN: ReadonlyArray<Record<string, unknown>> = [
  { type: "status", status: "RUNNING" },
  // The prompt itself: a user event before any text, which must close nothing.
  { type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } },
  { type: "thinking", text: "deciding" },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Narrating step one," }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " then reading alpha.txt." }] } },
  { type: "tool_call", call_id: "call-1", name: "glob", status: "running" },
  // Text BETWEEN two frames of ONE call. This is what the call-id gate is for: without it the
  // second frame closes the sentence that started after the first, and it does so on only one
  // of the two paths if their gates ever differ.
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Step two:" }] } },
  { type: "tool_call", call_id: "call-1", name: "glob", status: "running" },
  { type: "tool_call", call_id: "call-1", name: "glob", status: "completed" },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " reading beta.txt now." }] } },
  { type: "tool_call", call_id: "call-2", name: "read", status: "running" },
  { type: "tool_call", call_id: "call-2", name: "read", status: "completed" },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Step three: here are" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " both files." }] } },
  // A steer Cursor took in, and the answer to it with NO tool call between: the user event is the
  // only boundary. Measured on a goal run, five answers in nine minutes came out as one message.
  { type: "user", message: { role: "user", content: [{ type: "text", text: "and the readme?" }] } },
  { type: "thinking", text: "reading the question" },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "The readme" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " is empty." }] } },
];

const RESULT = "Step three: here are both files.";
// The SDK's text for a turn it abandoned, as a failed run carries it on both records.
const FAILURE = "Agent turn stopped after repeated resume attempts made no progress";

// --- the live path ------------------------------------------------------------------------
//
// The real `CursorSession` projects the SDK messages into session events, and the real
// `CursorRuntime` turns those into turn items. Nothing between them is stubbed, so this is the
// splitter the owner's panel and the relay actually run.

class FakeRun implements CursorRun {
  readonly id = "run-1";
  private queued: CursorStreamEvent[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private readonly waiting: Promise<CursorRunResult>;
  private finish: ((result: CursorRunResult) => void) | undefined;
  constructor(private readonly status: string) {
    this.waiting = new Promise((resolve) => { this.finish = resolve; });
  }
  push(event: CursorStreamEvent): void {
    this.queued.push(event);
    const wake = this.wake; this.wake = undefined; wake?.();
  }
  settle(): void {
    this.ended = true;
    const wake = this.wake; this.wake = undefined; wake?.();
    this.finish?.({
      status: this.status, result: RESULT, ...(this.status === "error" ? { error: { message: FAILURE } } : {}),
    } as unknown as CursorRunResult);
  }
  async *stream(): AsyncIterable<CursorStreamEvent> {
    for (;;) {
      while (this.queued.length > 0) yield this.queued.shift()!;
      if (this.ended) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
  async steer(): Promise<SteerAckOutcome> { return "complete_delivered"; }
  async cancel(): Promise<void> { this.settle(); }
  async wait(): Promise<CursorRunResult> { return await this.waiting; }
}

class FakeAgent implements CursorAgent {
  runs: FakeRun[] = [];
  constructor(readonly agentId: string, private readonly status: string) {}
  async send(): Promise<CursorRun> { const run = new FakeRun(this.status); this.runs.push(run); return run; }
  async summarize(): Promise<CursorRun> { const run = new FakeRun(this.status); this.runs.push(run); return run; }
}

// The runtime drives a plugin; here the plugin IS the host, in-process, so the real session
// projection sits between the SDK messages and the runtime.
class HostPlugin implements CursorPluginClient {
  readonly host: LocalCursorHost;
  running = false;
  constructor(emit: (event: CursorSessionEvent) => void, readonly agents: FakeAgent[], status: string) {
    const sdk: CursorSdk = {
      Agent: {
        async create() { const agent = new FakeAgent(`agent-${agents.length + 1}`, status); agents.push(agent); return agent; },
        async resume(agentId: string) { const agent = new FakeAgent(agentId, status); agents.push(agent); return agent; },
      },
    };
    this.host = new LocalCursorHost(sdk, { apiKey: "key-1" });
    this.host.subscribe(emit);
  }
  async start(): Promise<{ contentDigest: string }> {
    this.running = true;
    return { contentDigest: `sha256:${"d".repeat(64)}` };
  }
  async stop(): Promise<void> { this.running = false; await this.host.shutdown(); }
  async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    switch (method) {
      case "open": return await this.host.open(params[0] as never) as T;
      case "agentId": return await this.host.agentId(params[0] as string) as T;
      case "send": return await this.host.send(
        params[0] as string, params[1] as string, params[2] as string, params[3] as never,
      ) as T;
      case "models": return [{ id: "composer-2.5" }] as unknown as T;
      case "close": return await this.host.close(params[0] as string) as T;
      default: return undefined as T;
    }
  }
}

type Split = { status: string; items: Array<{ id: string; text: string; phase: string }> };

async function liveSplit(runStatus: string): Promise<Split> {
  const notes: Array<{ method: string; params: any }> = [];
  const agents: FakeAgent[] = [];
  let plugin!: HostPlugin;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    model: "composer-2.5",
    createPlugin: (handlers) => { plugin = new HostPlugin(handlers.onEvent, agents, runStatus); return plugin; },
  });
  endpoint.onNotification((method, params) => notes.push({ method, params }));
  await endpoint.start();
  const started = await endpoint.request<{ thread: { id: string } }>("thread/start", { cwd: "/w" });
  const threadId = started.thread.id;
  await endpoint.request("turn/start", { threadId, clientUserMessageId: "t1", input: [{ text: "go" }] });
  // The send is accepted before the run exists on the fake agent, so wait for it.
  for (let attempt = 0; attempt < 50 && agents[0]?.runs.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const run = agents[0]!.runs[0]!;
  for (const message of TURN) run.push(message as unknown as CursorStreamEvent);
  run.settle();
  for (let attempt = 0; attempt < 200 && !notes.some((note) => note.method === "turn/completed"); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await endpoint.shutdownRuntime();
  const turn = notes.find((note) => note.method === "turn/completed")!.params.turn;
  return {
    status: turn.status,
    items: turn.items.map((item: any) => ({ id: item.id, text: item.text, phase: item.phase })),
  };
}

// --- the stored path ----------------------------------------------------------------------

function storeOf(messages: ReadonlyArray<Record<string, unknown>>, runStatus: string): LocalAgentStoreLike {
  return {
    runs: { list: async () => ({
      items: [{
        runId: "run-1", agentId: "agent-1", turnNumber: 1, status: runStatus, result: RESULT,
        ...(runStatus === "error" ? { error: FAILURE } : {}),
      }],
    }) },
    runEvents: { list: async () => ({
      items: messages.map((message) => ({
        payload: { schemaVersion: 1, type: "sdk_message", agentId: "agent-1", runId: "run-1", message },
      })),
    }) },
  };
}

async function storedSplit(runStatus: string): Promise<Split> {
  const turns = await readAgentHistory(storeOf(TURN, runStatus), "agent-1");
  return {
    status: turns[0]!.status,
    items: turns[0]!.items
      .filter((item) => item.type === "agentMessage")
      .map((item) => ({ id: item.id, text: item.text, phase: item.phase })),
  };
}

// --- the comparison -----------------------------------------------------------------------

// Every terminal, not just the happy one. The phase decision is shared between the two
// splitters, so a turn that FAILED is the case where they last came apart -- and the
// consequence was not a cosmetic difference but whether chat heard anything at all.
//
// The store's spelling and the SDK run result's spelling are both given, because they are
// different vocabularies for the same terminal and `runTerminal` is what makes them one.
const TERMINALS: ReadonlyArray<{
  run: string; stored: string; phase: string; live: string; storedTurn: string;
}> = [
  { run: "finished", stored: "finished", phase: "final_answer", live: "completed", storedTurn: "completed" },
  // A failed turn's messages ARE final answers: what it said before it failed is what the owner
  // needs, and on the stored path there is no warning to fall back on.
  { run: "error", stored: "error", phase: "final_answer", live: "interrupted", storedTurn: "completed" },
  // An interrupted one's are not: the owner cut it short, and nothing was offered as the answer.
  { run: "cancelled", stored: "cancelled", phase: "response", live: "interrupted", storedTurn: "interrupted" },
];

for (const terminal of TERMINALS) {
  test(`the live stream and the stored events split a ${terminal.run} turn into the same messages`, async () => {
    const live = await liveSplit(terminal.run);
    const stored = await storedSplit(terminal.stored);

    // The texts and phases must be identical, message for message. If they are not, the same
    // answer reaches chat twice under two keys with two different bodies -- or, as happened
    // once, reaches it on one path and is silently dropped on the other.
    assert.deepEqual(
      live.items.map((item) => [item.text, item.phase]),
      stored.items.map((item) => [item.text, item.phase]),
    );
    // A failed turn then says it failed, and why, in the SDK's words -- on BOTH paths, after
    // whatever it had said. Without it, a turn the SDK abandoned after streaming an answer read
    // as a worker that simply stopped.
    const failed = terminal.run === "error";
    assert.deepEqual(live.items.map((item) => item.text), [
      "Narrating step one, then reading alpha.txt.",
      "Step two: reading beta.txt now.",
      "Step three: here are both files.",
      "The readme is empty.",
      ...(failed ? [`This turn failed: ${FAILURE}.`] : []),
    ]);
    assert.deepEqual(live.items.map((item) => item.phase),
      [terminal.phase, terminal.phase, terminal.phase, terminal.phase, ...(failed ? ["final_answer"] : [])]);

    // And the ids must agree once the suffix is read off the turn each side names the turn by:
    // the live side keys on the client's turn id, the stored side on the run id, and
    // `rekeyTurn` rewrites one into the other by swapping exactly that prefix.
    const suffix = (id: string): string => id.slice(id.indexOf(":") + 1);
    assert.deepEqual(live.items.map((item) => suffix(item.id)), stored.items.map((item) => suffix(item.id)));
    assert.deepEqual(stored.items.map((item) => item.id),
      ["run-1:0", "run-1:1", "run-1:2", "run-1:3", ...(failed ? ["run-1:failure"] : [])]);

    // The reported TURN STATUS is pinned, not compared, because the two views genuinely differ
    // on a failed turn and the difference is deliberate: the contract has no failed terminal,
    // so the live view collapses it to `interrupted` and the stored view to `completed`. Both
    // readings are defensible and neither is free -- the live one lets the relay's "no final
    // response" warning fire, the stored one refuses to tell the owner their work was cut
    // short when it was not. What must NOT happen is a turn that is `completed` on one path
    // and carries no final answer on the other, which is silence; the phases above are what
    // rule that out. Pinned here so a change to either collapse is a decision, not a drift.
    //
    // One visible consequence, accepted: a failed turn's text delivered LIVE is labelled
    // `[nickname · interrupted]` by the relay. The live side now carries the failure REASON
    // (the closing "This turn failed: ..." line above), so the owner is told what happened
    // either way; reporting the live turn `completed` too would now be safe, and is left as a
    // separate decision.
    assert.equal(live.status, terminal.live);
    assert.equal(stored.status, terminal.storedTurn);
  });
}
