import assert from "node:assert/strict";
import test from "node:test";
import type { AppError } from "../../src/core/errors.ts";
import { LocalCursorHost } from "../../src/cursor-host/host.ts";
import type { CursorAgent, CursorRun, CursorRunResult, CursorSdk, CursorStreamEvent } from "../../src/cursor-host/sdk.ts";
import type { CursorSessionEvent } from "../../src/cursor-host/session.ts";

class FakeRun implements CursorRun {
  readonly id = "run-1";
  readonly steers: string[] = [];
  cancelled = false;
  private events: CursorStreamEvent[] = [];
  private finish: ((result: CursorRunResult) => void) | undefined;
  private emit: ((event: CursorStreamEvent) => void) | undefined;
  private ended = false;
  private waiting: Promise<CursorRunResult>;

  constructor(private readonly outcome: CursorRunResult = { status: "completed" }) {
    this.waiting = new Promise<CursorRunResult>((resolve) => { this.finish = resolve; });
  }

  push(event: CursorStreamEvent): void {
    if (this.emit) this.emit(event); else this.events.push(event);
  }

  settle(result: CursorRunResult = this.outcome): void {
    this.ended = true;
    this.emit?.({ type: "__end" });
    this.finish?.(result);
  }

  async *stream(): AsyncIterable<CursorStreamEvent> {
    for (const event of this.events) yield event;
    this.events = [];
    while (!this.ended) {
      const next = await new Promise<CursorStreamEvent>((resolve) => { this.emit = resolve; });
      if (next.type === "__end") return;
      yield next;
    }
  }

  async steer(text: string): Promise<"complete_delivered" | "revert_to_followup"> {
    this.steers.push(text);
    return text.startsWith("late") ? "revert_to_followup" : "complete_delivered";
  }

  async cancel(): Promise<void> { this.cancelled = true; this.settle({ status: "cancelled" }); }
  async wait(): Promise<CursorRunResult> { return await this.waiting; }
}

class FakeAgent implements CursorAgent {
  readonly sent: string[] = [];
  runs: FakeRun[] = [];
  constructor(readonly id: string) {}
  async send(input: string | { text: string }): Promise<CursorRun> {
    this.sent.push(typeof input === "string" ? input : input.text);
    const run = new FakeRun();
    this.runs.push(run);
    return run;
  }
}

function sdk(): { sdk: CursorSdk; created: Array<Record<string, unknown>>; resumed: string[]; agents: FakeAgent[] } {
  const created: Array<Record<string, unknown>> = [];
  const resumed: string[] = [];
  const agents: FakeAgent[] = [];
  return {
    created, resumed, agents,
    sdk: {
      Agent: {
        async create(options) {
          created.push(options as unknown as Record<string, unknown>);
          const agent = new FakeAgent(`agent-${agents.length + 1}`);
          agents.push(agent);
          return agent;
        },
        async resume(agentId) {
          resumed.push(agentId);
          const agent = new FakeAgent(agentId);
          agents.push(agent);
          return agent;
        },
      },
    },
  };
}

function host(fake = sdk()): { host: LocalCursorHost; fake: ReturnType<typeof sdk>; events: CursorSessionEvent[] } {
  const events: CursorSessionEvent[] = [];
  const created = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  created.subscribe((event) => events.push(event));
  return { host: created, fake, events };
}

test("opening a session creates a local agent with an explicit model and cwd", async () => {
  const { host: cursor, fake } = host();

  const status = await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-1" });

  assert.equal(status.activity, "idle");
  assert.deepEqual(fake.created[0], {
    apiKey: "key-1",
    model: { id: "composer-1" },
    local: { cwd: "/work/repo" },
  });
});

// A restart must continue the worker's own conversation, not start a second one beside it.
test("opening with an agent id resumes rather than creating", async () => {
  const { host: cursor, fake } = host();

  await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-1", agentId: "agent-existing" });

  assert.deepEqual(fake.resumed, ["agent-existing"]);
  assert.equal(fake.created.length, 0);
});

