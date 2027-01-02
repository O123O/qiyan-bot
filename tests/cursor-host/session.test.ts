import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cursorPromptLogPath, parsePromptLog } from "../../src/cursor-host/prompt-log.ts";
import type { AppError } from "../../src/core/errors.ts";
import { LocalCursorHost } from "../../src/cursor-host/host.ts";
import type { CursorAgent, CursorRun, CursorRunResult, CursorSdk, CursorStreamEvent, SteerAckOutcome } from "../../src/cursor-host/sdk.ts";
import { readAgentHistory, type LocalAgentStoreLike } from "../../src/cursor-host/history.ts";
import type { CursorSessionEvent } from "../../src/cursor-host/session.ts";
import { CursorThinking } from "../../src/cursor-host/thinking.ts";

class FakeRun implements CursorRun {
  readonly steers: string[] = [];
  cancelled = false;
  private events: CursorStreamEvent[] = [];
  private finish: ((result: CursorRunResult) => void) | undefined;
  private emit: (() => void) | undefined;
  private ended = false;
  private waiting: Promise<CursorRunResult>;

  // "finished" is the SDK's own success spelling (`RunResultStatus` at run.d.ts:6-7). The
  // default was "completed", a word the SDK never sends, so every stand-in turn succeeded while
  // every real one settled as FAILED.
  constructor(private readonly outcome: CursorRunResult = { status: "finished" }, readonly id = "run-1") {
    this.waiting = new Promise<CursorRunResult>((resolve) => { this.finish = resolve; });
  }

  push(event: CursorStreamEvent): void {
    // Queued, then handed to a waiting consumer — and the waiter is cleared as it is used. A
    // resolver left in place resolves an already-settled promise on the next push, which
    // silently drops every event after the first.
    this.events.push(event);
    const waiter = this.emit;
    this.emit = undefined;
    waiter?.();
  }

  settle(result: CursorRunResult = this.outcome): void {
    this.ended = true;
    const waiter = this.emit;
    this.emit = undefined;
    waiter?.();
    this.finish?.(result);
  }

  async *stream(): AsyncIterable<CursorStreamEvent> {
    for (;;) {
      while (this.events.length > 0) {
        const next = this.events.shift()!;
        if (next.type === "__end") return;
        yield next;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => { this.emit = resolve; });
    }
  }

  async steer(text: string): Promise<SteerAckOutcome> {
    this.steers.push(text);
    if (text.startsWith("late")) return "revert_to_followup";
    // The SDK names the run the follow-up starts when it can; a stand-in that never did would
    // hide the attribution this host now depends on.
    if (text.startsWith("queue")) return { outcome: "queued", run: { id: "run-followup" } };
    return "complete_delivered";
  }

  async cancel(): Promise<void> { this.cancelled = true; this.settle({ status: "cancelled" }); }
  async wait(): Promise<CursorRunResult> { return await this.waiting; }
}

class FakeAgent implements CursorAgent {
  readonly sent: string[] = [];
  // What each turn asked the model to be. The host resolves this from the catalogue, and until
  // it was recorded here nothing in this repo could tell a turn that carried the owner's effort
  // from one that carried nothing at all.
  readonly selections: Array<Record<string, unknown> | undefined> = [];
  runs: FakeRun[] = [];
  summarizeRuns: FakeRun[] = [];
  // `agentId`, as the SDK spells it. Named `id` here once, which is how the host came to read
  // an undefined agent id from a real agent and never notice.
  constructor(readonly agentId: string) {}
  async send(input: string | { text: string }, options?: { model?: unknown }): Promise<CursorRun> {
    this.sent.push(typeof input === "string" ? input : input.text);
    this.selections.push(options?.model as Record<string, unknown> | undefined);
    const run = new FakeRun();
    this.runs.push(run);
    return run;
  }
  // The manual half of compaction. The fake settles it immediately with a summary message, the
  // way the real one reports a completed summarization.
  async summarize(): Promise<CursorRun> {
    const run = new FakeRun();
    run.push({ type: "summary", status: "completed" });
    run.settle({ status: "completed" });
    this.summarizeRuns.push(run);
    return run;
  }
}

function sdk(): {
  sdk: CursorSdk;
  created: Array<Record<string, unknown>>;
  resumed: string[];
  resumedOptions: Array<Record<string, unknown>>;
  agents: FakeAgent[];
} {
  const created: Array<Record<string, unknown>> = [];
  const resumed: string[] = [];
  const resumedOptions: Array<Record<string, unknown>> = [];
  const agents: FakeAgent[] = [];
  return {
    created, resumed, resumedOptions, agents,
    sdk: {
      Agent: {
        async create(options) {
          created.push(options as unknown as Record<string, unknown>);
          const agent = new FakeAgent(`agent-${agents.length + 1}`);
          agents.push(agent);
          return agent;
        },
        async resume(agentId, options) {
          resumed.push(agentId);
          resumedOptions.push((options ?? {}) as unknown as Record<string, unknown>);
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

  const status = await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-2.5" });

  assert.equal(status.activity, "idle");
  const { local, ...rest } = fake.created[0] as { local: Record<string, unknown> };
  assert.deepEqual(rest, { apiKey: "key-1", model: { id: "composer-2.5" } });
  const { onConnectionStateChange, ...plain } = local;
  assert.deepEqual(plain, { cwd: "/work/repo", settingSources: ["all"] });
  assert.equal(typeof onConnectionStateChange, "function", "the reconnects of a run are listened to");
});

// A restart must continue the worker's own conversation, not start a second one beside it.
test("opening with an agent id resumes rather than creating", async () => {
  const { host: cursor, fake } = host();

  await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-2.5", agentId: "agent-existing" });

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

  await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-2.5" });

  assert.deepEqual((fake.created[0] as { mcpServers: unknown }).mcpServers, {
    "qiyan-worker-scheduling": { type: "http", url: "http://127.0.0.1:1/mcp" },
  });
});

test("a send is accepted once, and a retry of the same uuid is reported as already accepted", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  assert.equal(await cursor.send("s1", "turn-1", "hello"), true);
  assert.equal(await cursor.send("s1", "turn-1", "hello"), false, "no second turn is queued");

  assert.deepEqual(fake.agents[0]?.sent, ["hello"]);
  // The run id rides on the accept, because the store files the run from its start and a history
  // read mid-turn has to come back under the live turn's id.
  assert.equal(events.some((event) => event.type === "turn/accepted" && event.uuid === "turn-1" && event.runId === "run-1"), true);
});

// Normalised to what the CALLER must do, which is what the SDK's own outcome documents.
// `revert_to_followup` leaves ownership with the caller, so it must be re-sent; `queued` means
// the server took it, so it must not be.
// Three outcomes, three answers. `queued` must NOT collapse into `delivered`: ownership
// transfers either way, but a queued steer runs as a SEPARATE follow-up, and attributing it to
// the running turn writes a durable claim about a turn that never contained the text.
test("a steer keeps the SDK's three outcomes distinct, including the queued object form", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  assert.deepEqual(await cursor.steer("s1", "also check the tests"), { outcome: "delivered" });
  assert.deepEqual(await cursor.steer("s1", "late thought"), { outcome: "resend" });
  // The object form would take the wrong branch under a string comparison.
  assert.deepEqual(await cursor.steer("s1", "queue this one"),
    { outcome: "queued", followUpTurnId: "run-followup" });
  assert.deepEqual(fake.agents[0]?.runs[0]?.steers, ["also check the tests", "late thought", "queue this one"]);
});

test("an unrecognised steer outcome is refused rather than guessed at", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;
  run.steer = async () => "something_new" as never;

  await assert.rejects(() => cursor.steer("s1", "anything"), (error: AppError) => {
    assert.equal(error.code, "OPERATION_UNCERTAIN");
    return true;
  });
});

// Cursor answers a steer only when the turn can take the text: measured, six minutes later, when
// the subagent the turn was running finished. A fixed limit reported a queued message as failed.
test("a steer waits for Cursor's answer for as long as its turn runs", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1", steerGraceMs: 10 });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  let answer!: () => void;
  fake.agents[0]!.runs[0]!.steer = () => new Promise((resolve) => { answer = () => resolve("complete_delivered"); });

  let settled = false;
  const steering = cursor.steer("s1", "anything").finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "the steer gave up while its turn was still running");
  answer();
  assert.deepEqual(await steering, { outcome: "delivered" });
});

test("a steer Cursor never answers ends as uncertain once its turn ends", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1", steerGraceMs: 10 });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;
  run.steer = () => new Promise(() => {});

  const steering = cursor.steer("s1", "anything");
  await cursor.interrupt("s1");
  await assert.rejects(() => steering, (error: AppError) => {
    assert.equal(error.code, "OPERATION_UNCERTAIN");
    assert.match(error.message, /turn ended before Cursor confirmed/u);
    return true;
  });
  assert.equal(run.cancelled, true);
});

// Requests no longer wait for one another, so a stop can arrive while Cursor is still handing
// back the run a send started. It used to find no run and report success while the turn ran on.
test("a stop that arrives while a send is still starting cancels that turn once it starts", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  const agent = fake.agents[0]!;
  const send = agent.send.bind(agent);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  agent.send = async (...args) => { await gate; return await send(...args); };

  const sending = cursor.send("s1", "turn-1", "hello");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual((await cursor.status("s1")).inFlightTurns, ["turn-1"], "a starting turn counts as in flight");
  const stopping = cursor.interrupt("s1");
  release();
  await sending;
  await stopping;

  assert.equal(agent.runs[0]!.cancelled, true);
});

// A steer is not queued behind the send that starts a turn, and QiYan counts the turn as running
// from the moment it asks for it -- a goal clear can arrive while Cursor is still handing back the run.
test("a steer that arrives while a send is still starting waits for the turn instead of finding none", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  const agent = fake.agents[0]!;
  const send = agent.send.bind(agent);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  agent.send = async (...args) => { await gate; return await send(...args); };

  const sending = cursor.send("s1", "turn-1", "hello");
  await new Promise((resolve) => setImmediate(resolve));
  const first = cursor.steer("s1", "first");
  const second = cursor.steer("s1", "second");
  release();
  await sending;

  assert.deepEqual(await first, { outcome: "delivered" });
  assert.deepEqual(await second, { outcome: "delivered" });
  assert.deepEqual(agent.runs[0]!.steers, ["first", "second"], "in the order they were sent");
});

test("reopening an agent waits until its previous session has finished closing", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;
  let cancelDone!: () => void;
  run.cancel = async () => {
    await new Promise<void>((resolve) => { cancelDone = resolve; });
    run.cancelled = true;
    run.settle({ status: "cancelled" });
  };

  const closing = cursor.close("s1");
  let reopened = false;
  const reopening = cursor.open({ sessionId: "s2", cwd: "/w", model: "composer-2.5", agentId: "agent-1" })
    .then(() => { reopened = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reopened, false, "the old run is still being cancelled");
  assert.deepEqual(fake.resumed, []);

  cancelDone();
  await closing;
  await reopening;
  assert.deepEqual(fake.resumed, ["agent-1"]);
});

test("steering a session with no turn in flight is refused, not silently dropped", async () => {
  const { host: cursor } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await assert.rejects(() => cursor.steer("s1", "anything"), (error: AppError) => {
    assert.equal(error.code, "SESSION_IDLE");
    return true;
  });
});

