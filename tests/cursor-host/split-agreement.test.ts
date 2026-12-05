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
];

const RESULT = "Step three: here are both files.";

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
  constructor() { this.waiting = new Promise((resolve) => { this.finish = resolve; }); }
  push(event: CursorStreamEvent): void {
    this.queued.push(event);
    const wake = this.wake; this.wake = undefined; wake?.();
  }
  settle(): void {
    this.ended = true;
    const wake = this.wake; this.wake = undefined; wake?.();
    this.finish?.({ status: "finished", result: RESULT } as CursorRunResult);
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
  constructor(readonly agentId: string) {}
  async send(): Promise<CursorRun> { const run = new FakeRun(); this.runs.push(run); return run; }
  async summarize(): Promise<CursorRun> { const run = new FakeRun(); this.runs.push(run); return run; }
}

// The runtime drives a plugin; here the plugin IS the host, in-process, so the real session
// projection sits between the SDK messages and the runtime.
class HostPlugin implements CursorPluginClient {
  readonly host: LocalCursorHost;
  running = false;
  constructor(emit: (event: CursorSessionEvent) => void, readonly agents: FakeAgent[]) {
    const sdk: CursorSdk = {
      Agent: {
        async create() { const agent = new FakeAgent(`agent-${agents.length + 1}`); agents.push(agent); return agent; },
        async resume(agentId: string) { const agent = new FakeAgent(agentId); agents.push(agent); return agent; },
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

async function liveItems(): Promise<Array<{ id: string; text: string; phase: string }>> {
  const notes: Array<{ method: string; params: any }> = [];
  const agents: FakeAgent[] = [];
  let plugin!: HostPlugin;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    model: "composer-2.5",
    createPlugin: (handlers) => { plugin = new HostPlugin(handlers.onEvent, agents); return plugin; },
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
  return turn.items.map((item: any) => ({ id: item.id, text: item.text, phase: item.phase }));
}

// --- the stored path ----------------------------------------------------------------------

function storeOf(messages: ReadonlyArray<Record<string, unknown>>): LocalAgentStoreLike {
  return {
    runs: { list: async () => ({
      items: [{ runId: "run-1", agentId: "agent-1", turnNumber: 1, status: "finished", result: RESULT }],
    }) },
    runEvents: { list: async () => ({
      items: messages.map((message) => ({
        payload: { schemaVersion: 1, type: "sdk_message", agentId: "agent-1", runId: "run-1", message },
      })),
    }) },
  };
}

async function storedItems(): Promise<Array<{ id: string; text: string; phase: string }>> {
  const turns = await readAgentHistory(storeOf(TURN), "agent-1");
  return turns[0]!.items
    .filter((item) => item.type === "agentMessage")
    .map((item) => ({ id: item.id, text: item.text, phase: item.phase }));
}

// --- the comparison -----------------------------------------------------------------------

test("the live stream and the stored events split one turn into the same messages", async () => {
  const live = await liveItems();
  const stored = await storedItems();

  // The texts and phases must be identical, message for message. If they are not, the same
  // answer reaches chat twice under two keys with two different bodies.
  assert.deepEqual(live.map((item) => [item.text, item.phase]), stored.map((item) => [item.text, item.phase]));
  assert.deepEqual(live.map((item) => item.text), [
    "Narrating step one, then reading alpha.txt.",
    "Step two: reading beta.txt now.",
    "Step three: here are both files.",
  ]);
  assert.deepEqual(live.map((item) => item.phase), ["final_answer", "final_answer", "final_answer"]);

  // And the ids must agree once the suffix is read off the turn each side names the turn by:
  // the live side keys on the client's turn id, the stored side on the run id, and `rekeyTurn`
  // rewrites one into the other by swapping exactly that prefix.
  const suffix = (id: string): string => id.slice(id.indexOf(":") + 1);
  assert.deepEqual(live.map((item) => suffix(item.id)), stored.map((item) => suffix(item.id)));
  assert.deepEqual(stored.map((item) => item.id), ["run-1:0", "run-1:1", "run-1:2"]);
});
