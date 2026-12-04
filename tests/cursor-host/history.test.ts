import assert from "node:assert/strict";
import test from "node:test";
import { readAgentHistory, type LocalAgentStoreLike } from "../../src/cursor-host/history.ts";
import type { AppError } from "../../src/core/errors.ts";

// The SDK's local store keeps one `runs` row per turn and the SDK message stream in
// `runEvents`, as ordinary JSON. These are the shapes this host reads, observed from a real
// store on disk rather than guessed: a run event's payload is
// `{ schemaVersion, type: "sdk_message", agentId, runId, message: <SDKMessage> }`.
function sdkMessage(message: Record<string, unknown>): { payload: unknown } {
  return { payload: { schemaVersion: 1, type: "sdk_message", agentId: "agent-1", runId: "run-1", message } };
}

function store(
  runs: ReadonlyArray<{ runId: string; turnNumber: number; status: string; result?: string | null; error?: string | null }>,
  events: Record<string, Array<{ payload: unknown }>>,
): LocalAgentStoreLike {
  return {
    runs: { list: async () => ({ items: runs }) },
    runEvents: { list: async ({ runId }) => ({ items: events[runId] ?? [] }) },
  };
}

test("a turn is read as the owner's question and the worker's final answer", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "what is it" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "thinking" }] } }),
      ],
    },
  ), "agent-1");

  assert.equal(history.length, 1);
  assert.equal(history[0]!.status, "completed");
  // The user message carries `content` as typed parts, because that is what the conversation
  // reader reads; a bare `text` field on a user message is dropped without a word.
  assert.deepEqual(history[0]!.items, [
    {
      type: "userMessage", id: "run-1:request", text: "what is it", phase: "request",
      content: [{ type: "text", text: "what is it" }],
    },
    { type: "agentMessage", id: "run-1:0", text: "forty-two", phase: "final_answer" },
  ]);
});

// A run that ended without a result still said things. Reporting nothing would be a transcript
// that lies by omission.
//
// The streamed parts are TOKEN-LEVEL DELTAS, not messages, measured against a real stored run:
// one short answer arrived as 66 parts, among them `"/de"` followed by `"velovement"`-style
// fragments that are plainly halves of a word. This test used to assert one transcript item per
// part, so it agreed with a reader that turned a one-sentence answer into 66 messages of a word
// each -- which is exactly what the owner saw in the panel. The fragments CONCATENATE.
test("a run with no result joins the streamed deltas into the one message they spell", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "error", result: null }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "No" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " Git/de" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "velopment" }] } }),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => `${item.phase}:${item.text}`), [
    "request:go", "final_answer:No Git/development",
  ]);
});

// ERROR and EXPIRED are COMPLETED turns that ended badly, not interrupted ones: the owner's work
// was not cut short, it failed, and the text says so. Only a cancel is an interruption.
// The values are the SDK's own, LOWERCASE: `LocalAgentRunStatus = "queued" | "running" |
// "finished" | "error" | "cancelled" | "expired"` at
// `@cursor/sdk/dist/esm/store/local-agent-store.d.ts:5`. This test once used uppercase names
// borrowed from the cloud API's enum, so every turn read as "completed" — a cancelled turn, a
// running one, all of them — and the test agreed, because both sides were written from the same
// wrong assumption. The uppercase spellings stay covered because the host pins no SDK version.
test("a run's status maps to the terminal the owner acts on", async () => {
  const cases: Array<[string, string]> = [
    ["finished", "completed"], ["error", "completed"], ["expired", "completed"],
    ["cancelled", "interrupted"], ["running", "inProgress"], ["queued", "inProgress"],
    ["FINISHED", "completed"], ["CANCELLED", "interrupted"], ["RUNNING", "inProgress"],
  ];
  for (const [status, expected] of cases) {
    const history = await readAgentHistory(store([{ runId: "r", turnNumber: 1, status }], {}), "agent-1");
    assert.equal(history[0]!.status, expected, `${status} should read as ${expected}`);
  }
});