test("a turn settles exactly once, with its uuid and terminal status", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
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
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;

  run.settle({ status: "error" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(
    events.flatMap((event) => event.type === "turn/completed" ? [event.status] : []),
    ["failed"],
  );
});

// Why it failed travels with the terminal, in the SDK's own words: the runtime ends the turn with
// "This turn failed: <reason>." -- but only when the run RESULT says it failed. A run whose
// `wait()` throws is settled failed without a claim: the host lost the stream, and the store may
// well record that run as finished, which the owner's panel would then contradict.
test("a failed run result carries its reason with the terminal; a lost stream claims no failure", async () => {
  const fake = sdk();
  const said: string[] = [];
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1", report: (line) => said.push(line) });
  const events: CursorSessionEvent[] = [];
  cursor.subscribe((event) => events.push(event));
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await cursor.send("s1", "turn-1", "hello");
  fake.agents[0]!.runs[0]!.settle({
    status: "error", error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));

  await cursor.send("s1", "turn-2", "again");
  const second = fake.agents[0]!.runs[1]!;
  // The host is already reading this run's stream, so the throw comes from `wait()`.
  second.wait = async () => { throw new Error("socket hang up"); };
  second.settle({ status: "finished" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  await cursor.send("s1", "turn-3", "fine");
  fake.agents[0]!.runs[2]!.settle({ status: "finished", error: { message: "ignored on success" } });
  await new Promise((resolve) => setTimeout(resolve, 5));

  await cursor.send("s1", "turn-4", "late");
  fake.agents[0]!.runs[3]!.settle({ status: "expired" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(
    events.flatMap((event) => event.type === "turn/completed" ? [[event.uuid, event.status, event.failure]] : []),
    [
      ["turn-1", "failed", { reason: "Agent turn stopped after repeated resume attempts made no progress" }],
      ["turn-2", "failed", undefined],
      ["turn-3", "completed", undefined],
      ["turn-4", "failed", { expired: true }],
    ],
  );
  // The lost stream's text is not claimed as the turn's failure, but it is not lost either: it
  // goes to the host's diagnostics, which the parent keeps in its private log.
  assert.deepEqual(said, ["session s1: run ended in an exception: socket hang up"]);
});

// A dropped connection to Cursor's backend ends the run with the transport's message once the
// SDK's own retries give up. The agent can continue that turn from its last saved step, so the
// host does, under the same turn, instead of failing work that was merely cut off.
const DROPPED = "[internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR";

class ResumableAgent extends FakeAgent {
  readonly resumes: FakeRun[] = [];
  calls = 0;
  // What the next `resumeTurn` call does instead of answering at once, when set.
  next: ((answer: () => FakeRun) => Promise<CursorRun>) | undefined;
  async resumeTurn(): Promise<CursorRun> {
    this.calls += 1;
    const answer = (): FakeRun => {
      const run = new FakeRun({ status: "finished" }, `run-resumed-${this.resumes.length + 1}`);
      this.resumes.push(run);
      return run;
    };
    const next = this.next;
    this.next = undefined;
    return next ? await next(answer) : answer();
  }
}

function resumableHost(resumeDelaysMs: readonly number[] = [0, 0, 0], startWaitMs?: number, steerHandoffMs?: number, lostWaitMs?: number,
  extra: Partial<ConstructorParameters<typeof LocalCursorHost>[1]> = {}, sdkExtra: Partial<CursorSdk> = {}): {
  host: LocalCursorHost; agent: () => ResumableAgent; events: CursorSessionEvent[]; said: string[];
  reconnecting: () => void; connected: () => void;
} {
  const agents: ResumableAgent[] = [];
  let connection: ((state: { state: "connected" } | { state: "reconnecting"; attempt: number }) => void) | undefined;
  const fake: CursorSdk = {
    ...sdkExtra,
    Agent: {
      async create(options) {
        connection = (options.local as { onConnectionStateChange?: typeof connection } | undefined)?.onConnectionStateChange;
        const agent = new ResumableAgent("agent-1"); agents.push(agent); return agent;
      },
      async resume(agentId) { const agent = new ResumableAgent(agentId); agents.push(agent); return agent; },
    },
  };
  const said: string[] = [];
  const events: CursorSessionEvent[] = [];
  const created = new LocalCursorHost(fake, {
    apiKey: "key-1", report: (line) => said.push(line), resumeDelaysMs,
    ...(startWaitMs === undefined ? {} : { startWaitMs }),
    ...(steerHandoffMs === undefined ? {} : { steerHandoffMs }),
    ...(lostWaitMs === undefined ? {} : { lostWaitMs }),
    ...extra,
  });
  created.subscribe((event) => events.push(event));
  return { host: created, agent: () => agents[0]!, events, said, reconnecting: () => connection?.({ state: "reconnecting", attempt: 2 }),
    connected: () => connection?.({ state: "connected" }) };
}

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const completions = (events: CursorSessionEvent[]): unknown[] =>
  events.flatMap((event) => event.type === "turn/completed" ? [[event.uuid, event.status, event.runId, event.failure]] : []);

test("a turn whose connection dropped is resumed from its last saved step and completes as one turn", async () => {
  const { host: cursor, agent, events, said } = resumableHost();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  assert.equal(agent().resumes.length, 1);
  assert.deepEqual(agent().sent, ["hello"], "the prompt is not sent again");
  assert.deepEqual(completions(events), [], "the turn is still running while it resumes");

  const resumed = agent().resumes[0]!;
  resumed.push({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } } as CursorStreamEvent);
  resumed.settle();
  await tick();

  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
  // The resumed run is announced under the same turn, so its history is filed with it.
  assert.equal(events.some((event) => event.type === "turn/accepted" && event.uuid === "turn-1" && event.runId === "run-resumed-1"), true);
  assert.equal(events.some((event) => event.type === "session/error"), false, "a resume is not an error");
  assert.equal(said.length, 1);
  assert.match(said[0]!, /connection to Cursor dropped .*NGHTTP2_INTERNAL_ERROR.*attempt 1 of 3/u);
});

test("a run that throws on a dropped connection is resumed too", async () => {
  const { host: cursor, agent, events } = resumableHost();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.wait = async () => { throw new Error("socket hang up"); };
  first.settle();
  await tick();

  agent().resumes[0]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
});

// What @cursor/sdk 1.7.0 puts in a failed run's result once its three retries of a "server error"
// are spent: the last attempt's message, with the Connect code split off into `code`.
const UPLOAD_TIMEOUT = { message: "bidi_append_deadline_exceeded: append seqno=5603 (33 bytes) exceeded 60001ms deadline", code: "deadline_exceeded" };

for (const error of [
  UPLOAD_TIMEOUT,
  { message: UPLOAD_TIMEOUT.message },
  { message: "HTTP 500", code: "unknown" },
  { message: "HTTP 502", code: "unavailable" },
  { message: "HTTP 503", code: "unavailable" },
  { message: "HTTP 504" },
  { message: "HTTP 522", code: "unknown" },
  { message: "[unavailable]", code: "unavailable" },
  { message: "upstream connect error or disconnect/reset before headers", code: "unavailable" },
]) {
  test(`a turn the SDK gave up on with "${error.message}"${"code" in error ? ` (${error.code})` : ""} is resumed`, async () => {
    const { host: cursor, agent, events } = resumableHost();
    await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "hello");
    agent().runs[0]!.settle({ status: "error", error });
    await until(() => agent().resumes.length === 1);
    assert.deepEqual(agent().sent, ["hello"], "the prompt is not sent again");
    agent().resumes[0]!.settle();
    await tick();
    assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
  });
}

for (const thrown of [
  new Error(`[deadline_exceeded] ${UPLOAD_TIMEOUT.message}`),
  new Error("[unavailable] HTTP 503"),
  new Error("[unknown] HTTP 500"),
  Object.assign(new Error("try later"), { code: "unavailable" }),
  Object.assign(new Error("[unavailable] try later"), { code: 14 }),
]) {
  test(`a run that throws "${thrown.message}" is resumed`, async () => {
    const { host: cursor, agent, events } = resumableHost();
    await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "hello");
    const first = agent().runs[0]!;
    first.wait = async () => { throw thrown; };
    first.settle();
    await until(() => agent().resumes.length === 1);
    agent().resumes[0]!.settle();
    await tick();
    assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
  });
}

for (const error of [
  { message: "HTTP 404", code: "unimplemented" },
  { message: "HTTP 429", code: "unavailable" },
  { message: "[unavailable] HTTP 429" },
  { message: "HTTP 501", code: "unknown" },
  { message: "Model unavailable for this team", code: "MODEL_BLOCKED" },
  { message: "The tool's server answered HTTP 503", code: "CUSTOM_MESSAGE" },
  { message: "boom", code: "internal" },
  { message: "the operation timed out", code: "deadline_exceeded" },
  // The backend's own error name replaces the Connect code, and the prefix stays in the message.
  { message: "[unavailable] limit", code: "RATE_LIMITED" },
  { message: "[unavailable] x", code: "PROVIDER_ERROR" },
  { message: "ALPN protocol failed to negotiate", code: "unavailable" },
]) {
  test(`a turn that failed with "${error.message}" (${error.code}) is not resumed`, async () => {
    const { host: cursor, agent, events } = resumableHost();
    await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "hello");
    agent().runs[0]!.settle({ status: "error", error });
    await until(() => completions(events).length === 1);
    assert.equal(agent().calls, 0);
    assert.deepEqual(completions(events), [["turn-1", "failed", "run-1", { reason: error.message }]]);
  });
}

// The wrapper passes on the bare timeout of an upload when it sits below the SDK's HTTP/1.1 transport.
test("the bare upload timeout the wrapper passes on is resumed only while the wrapper is active", async () => {
  const error = { message: "the operation timed out", code: "deadline_exceeded" };
  for (const active of [true, false]) {
    const { host: cursor, agent, events } = resumableHost([0], undefined, undefined, undefined, {}, { subagents: { active } });
    await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "hello");
    agent().runs[0]!.settle({ status: "error", error });
    await until(() => agent().resumes.length + completions(events).length === 1);
    assert.equal(agent().resumes.length, active ? 1 : 0);
    agent().resumes[0]?.settle();
  }
});

// Every run of @cursor/sdk 1.7.0 opens its stream with a "RUNNING" status and closes a failed one
// with "ERROR". Neither says the run got anywhere.
const statusEvent = (status: string): CursorStreamEvent => ({ type: "status", status });

test("the status events around a run do not count as progress between resumes", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const fail = (run: FakeRun): void => {
    run.push(statusEvent("RUNNING"));
    run.push(statusEvent("ERROR"));
    run.settle({ status: "error", error: UPLOAD_TIMEOUT });
  };
  fail(agent().runs[0]!);
  for (let i = 0; i < 2; i += 1) {
    await until(() => agent().resumes.length === i + 1);
    fail(agent().resumes[i]!);
  }
  await until(() => completions(events).length === 1);
  assert.equal(agent().resumes.length, 2);
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-resumed-2", { reason: UPLOAD_TIMEOUT.message }]]);
});

test("the status event that closes a run does not hide the silent wait before it", async () => {
  const { host: cursor, agent, reconnecting } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.push(statusEvent("RUNNING"));
  first.push({ type: "thinking", text: "working" });
  await tick(60);
  reconnecting();
  first.push(statusEvent("ERROR"));
  first.settle({ status: "error", error: UPLOAD_TIMEOUT });
  await until(() => agent().sent.length === 2);
  assert.equal(agent().resumes.length, 0);
  agent().runs[1]!.settle();
});