// Inline per session, because the alternative is writing .cursor/mcp.json into the user's own
// repository — which is not QiYan's file to create.
test("scheduling tools are passed inline, never written into the user's repo", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, {
    apiKey: "key-1",
    mcpServers: { "qiyan-worker-scheduling": { type: "http", url: "http://127.0.0.1:1/mcp" } },
  });

  await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-1" });

  assert.deepEqual((fake.created[0] as { mcpServers: unknown }).mcpServers, {
    "qiyan-worker-scheduling": { type: "http", url: "http://127.0.0.1:1/mcp" },
  });
});

test("a send is accepted once, and a retry of the same uuid is reported as already accepted", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });

  assert.equal(await cursor.send("s1", "turn-1", "hello"), true);
  assert.equal(await cursor.send("s1", "turn-1", "hello"), false, "no second turn is queued");

  assert.deepEqual(fake.agents[0]?.sent, ["hello"]);
  assert.equal(events.some((event) => event.type === "turn/accepted" && event.uuid === "turn-1"), true);
});

// `revert_to_followup` means the text did NOT reach the running turn. Reporting it as a
// delivered steer would be a lie the dispatcher above cannot detect.
test("a steer reports what the SDK actually did, not that it was sent", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });
  await cursor.send("s1", "turn-1", "hello");

  assert.equal(await cursor.steer("s1", "also check the tests"), "complete_delivered");
  assert.equal(await cursor.steer("s1", "late thought"), "revert_to_followup");
  assert.deepEqual(fake.agents[0]?.runs[0]?.steers, ["also check the tests", "late thought"]);
});

test("steering a session with no turn in flight is refused, not silently dropped", async () => {
  const { host: cursor } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });

  await assert.rejects(() => cursor.steer("s1", "anything"), (error: AppError) => {
    assert.equal(error.code, "SESSION_IDLE");
    return true;
  });
});

test("a turn settles exactly once, with its uuid and terminal status", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "assistant", message: { text: "working on it" } });
  run.settle({ status: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const completed = events.filter((event) => event.type === "turn/completed");
  assert.equal(completed.length, 1);
  assert.deepEqual(
    completed.map((event) => event.type === "turn/completed" ? [event.uuid, event.status] : []),
    [["turn-1", "completed"]],
  );
  assert.equal(events.some((event) => event.type === "content/assistant"), true);
});

// Core is waiting on this turn, and "no answer" is not a state it can reconcile.
test("a run that fails still settles the turn, as failed", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  const events: CursorSessionEvent[] = [];
  cursor.subscribe((event) => events.push(event));
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;

  run.settle({ status: "error" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(
    events.flatMap((event) => event.type === "turn/completed" ? [event.status] : []),
    ["failed"],
  );
});

test("closing a session cancels its run and settles the turn as interrupted", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });
  await cursor.send("s1", "turn-1", "hello");

  await cursor.close("s1");

  assert.equal(fake.agents[0]?.runs[0]?.cancelled, true);
  assert.equal(events.some((event) => event.type === "turn/completed" && event.status === "interrupted"), true);
  assert.equal(events.some((event) => event.type === "session/closed"), true);
});

// The same reading shape the Claude host gives, so one drain contract serves both providers.
test("quiesce reports a turn in flight, and emptiness once it settles", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-1" });
  assert.deepEqual(await cursor.quiesce(), { empty: true, sessions: [{ sessionId: "s1", activity: "idle", inFlightTurns: [], backgroundTasks: [] }] });

  await cursor.send("s1", "turn-1", "hello");
  const busy = await cursor.quiesce();
  assert.equal(busy.empty, false);
  assert.equal(busy.reason, "turn_in_flight");

  fake.agents[0]!.runs[0]!.settle();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await cursor.quiesce()).empty, true);
});

test("a session that is not open is named, not treated as idle", async () => {
  const { host: cursor } = host();
  await assert.rejects(() => cursor.status("missing"), (error: AppError) => {
    assert.equal(error.code, "UNKNOWN_SESSION");
    return true;
  });
});
