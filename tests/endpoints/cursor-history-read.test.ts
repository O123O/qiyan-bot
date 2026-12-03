import assert from "node:assert/strict";
import test from "node:test";
import { CursorRuntime } from "../../src/endpoints/cursor-runtime.ts";
import { readReadyWorkerTurns } from "../../src/webui/worker-native-read.ts";
import type { AcpClient, AcpSession, AcpUpdate } from "../../src/cursor-acp/client.ts";

// The seam between the Cursor runtime and the reader that actually serves a worker's
// conversation. The runtime's own tests prove `thread/turns/list` returns what the runtime
// intends; they cannot prove the READER understands it, and the deployment test found exactly
// that gap twice — history refused by routing, then history served in a shape the reader
// dropped on the floor. This is the cheap test that catches the next one.
class FakeAcp {
  running = true;
  private counter = 0;
  readonly prompts = new Map<string, (reason: string) => void>();
  constructor(private readonly onUpdate: (update: AcpUpdate) => void) {}
  async start(): Promise<{ contentDigest: string }> { return { contentDigest: "digest" }; }
  async stop(): Promise<void> { this.running = false; }
  async newSession(cwd: string): Promise<AcpSession> {
    void cwd;
    return { sessionId: `session-${++this.counter}` };
  }
  async loadSession(sessionId: string): Promise<AcpSession> { return { sessionId }; }
  async listSessions(): Promise<[]> { return []; }
  async setModel(): Promise<void> {}
  async setMode(): Promise<void> {}
  async prompt(sessionId: string): Promise<string> {
    return await new Promise<string>((resolve) => { this.prompts.set(sessionId, resolve); });
  }
  cancel(sessionId: string): void { this.prompts.get(sessionId)?.("cancelled"); this.prompts.delete(sessionId); }
  settle(sessionId: string, reason: string): void { this.prompts.get(sessionId)?.(reason); this.prompts.delete(sessionId); }
  emit(sessionId: string, update: Record<string, unknown>): void { this.onUpdate({ sessionId, update }); }
}

// The reader asks for 12 turns a time and walks older pages only while `nextCursor` is
// non-null. A runtime that always answered null capped a worker's readable transcript at its
// newest 12 turns: healthy-looking, and quietly missing everything before that.
test("a transcript longer than one reader page is readable in full", async () => {
  let acp!: FakeAcp;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    createClient: (handlers) => { acp = new FakeAcp(handlers.onUpdate); return acp as unknown as AcpClient; },
  });
  await endpoint.start();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  for (let turn = 0; turn < 20; turn += 1) {
    await endpoint.request("turn/start", {
      threadId: "session-1", clientUserMessageId: `ctx:${turn}`,
      input: [{ type: "text", text: `question ${turn}` }],
    });
    acp.emit("session-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer ${turn}` } });
    acp.settle("session-1", "end_turn");
    await new Promise((resolve) => setImmediate(resolve));
  }

  const page = await readReadyWorkerTurns(
    {
      withReadyWorkLease: async (_id, run) => await run(undefined as never),
      request: (_id, method, params) => endpoint.request(method, params),
    },
    "cursor-local", "session-1", 50, undefined, new AbortController().signal,
  );
  const bodies = page.messages.map((message) => message.body);
  assert.ok(bodies.includes("question 0"), "the oldest turn should still be reachable");
  assert.ok(bodies.includes("answer 19"), "the newest turn should be present");
});

test("a cursor worker's turn reaches the reader as a question and an answer", async () => {
  let acp!: FakeAcp;
  const endpoint = new CursorRuntime({
    id: "cursor-local",
    createClient: (handlers) => { acp = new FakeAcp(handlers.onUpdate); return acp as unknown as AcpClient; },
  });
  await endpoint.start();
  await endpoint.request("thread/start", { cwd: "/work/repo" });
  await endpoint.request("turn/start", {
    threadId: "session-1", clientUserMessageId: "ctx:1",
    input: [{ type: "text", text: "what is the answer" }],
  });
  acp.emit("session-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "forty-two" } });
  acp.settle("session-1", "end_turn");
  await new Promise((resolve) => setImmediate(resolve));

  const page = await readReadyWorkerTurns(
    {
      withReadyWorkLease: async (_id, run) => await run(undefined as never),
      request: (_id, method, params) => endpoint.request(method, params),
    },
    "cursor-local", "session-1", 20, undefined, new AbortController().signal,
  );

  // Both halves, in order, with the roles the owner sees. An item the reader silently drops is
  // the failure this exists to catch: it looks like an empty conversation, not like a bug.
  assert.deepEqual(page.messages.map((message) => `${message.role ?? "worker"}:${message.body}`), [
    "you:what is the answer",
    "worker:forty-two",
  ]);
});