test("a resume the SDK refuses for good ends the turn with its failure at once", async () => {
  for (const code of ["resume_nothing_saved", "resume_not_interrupted", "resume_missing_last_run", "resume_options_missing"]) {
    const { host: cursor, agent, events, said } = resumableHost([0, 0, 0]);
    await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "hello");
    agent().next = async () => { throw Object.assign(new Error("Agent agent-1 cannot resume"), { code, isRetryable: false }); };
    agent().runs[0]!.settle({ status: "error", error: { message: "HTTP 503", code: "unavailable" } });
    await until(() => completions(events).length === 1);
    assert.equal(agent().calls, 1, code);
    assert.deepEqual(agent().sent, ["hello"], "the prompt is not sent again");
    assert.deepEqual(completions(events), [["turn-1", "failed", "run-1", { reason: "HTTP 503" }]]);
    assert.match(said.at(-1)!, /cannot resume/u);
  }
});

test("a failure that is not a dropped connection fails the turn without resuming", async () => {
  const { host: cursor, agent, events } = resumableHost();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  agent().runs[0]!.settle({ status: "error", error: { message: "You have reached your usage limit" } });
  await tick();

  assert.equal(agent().resumes.length, 0);
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-1", { reason: "You have reached your usage limit" }]]);
});

test("a stop while waiting to resume ends the turn as interrupted, and nothing is resumed", async () => {
  const { host: cursor, agent, events } = resumableHost([60_000]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();

  await cursor.interrupt("s1");

  assert.equal(agent().resumes.length, 0);
  assert.deepEqual(completions(events), [["turn-1", "interrupted", "run-1", undefined]]);
});

test("resuming gives up when the attempts in a row run out, and the turn fails with the drop", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  // Each resumed run drops again before streaming anything, so none of them resets the count.
  agent().resumes[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  agent().resumes[1]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();

  assert.equal(agent().resumes.length, 2);
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-resumed-2", { reason: DROPPED }]]);
});

test("a resumed run that makes progress starts the count again", async () => {
  const { host: cursor, agent, events } = resumableHost([0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  const resumed = agent().resumes[0]!;
  resumed.push({ type: "thinking", text: "working" } as CursorStreamEvent);
  resumed.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  agent().resumes[1]!.settle();
  await tick();

  assert.equal(agent().resumes.length, 2, "one attempt allowed in a row, and progress reset it");
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-2", undefined]]);
});

test("a steer sent while a dropped turn waits to resume goes to the resumed run", async () => {
  const { host: cursor, agent, events } = resumableHost([30]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();

  const steered = cursor.steer("s1", "also this");
  await tick(60);
  assert.deepEqual(await steered, { outcome: "delivered" });
  assert.deepEqual(agent().runs[0]!.steers, [], "the dropped run is not steered");
  assert.deepEqual(agent().resumes[0]!.steers, ["also this"]);
  agent().resumes[0]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
});

test("a steer waiting on a run whose connection drops ends uncertain when that run ends, not the turn", async () => {
  const { host: cursor, agent } = resumableHost([0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  // Cursor never answers this steer: the connection it would answer on is gone.
  first.steer = () => new Promise<SteerAckOutcome>(() => undefined);
  const steered = cursor.steer("s1", "lost").catch((error: AppError) => error.code);
  first.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  assert.equal(agent().resumes.length, 1, "the turn is resumed and keeps running");
  // The steer's grace is the host's default 5s; it must not wait for the resumed run to end.
  assert.equal(await Promise.race([steered, tick(5_500).then(() => "still waiting")]), "OPERATION_UNCERTAIN");
  agent().resumes[0]!.settle();
});

test("a stop while Cursor has not answered the resume ends the turn at once, and the late run is cancelled", async () => {
  const { host: cursor, agent, events } = resumableHost([0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  let release!: () => void;
  agent().next = (answer) => new Promise<CursorRun>((resolve) => { release = () => resolve(answer()); });
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  assert.equal(agent().calls, 1);

  await cursor.interrupt("s1");
  assert.deepEqual(completions(events), [["turn-1", "interrupted", "run-1", undefined]]);

  release();
  await tick();
  assert.equal(agent().resumes[0]!.cancelled, true);
});

test("a resume Cursor does not answer in time counts as an attempt, and the next one is tried", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0], 20);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().next = () => new Promise<CursorRun>(() => undefined);
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick(60);

  assert.equal(agent().calls, 2);
  agent().resumes[0]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
});

test("after a resume that did not answer in time, the next one waits for it to settle first", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0], 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  let release!: () => void;
  agent().next = (answer) => new Promise<CursorRun>((resolve) => { release = () => resolve(answer()); });
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick(45);
  assert.equal(agent().calls, 1, "the second attempt waits while the first is still out");

  release();
  await tick();
  assert.equal(agent().resumes[0]!.cancelled, true, "the late run is cancelled");
  assert.equal(agent().calls, 2);
  agent().resumes[1]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-2", undefined]]);
});

test("a resume refused as busy is tried again", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().next = async () => { throw Object.assign(new Error("agent_busy"), { isRetryable: true }); };
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick(20);

  assert.equal(agent().calls, 2);
  agent().resumes[0]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
});

test("closing a session while a dropped turn waits to resume settles it as interrupted", async () => {
  const { host: cursor, agent, events } = resumableHost([60_000]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();

  await cursor.close("s1");
  assert.equal(agent().calls, 0);
  assert.deepEqual(completions(events), [["turn-1", "interrupted", "run-1", undefined]]);
});

test("a turn that keeps dropping is resumed at most twenty times, however much it gets done", async () => {
  const { host: cursor, agent, events } = resumableHost([0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.settle({ status: "error", error: { message: DROPPED } });
  await tick();
  for (let i = 0; i < 25 && agent().resumes.length > i; i += 1) {
    const run = agent().resumes[i]!;
    run.push({ type: "thinking", text: `progress ${i}` } as CursorStreamEvent);
    run.settle({ status: "error", error: { message: DROPPED } });
    await tick();
  }
  assert.equal(agent().resumes.length, 20);
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-resumed-20", { reason: DROPPED }]]);
});

test("closing a session cancels its run and settles the turn as interrupted", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  await cursor.close("s1");

  assert.equal(fake.agents[0]?.runs[0]?.cancelled, true);
  assert.equal(events.some((event) => event.type === "turn/completed" && event.status === "interrupted"), true);
  assert.equal(events.some((event) => event.type === "session/closed"), true);
});

// The same reading shape the Claude host gives, so one drain contract serves both providers.
test("quiesce reports a turn in flight, and emptiness once it settles", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  assert.deepEqual(await cursor.quiesce(), { empty: true, sessions: [{ sessionId: "s1", activity: "idle", inFlightTurns: [], unattributedTurn: false, backgroundTasks: [] }] });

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

// Compaction has two halves and they are different jobs: the automatic one arrives on its own
// and must be OBSERVED, the manual one is the CLI's /summarize and must be TRIGGERED.
test("an automatic compaction is reported without anyone asking for it", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "summary", status: "running" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(events.some((event) => event.type === "session/compacted"), false, "not a boundary until it happens");

  run.push({ type: "summary", status: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(events.some((event) => event.type === "session/compacted"), true);
});

test("a failed summarization is not reported as a compaction boundary", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  fake.agents[0]!.runs[0]!.push({ type: "summary", status: "error" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal(events.some((event) => event.type === "session/compacted"), false,
    "the SDK documents an error as leaving the conversation unchanged");
  assert.equal(events.some((event) => event.type === "session/error"), true);
});

test("compaction can be asked for, and reports the boundary before it returns", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await cursor.compact("s1");

  assert.equal(fake.agents[0]?.summarizeRuns.length, 1);
  assert.equal(events.some((event) => event.type === "session/compacted"), true,
    "the caller is waiting for evidence it happened, not for the request to be sent");
});

test("compaction is refused while a turn is in flight", async () => {
  const { host: cursor } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  await assert.rejects(() => cursor.compact("s1"), (error: AppError) => {
    assert.equal(error.code, "SESSION_BUSY");
    return true;
  });
});

// Subagents exist in Cursor — `Task` children with their own sessions. Reporting them is what
// keeps a swap from cutting one off, and what lets the Web UI say a worker is busy with no turn.
test("tasks are tracked as a live set and reported on every change", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "task", status: "running", text: "search the codebase" });
  run.push({ type: "task", status: "running", text: "run the tests" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual((await cursor.status("s1")).backgroundTasks.map((task) => task.description),
    ["search the codebase", "run the tests"]);
  assert.equal((await cursor.quiesce()).reason, "turn_in_flight");

  run.push({ type: "task", status: "completed", text: "search the codebase" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual((await cursor.status("s1")).backgroundTasks.map((task) => task.description), ["run the tests"]);
  const sets = events.filter((event) => event.type === "task/set");
  assert.equal(sets.length, 3, "the whole set, republished on every change");
});

// A dropped "completed" message would otherwise leave a task live forever, and the session
// permanently unswappable.
test("tasks cannot outlive the turn that spawned them", async () => {
  const { host: cursor, fake } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const run = fake.agents[0]!.runs[0]!;
  run.push({ type: "task", status: "running", text: "a child that never reports finishing" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  run.settle({ status: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual((await cursor.status("s1")).backgroundTasks, []);
  assert.equal((await cursor.quiesce()).empty, true, "so the session can still be swapped");
});

// Two spellings this host read wrong against the real SDK, both pinned here in the SDK's own
// vocabulary. Each was invisible behind a stand-in that used QiYan's words instead of Cursor's.
test("a finished run settles the turn as completed, not as a failure", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");

  const run = fake.agents[0]!.runs[0]!;
  run.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } });
  run.settle({ status: "finished" });
  await new Promise((resolve) => setImmediate(resolve));

  const settled = events.filter((event) => event.type === "turn/completed");
  assert.equal(settled.length, 1);
  assert.equal((settled[0] as { status: string }).status, "completed",
    "a run the SDK calls finished must not be reported to the owner as failed");
});

test("the agent id Cursor assigns is the one the session reports", async () => {
  const { host: cursor } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  // Not undefined: QiYan checkpoints this as the thread's durable identity, and an undefined
  // one meant every create_session fell through to a recovery that blamed discovery.
  assert.equal(await cursor.agentId("s1"), "agent-1");
});

// The SDK fails closed on `settingSources`: omit it and no skills, project rules, user settings
// or plugins are loaded, while `cursor-agent` on the same machine reads all of them. Both the
// create and the resume path are asserted because the SDK does not persist the option with the
// agent, so a resume that dropped it would reopen the SAME conversation with different ambient
// context and a different tool surface than the turn that started it.
test("a session loads every ambient Cursor settings layer, on create and on resume", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5" });
  const createdLocal = fake.created[0]?.local as { cwd?: string; settingSources?: readonly string[] };
  assert.deepEqual(createdLocal?.settingSources, ["all"]);
  assert.equal(createdLocal?.cwd, "/repo");

  await cursor.open({ sessionId: "s-2", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });
  assert.deepEqual(fake.resumed, ["agent-kept"]);
  const resumedLocal = fake.resumedOptions[0]?.local as { cwd?: string; settingSources?: readonly string[] };
  assert.deepEqual(resumedLocal?.settingSources, ["all"]);
  assert.equal(resumedLocal?.cwd, "/repo");
});

// Archiving must not leave a session open on the archived agent: a later send through that
// session would resurrect it, and the owner would have no way to tell that their archive had
// been undone by a race rather than by someone asking.
test("archiving an agent closes the session QiYan still holds open on it", async () => {
  const fake = sdk();
  const archived: Array<[string, unknown]> = [];
  (fake.sdk.Agent as unknown as Record<string, unknown>).archive = async (id: string, options: unknown) => {
    archived.push([id, options]);
  };
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5" });

  await cursor.setArchived("agent-1", true, "/repo");

  assert.deepEqual(archived, [["agent-1", { cwd: "/repo" }]]);
  // Asserted as the host's own observable effect: the session is gone, so nothing can send
  // through it any more. That is the property that matters, not which SDK call closed it.
  await assert.rejects(() => cursor.send("s-1", crypto.randomUUID(), "resurrect"), /s-1/u);
});

// A build without these statics must refuse BY NAME. The host pins no SDK version, so the
// alternative is a TypeError from calling undefined, which reads as a QiYan crash rather than
// as a capability this SDK does not have.
test("an SDK that cannot list or archive is refused by name, not by crashing", async () => {
  const cursor = new LocalCursorHost(sdk().sdk, { apiKey: "key-1" });
  await assert.rejects(() => cursor.listAgents({}), /cannot list agents/u);
  await assert.rejects(() => cursor.setArchived("agent-1", true), /cannot archive an agent/u);
  await assert.rejects(() => cursor.setArchived("agent-1", false), /cannot unarchive an agent/u);
});

// The SDK documents `archived` as "undefined on older shapes", so an absent value means NOT
// archived. Reading it as unknown would hide every pre-existing agent from the default list.
test("agents with no archived field are listed as live, not hidden", async () => {
  const fake = sdk();
  (fake.sdk.Agent as unknown as Record<string, unknown>).list = async () => ({
    items: [
      { agentId: "a-live" },
      { agentId: "a-gone", archived: true },
      { agentId: "" },
    ],
  });
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });

  assert.deepEqual((await cursor.listAgents({})).items.map((a) => a.agentId), ["a-live"]);
  assert.deepEqual((await cursor.listAgents({ archived: true })).items.map((a) => a.agentId), ["a-gone"]);
});

// A LOCAL AGENT HAS NO REMEMBERED MODEL. The SDK does not persist one with the agent, and a
// resume that omitted it produced a half-working session: `send` carries its own model, so turns
// ran, while every call with no model of its own threw `Local SDK agents require an explicit
// "model"`. `summarize()` is such a call -- measured against a real resumed agent, it threw in
// 1 ms -- which is why compaction failed on every Cursor worker QiYan had restarted and on no
// worker it had just created. Nothing between a create and a restart could tell the difference.
test("a resumed session carries its model, so compaction works after a restart", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });
  assert.deepEqual(fake.resumedOptions[0]?.model, { id: "composer-2.5" });
  // And the resumed session can actually be compacted.
  await cursor.compact("s-1");
  assert.equal(fake.agents[0]?.summarizeRuns.length, 1);
});

// What a turn actually CARRIES, as the agent receives it. Everything above asserts how a model
// selection is computed; these assert the one thing the owner pays for -- what was sent. The
// catalogue below is shaped like the live one: parameters with declared values, and variants
// that name whole combinations, one of them `isDefault`.
function catalogued(): ReturnType<typeof sdk> {
  const fake = sdk();
  (fake.sdk as { Cursor?: unknown }).Cursor = {
    models: {
      async list() {
        return [{
          id: "composer-2.5",
          parameters: [
            { id: "reasoning", values: [{ value: "low" }, { value: "high" }] },
            { id: "context", values: [{ value: "272k" }, { value: "1m" }] },
            { id: "fast", values: [{ value: "true" }, { value: "false" }] },
          ],
          variants: [
            { params: [{ id: "reasoning", value: "low" }, { id: "context", value: "272k" }, { id: "fast", value: "false" }] },
            { params: [{ id: "reasoning", value: "high" }, { id: "context", value: "272k" }, { id: "fast", value: "false" }] },
            { params: [{ id: "reasoning", value: "high" }, { id: "context", value: "1m" }, { id: "fast", value: "false" }], isDefault: true, isMaxMode: true },
          ],
        }];
      },
    },
  };
  return fake;
}

test("a turn with no owner setting carries the provider's own ordinary variant, whole", async () => {
  const fake = catalogued();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await cursor.send("s1", "turn-1", "hello");

  // The declared default is `1m`, which is max mode. The ordinary variant beside it is what the
  // turn carries -- so the worker runs on the tier it ran on before QiYan sent anything.
  assert.deepEqual(fake.agents[0]!.selections[0], {
    id: "composer-2.5",
    params: [
      { id: "reasoning", value: "high" },
      { id: "context", value: "272k" },
      { id: "fast", value: "false" },
    ],
  });
});

test("a turn carrying the owner's effort is still an ordinary variant, not max mode", async () => {
  const fake = catalogued();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await cursor.send("s1", "turn-1", "hello", { effort: "low" });

  assert.deepEqual(fake.agents[0]!.selections[0], {
    id: "composer-2.5",
    params: [
      { id: "reasoning", value: "low" },
      { id: "context", value: "272k" },
      { id: "fast", value: "false" },
    ],
  });
});

test("an owner who asks for the max-mode window gets it, and nothing is added to it", async () => {
  const fake = catalogued();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await cursor.send("s1", "turn-1", "hello", { contextLen: "1m" });

  // Only a max-mode variant carries `1m`, so QiYan sends the owner's value alone rather than
  // completing it from a variant it would not choose on their behalf.
  assert.deepEqual(fake.agents[0]!.selections[0], {
    id: "composer-2.5",
    params: [{ id: "context", value: "1m" }],
  });
});

test("the panel reports the same values that turn carried", async () => {
  const fake = catalogued();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });

  const [row] = await cursor.models();

  assert.equal(row!.defaultEffort, "high");
  assert.equal(row!.defaultContextLength, "272k");
  assert.equal(row!.defaultContextDowngradedFrom, "1m");
  assert.deepEqual(row!.defaultOtherParams, [{ id: "fast", value: "false" }]);
});