test("turns are ordered by their own turn number, not by what the store returned", async () => {
  const history = await readAgentHistory(store(
    [
      { runId: "run-3", turnNumber: 3, status: "finished", result: "third" },
      { runId: "run-1", turnNumber: 1, status: "finished", result: "first" },
      { runId: "run-2", turnNumber: 2, status: "finished", result: "second" },
    ],
    {},
  ), "agent-1");
  assert.deepEqual(history.map((turn) => turn.id), ["run-1", "run-2", "run-3"]);
});

// "This worker has said nothing" and "QiYan could not read its history" are different answers.
test("a store that cannot be read is reported, never read as an empty conversation", async () => {
  const broken: LocalAgentStoreLike = {
    runs: { list: async () => { throw new Error("database is locked"); } },
    runEvents: { list: async () => ({ items: [] }) },
  };
  await assert.rejects(
    () => readAgentHistory(broken, "agent-1"),
    (error: AppError) => error.code === "OPERATION_FAILED" && /unreadable/u.test(error.message),
  );
});

// A turn QiYan calls "completed" that carries no answer renders as the owner's question and
// silence. "Success or failure, and if failure, the reason" is this project's rule; the store
// carries the reason on `LocalAgentRunDocument.error`.
test("a failed turn says so instead of rendering as silence", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "error", result: null, error: "model overloaded" }],
    { "run-1": [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } })] },
  ), "agent-1");

  assert.equal(history[0]!.status, "completed");
  assert.deepEqual(history[0]!.items.map((item) => `${item.phase}:${item.text}`), [
    "request:go", "final_answer:This turn failed: model overloaded.",
  ]);
});

test("a failure with no recorded reason still says that it failed", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "e", turnNumber: 1, status: "expired", result: null }], {},
  ), "agent-1");
  assert.match(history[0]!.items.at(-1)!.text, /expired before it finished/u);
});

// The run's own clocks. Dropping them was not cosmetic: the panel sorts on them, a missing time
// reads as 0, and every stored turn therefore sorted ABOVE every live message -- the owner saw
// the whole conversation duplicated in a block at the top of the panel.
test("a turn carries the run's own start and end times", async () => {
  const history = await readAgentHistory(store(
    [{
      runId: "run-1", turnNumber: 1, status: "finished", result: "done",
      createdAt: 1796338461640, startedAt: 1796338611829, endedAt: 1796338622663, updatedAt: 1796338622663,
    } as never],
    {},
  ), "agent-1");

  assert.equal(history[0]!.startedAt, 1796338611829);
  assert.equal(history[0]!.completedAt, 1796338622663);
});

// A run that was queued and never started still has `createdAt`, and placing it by that beats
// placing it at the beginning of time.
test("a run that never started is placed by when it was queued", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "r", turnNumber: 1, status: "queued", createdAt: 1796338461640 } as never], {},
  ), "agent-1");

  assert.equal(history[0]!.startedAt, 1796338461640);
  assert.equal(history[0]!.completedAt, 1796338461640);
});

// Absent must stay ABSENT rather than becoming 0: the reader treats 0 as "sorts before
// everything", which is the bug this is here to prevent reintroducing.
test("a store that reports no times leaves them unset, not zero", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "r", turnNumber: 1, status: "finished", result: "x", createdAt: 0, startedAt: null } as never], {},
  ), "agent-1");

  assert.equal(history[0]!.startedAt, undefined);
  assert.equal(history[0]!.completedAt, undefined);
});

// A turn that simply has nothing to show is NOT a failure, and must not grow invented text.
test("a successful turn with no output is left empty, not annotated", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "q", turnNumber: 1, status: "finished", result: null }], {},
  ), "agent-1");
  assert.deepEqual(history[0]!.items, []);
});