// A model where the ordinary variant nearest the provider's max-mode default differs on BOTH
// dials. This is the shape that makes the panel's job hard: setting either dial moves the other,
// so a report built from the no-setting pair alone names values no turn carried.
function coupled(): ReturnType<typeof sdk> {
  const fake = sdk();
  (fake.sdk as { Cursor?: unknown }).Cursor = {
    models: {
      async list() {
        return [{
          id: "composer-2.5",
          parameters: [
            { id: "context", values: [{ value: "128k" }, { value: "272k" }, { value: "1m" }] },
            { id: "reasoning", values: [{ value: "low" }, { value: "high" }] },
          ],
          variants: [
            { displayName: "Composer 2.5", params: [{ id: "context", value: "1m" }, { id: "reasoning", value: "high" }], isDefault: true, isMaxMode: true },
            { displayName: "Composer 2.5 272k", params: [{ id: "context", value: "272k" }, { id: "reasoning", value: "high" }] },
            { displayName: "Composer 2.5 128k", params: [{ id: "context", value: "128k" }, { id: "reasoning", value: "low" }] },
          ],
        }];
      },
    },
  };
  return fake;
}

test("setting one dial moves the other, and the panel reports the pair that turn will carry", async () => {
  const fake = coupled();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await cursor.send("s1", "turn-1", "hello", { effort: "low" });

  // `low` lives only on the 128k variant, so that is the window the turn runs in -- not the
  // 272k the no-setting default would have carried.
  assert.deepEqual(fake.agents[0]!.selections[0], {
    id: "composer-2.5",
    params: [{ id: "context", value: "128k" }, { id: "reasoning", value: "low" }],
  });

  const [row] = await cursor.models();
  // And the row says so, keyed by the value the owner set. Without this the panel would report
  // 272k beside an effort of `low` -- a pair no turn ever carried.
  assert.deepEqual(row!.defaultContextByEffort, { low: "128k", high: "272k" });
  // `1m` is absent on purpose: only a max-mode variant carries it, so a turn that sets it sends
  // no effort at all and Cursor picks. An entry here would be a level nobody asked for.
  assert.deepEqual(row!.defaultEffortByContext, { "128k": "low", "272k": "high" });
});

// The downgrade is reported PER DIAL, by parameter id. Reading "the first difference" meant the
// context field could be handed a reasoning level, and the panel printed it as a window size.
test("a downgrade that moves both dials is reported on each, never crossed", async () => {
  const fake = coupled();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });

  const [row] = await cursor.models();

  assert.equal(row!.defaultContextLength, "272k");
  assert.equal(row!.defaultContextDowngradedFrom, "1m");
  // The effort did not move here: both the default and the chosen variant carry `high`.
  assert.equal(row!.defaultEffort, "high");
  assert.equal(row!.defaultEffortDowngradedFrom, undefined);
});

test("when avoiding max mode moves the effort too, that dial says so itself", async () => {
  const fake = sdk();
  (fake.sdk as { Cursor?: unknown }).Cursor = {
    models: {
      async list() {
        return [{
          id: "composer-2.5",
          parameters: [
            { id: "context", values: [{ value: "272k" }, { value: "1m" }] },
            { id: "reasoning", values: [{ value: "medium" }, { value: "high" }] },
          ],
          variants: [
            // The provider lists `reasoning` first, which is what made "the first difference"
            // report a reasoning level in the context field.
            { displayName: "Composer 2.5", params: [{ id: "reasoning", value: "high" }, { id: "context", value: "1m" }], isDefault: true, isMaxMode: true },
            { displayName: "Composer 2.5 272k", params: [{ id: "reasoning", value: "medium" }, { id: "context", value: "272k" }] },
          ],
        }];
      },
    },
  };
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });

  const [row] = await cursor.models();

  assert.equal(row!.defaultContextLength, "272k");
  assert.equal(row!.defaultContextDowngradedFrom, "1m");
  // QiYan lowering the owner's reasoning level to stay off the dearer tier is a real trade. It
  // is reported on the effort dial, with the level it was traded away from.
  assert.equal(row!.defaultEffort, "medium");
  assert.equal(row!.defaultEffortDowngradedFrom, "high");
});

// `Agent.create` allocates turn 1 as a `queued` run and pins it as the agent's `activeRunId`,
// handing the run back to the creating object. QiYan creates the agent at `create_session` and
// waits for the owner rather than sending a first turn -- so when this process ends, nobody holds
// that reservation, and a resumed agent's send is refused by the SDK's busy check for the life of
// the worker. One real worker sat unusable from the minute it was created.
//
// The fake REFUSES a send while an unclaimed reservation is in the store, the way the SDK does.
// That is what makes these tests about the property that matters -- "the worker can be messaged"
// -- rather than about a flag the fake set on itself.
const OLD = 1_000;
const NOW = 9_000;

function reserved(runs: Array<Record<string, unknown>>): {
  fake: ReturnType<typeof sdk>;
  cancelled: Array<{ runId: string; cwd: string | undefined; hasApiKey: boolean }>;
} {
  const fake = sdk();
  const cancelled: Array<{ runId: string; cwd: string | undefined; hasApiKey: boolean }> = [];
  (fake.sdk.Agent as { cancelRun?: unknown }).cancelRun = async (
    runId: string, options?: { cwd?: string; apiKey?: string },
  ) => {
    const row = runs.find((run) => run.runId === runId);
    if (!row) throw new Error(`no such run ${runId}`);
    cancelled.push({ runId, cwd: options?.cwd, hasApiKey: options?.apiKey !== undefined });
    row.status = "cancelled";
  };
  // The busy check the SDK applies on a resumed agent: any non-terminal run refuses the send.
  const blocked = (): boolean => runs.some((run) => run.status === "queued" || run.status === "running");
  for (const key of ["create", "resume"] as const) {
    const inner = fake.sdk.Agent[key]!.bind(fake.sdk.Agent);
    (fake.sdk.Agent as unknown as Record<string, unknown>)[key] = async (...args: unknown[]) => {
      const agent = await (inner as (...a: unknown[]) => Promise<CursorAgent>)(...args);
      const send = agent.send.bind(agent);
      agent.send = async (input, options) => {
        if (blocked()) throw new Error("Agent agent-kept already has active run. Cancel it with Agent.cancelRun(...)");
        return await send(input, options);
      };
      return agent;
    };
  }
  return { fake, cancelled };
}

// Paged the way the real backend pages: `turn_number ASC`, a default limit, and a cursor. The
// production store orders OLDEST FIRST, so a reservation left by a crash mid-send is on the LAST
// page -- a stub that handed back every row at once would model a store that cannot page, and
// would let a single-page read look correct.
function storeOf(runs: ReadonlyArray<Record<string, unknown>>, pageSize = 2, attributes = true): (cwd: string) => Promise<LocalAgentStoreLike> {
  return async () => ({
    runs: {
      async list(input?: { filter?: { agentIds?: readonly string[]; cursor?: string } }) {
        const wanted = input?.filter?.agentIds;
        // `attributes: false` stands in for a store that ignores the filter, which is the case
        // the per-row attribution check exists for.
        const rows = runs.filter((run) => !attributes || wanted === undefined || wanted.includes(run.agentId as string));
        const from = Number(input?.filter?.cursor ?? "0");
        const items = rows.slice(from, from + pageSize) as never;
        const next = from + pageSize;
        return { items, ...(next >= rows.length ? {} : { nextCursor: String(next) }) };
      },
    },
    runEvents: { async list() { return { items: [] }; } },
    async dispose() { /* nothing to release */ },
  });
}

function reservation(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId: "run-reserved", agentId: "agent-kept", turnNumber: 1, status: "queued", startedAt: null, createdAt: OLD, ...over };
}

function hostWith(fake: ReturnType<typeof sdk>, store?: (cwd: string) => Promise<LocalAgentStoreLike>): LocalCursorHost {
  return new LocalCursorHost(fake.sdk, {
    apiKey: "key-1", now: () => NOW, ...(store ? { openStore: store } : {}),
  });
}

test("a worker created and never messaged can be messaged after a restart", async () => {
  const runs = [reservation()];
  const { fake, cancelled } = reserved(runs);
  const cursor = hostWith(fake, storeOf(runs));

  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });
  // The property, not the flag: the send goes through, which it does not without the release.
  assert.equal(await cursor.send("s-1", "turn-1", "hello"), true);
  assert.deepEqual(cancelled.map((entry) => entry.runId), ["run-reserved"]);
  // `cwd` at the top level is `GetRunOptions`' local variant, and `apiKey` belongs to the cloud
  // one. Passing the wrong shape worked by an undeclared fallback and scoped nothing.
  assert.deepEqual(cancelled[0], { runId: "run-reserved", cwd: "/repo", hasApiKey: false });
});

test("a reservation past the first page is still found", async () => {
  // Oldest first, as the SQLite backend orders them, so a reservation left by a crash mid-send is
  // the LAST row. Reading one page missed it on every worker with more turns than a page holds.
  const runs = [
    { runId: "run-1", agentId: "agent-kept", turnNumber: 1, status: "finished", startedAt: 10, createdAt: 10 },
    { runId: "run-2", agentId: "agent-kept", turnNumber: 2, status: "finished", startedAt: 20, createdAt: 20 },
    { runId: "run-3", agentId: "agent-kept", turnNumber: 3, status: "finished", startedAt: 30, createdAt: 30 },
    reservation({ runId: "run-stranded", turnNumber: 4 }),
  ];
  const { fake, cancelled } = reserved(runs);
  const cursor = hostWith(fake, storeOf(runs));

  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(cancelled.map((entry) => entry.runId), ["run-stranded"]);
  assert.equal(await cursor.send("s-1", "turn-1", "hello"), true);
});

test("the store's own uppercase spelling is recognised", async () => {
  // The SQLite table holds `QUEUED`; its mapper lowercases. A reader that compared exactly would
  // have left every real worker wedged while every test passed.
  const runs = [reservation({ status: "QUEUED" })];
  const { fake, cancelled } = reserved(runs);
  // The fake's busy check reads lowercase, so this asserts the cancel, not the send.
  await hostWith(fake, storeOf(runs)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(cancelled.map((entry) => entry.runId), ["run-reserved"]);
});

test("a turn that is actually running is never cancelled out from under whoever owns it", async () => {
  const runs = [{ runId: "run-live", agentId: "agent-kept", turnNumber: 4, status: "running", startedAt: 1_700, createdAt: 1_600 }];
  const { fake, cancelled } = reserved(runs);

  await hostWith(fake, storeOf(runs)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(cancelled, []);
});

// `insertFollowUpRun` commits a live instance's send as queued-and-unstarted too, with the owner
// stamp stripped until it starts. The only thing telling it from an abandoned reservation is its
// age, and cancelling it would make that instance's own `markRunStarting` throw.
test("a reservation younger than this process is another instance's, and is left alone", async () => {
  const runs = [reservation({ createdAt: NOW + 1 })];
  const { fake, cancelled } = reserved(runs);

  await hostWith(fake, storeOf(runs)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(cancelled, []);
});

test("a row the store cannot date is left alone", async () => {
  const runs = [reservation({ createdAt: undefined })];
  const { fake, cancelled } = reserved(runs);

  await hostWith(fake, storeOf(runs)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(cancelled, []);
});

test("a worker being created keeps its own reservation, because it holds the handle", async () => {
  const runs = [reservation()];
  const { fake, cancelled } = reserved(runs);

  // No agentId: this is a create, and the agent object it returns fills turn 1 itself.
  await hostWith(fake, storeOf(runs)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5" });

  assert.deepEqual(cancelled, []);
  assert.equal(runs[0]!.status, "queued");
});

test("another agent's reservation is left alone even by a store that ignores the filter", async () => {
  const runs = [reservation({ runId: "run-neighbour", agentId: "agent-other" })];
  const { fake, cancelled } = reserved(runs);
  // The store hands back every row regardless of `agentIds`, which is what the per-row
  // attribution check exists for. With a store that filters, this test would prove nothing.
  await hostWith(fake, storeOf(runs, 2, false)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(cancelled, []);
});

// `thread/unsubscribe` (sessions/lifecycle.ts) closes the session while the plugin keeps running,
// and `close` discards the `Agent` object holding the reservation. So a worker created, never
// messaged, unadopted and re-adopted would hit the same wedge inside one process lifetime -- the
// start-time gate alone declines it, because the reservation is younger than the process.
test("a reservation this process abandoned by closing the session is released on re-adopt", async () => {
  let clock = NOW;
  const runs = [reservation({ runId: "run-mine", agentId: "agent-1", createdAt: NOW + 10 })];
  const { fake, cancelled } = reserved(runs);
  const cursor = new LocalCursorHost(fake.sdk, {
    apiKey: "key-1", now: () => clock, openStore: storeOf(runs),
  });

  // Created here and never messaged: this process holds the handle, so nothing is released.
  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5" });
  assert.equal(cancelled.length, 0, "the creating object still holds the reservation");

  // Unadopted. The handle is gone, and this process is the only one that could have filled it.
  clock = NOW + 50;
  await cursor.close("s-1");

  clock = NOW + 60;
  await cursor.open({ sessionId: "s-2", cwd: "/repo", model: "composer-2.5", agentId: "agent-1" });

  assert.deepEqual(cancelled.map((entry) => entry.runId), ["run-mine"]);
  assert.equal(await cursor.send("s-2", "turn-1", "hello"), true);
});

// The DROP TIME, not an exemption for the agent: a peer instance's follow-up, inserted after this
// process let the agent go, is still newer than the threshold and still untouched.
test("a row created after this process let the agent go is still another instance's", async () => {
  let clock = NOW;
  const runs = [reservation({ agentId: "agent-1", createdAt: NOW + 100 })];
  const { fake, cancelled } = reserved(runs);
  const cursor = new LocalCursorHost(fake.sdk, {
    apiKey: "key-1", now: () => clock, openStore: storeOf(runs),
  });

  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5" });
  clock = NOW + 50;
  await cursor.close("s-1");
  clock = NOW + 160;
  await cursor.open({ sessionId: "s-2", cwd: "/repo", model: "composer-2.5", agentId: "agent-1" });

  assert.deepEqual(cancelled, []);
});

test("an SDK with no cancelRun, or a host with no store, still opens the session", async () => {
  const runs = [reservation()];
  const bare = sdk();
  await hostWith(bare, storeOf(runs)).open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });
  assert.deepEqual(bare.resumed, ["agent-kept"], "the resume still happens");

  const { fake } = reserved(runs);
  await hostWith(fake).open({ sessionId: "s-2", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });
  assert.deepEqual(fake.resumed, ["agent-kept"]);
});

test("a store that cannot be read does not stop a resume, and says so to the operator", async () => {
  const { fake, cancelled } = reserved([reservation()]);
  const said: string[] = [];
  const cursor = new LocalCursorHost(fake.sdk, {
    apiKey: "key-1", now: () => NOW,
    openStore: async () => { throw new Error("store is locked"); },
    report: (line) => said.push(line),
  });

  // Failing the open would turn a transient store error into a worker that reads as dead. But a
  // catch that leaves no trace is how the incident this fixes cost an hour, so it is reported.
  await cursor.open({ sessionId: "s-1", cwd: "/repo", model: "composer-2.5", agentId: "agent-kept" });

  assert.deepEqual(fake.resumed, ["agent-kept"]);
  assert.deepEqual(cancelled, []);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /agent-kept/u);
  assert.match(said[0]!, /store is locked/u);
});

// Dropped once, and that drop is why a Cursor turn reads as dead. The SDK's event vocabulary is
// `system`, `thinking`, `assistant`, `tool_call`, `result`; this host forwarded only the first,
// third and last, so everything a turn did between sentences was invisible. A tool call is also
// the ONLY message boundary Cursor publishes -- `SDKAssistantMessage.message` is `{ role,
// content }` and carries no id -- so without it the runtime cannot tell one sentence from the
// next. Measured on a real run: three text runs, each ended by a tool call.
test("a tool call is forwarded, in the SDK's own vocabulary", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "read the file");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "tool_call", call_id: "call-1", name: "read", status: "running", args: { path: "a.txt" } });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const tools = events.filter((event) => event.type === "content/tool");
  assert.deepEqual(tools.map((event) => [(event as any).callId, (event as any).name, (event as any).status]),
    [["call-1", "read", "running"]]);
});

// The stream the Cursor CLI renders as live progress, and the reason a long turn read as dead.
// Measured on a real 26-minute turn: `assistant` text first appeared at +1592s of 1615, while
// `thinking` arrived 89 times a median of 4 seconds apart from +4s onward.
test("what the model says it is doing is forwarded while it is doing it", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "go");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "thinking", text: "**Analyzing Mismatch Script**\n\nreading the first 260 lines" });
  // An empty one closes a thought rather than starting one. Forwarding it would blank the
  // status line between updates, which reads as the worker stopping -- 2 of the 89 measured
  // were empty, including the last one before the answer.
  run.push({ type: "thinking", text: "" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(events.filter((event) => event.type === "content/thinking").map((event) => (event as any).text),
    ["**Analyzing Mismatch Script**\n\nreading the first 260 lines"]);
});

test("long Cursor status streams update at a bounded rate and flush the final text once", () => {
  const updates: string[] = [];
  const thinking = new CursorThinking("live", text => updates.push(text));
  const first = "Checking the file and comparing the results";
  thinking.push({ type: "thinking", text: "Checking" }, 0);
  thinking.push({ type: "thinking", text: first.slice(8) }, 500);
  thinking.push({ type: "thinking", text: " with" }, 600);
  thinking.push({ type: "thinking", text: " yesterday" }, 700);
  assert.deepEqual(updates, [first]);
  thinking.push({ type: "thinking", text: "." }, 1000);
  thinking.push({ type: "thinking", text: "" }, 1001);
  thinking.finish();
  assert.deepEqual(updates, [first, first + " with yesterday."]);
  thinking.push({ type: "thinking", text: "a".repeat(2047) + "📁" }, 2000);
  thinking.finish();
  assert.equal(updates.at(-1), "a".repeat(2047));
});

test("a burst of Cursor thinking fragments produces one readable status, preserving spaces and split words", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "go");
  const run = fake.agents[0]!.runs[0]!;
  const statuses = () => events.filter(event => event.type === "content/thinking").map(event => event.text);
  for (const text of ["Check", "ing", " ", "the", " file", "."]) run.push({ type: "thinking", text });
  await tick();
  assert.deepEqual(statuses(), []);
  run.push({ type: "thinking", text: "", thinking_duration_ms: 100 });
  await tick();
  assert.deepEqual(statuses(), ["Checking the file."]);
  run.push({ type: "thinking", text: "Next" });
  run.push({ type: "tool_call", call_id: "c", name: "read", status: "running" });
  run.push({ type: "thinking", text: "Final" });
  run.push({ type: "thinking", text: " check" });
  run.settle();
  await tick();
  assert.deepEqual(statuses(), ["Checking the file.", "Next", "Final check"]);
});

// `SDKTaskMessage` is declared, and measured over every run of a real worker -- 1342 events --
// it NEVER arrives: 0 messages of type "task", while 18 `tool_call` frames named "task" do. So
// the subagent count this host published was always zero and the panel's indicator was dead.
test("a subagent is counted from the tool call cursor actually reports it as", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "go");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "tool_call", call_id: "0_tool_a", name: "task", status: "running", args: { description: "Analyze Megatron parallelism" } });
  // The frames repeat; the same call must not be counted twice.
  run.push({ type: "tool_call", call_id: "0_tool_a", name: "task", status: "running", args: { description: "Analyze Megatron parallelism" } });
  run.push({ type: "tool_call", call_id: "1_tool_a", name: "task", status: "running", args: { description: "Analyze vLLM kernels" } });
  // An ordinary tool is not a subagent.
  run.push({ type: "tool_call", call_id: "2_tool_a", name: "shell", status: "running" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const sets = events.filter((event) => event.type === "task/set");
  assert.deepEqual((sets.at(-1) as any).tasks.map((task: any) => task.description),
    ["Analyze Megatron parallelism", "Analyze vLLM kernels"]);

  run.push({ type: "tool_call", call_id: "0_tool_a", name: "task", status: "completed", args: { description: "Analyze Megatron parallelism" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual((events.filter((event) => event.type === "task/set").at(-1) as any).tasks.map((task: any) => task.description),
    ["Analyze vLLM kernels"]);
});

test("a tool call that cannot be told apart from the next one is left alone", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "go");
  const run = fake.agents[0]!.runs[0]!;

  // No `call_id`: forwarding it would close the open message twice on one call, splitting a
  // sentence in half. A boundary that cannot be identified is not a boundary.
  run.push({ type: "tool_call", name: "read", status: "running" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(events.filter((event) => event.type === "content/tool"), []);
});

// A missing NAME is a different thing from a missing id, and dropping the frame for it threw
// away a real boundary to save a label. What makes a call one call is its id; the name is only
// what the panel would print beside it.
test("a tool call with no name is still the boundary its id makes it", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "go");
  const run = fake.agents[0]!.runs[0]!;

  run.push({ type: "tool_call", call_id: "call-2", status: "running" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const tools = events.filter((event) => event.type === "content/tool");
  assert.deepEqual(tools.map((event) => [(event as any).callId, (event as any).name, (event as any).status]),
    [["call-2", undefined, "running"]]);
});

// The first part of a turn's start is the model lookup, which can go to Cursor for its catalogue.
// A stop in that window found neither a starting send nor a run, reported success, and the turn
// then ran on.
test("a stop during the model lookup cancels the turn once it starts", async () => {
  const fake = catalogued();
  const models = (fake.sdk as unknown as { Cursor: { models: { list: () => Promise<unknown> } } }).Cursor.models;
  const list = models.list.bind(models);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  models.list = async () => { await gate; return await list(); };
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  const sending = cursor.send("s1", "turn-1", "hello");
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = cursor.interrupt("s1");
  release();
  await sending;
  await stopping;

  assert.equal(fake.agents[0]!.runs[0]!.cancelled, true);
});

test("a stop that gives up waiting on a send Cursor never answers still cancels it when it starts", async () => {
  const fake = sdk();
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1", startWaitMs: 10 });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  const agent = fake.agents[0]!;
  const send = agent.send.bind(agent);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  agent.send = async (...args) => { await gate; return await send(...args); };

  const sending = cursor.send("s1", "turn-1", "hello");
  await cursor.interrupt("s1");
  assert.equal(agent.runs.length, 0, "the stop returned before the send started");
  release();
  await sending;

  assert.equal(agent.runs[0]!.cancelled, true);
});

test("a send whose model lookup fails can be sent again under the same id", async () => {
  const fake = catalogued();
  const models = (fake.sdk as unknown as { Cursor: { models: { list: () => Promise<unknown> } } }).Cursor.models;
  const list = models.list.bind(models);
  let failing = true;
  models.list = async () => { if (failing) throw new Error("network down"); return await list(); };
  const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await assert.rejects(() => cursor.send("s1", "turn-1", "hello"), /network down/u);
  failing = false;
  assert.equal(await cursor.send("s1", "turn-1", "hello"), true);
  assert.deepEqual(fake.agents[0]!.sent, ["hello"]);
});

// Cursor's store keeps the run and not the prompt that started it, so the host writes the prompt
// down itself the moment Cursor accepts it -- and reads it back when the history is rebuilt, which
// after a restart is the only way the owner's message comes back if Cursor's transcript lacks it.
test("the prompt that started a run is recorded under the run's id and read back into the history", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-prompts-"));
  try {
    const fake = sdk();
    const store: LocalAgentStoreLike = {
      runs: { list: async () => ({ items: [{ runId: "run-1", agentId: "agent-1", turnNumber: 1, status: "finished", result: "fine" }] }) },
      runEvents: { list: async () => ({ items: [] }) },
    };
    const cursor = new LocalCursorHost(fake.sdk, { apiKey: "key-1", promptLogRoot: root, openStore: async () => store });
    await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "how is v8?");

    const path = cursorPromptLogPath({ agentId: "agent-1", workspaceRef: "/work/repo", root });
    let written = "";
    for (let tries = 0; tries < 50 && written.length === 0; tries += 1) {
      written = await readFile(path, "utf8").catch(() => "");
      if (written.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(JSON.parse(written.trim()), { runId: "run-1", text: "how is v8?", atMs: JSON.parse(written.trim()).atMs });

    const history = await cursor.history("agent-1", "/work/repo");
    assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.text), ["how is v8?"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a steer Cursor queues as a run of its own is recorded as that run's prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-prompts-"));
  try {
    const cursor = new LocalCursorHost(sdk().sdk, { apiKey: "key-1", promptLogRoot: root });
    await cursor.open({ sessionId: "s1", cwd: "/work/repo", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "start");
    await cursor.steer("s1", "queue this too");
    const path = cursorPromptLogPath({ agentId: "agent-1", workspaceRef: "/work/repo", root });
    let lines: Array<{ runId: string; text: string }> = [];
    for (let tries = 0; tries < 50 && lines.length < 2; tries += 1) {
      lines = (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (lines.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(lines.map(({ runId, text }) => ({ runId, text })).sort((a, b) => a.runId.localeCompare(b.runId)),
      [{ runId: "run-1", text: "start" }, { runId: "run-followup", text: "queue this too" }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Polls in small steps, so a test settles the resumed run before it, too, outlasts the limit.
async function until(condition: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await tick(1);
  }
}

// A Cursor AwaitShell wait: the run says nothing at all, and a steer into it is held, never answered.
const holdSteers = (run: FakeRun): void => {
  run.steer = (text: string) => { run.steers.push(text); return new Promise<never>(() => undefined); };
};

test("a message waiting on a run that went silent is sent as the turn's next run, and the turn goes on", async () => {
  const { host: cursor, agent, events, said } = resumableHost([0], undefined, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  holdSteers(first);
  first.push({ type: "tool_call", call_id: "c1", name: "shell", status: "running" } as CursorStreamEvent);
  first.push({ type: "tool_call", call_id: "c1", name: "shell", status: "completed" } as CursorStreamEvent);

  const steer = await cursor.steer("s1", "are you stuck?");

  assert.deepEqual(steer, { outcome: "delivered" });
  assert.equal(first.cancelled, true, "the silent run is stopped");
  assert.deepEqual(agent().sent, ["hello", "are you stuck?"], "the message starts the next run");
  assert.equal(agent().resumes.length, 0, "not resumed: that would only start the same wait again");
  assert.deepEqual(completions(events), [], "the turn goes on");
  assert.match(said.join("\n"), /turn turn-1: Cursor sent nothing for \d+ min while your message waited/u);

  const second = agent().runs[1]!;
  second.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
  assert.equal(events.filter((event) => event.type === "turn/accepted" && event.uuid === "turn-1").length, 2);
});

test("a silent run with no message waiting on it is left alone: its wait is the model's own", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 20);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;

  await tick(120);
  assert.equal(first.cancelled, false);
  assert.equal(agent().resumes.length, 0);
  first.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
});

test("a message waiting while a tool call is open is left to Cursor: that wait is a visible one", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 20);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  let answer!: (outcome: SteerAckOutcome) => void;
  first.steer = (text: string) => { first.steers.push(text); return new Promise((resolve) => { answer = resolve; }); };
  first.push({ type: "tool_call", call_id: "c1", name: "shell", status: "running" } as CursorStreamEvent);
  const steer = cursor.steer("s1", "check this too");

  await tick(120);
  assert.equal(first.cancelled, false);
  assert.deepEqual(agent().sent, ["hello"]);
  answer("complete_delivered");
  assert.deepEqual(await steer, { outcome: "delivered" });
  first.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
});

test("a message the run answers before the silence limit is not sent again", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 60);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  let answer!: (outcome: SteerAckOutcome) => void;
  first.steer = (text: string) => { first.steers.push(text); return new Promise((resolve) => { answer = resolve; }); };
  const steer = cursor.steer("s1", "hi");
  await tick(20);
  answer("complete_delivered");
  assert.deepEqual(await steer, { outcome: "delivered" });

  await tick(150);
  assert.equal(first.cancelled, false);
  assert.deepEqual(agent().sent, ["hello"]);
});

test("messages waiting together on a silent run are sent together, in order, as one run", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  holdSteers(agent().runs[0]!);

  const both = await Promise.all([cursor.steer("s1", "first"), cursor.steer("s1", "second")]);

  assert.deepEqual(both, [{ outcome: "delivered" }, { outcome: "delivered" }]);
  assert.deepEqual(agent().sent, ["hello", "first\n\nsecond"]);
});

test("when Cursor will not start the run, the waiting message is handed back and the turn ends", async () => {
  const { host: cursor, agent, events, said } = resumableHost([0], undefined, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  holdSteers(agent().runs[0]!);
  agent().send = async () => { throw new Error("agent is busy"); };

  assert.deepEqual(await cursor.steer("s1", "are you there?"), { outcome: "resend" });
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-1",
    { reason: "Cursor did not confirm a run with the owner's message after QiYan stopped a silent wait" }]]);
  assert.match(said.join("\n"), /did not start a run with your message/u);
});

test("a send that Cursor does not answer in time is not sent again: the message is reported uncertain", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0], 60, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  holdSteers(agent().runs[0]!);
  const late = new FakeRun({ status: "finished" }, "run-late");
  let sends = 0;
  agent().send = async () => { sends += 1; await tick(150); return late; };

  await assert.rejects(() => cursor.steer("s1", "still there?"), (error: AppError) => error.code === "OPERATION_UNCERTAIN");
  await until(() => late.cancelled);
  assert.equal(sends, 1, "sent once");
  assert.equal(completions(events).length, 1);
});

test("a run whose stream ended but whose result never comes hands a waiting message off too", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  holdSteers(first);
  first.wait = () => new Promise(() => undefined);
  first.push({ type: "__end" } as unknown as CursorStreamEvent);

  assert.deepEqual(await cursor.steer("s1", "hello?"), { outcome: "delivered" });
  agent().runs[1]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
});

test("a message waiting while a subagent runs is left to Cursor", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 20);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  holdSteers(first);
  first.push({ type: "task", status: "running", text: "search the codebase" } as CursorStreamEvent);
  void cursor.steer("s1", "and this").catch(() => undefined);

  await tick(120);
  assert.equal(first.cancelled, false);
  assert.deepEqual(agent().sent, ["hello"]);
  first.settle();
  await tick();
});

test("a message steered while a handoff is under way goes into the new run", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  holdSteers(agent().runs[0]!);
  const send = agent().send.bind(agent());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  agent().send = async (input) => { await gate; return await send(input); };

  const first = cursor.steer("s1", "one");
  await until(() => agent().runs[0]!.cancelled);
  const second = cursor.steer("s1", "two");
  release();

  assert.deepEqual(await first, { outcome: "delivered" });
  assert.deepEqual(await second, { outcome: "delivered" });
  assert.deepEqual(agent().sent, ["hello", "one"]);
  assert.deepEqual(agent().runs[1]!.steers, ["two"]);
});

test("a stop during the handoff ends the turn as interrupted and sends nothing", async () => {
  const { host: cursor, agent, events } = resumableHost([0], 2_000, 40);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  holdSteers(first);
  // The stopped run takes its time to answer the cancel; the owner stops the turn meanwhile.
  first.cancel = () => new Promise(() => undefined);
  const steer = cursor.steer("s1", "hello?");
  await until(() => events.some((event) => event.type === "session/notice"));

  await cursor.interrupt("s1");

  assert.deepEqual(await steer, { outcome: "resend" });
  assert.deepEqual(agent().sent, ["hello"]);
  assert.deepEqual(completions(events), [["turn-1", "interrupted", "run-1", undefined]]);
});

test("a stop returns even when the run does not answer its cancel, and the turn ends interrupted", async () => {
  const { host: cursor, agent, events } = resumableHost([0], 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.cancel = () => new Promise(() => undefined);

  await cursor.interrupt("s1");

  assert.equal(agent().resumes.length, 0, "a stop is not resumed");
  assert.deepEqual(completions(events), [["turn-1", "interrupted", "run-1", undefined]]);
});


// What the SDK ends a run with once its own reconnects run out (`transport_cap`): measured on
// omniml-a5, a run in a 110-minute AwaitShell whose stream was closed 11 times in 7 hours.
const ABORTED = "[aborted] aborted";
// What the run's result actually carries for that failure: the bare innermost cause. Measured on
// omniml-a5 (2026-12-30); the bracketed form above appears only in the SDK's log line.
const ABORTED_RESULT = "aborted";

// A lost wait follows some work: a run that produced nothing may not have saved its prompt.
const worked = (run: FakeRun): void => { run.push({ type: "thinking", text: "working" }); };

test("a run that drops after its SDK reconnects run out is resumed like any other dropped run", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 10_000);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);

  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED } });
  await tick();

  assert.equal(agent().resumes.length, 1, "not silent long enough to be a lost wait: resumed");
  assert.deepEqual(agent().sent, ["hello"]);
  agent().resumes[0]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-resumed-1", undefined]]);
});

test("a run that drops after a long silent wait is continued with a note, not resumed into the same wait", async () => {
  const { host: cursor, agent, events, said } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.push({ type: "tool_call", call_id: "c1", name: "shell", status: "completed" } as CursorStreamEvent);
  await tick(60);

  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().sent.length === 2);

  assert.equal(agent().resumes.length, 0, "a resume would start the lost wait over");
  assert.match(agent().sent[1]!, /^\[QiYan\] The connection to Cursor kept dropping while you waited/u);
  assert.match(agent().sent[1]!, /under 10 minutes/u);
  assert.match(said.join("\n"), /turn turn-1: the connection to Cursor kept dropping during a silent wait/u);
  assert.deepEqual(completions(events), [], "the turn goes on");

  agent().runs[1]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
});

test("a run that drops while a tool call of it is open is resumed: that wait is a visible one", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.push({ type: "tool_call", call_id: "c1", name: "shell", status: "running" } as CursorStreamEvent);
  await tick(60);

  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  assert.deepEqual(agent().sent, ["hello"]);
  agent().resumes[0]!.settle();
});

test("a failure that is not a dropped connection after a long silence fails the turn as before", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);
  await tick(60);

  agent().runs[0]!.settle({ status: "error", error: { message: "You have reached your usage limit" } });
  await tick();
  assert.deepEqual(agent().sent, ["hello"]);
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-1", { reason: "You have reached your usage limit" }]]);
});

test("a message waiting on a run lost in a silent wait goes with the note, and is delivered", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 10_000, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  const revert = revertSteers(first);
  await tick(60);

  const steer = cursor.steer("s1", "are you stuck?");
  await until(() => first.steers.length === 1);
  revert();
  await tick();
  first.settle({ status: "error", error: { message: ABORTED } });

  assert.deepEqual(await steer, { outcome: "delivered" });
  assert.equal(agent().sent.length, 2);
  assert.match(agent().sent[1]!, /^\[QiYan\] [^]*\n\nare you stuck\?$/u, "the note, then the owner's message, as one run");
  agent().runs[1]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
});

test("a busy run whose network goes away is resumed, however long the SDK retried before giving up", async () => {
  const { host: cursor, agent, reconnecting } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.push({ type: "thinking", text: "working" } as CursorStreamEvent);
  await tick();
  reconnecting();
  await tick(60);

  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  assert.deepEqual(agent().sent, ["hello"], "it was not waiting: nothing to tell it");
  agent().resumes[0]!.settle();
});

test("a silent run that reconnected long after it went quiet is still a lost wait", async () => {
  const { host: cursor, agent, reconnecting } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  await tick(60);
  reconnecting();
  await tick();

  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().sent.length === 2);
  assert.equal(agent().resumes.length, 0);
  agent().runs[1]!.settle();
});

test("a run that throws the drop after a long silent wait is continued with a note too", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  first.wait = async () => { throw new Error("Connection failed repeatedly"); };
  await tick(60);
  first.settle();

  await until(() => agent().sent.length === 2);
  assert.equal(agent().resumes.length, 0);
  agent().runs[1]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
  assert.equal(events.some((event) => event.type === "session/error"), false);
});

test("when Cursor will not start the continuation, the turn fails with the drop and a waiting message is handed back", async () => {
  const { host: cursor, agent, events, said } = resumableHost([0], undefined, 10_000, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  holdSteers(first);
  agent().send = async () => { throw new Error("agent is busy"); };
  await tick(60);
  const steer = cursor.steer("s1", "are you stuck?");
  await until(() => first.steers.length === 1);

  first.settle({ status: "error", error: { message: ABORTED } });

  assert.deepEqual(await steer, { outcome: "resend" });
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-1", {
    reason: `Cursor did not start a run to continue the turn after its connection kept dropping during a silent wait (${ABORTED})`,
  }]]);
  assert.match(said.join("\n"), /did not start a run to continue the turn after its silent wait was lost/u);
});

test("a stop during the continuation of a lost wait ends the turn as interrupted and sends nothing", async () => {
  const { host: cursor, agent, events } = resumableHost([0], 2_000, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  // The failed run takes its time to answer the cancel; the owner stops the turn meanwhile.
  first.cancel = () => new Promise(() => undefined);
  await tick(60);
  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => events.some((event) => event.type === "session/notice"));

  await cursor.interrupt("s1");
  await tick();
  assert.deepEqual(agent().sent, ["hello"]);
  assert.deepEqual(completions(events), [["turn-1", "interrupted", "run-1", undefined]]);
});

test("lost waits count toward the twenty recoveries a turn gets", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 10);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  for (let lost = 0; lost < 20; lost += 1) {
    worked(agent().runs[lost]!);
    await tick(20);
    agent().runs[lost]!.settle({ status: "error", error: { message: ABORTED } });
    await until(() => agent().runs.length === lost + 2);
  }
  worked(agent().runs[20]!);
  await tick(20);
  agent().runs[20]!.settle({ status: "error", error: { message: ABORTED } });
  await tick(20);

  assert.equal(agent().sent.length, 21, "no twenty-first continuation");
  assert.equal(agent().resumes.length, 0, "nor a resume past the bound");
  assert.deepEqual(completions(events).map((row) => (row as unknown[])[1]), ["failed"]);
});

test("a long silence after a reconnect the run recovered from is a lost wait", async () => {
  const { host: cursor, agent, reconnecting, connected } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  await tick();
  reconnecting();
  connected();
  await tick(60);
  reconnecting();
  await tick();

  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().sent.length === 2);
  assert.equal(agent().resumes.length, 0, "a lost wait, not a busy run");
  agent().runs[1]!.settle();
});

test("a run whose result says only \"aborted\" after a long silent wait is continued with a note", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);
  await tick(60);

  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED_RESULT } });
  await until(() => agent().sent.length === 2);
  assert.equal(agent().resumes.length, 0);
  assert.match(agent().sent[1]!, /^\[QiYan\] The connection to Cursor kept dropping/u);
  agent().runs[1]!.settle();
  await tick();
  assert.deepEqual(completions(events), [["turn-1", "completed", "run-1", undefined]]);
});

test("a run whose result says only \"aborted\" while busy is resumed", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 0, 10_000);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);

  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED_RESULT } });
  await until(() => agent().resumes.length === 1);
  assert.deepEqual(agent().sent, ["hello"]);
  agent().resumes[0]!.settle();
});

test("an error that merely mentions an abort is not taken for a dropped connection", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);
  await tick(60);

  agent().runs[0]!.settle({ status: "error", error: { message: "Tool call aborted by policy" } });
  await tick();
  assert.equal(agent().resumes.length, 0);
  assert.deepEqual(agent().sent, ["hello"]);
  assert.equal((completions(events)[0] as unknown[])[1], "failed");
});

// The SDK hands back every steer still pending before it reports how the run ended.
const revertSteers = (run: FakeRun): (() => void) => {
  const held: Array<(outcome: SteerAckOutcome) => void> = [];
  run.steer = (text: string) => { run.steers.push(text); return new Promise((resolve) => { held.push(resolve); }); };
  return () => { for (const resolve of held.splice(0)) resolve("revert_to_followup"); };
};
const toolCall = (id: string, status: string, name = "shell"): CursorStreamEvent => ({ type: "tool_call", call_id: id, name, status });

test("a steer handed back by a silent run that then fails otherwise, or goes on, is the owner's to resend", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 10_000, 30, { steerGraceMs: 40 });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  worked(first);
  const revert = revertSteers(first);
  await tick(60);
  const refused = cursor.steer("s1", "one");
  await until(() => first.steers.length === 1);
  revert();
  assert.deepEqual(await refused, { outcome: "resend" }, "the run went on");

  const steer = cursor.steer("s1", "two");
  await until(() => first.steers.length === 2);
  revert();
  first.settle({ status: "error", error: { message: "You have reached your usage limit" } });
  assert.deepEqual(await steer, { outcome: "resend" });
  assert.deepEqual(agent().sent, ["hello"]);
});

test("a run that produced nothing is resumed however long it was silent: its prompt may not be saved", async () => {
  const { host: cursor, agent } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  await tick(60);
  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  assert.deepEqual(agent().sent, ["hello"]);
  agent().resumes[0]!.settle();
});

test("short silences between reconnects do not add up to a lost wait", async () => {
  let now = 1_000_000;
  const { host: cursor, agent, reconnecting, connected } = resumableHost([0], undefined, 0, 600, { now: () => now });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);
  await tick();
  for (let i = 0; i < 3; i += 1) { now += 400; reconnecting(); connected(); }
  now += 400;
  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  assert.deepEqual(agent().sent, ["hello"]);
  agent().resumes[0]!.settle();
});

test("a long silence before the reconnects stays a lost wait through shorter ones after it", async () => {
  let now = 1_000_000;
  const { host: cursor, agent, reconnecting, connected } = resumableHost([0], undefined, 0, 600, { now: () => now });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  worked(agent().runs[0]!);
  await tick();
  now += 700; reconnecting(); connected();
  now += 100; reconnecting(); connected();
  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().sent.length === 2);
  agent().runs[1]!.settle();
});

test("a tool call open when the connection dropped stays open in the resumed run", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 20, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.push(toolCall("c1", "running", "task"));
  await tick();
  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  const resumed = agent().resumes[0]!;
  const revert = revertSteers(resumed);
  const steer = cursor.steer("s1", "status?");
  await tick(60);
  assert.equal(resumed.cancelled, false, "the subagent is a visible wait");
  assert.equal(events.filter((event) => event.type === "task/set").at(-1)!.tasks.length, 1);
  revert();
  resumed.settle({ status: "error", error: { message: ABORTED } });
  assert.deepEqual(await steer, { outcome: "resend" });
  await until(() => completions(events).length === 1);
  assert.deepEqual(agent().sent, ["hello"]);
  assert.equal(events.filter((event) => event.type === "task/set").at(-1)!.tasks.length, 0);
});

test("a carried tool call is forgotten once the resumed run moves on without it", async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.push(toolCall("c1", "running", "task"));
  await tick();
  agent().runs[0]!.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  worked(agent().resumes[0]!);
  await tick(60);
  assert.equal(events.filter((event) => event.type === "task/set").at(-1)!.tasks.length, 0);
  agent().resumes[0]!.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().sent.length === 2);
  agent().runs[1]!.settle();
});

test("tool calls a resumed run only replays do not count as progress", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const fail = (run: FakeRun): void => {
    run.push(toolCall("c1", "running", "updateTodos"));
    run.push(toolCall("c1", "completed", "updateTodos"));
    run.settle({ status: "error", error: UPLOAD_TIMEOUT });
  };
  fail(agent().runs[0]!);
  for (let i = 0; i < 2; i += 1) {
    await until(() => agent().resumes.length === i + 1);
    fail(agent().resumes[i]!);
  }
  await until(() => completions(events).length === 1);
  assert.equal(agent().resumes.length, 2);
});

test("a call that ends for the first time in a resumed run counts as progress", async () => {
  const { host: cursor, agent } = resumableHost([0]);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().runs[0]!.push(toolCall("c1", "running"));
  agent().runs[0]!.settle({ status: "error", error: UPLOAD_TIMEOUT });
  await until(() => agent().resumes.length === 1);
  agent().resumes[0]!.push(toolCall("c1", "completed"));
  agent().resumes[0]!.settle({ status: "error", error: UPLOAD_TIMEOUT });
  await until(() => agent().resumes.length === 2);
  agent().resumes[1]!.settle();
});

test("a finished call that runs again after a reconnect is open again", async () => {
  const { host: cursor, agent, reconnecting } = resumableHost([0], undefined, 0, 30);
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  const first = agent().runs[0]!;
  first.push(toolCall("c1", "running"));
  first.push(toolCall("c1", "completed"));
  await tick();
  reconnecting();
  first.push(toolCall("c1", "running"));
  await tick(60);
  first.settle({ status: "error", error: { message: ABORTED } });
  await until(() => agent().resumes.length === 1);
  agent().resumes[0]!.settle();
});

test("the continuation of a lost wait is recorded as part of the same turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-prompts-"));
  try {
    const { host: cursor, agent } = resumableHost([0], undefined, 10_000, 30, { promptLogRoot: root });
    await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
    await cursor.send("s1", "turn-1", "hello");
    const first = agent().runs[0]!;
    worked(first);
    holdSteers(first);
    agent().send = async (input) => {
      agent().sent.push(String(input));
      const run = new FakeRun({ status: "finished" }, "run-2");
      agent().runs.push(run);
      return run;
    };
    await tick(60);
    const steer = cursor.steer("s1", "and deploy");
    await until(() => first.steers.length === 1);
    first.settle({ status: "error", error: { message: ABORTED } });
    await steer;
    agent().runs[1]!.settle();
    const path = cursorPromptLogPath({ agentId: "agent-1", workspaceRef: "/w", root });
    let log = "";
    for (let tries = 0; tries < 50 && !log.includes("run-2"); tries += 1) { await tick(10); log = await readFile(path, "utf8").catch(() => ""); }
    const record = parsePromptLog(log).get("run-2");
    assert.deepEqual([record?.text, record?.continues], ["and deploy", true]);

    // An older turn with no record of its own must not be captioned with QiYan's note.
    const store: LocalAgentStoreLike = {
      runs: { list: async () => ({ items: [
        { runId: "run-0", turnNumber: 1, status: "finished", result: "Done." },
        { runId: "run-1", turnNumber: 2, status: "error" },
        { runId: "run-2", turnNumber: 3, status: "finished", result: "Done." },
      ] }) },
      runEvents: { list: async () => ({ items: [] }) },
    };
    const turns = await readAgentHistory(store, "agent-1", { prompts: parsePromptLog(log), transcript: [{ request: agent().sent[1]!, answer: "Done." }] });
    assert.deepEqual(turns.map((turn) => turn.id), ["run-0", "run-1"]);
    assert.equal(turns[0]!.items.some((item) => item.type === "userMessage"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// A checkpoint holding one goal of agent-1 (see goal.test.ts for the format).
function goalStore(status: number): LocalAgentStoreLike {
  const field = (no: number, text: string): number[] => [no * 8 + 2, text.length, ...Buffer.from(text)];
  const goal = [...field(1, "agent-1"), ...field(2, "734089b6-f43a-55a8-bcea-4c66e72a3bd6"), ...field(3, "ship"), 32, status];
  const blob = new Uint8Array([0x82, 0x02, goal.length, ...goal]);
  return {
    runs: { list: async () => ({ items: [] }) },
    runEvents: { list: async () => ({ items: [] }) },
    agents: { get: async () => ({ latestCheckpoint: { schemaVersion: 1, rootBlobId: "root" } }) },
    checkpoints: { get: async () => blob },
  };
}
const notInterrupted = async (): Promise<CursorRun> => {
  throw Object.assign(new Error("Agent agent-1 has no interrupted turn to resume."), { code: "resume_not_interrupted", isRetryable: false });
};

test("an active goal whose next lap dropped before saving anything is continued, within the resume limits", async () => {
  const { host: cursor, agent, events } = resumableHost([0, 0], undefined, undefined, undefined, { openStore: async () => goalStore(1) });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "hello");
  agent().resumeTurn = notInterrupted;
  for (let i = 0; i < 2; i += 1) {
    agent().runs[i]!.settle({ status: "error", error: { message: "HTTP 503", code: "unavailable" } });
    await until(() => agent().runs.length === i + 2);
    assert.match(agent().sent[i + 1]!, /^\[QiYan\] .*goal/u);
  }
  agent().runs[2]!.settle({ status: "error", error: { message: "HTTP 503", code: "unavailable" } });
  await until(() => completions(events).length === 1);
  assert.equal(agent().sent.length, 3);
  assert.deepEqual(completions(events), [["turn-1", "failed", "run-1", { reason: "HTTP 503" }]]);
});

for (const [what, status, prompt] of [["a paused goal", 2, "hello"], ["a goal being cleared", 1, "/goal clear\n\nThis is a goal command."]] as const) test(`${what} is not continued when there is nothing to resume`, async () => {
  const { host: cursor, agent, events } = resumableHost([0], undefined, undefined, undefined, { openStore: async () => goalStore(status) });
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", prompt);
  agent().resumeTurn = notInterrupted;
  agent().runs[0]!.settle({ status: "error", error: { message: "HTTP 503", code: "unavailable" } });
  await until(() => completions(events).length === 1);
  assert.deepEqual(agent().sent, [prompt]);
});

test("Cursor task details keep a late model paired with its description without exposing prompts", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "t", "go");
  const run = fake.agents[0]!.runs[0]!;
  const call = (id: string, args: object, status = "running") =>
    run.push({ type: "tool_call", name: "task", call_id: id, status, args });
  call("a", { description: "Review", prompt: "private" });
  call("b", { model: "second" });
  call("a", { model: "first" });
  call("a", { model: "first" });
  call("b", {}, "completed");
  await tick();
  const sets = events.filter(e => e.type === "task/set");
  assert.equal(sets.length, 4);
  assert.deepEqual(sets.at(-1)!.tasks.map(({ startedAt, ...rest }) => rest),
    [{ taskId: "a", description: "Review", model: "first" }]);
  run.settle();
});

test("an open task does not delay run.steer or pause the parent stream while Cursor decides", async () => {
  const { host: cursor, fake, events } = host();
  await cursor.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });
  await cursor.send("s1", "turn-1", "start");
  const run = fake.agents[0]!.runs[0]!;
  run.push({ type: "tool_call", call_id: "child", name: "task", status: "running", args: { description: "Review" } });
  await until(() => events.some(e => e.type === "task/set" && e.tasks.length === 1));
  let answer!: () => void;
  run.steer = (text) => new Promise(resolve => {
    run.steers.push(text);
    answer = () => resolve("complete_delivered");
  });
  const pending = cursor.steer("s1", "change plans");
  await until(() => run.steers.length === 1);
  run.push({ type: "assistant", message: { role: "assistant", content: "Progress" } });
  await until(() => events.some(e => e.type === "content/assistant"));
  assert.deepEqual(run.steers, ["change plans"]);
  assert.equal(run.cancelled, false);
  answer();
  assert.deepEqual(await pending, { outcome: "delivered" });
  run.settle();
});
