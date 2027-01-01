import assert from "node:assert/strict";
import test from "node:test";
import {
  cursorTranscriptPath, parseCursorTranscript, readAgentHistory, readTurnTrace, type LocalAgentStoreLike,
} from "../../src/cursor-host/history.ts";
import type { AppError } from "../../src/core/errors.ts";

// The SDK's local store keeps one `runs` row per turn and the SDK message stream in
// `runEvents`, as ordinary JSON. These are the shapes this host reads, observed from a real
// store on disk rather than guessed: a run event's payload is
// `{ schemaVersion, type: "sdk_message", agentId, runId, message: <SDKMessage> }`.
function sdkMessage(message: Record<string, unknown>, createdAt?: number): { payload: unknown; createdAt?: number } {
  return {
    payload: { schemaVersion: 1, type: "sdk_message", agentId: "agent-1", runId: "run-1", message },
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

// Models the real store: scoped to the WORKSPACE, filtering on `filter.agentIds`, and paging --
// `runs` 50 rows at a time with an opaque `nextCursor`, `runEvents` 100 at a time on
// `afterOffset`/`nextOffset`. Matching those defaults matters: a stub that returns everything in
// one page cannot see a reader that stops at the first one.
const RUNS_PAGE = 50;
const EVENTS_PAGE = 100;

type StoreRun = {
  runId: string;
  agentId?: string;
  turnNumber: number;
  status: string;
  result?: string | null;
  error?: string | null;
  resume?: string | null;
};

function store(
  runs: ReadonlyArray<StoreRun>,
  events: Record<string, Array<{ payload: unknown; createdAt?: number }>>,
): LocalAgentStoreLike {
  // Rows default to the agent under test, so a fixture says who owns a run only when that is the
  // point of the fixture.
  const rows = runs.map((run) => ({ agentId: "agent-1", ...run }));
  return {
    runs: { list: async (input) => {
      const ids = input?.filter?.agentIds;
      // An unrecognised or empty filter matches everything, exactly as the SDK's matcher does.
      // The SDK's matcher is `!filter.agentIds.includes(row.agentId)`, so a row with no agentId
      // is DROPPED by a set filter, not kept. The stub must not be laxer than the store it models.
      const matched = ids === undefined || ids.length === 0
        ? rows
        : rows.filter((run) => run.agentId !== undefined && ids.includes(run.agentId));
      const from = input?.filter?.cursor === undefined ? 0 : Number(input.filter.cursor);
      const page = matched.slice(from, from + (input?.filter?.limit ?? RUNS_PAGE));
      const end = from + page.length;
      return { items: page, ...(end >= matched.length ? {} : { nextCursor: String(end) }) };
    } },
    runEvents: { list: async ({ runId, afterOffset, limit }) => {
      const all = events[runId] ?? [];
      const from = afterOffset === undefined || afterOffset === null ? 0 : Number(afterOffset);
      const page = all.slice(from, from + (limit ?? EVENTS_PAGE));
      const end = from + page.length;
      return { items: page, ...(end >= all.length ? {} : { nextOffset: String(end) }) };
    } },
  };
}

test("a turn is read as the owner's question and the worker's final answer", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "what is it" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "forty" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "-two" }] } }),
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

  // `final_answer` even though the run ended in `error`: what a turn said before it failed is
  // what the owner needs, and the relay posts a final message only for that phase. The live
  // stream phases a failed turn the same way -- one shared predicate, `carriesFinalAnswer`.
  // Phasing it `response` was tried and it silenced the stored path entirely: this turn reports
  // `completed`, so the relay's "no final response" warning does not fire for it either. And it
  // then says it failed, even though it said something first: a turn abandoned after streaming
  // an answer otherwise reads as a worker that simply stopped.
  assert.deepEqual(history[0]!.items.map((item) => `${item.phase}:${item.text}`), [
    "request:go", "final_answer:No Git/development", "final_answer:This turn failed without a reported reason.",
  ]);
});

// The SAME boundary the live stream splits on. cursor-runtime closes an open message when a
// `content/tool` arrives; the store keeps those `tool_call` events beside the assistant parts,
// so a reload rebuilds the same three messages with the same ids. It has to: the ids are what
// the relay's delivery key and the final-message key are built from, and two views that split
// one turn differently would post the same answer to chat twice under two keys.
//
// Measured on a real stored run of 100 events: 44 assistant, 8 tool_call, 46 thinking.
test("a turn's narration is split into the messages its tool calls ended", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "Step three: here are both files." }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Narrating step one," }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: " then reading alpha.txt." }] } }),
        sdkMessage({ type: "tool_call", call_id: "call-1", name: "glob", status: "running" }),
        sdkMessage({ type: "tool_call", call_id: "call-1", name: "glob", status: "completed" }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Step two: reading beta.txt now." }] } }),
        sdkMessage({ type: "tool_call", call_id: "call-2", name: "read", status: "running" }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Step three: here are both files." }] } }),
      ],
    },
  ), "agent-1");

  // EVERY message is `final_answer`, not just the last: that phase is what the relay posts to
  // chat, and Cursor has no commentary -- all three are things the worker said to its owner.
  assert.deepEqual(history[0]!.items.map((item) => [item.id, item.text, item.phase]), [
    ["run-1:request", "go", "request"],
    ["run-1:0", "Narrating step one, then reading alpha.txt.", "final_answer"],
    ["run-1:1", "Step two: reading beta.txt now.", "final_answer"],
    ["run-1:2", "Step three: here are both files.", "final_answer"],
  ]);
});

// `result` is the LAST message, not the answer: measured against the run above it is exactly
// "Step three: here are both files." with the narration before it absent. Preferring it dropped
// everything the worker said before its closing sentence, so it is the fallback now -- for a
// run whose events are gone, where one message is better than none.
test("the recorded result is used only when the run's events are gone", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" }], { "run-1": [] },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => [item.id, item.text]), [["run-1:0", "forty-two"]]);
});

// A repeat frame of ONE call closes nothing, for the reason the live gate exists: the SDK
// reports each call at least twice, and measured on a real run it reported one `glob` call's
// "running" frame twice. Closing on every frame would cut the sentence between them in half.
test("a repeated frame of one call does not split the sentence between them", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: null }],
    {
      "run-1": [
        sdkMessage({ type: "tool_call", call_id: "call-1", name: "glob", status: "running" }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "One sentence" }] } }),
        sdkMessage({ type: "tool_call", call_id: "call-1", name: "glob", status: "running" }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: ", still one sentence." }] } }),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => item.text), ["One sentence, still one sentence."]);
});

// ERROR and EXPIRED are COMPLETED turns that ended badly, not interrupted ones: the owner's work
// was not cut short, it failed, and the text says so. Only a cancel is an interruption.
// The values are the SDK's own, LOWERCASE: `LocalAgentRunStatus = "queued" | "running" |
// "finished" | "error" | "cancelled" | "expired"` at
// `@cursor/sdk/dist/esm/store/local-agent-store.d.ts:5`. This test once used uppercase names
// borrowed from the cloud API's enum, so every turn read as "completed" — a cancelled turn, a
// running one, all of them — and the test agreed, because both sides were written from the same
// wrong assumption. The uppercase spellings stay covered because the host pins no SDK version.
// A STEER is recorded inside the run that was already running, so the turn's start is the one
// time it must NOT inherit: measured on a real worker, a 27-minute turn was steered 61 seconds
// in, and the owner's message claimed a moment from before they typed it. The panel sorts on
// that moment and reunites a pending message with its reloaded self only when the reloaded row
// is not older -- so the pending bubble never matched, and every message the owner steered in
// appeared twice.
test("a steered request carries the moment it was sent, not the turn's start", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "done" }],
    {
      "run-1": [
        sdkMessage({ type: "status", status: "RUNNING" }, 1000),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "and in my own folder" }] } }, 61_000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }, 95_000),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => [item.type, item.atMs]), [
    ["userMessage", 61_000],
    // And the answer carries the moment it FINISHED, so the two sort in the order they happened.
    ["agentMessage", 95_000],
  ]);
});

// The shape measured on a real goal worker: the owner's message, sent nine hours into a goal
// turn, was stored as a second `user` event inside that same run, and the goal's next
// "continue" prompt a minute later as a third. Only the first was read, so on reload the
// owner's message vanished while the worker's reply to it stayed.
test("every message the owner sent into a running turn is read, in the place it was sent", async () => {
  const say = (text: string, at: number) =>
    sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }, at);
  const user = (text: string, at: number) =>
    sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }, at);
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "running" }],
    {
      "run-1": [
        user("continue toward the goal", 1000),
        say("Executive summary so far.", 2000),
        sdkMessage({ type: "tool_call", call_id: "call-1", name: "shell", status: "running" }, 3000),
        user("any progress now?", 4000),
        say("Here is where everything stands.", 5000),
        sdkMessage({ type: "tool_call", call_id: "call-2", name: "shell", status: "running" }, 6000),
        user("<system_notification source=\"goal\">\nContinue working toward the active thread goal.", 7000),
        user("and print the numbers", 8000),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => [item.type, item.id, item.text, item.atMs]), [
    ["userMessage", "run-1:request", "continue toward the goal", 1000],
    ["agentMessage", "run-1:0", "Executive summary so far.", 2000],
    ["userMessage", "run-1:request:1", "any progress now?", 4000],
    // The answer ids are unchanged by the message between them: the live stream numbers them
    // the same way, so a reload must not renumber what is already on screen.
    ["agentMessage", "run-1:1", "Here is where everything stands.", 5000],
    // The goal's own "continue" notification is not something the owner said, and is left out.
    ["userMessage", "run-1:request:2", "and print the numbers", 8000],
  ]);
  assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.content), [
    [{ type: "text", text: "continue toward the goal" }],
    [{ type: "text", text: "any progress now?" }],
    [{ type: "text", text: "and print the numbers" }],
  ]);
});

const exchange = (role: "user" | "assistant", text: string) =>
  JSON.stringify({ role, message: { content: [{ type: "text", text: role === "user" ? `<user_query>${text}</user_query>` : text }] } });

// Measured on real workers: in every run holding more than one `user` event, the prompt that
// started the run was not stored at all, and the first `user` event came after work had begun.
// The transcript has the prompt, just before the first message sent mid-turn.
test("a run whose stream starts with work takes its prompt from the transcript, before its first steer", async () => {
  const transcript = parseCursorTranscript([
    exchange("user", "earlier question"), exchange("assistant", "earlier answer"),
    exchange("user", "start the training"), exchange("assistant", "On it."),
    exchange("user", "optimize it with any method"),
    exchange("user", "I will let you lead"), exchange("assistant", "Done: both arms launched."),
  ].join("\n"));
  const history = await readAgentHistory(store(
    [
      { runId: "run-0", turnNumber: 1, status: "finished", result: "earlier answer" },
      { runId: "run-1", turnNumber: 2, status: "finished", result: "Done: both arms launched." },
    ],
    {
      "run-1": [
        sdkMessage({ type: "status", status: "RUNNING" }, 1000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } }, 2000),
        sdkMessage({ type: "tool_call", call_id: "c1", name: "shell", status: "running" }, 2500),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "optimize it with any method" }] } }, 3000),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "I will let you lead" }] } }, 4000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done: both arms launched." }] } }, 5000),
      ],
    },
  ), "agent-1", { transcript });

  assert.deepEqual(history[1]!.items.map((item) => [item.id, item.text]), [
    // Not the steer, which is what the run's answer would have paired it with: the reply
    // follows the LAST mid-turn message in the transcript.
    ["run-1:request", "start the training"],
    ["run-1:0", "On it."],
    ["run-1:request:1", "optimize it with any method"],
    ["run-1:request:2", "I will let you lead"],
    ["run-1:1", "Done: both arms launched."],
  ]);
  assert.deepEqual(history[0]!.items.map((item) => item.text), ["earlier question", "earlier answer"]);
});

// A mid-turn message often has no answer of its own in the transcript, which is the shape the
// positional pass hands to an unanswered run. Claimed by the run that shows it, it cannot be.
test("a message sent mid-turn is not also handed to an unanswered run as its prompt", async () => {
  const transcript = parseCursorTranscript([
    exchange("user", "start"), exchange("assistant", "Working."),
    exchange("user", "a steer with no reply of its own"),
    exchange("user", "and another"), exchange("assistant", "All done."),
  ].join("\n"));
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "finished", result: "All done." },
      { runId: "run-2", turnNumber: 2, status: "cancelled", result: null },
    ],
    {
      "run-1": [
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Working." }] } }, 1000),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "a steer with no reply of its own" }] } }, 2000),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "and another" }] } }, 3000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All done." }] } }, 4000),
      ],
    },
  ), "agent-1", { transcript });

  assert.deepEqual(history[1]!.items.filter((item) => item.type === "userMessage"), []);
  assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.text),
    ["start", "a steer with no reply of its own", "and another"]);
});

// Measured on a goal run: five steers answered in nine minutes with no tool call between the
// answers, read back as ONE 25 KB reply below every steer -- while the live view showed it below
// the first. A user event Cursor took in ends the reply being written, on both paths.
test("a steer answered with no tool call in between splits the reply, and sits between the halves", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "running" }],
    {
      "run-1": [
        sentAt("what's our status", 1000),
        wrote("Status: phase 7", 2000),
        wrote(" is running.", 3000),
        sentAt("<system_notification source=\"goal\">\nContinue working toward the active thread goal.", 4000),
        wrote("Still running.", 5000),
        sentAt("what's the idea?", 6000),
        sdkMessage({ type: "thinking", text: "reading the question" }, 6500),
        wrote("The idea is full-vocab KL.", 7000),
      ],
    },
  ), "agent-1");
  assert.deepEqual(history[0]!.items.map((item) => [item.type, item.id, item.text]), [
    ["userMessage", "run-1:request", "what's our status"],
    ["agentMessage", "run-1:0", "Status: phase 7 is running."],
    // The goal's note is not shown, but it still ends the reply before it.
    ["agentMessage", "run-1:1", "Still running."],
    ["userMessage", "run-1:request:1", "what's the idea?"],
    ["agentMessage", "run-1:2", "The idea is full-vocab KL."],
  ]);
});

// The prompt is inferred from a position, so only where the position is certain. Both of these
// once captioned a turn with a real owner message that belonged elsewhere.
const wrote = (text: string, at: number) =>
  sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }, at);
const sentAt = (text: string, at: number) =>
  sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }, at);

test("a repeated message does not let a mid-turn run take another turn's prompt", async () => {
  // M got "check" mid-turn; S is a steer run of its own that ALSO said "check". The steer run
  // claims the first "check", which leaves M the second -- whose neighbour is N's prompt.
  const transcript = parseCursorTranscript([
    exchange("user", "run the job"),
    exchange("user", "check"), exchange("assistant", "RM"),
    exchange("user", "do B"), exchange("assistant", "RN"),
    exchange("user", "check"), exchange("assistant", "RS"),
  ].join("\n"));
  const history = await readAgentHistory(store(
    [
      { runId: "M", turnNumber: 1, status: "finished", result: "RM" },
      { runId: "N", turnNumber: 2, status: "finished", result: "RN" },
      { runId: "S", turnNumber: 3, status: "finished", result: "RS" },
    ],
    {
      M: [wrote("working", 1000), sentAt("check", 2000), wrote("RM", 3000)],
      N: [wrote("RN", 4000)],
      S: [sentAt("check", 5000), wrote("RS", 6000)],
    },
  ), "agent-1", { transcript });

  const owner = history.map((turn) => [turn.id, turn.items.filter((item) => item.type === "userMessage").map((item) => item.text)]);
  // M goes without a prompt rather than with N's, and N keeps its own.
  assert.deepEqual(owner, [["M", ["check"]], ["N", ["do B"]], ["S", ["check"]]]);
});

test("a first mid-turn message missing from the transcript leaves the prompt unknown, not a steer", async () => {
  const transcript = parseCursorTranscript([
    exchange("user", "start"),
    exchange("user", "look at this file"),
    exchange("user", "and then stop"), exchange("assistant", "RM"),
  ].join("\n"));
  const history = await readAgentHistory(store(
    [{ runId: "M", turnNumber: 1, status: "finished", result: "RM" }],
    { M: [wrote("working", 1000), sentAt("look at this file: /x", 2000), sentAt("and then stop", 3000), wrote("RM", 4000)] },
  ), "agent-1", { transcript });

  assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.text),
    ["look at this file: /x", "and then stop"]);
});

test("a run with its own prompt does not take the turn before's prompt by position", async () => {
  // G's stream holds its prompt -- the goal's notification -- which the transcript does not.
  const transcript = parseCursorTranscript([
    exchange("user", "Q"), exchange("assistant", "A"),
    exchange("user", "X"), exchange("assistant", "RG"),
  ].join("\n"));
  const history = await readAgentHistory(store(
    [
      { runId: "P", turnNumber: 1, status: "finished", result: "A" },
      { runId: "G", turnNumber: 2, status: "finished", result: "RG" },
    ],
    {
      P: [wrote("A", 1000)],
      G: [sentAt("<system_notification source=\"goal\">continue", 2000), wrote("working", 3000), sentAt("X", 4000), wrote("RG", 5000)],
    },
  ), "agent-1", { transcript });

  assert.deepEqual(history.map((turn) => [turn.id, turn.items.filter((item) => item.type === "userMessage").map((item) => item.text)]), [
    ["P", ["Q"]],
    ["G", ["<system_notification source=\"goal\">continue", "X"]],
  ]);
});

test("a message with no moment does not hold back the placement of the ones after it", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "running" }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } }, 1000),
        sdkMessage({ type: "tool_call", call_id: "c1", name: "shell", status: "running" }, 1500),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "untimed" }] } }),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "timed" }] } }, 2000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } }, 3000),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => item.text), ["go", "timed", "reply", "untimed"]);
});

// A request taken from Cursor's transcript rather than the run's own stream has no moment of
// its own, and must not be given one it did not have. It is also the request that STARTED the
// turn, so the turn's start -- which the panel falls back to -- is the right time for it.
test("a request matched out of the transcript is left without a moment of its own", async () => {
  const history = await readAgentHistory(
    store(
      [{ runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" }],
      { "run-1": [sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "forty-two" }] } }, 500)] },
    ),
    "agent-1",
    { transcript: [{ request: "what is it", answer: "forty-two" }] },
  );

  assert.deepEqual(history[0]!.items.map((item) => [item.type, item.text, item.atMs]), [
    ["userMessage", "what is it", undefined],
    ["agentMessage", "forty-two", 500],
  ]);
});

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
    // Phased `final_answer`, so the reason reaches CHAT and not only the panel. "Success or
    // failure, and if failure, the reason" is this project's rule, and a failed turn resolved
    // through the stored path has no other way to say it: it reports `completed`, so the
    // relay's warning does not fire.
    "request:go", "final_answer:This turn failed: model overloaded.",
  ]);
});

// The corner `endedBadly` governs: a run that is OVER, said nothing, and carries a status this
// host has never seen. It used to enumerate `error` and `expired`, so this came out as a
// completed turn with no final answer -- and the relay posts its "no final response" warning
// only for a turn that does NOT report completed, so the owner was told nothing at all. Every
// other unrecognised-status default here resolves toward delivering; this one now does too.
test("a run that ended in a word this host does not know still says it failed", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "timed_out", result: null, error: "upstream gave up" }], {},
  ), "agent-1");

  assert.equal(history[0]!.status, "completed");
  assert.deepEqual(history[0]!.items.map((item) => `${item.phase}:${item.text}`), [
    "final_answer:This turn failed: upstream gave up.",
  ]);
});

// And a run still RUNNING is not that: it has said nothing yet because it is not done, and
// annotating it would put a failure in the panel for a turn that is still working.
test("a running turn with nothing said yet is left empty, not called a failure", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "running", result: null }], {},
  ), "agent-1");

  assert.equal(history[0]!.status, "inProgress");
  assert.deepEqual(history[0]!.items, []);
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

// Cursor's run event stream records the agent's side of a turn and the run's ids, and -- on a
// real, measured store -- no user message at all: its message types are request, status,
// thinking, tool_call, assistant and usage, and `request` carries only ids. So the owner's own
// words were absent from every turn this reader built, and a reload rebuilt the web panel out
// of the worker's replies alone: every message the owner had sent vanished from the page.
//
// The prompts live in Cursor's own transcript instead, one JSON object per line.
const TRANSCRIPT = [
  { role: "user", message: { content: [{ type: "text", text: "<timestamp>Friday, Dec 4, 2026, 1:20 AM (UTC)</timestamp>\n<user_query>\nwhat is it\n</user_query>" }] } },
  { role: "assistant", message: { content: [{ type: "text", text: "**Weighing the question**\nThe user asks what it is." }] } },
  { role: "assistant", message: { content: [{ type: "text", text: "forty-two" }] } },
].map((entry) => JSON.stringify(entry)).join("\n");

test("the owner's words are taken from cursor's transcript, which is the only place they are", async () => {
  const transcript = parseCursorTranscript(TRANSCRIPT);
  // The envelope Cursor wraps a prompt in is not the owner's message: only what is inside
  // `<user_query>` is, and the reasoning entry before the reply is not an answer.
  // The stamp Cursor puts on the entry is kept, as the minute it names.
  assert.deepEqual(transcript, [{ request: "what is it", answer: "forty-two", atMs: Date.parse("2026-12-04T01:20:00Z") }]);

  const history = await readAgentHistory(
    store([{ runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" }], { "run-1": [] }),
    "agent-1",
    { transcript },
  );
  assert.deepEqual(history[0]!.items, [
    {
      type: "userMessage", id: "run-1:request", text: "what is it", phase: "request",
      content: [{ type: "text", text: "what is it" }],
    },
    { type: "agentMessage", id: "run-1:0", text: "forty-two", phase: "final_answer" },
  ]);
});

test("without the transcript the same turn loses the owner's message entirely", async () => {
  // The negative control for the test above: with the event stream a real store actually keeps,
  // the prompt has nowhere else to come from. If this ever starts carrying a user message, the
  // test above is passing for a reason other than the one it claims.
  const history = await readAgentHistory(
    store([{ runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" }], { "run-1": [] }),
    "agent-1",
  );
  assert.deepEqual(history[0]!.items.map((item) => item.type), ["agentMessage"]);
});

test("a run is paired with the exchange its own answer identifies, not the one in its position", async () => {
  // Measured on a real store: a cancelled first run leaves a run row and NO transcript entry,
  // so the second run is the first exchange. Counting would hand every turn the previous
  // owner's message.
  const transcript = parseCursorTranscript([
    { role: "user", message: { content: [{ type: "text", text: "<user_query>hi</user_query>" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "Hello." }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n"));

  const history = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "cancelled", result: "" },
    { runId: "run-2", turnNumber: 2, status: "finished", result: "Hello." },
  ], {}), "agent-1", { transcript });

  assert.equal(history[0]!.items.length, 0);
  assert.equal(history[1]!.items.find((item) => item.type === "userMessage")?.text, "hi");
});

test("an interrupted turn keeps the message the owner sent it, which no answer can identify", async () => {
  // Steering is the case this protects. Cursor records the steer's run with a LOWER turn number
  // than the run it interrupted, while the transcript keeps the interrupted prompt where the
  // owner typed it -- so the two lists disagree on order, and the abandoned prompt is reachable
  // only as the exchange that never got an answer.
  const transcript = parseCursorTranscript([
    { role: "user", message: { content: [{ type: "text", text: "<user_query>sleep 25 then say SLEPT</user_query>" }] } },
    { role: "user", message: { content: [{ type: "text", text: "<user_query>stop waiting, say REDIRECTED</user_query>" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "REDIRECTED" }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  assert.deepEqual(transcript.map((exchange) => exchange.answer), ["", "REDIRECTED"]);

  const history = await readAgentHistory(store([
    { runId: "run-steer", turnNumber: 1, status: "finished", result: "REDIRECTED" },
    { runId: "run-abandoned", turnNumber: 2, status: "cancelled", result: "" },
  ], {}), "agent-1", { transcript });

  assert.equal(history[0]!.items.find((item) => item.type === "userMessage")?.text, "stop waiting, say REDIRECTED");
  assert.equal(history[1]!.items.find((item) => item.type === "userMessage")?.text, "sleep 25 then say SLEPT");
});

test("a finished run whose answer matches nothing reports no request rather than someone else's", async () => {
  // The one failure that would be worse than the missing text this fixes: an answered turn that
  // did not match must not fall through to the unanswered-exchange pass and be handed a prompt
  // that belongs to a different turn.
  const transcript = parseCursorTranscript([
    { role: "user", message: { content: [{ type: "text", text: "<user_query>the abandoned one</user_query>" }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n"));

  const history = await readAgentHistory(
    store([{ runId: "run-1", turnNumber: 1, status: "finished", result: "an answer nothing in the transcript has" }], {}),
    "agent-1",
    { transcript },
  );
  assert.deepEqual(history[0]!.items.map((item) => item.type), ["agentMessage"]);
});

test("a torn last line costs that line, not the whole transcript", async () => {
  // Cursor appends to this file while a turn runs, so a read can land mid-write.
  const transcript = parseCursorTranscript(`${TRANSCRIPT}\n{"role":"user","mess`);
  // The stamp Cursor puts on the entry is kept, as the minute it names.
  assert.deepEqual(transcript, [{ request: "what is it", answer: "forty-two", atMs: Date.parse("2026-12-04T01:20:00Z") }]);
});

test("the transcript path sits beside the store's own root, not under it", () => {
  assert.equal(
    cursorTranscriptPath({
      agentId: "agent-1",
      workspaceRef: "/home/me/work",
      stateRoot: "/home/me/.cursor/projects/home-me-work/sdk-agent-store/0bad1dea",
    }),
    "/home/me/.cursor/projects/home-me-work/agent-transcripts/agent-1/agent-1.jsonl",
  );
});

const jsonl = (entries: ReadonlyArray<Record<string, unknown>>): string =>
  entries.map((entry) => JSON.stringify(entry)).join("\n");
const said = (role: string, text: string): Record<string, unknown> =>
  ({ role, message: { content: [{ type: "text", text }] } });
// An owner entry as Cursor writes it, stamped with the minute it was written.
const STAMP_BASE = Date.parse("2026-12-10T01:00:00Z");
const asked = (text: string, minute: number): Record<string, unknown> => said("user",
  `<timestamp>Thursday, Dec 10, 2026, 1:${String(minute).padStart(2, "0")} AM (UTC)</timestamp>\n<user_query>${text}</user_query>`);
const at = (minute: number, second = 0): number => STAMP_BASE + minute * 60_000 + second * 1_000;

test("an unanswered prompt is claimed only when the two lists line up exactly", async () => {
  // The pairing of unanswered runs to unanswered exchanges has no evidence of its own: it zips
  // two orders together. One cancelled run that left NO transcript entry -- the measured case --
  // shifts every later pairing by one, which would caption each abandoned turn with the next
  // owner's message. A gap the owner can see beats a prompt they cannot check.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>the interrupted one</user_query>"),
    said("user", "<user_query>steer: say REDIRECTED</user_query>"),
    said("assistant", "REDIRECTED"),
  ]));

  const history = await readAgentHistory(store([
    { runId: "run-gone", turnNumber: 1, status: "cancelled", result: "" },
    { runId: "run-steer", turnNumber: 2, status: "finished", result: "REDIRECTED" },
    { runId: "run-interrupted", turnNumber: 3, status: "cancelled", result: "" },
  ], {}), "agent-1", { transcript });

  assert.equal(history[1]!.items.find((item) => item.type === "userMessage")?.text, "steer: say REDIRECTED");
  // Two unanswered runs, one unanswered exchange: neither is guessed at.
  assert.equal(history[0]!.items.length, 0);
  assert.equal(history[2]!.items.length, 0);
});

test("a live prompt is never captioned onto an older cancelled turn", async () => {
  // A running turn has no result either, and its prompt is in the transcript already. Leaving it
  // out of the count did not help: the exchange stayed in the pool, so an older cancelled run
  // claimed the message the owner had just sent -- and the live stream showed it a second time
  // under the turn that really has it.
  const transcript = parseCursorTranscript(jsonl([
    asked("do the thing (live, still running)", 47),
  ]));

  const history = await readAgentHistory(store([
    { runId: "run-gone", turnNumber: 1, status: "cancelled", result: "", startedAt: at(30) },
    { runId: "run-live", turnNumber: 2, status: "running", result: "", startedAt: at(47, 9) },
  ] as never, {}), "agent-1", { transcript });

  assert.equal(history[0]!.items.length, 0, "the cancelled turn must not claim the live prompt");
  assert.deepEqual(history[1]!.items.map((item) => item.text), ["do the thing (live, still running)"],
    "the live turn shows its own prompt, and only it does");
});

// The panel's own copy of a message it sent dies with a panel switch or a refresh, so the turn
// the owner just started takes its prompt from the transcript -- the only place it is.
test("the running turn the owner just started shows the message that started it", async () => {
  const runs = [
    { runId: "run-0", turnNumber: 1, status: "finished", result: "an earlier answer", startedAt: at(10) },
    { runId: "run-live", turnNumber: 2, status: "running", result: "", startedAt: at(47, 9) },
  ];
  const transcript = parseCursorTranscript(jsonl([
    asked("an earlier question", 10), said("assistant", "an earlier answer"),
    asked("do the thing", 47),
  ]));
  const history = await readAgentHistory(store(runs as never, {}), "agent-1", { transcript });
  assert.deepEqual(history[1]!.items.map((item) => item.text), ["do the thing"]);

  // And still once the worker has begun answering, before the run has a result to match.
  const answering = parseCursorTranscript(jsonl([
    asked("an earlier question", 10), said("assistant", "an earlier answer"),
    asked("do the thing", 47), said("assistant", "working on it"),
  ]));
  const later = await readAgentHistory(store(runs as never, {}), "agent-1", { transcript: answering });
  assert.deepEqual(later[1]!.items.filter((item) => item.type === "userMessage").map((item) => item.text), ["do the thing"]);
  assert.deepEqual(later[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.text), ["an earlier question"]);

  // And after the goal's own continuation prompts, which Cursor writes as entries of their own.
  const continued = parseCursorTranscript(jsonl([
    asked("an earlier question", 10), said("assistant", "an earlier answer"),
    asked("do the thing", 47), said("assistant", "working on it"),
    said("user", "<timestamp>Thursday, Dec 10, 2026, 1:52 AM (UTC)</timestamp>"), said("assistant", "still on it"),
  ]));
  const goal = await readAgentHistory(store(runs as never, {}), "agent-1", { transcript: continued });
  assert.deepEqual(goal[1]!.items.filter((item) => item.type === "userMessage").map((item) => item.text), ["do the thing"]);
});

// The store can show a run as running before Cursor has written its prompt, and then the last
// message in the transcript is the PREVIOUS turn's -- whose run's answer, measured on real
// workers, often fails to match its transcript copy and so leaves that message unclaimed.
test("a running turn whose prompt is not written yet does not take the previous turn's message", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("the previous question", 40), said("assistant", "a copy that does not match the stored result"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-0", turnNumber: 1, status: "finished", result: "the stored result, with tags Cursor strips", startedAt: at(40, 5) },
    { runId: "run-live", turnNumber: 2, status: "running", result: "", startedAt: at(47, 9) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(history[1]!.items, []);
});

// Minute stamps cannot tell apart two runs started in the same minute.
test("a running turn started in the same minute as the one before it claims nothing", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("quick one", 47), said("assistant", "a copy that does not match"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-0", turnNumber: 1, status: "finished", result: "the stored result", startedAt: at(47, 1) },
    { runId: "run-live", turnNumber: 2, status: "running", result: "", startedAt: at(47, 40) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(history[1]!.items, []);
});

// Measured on a real worker: a stream that fails after the turn ended leaves the reply in the
// store and out of the transcript, whose exchange then ends on a thinking summary. Three turns
// in a row lost their prompt this way.
test("a turn whose reply never reached the transcript is paired with the message stamped when it started", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("an earlier question", 10), said("assistant", "an earlier answer"),
    asked("address my comments", 20), said("assistant", "**Refining Slide Eight**"),
    asked("is kl4 KL div?", 30), said("assistant", "**Clarifying kl4 Definition**"),
    asked("write a handoff doc", 59), said("assistant", "**Revising Handoff Details**"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-0", turnNumber: 1, status: "finished", result: "an earlier answer", startedAt: at(10, 30) },
    { runId: "run-1", turnNumber: 2, status: "finished", result: "Addressed your comment on slide 7.", startedAt: at(20, 4) },
    { runId: "run-2", turnNumber: 3, status: "finished", result: "Yes, kl4 is forward KL.", startedAt: at(30, 59) },
    // Sent at :59, started in the next minute.
    { runId: "run-3", turnNumber: 4, status: "finished", result: "Wrote HANDOFF.md.", startedAt: at(60, 2) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(history.map((turn) => turn.items.find((item) => item.type === "userMessage")?.text), [
    "an earlier question", "address my comments", "is kl4 KL div?", "write a handoff doc",
  ]);
});

test("a minute holding two messages, or two runs, pairs nothing by time", async () => {
  // Two messages in the run's minute: either could be its prompt.
  const twoMessages = parseCursorTranscript(jsonl([
    asked("first", 20), said("assistant", "**thinking**"),
    asked("second", 20), said("assistant", "**thinking**"),
  ]));
  const one = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "an answer in no exchange", startedAt: at(20, 30) },
  ] as never, {}), "agent-1", { transcript: twoMessages });
  assert.deepEqual(one[0]!.items.filter((item) => item.type === "userMessage"), []);

  // One message that fits two runs: it belongs to at most one of them, and nothing says which.
  const oneMessage = parseCursorTranscript(jsonl([asked("only one", 20), said("assistant", "**thinking**")]));
  const two = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "answer one", startedAt: at(20, 5) },
    { runId: "run-2", turnNumber: 2, status: "finished", result: "answer two", startedAt: at(21, 1) },
  ] as never, {}), "agent-1", { transcript: oneMessage });
  assert.deepEqual(two.map((turn) => turn.items.filter((item) => item.type === "userMessage").length), [0, 0]);

  // A running run counts as a claimant too: its prompt is placed by the pass for the live turn.
  const live = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "answer one", startedAt: at(20, 5) },
    { runId: "run-live", turnNumber: 2, status: "running", result: "", startedAt: at(20, 40) },
  ] as never, {}), "agent-1", { transcript: oneMessage });
  assert.deepEqual(live[0]!.items.filter((item) => item.type === "userMessage"), []);
});

// Measured: Cursor wrote one prompt twice, stamped in the same minute, for a single run.
test("two copies of one message in the run's minute still caption it, and both are used up", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("make a google slides deck", 42), asked("make a google slides deck", 42), said("assistant", "**Planning**"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "Built a 10-slide deck.", startedAt: at(42, 4) },
    // A later turn that went unanswered must not be handed the spare copy.
    { runId: "run-2", turnNumber: 2, status: "cancelled", result: "", startedAt: at(50) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(history.map((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.text)),
    [["make a google slides deck"], []]);
});

test("an unreadable prompt in the run's window stops the pairing", async () => {
  // The image-only prompt may be this run's own; the readable message beside it then belongs to
  // an earlier turn whose answer matched a mid-turn message instead.
  const transcript = parseCursorTranscript(jsonl([
    asked("an earlier prompt", 20), said("assistant", "**thinking**"),
    said("user", "<timestamp>Thursday, Dec 10, 2026, 1:21 AM (UTC)</timestamp>\n<user_query></user_query>"),
    said("assistant", "**looking at the image**"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "a reply the transcript never got", startedAt: at(21, 5) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage"), []);
});

test("a follow-up that waited in the queue is not given the last message sent while it waited", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("queued first", 15), asked("queued second", 29), said("assistant", "**thinking**"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "a lost reply", createdAt: at(15, 2), startedAt: at(30, 1) },
    { runId: "run-2", turnNumber: 2, status: "cancelled", result: "", createdAt: at(29, 3), startedAt: at(45) },
  ] as never, {}), "agent-1", { transcript });
  // Both messages fall in run-1's window, from queued to started, so time cannot tell which.
  assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage"), []);
});

test("pairing by time falls back to when the run was queued, and needs a clock", async () => {
  const transcript = parseCursorTranscript(jsonl([asked("no start time", 20), said("assistant", "**thinking**")]));
  const queuedOnly = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "a lost reply", createdAt: at(20, 9) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(queuedOnly[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.text), ["no start time"]);
  const noClock = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "a lost reply" },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(noClock[0]!.items.filter((item) => item.type === "userMessage"), []);
});

test("a message already paired by its answer is not paired again by time", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("matched by answer", 20), said("assistant", "the matching answer"),
    asked("lost its reply", 20), said("assistant", "**thinking**"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "the matching answer", startedAt: at(20, 1) },
    { runId: "run-2", turnNumber: 2, status: "finished", result: "a reply the transcript never got", startedAt: at(20, 40) },
  ] as never, {}), "agent-1", { transcript });
  assert.deepEqual(history.map((turn) => turn.items.find((item) => item.type === "userMessage")?.text),
    ["matched by answer", "lost its reply"]);
});

test("a running turn that is not the only one without an answer takes nothing", async () => {
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>first</user_query>"),
    said("user", "<user_query>second</user_query>"),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-a", turnNumber: 1, status: "running", result: "" },
    { runId: "run-b", turnNumber: 2, status: "running", result: "" },
  ], {}), "agent-1", { transcript });
  assert.deepEqual(history.map((turn) => turn.items.length), [0, 0]);
});

test("a steer that is still running captions nothing, because the two lists are inverted", async () => {
  // The counts agree here and the lists do not. Cursor records the steer's run with a LOWER
  // turn number than the run it interrupted -- and an earlier clock, so time does not break the
  // tie either -- while the transcript keeps the interrupted prompt where the owner typed it.
  // Pairing by position would caption the interrupted turn with the LIVE steer message, which
  // the stream is showing at that same moment under the turn that really has it.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>sleep 25 then say SLEPT</user_query>"),
    said("user", "<user_query>stop waiting, say REDIRECTED</user_query>"),
  ]));

  const history = await readAgentHistory(store([
    { runId: "run-steer-live", turnNumber: 2, status: "running", result: "" },
    { runId: "run-interrupted", turnNumber: 3, status: "cancelled", result: "" },
  ], {}), "agent-1", { transcript });

  assert.equal(history[1]!.items.length, 0, "the interrupted turn must not take the live steer message");
  assert.equal(history[0]!.items.length, 0);
});

test("and once the steer answers, the interrupted turn gets its own message back", async () => {
  // The gap above heals rather than persisting: the steer's answer identifies it by text, which
  // leaves the turn it interrupted as the only candidate for the only abandoned prompt.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>sleep 25 then say SLEPT</user_query>"),
    said("user", "<user_query>stop waiting, say REDIRECTED</user_query>"),
    said("assistant", "REDIRECTED"),
  ]));

  const history = await readAgentHistory(store([
    { runId: "run-steer", turnNumber: 2, status: "finished", result: "REDIRECTED" },
    { runId: "run-interrupted", turnNumber: 3, status: "cancelled", result: "" },
  ], {}), "agent-1", { transcript });

  assert.equal(history[0]!.items.find((item) => item.type === "userMessage")?.text, "stop waiting, say REDIRECTED");
  assert.equal(history[1]!.items.find((item) => item.type === "userMessage")?.text, "sleep 25 then say SLEPT");
});

test("an empty exchange cannot pad the counts into a false agreement", async () => {
  // The block Cursor writes itself sits BEFORE the owner's prompt, which is where the real file
  // on disk puts it. It has no request, so it can caption nothing -- but while it was counted,
  // it made two unanswered runs look like they matched two abandoned prompts, and the run that
  // left no transcript entry at all took the other run's message.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<agent_transcripts>a block nobody typed</agent_transcripts>"),
    said("user", "<user_query>the interrupted one</user_query>"),
  ]));
  assert.deepEqual(transcript.map((exchange) => exchange.request), ["", "the interrupted one"]);

  const history = await readAgentHistory(store([
    { runId: "run-interrupted", turnNumber: 1, status: "cancelled", result: "" },
    { runId: "run-gone", turnNumber: 2, status: "cancelled", result: "" },
  ], {}), "agent-1", { transcript });

  assert.equal(history[1]!.items.length, 0, "the run with no transcript entry must claim nothing");
  assert.equal(history[0]!.items.length, 0, "and with the counts disagreeing, neither is guessed at");
});

test("a block cursor wrote itself is not rendered as something the owner said", async () => {
  // Real data: a transcript on this machine carries a two-kilobyte `<agent_transcripts>` block
  // as a `user` entry, directly before the owner's actual question. `<user_query>` is what tells
  // the two apart, and every genuine prompt has one.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<agent_transcripts>\nsubagent output nobody typed\n</agent_transcripts>"),
    said("user", "<user_query>what did it say</user_query>"),
    said("assistant", "It said nothing."),
  ]));
  assert.deepEqual(transcript, [
    { request: "", answer: "" },
    { request: "what did it say", answer: "It said nothing." },
  ]);
});

test("a transcript that never uses user_query still yields the owner's words", () => {
  // The envelope-stripping fallback is kept for a Cursor that does not wrap prompts at all --
  // requiring the tag unconditionally would trade one silent emptiness for another.
  assert.deepEqual(parseCursorTranscript(jsonl([
    said("user", "<timestamp>Friday</timestamp>\nplain words"),
    said("assistant", "ok"),
  ])), [{ request: "plain words", answer: "ok" }]);
});

test("a prompt this reader cannot unwrap still ends the exchange before it", async () => {
  // An attachment-only prompt yields no text. Leaving its exchange open would file the reply to
  // it as the PREVIOUS exchange's answer, and the run holding that reply would then be captioned
  // with the previous owner's message.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>first question</user_query>"),
    said("assistant", "first answer"),
    { role: "user", message: { content: [{ type: "image", source: "a photo" }] } },
    said("assistant", "second answer"),
  ]));
  assert.deepEqual(transcript, [
    { request: "first question", answer: "first answer" },
    { request: "", answer: "second answer" },
  ]);

  const history = await readAgentHistory(store([
    { runId: "run-1", turnNumber: 1, status: "finished", result: "first answer" },
    { runId: "run-2", turnNumber: 2, status: "finished", result: "second answer" },
  ], {}), "agent-1", { transcript });
  assert.equal(history[0]!.items.find((item) => item.type === "userMessage")?.text, "first question");
  assert.equal(history[1]!.items.filter((item) => item.type === "userMessage").length, 0);
});

test("an exact answer wins over an earlier prefix of it", async () => {
  // Run order and transcript order diverge whenever a turn is steered, so the first candidate
  // from the pointer is not always the right one.
  const long = "The deployment finished and every health check came back green.";
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>the truncated one</user_query>"),
    said("assistant", long.slice(0, 40)),
    said("user", "<user_query>the whole one</user_query>"),
    said("assistant", long),
  ]));

  const history = await readAgentHistory(
    store([{ runId: "run-1", turnNumber: 1, status: "finished", result: long }], {}),
    "agent-1",
    { transcript },
  );
  assert.equal(history[0]!.items.find((item) => item.type === "userMessage")?.text, "the whole one");
});

test("a settled steer and the turn it interrupted do not trade messages", async () => {
  // The inversion belongs to STEERING, not to being in progress: Cursor files the steer's run
  // with a lower turn number than the run it interrupted, and that stays true after the steer
  // settles. A steer that ends without a matched answer -- stopped, errored, or finished with
  // no output -- is settled, unanswered and inverted, and pairing by position gave each turn
  // the OTHER turn's message. Both texts are real things the owner sent, so the panel would
  // have shown them nothing to notice.
  //
  // The steer names its own prompt in its event stream. Claiming it on that evidence takes the
  // inverted pair off both lists and leaves the interrupted turn alone with its own message.
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>sleep 25 then say SLEPT</user_query>"),
    said("user", "<user_query>stop waiting, say REDIRECTED</user_query>"),
  ]));

  const history = await readAgentHistory(store([
    { runId: "run-steer", turnNumber: 2, status: "cancelled", result: "" },
    { runId: "run-interrupted", turnNumber: 3, status: "cancelled", result: "" },
  ], {
    "run-steer": [sdkMessage({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "stop waiting, say REDIRECTED" }] },
    })],
  }), "agent-1", { transcript });

  assert.equal(history[0]!.items.find((item) => item.type === "userMessage")?.text, "stop waiting, say REDIRECTED");
  assert.equal(history[1]!.items.find((item) => item.type === "userMessage")?.text, "sleep 25 then say SLEPT");
});

test("without that evidence the same pair is declined rather than guessed at", async () => {
  // Pass 0 claims nothing when the run has no event stream to name its prompt with. Two
  // candidates then face two candidates, order is the half a count cannot check, and neither is
  // written. (The one real store of fifteen whose steer goes unclaimed declines by the COUNT
  // instead -- its exchange is missing from the transcript, so it is two against one.)
  const transcript = parseCursorTranscript(jsonl([
    said("user", "<user_query>sleep 25 then say SLEPT</user_query>"),
    said("user", "<user_query>stop waiting, say REDIRECTED</user_query>"),
  ]));

  const history = await readAgentHistory(store([
    { runId: "run-steer", turnNumber: 2, status: "cancelled", result: "" },
    { runId: "run-interrupted", turnNumber: 3, status: "cancelled", result: "" },
  ], {}), "agent-1", { transcript });

  assert.equal(history[0]!.items.length, 0);
  assert.equal(history[1]!.items.length, 0);
});

// COMPACTION IS A RUN. Measured against a real local agent: `summarize()` writes its own row to
// the store with the next `turnNumber`, status `finished`, and the summary text as its `result`
// (2698 characters on the run measured). A reader that did not tell it apart from a turn served
// the owner a wall of summary nobody had asked for, and -- worse -- served it as an
// `agentMessage`, which is not the evidence the compaction tool waits for, so every Cursor
// compaction ended in "completion is not yet confirmed" even when it had plainly happened.
//
// The discriminator is the stream: a summarize run's messages are `request, status, summary,
// summary, status`, with no `assistant` among them.
test("a compaction run is read as a context boundary, not as a turn with an answer", async () => {
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "finished", result: "forty-two" },
      { runId: "run-2", turnNumber: 2, status: "finished", result: "Summary:\n1. Primary Request" },
    ],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "what is it" }] } }),
      ],
      "run-2": [
        sdkMessage({ type: "request", agent_id: "agent-1" }),
        sdkMessage({ type: "summary", status: "running" }),
        sdkMessage({ type: "summary", status: "completed" }),
      ],
    },
  ), "agent-1");

  assert.equal(history.length, 2);
  // The boundary, under the item type the rest of QiYan means by it -- and carrying no text:
  // the summary is the compacted context, not something the worker said to its owner.
  assert.deepEqual(history[1]!.items, [
    { type: "contextCompaction", id: "run-2:compaction", text: "", phase: "completed" },
  ]);
  // Negative control: the summary text reaches the owner nowhere.
  assert.equal(
    history.some((turn) => turn.items.some((item) => item.text.includes("Summary:"))),
    false,
    "the summary is context, not a message",
  );
});

// A compaction has no prompt, and Cursor's transcript holds no exchange for it. Left in the
// pairing, it would be handed the next prompt in the file by the positional pass and shift every
// later turn's prompt by one -- the owner's second question captioning the compaction and their
// third question captioning the second turn.
test("a compaction run does not take the next prompt out of Cursor's transcript", async () => {
  const transcript = [
    { request: "first question", answer: "first answer" },
    { request: "second question", answer: "second answer" },
  ];
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "finished", result: "first answer" },
      { runId: "run-2", turnNumber: 2, status: "finished", result: "Summary: ..." },
      { runId: "run-3", turnNumber: 3, status: "finished", result: "second answer" },
    ],
    {
      "run-1": [sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "first answer" }] } })],
      "run-2": [sdkMessage({ type: "summary", status: "completed" })],
      "run-3": [sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "second answer" }] } })],
    },
  ), "agent-1", { transcript });

  assert.deepEqual(
    history.map((turn) => turn.items.map((item) => `${item.type}:${item.text}`)),
    [
      ["userMessage:first question", "agentMessage:first answer"],
      ["contextCompaction:"],
      ["userMessage:second question", "agentMessage:second answer"],
    ],
  );
});

// AN AUTOMATIC COMPACTION HAPPENS INSIDE A TURN. The SDK documents its `summary` message as
// "context compaction, from `agent.summarize()` or automatic compaction", and this host already
// relies on that: `CursorSession.project` reports an automatic compaction off the same message
// while an ordinary turn is streaming.
//
// So a `summary` message cannot by itself mean "this run is a compaction". A turn that
// auto-compacted halfway through carries `user, assistant, summary`, and reading it as a
// boundary would delete the owner's question and the worker's reply from the panel -- and leave
// the relay with a turn that said nothing to deliver.
test("a turn that compacted itself halfway through is still a turn", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "the answer" }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "the question" }] } }),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } }),
        sdkMessage({ type: "summary", status: "completed" }),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history[0]!.items.map((item) => `${item.type}:${item.text}`),
    ["userMessage:the question", "agentMessage:the answer"]);
});

// Measured on a real worker: thinking and 23 tool calls, a compaction partway through, and no
// text yet. Read as a boundary, it showed as a compaction divider and its prompt vanished.
test("a running turn that compacted before writing any text is still a turn, with its prompt", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("an earlier question", 10),
    said("assistant", "an earlier answer"),
    asked("let's create a plan", 47),
  ]));
  const history = await readAgentHistory(store(
    [
      { runId: "run-0", turnNumber: 1, status: "finished", result: "an earlier answer", startedAt: at(10) },
      { runId: "run-1", turnNumber: 2, status: "running", result: "", startedAt: at(47, 49) },
    ] as never,
    {
      "run-1": [
        sdkMessage({ type: "thinking", text: "planning" }),
        sdkMessage({ type: "tool_call", call_id: "c1", name: "shell", status: "completed" }),
        sdkMessage({ type: "summary", status: "running" }),
        sdkMessage({ type: "summary", status: "completed" }),
      ],
    },
  ), "agent-1", { transcript });

  assert.deepEqual(history[1]!.items.map((item) => `${item.type}:${item.text}`), ["userMessage:let's create a plan"]);
});

// A first run cancelled before it wrote anything stays in the store for good; it must not keep
// every later running turn from its prompt.
test("an old settled run without an answer does not keep the running turn from its prompt", async () => {
  const transcript = parseCursorTranscript(jsonl([
    asked("an earlier question", 10),
    said("assistant", "an earlier answer"),
    asked("set a slow watcher", 47),
  ]));
  const history = await readAgentHistory(store([
    { runId: "run-gone", turnNumber: 1, status: "cancelled", result: "", startedAt: at(1) },
    { runId: "run-0", turnNumber: 2, status: "finished", result: "an earlier answer", startedAt: at(10) },
    { runId: "run-live", turnNumber: 3, status: "running", result: "", startedAt: at(47, 40) },
  ] as never, {}), "agent-1", { transcript });

  assert.deepEqual(history[2]!.items.map((item) => item.text), ["set a slow watcher"]);
  assert.equal(history[0]!.items.length, 0);
});

// A FAILED SUMMARY IS NOT A BOUNDARY. `status: "error"` is documented as leaving the
// conversation unchanged, and the boundary is exactly what `compact_session` reads back as
// proof the command took effect: emitting one here would confirm a compaction that never
// happened -- and would go on confirming it, because the next compaction's evidence scan would
// find this item sitting in the suffix after its baseline.
test("a summarization that failed leaves no boundary behind", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: null }],
    {
      "run-1": [
        sdkMessage({ type: "request" }),
        sdkMessage({ type: "summary", status: "running" }),
        sdkMessage({ type: "summary", status: "error" }),
      ],
    },
  ), "agent-1");

  assert.equal(history.length, 1);
  assert.deepEqual(history[0]!.items, [], "a failed compaction is neither a boundary nor a turn");
});

// And it must not be captioned either: it has no prompt of its own, so the positional pass
// would hand it the owner's next question and caption a failed compaction with it.
test("a failed summarization does not take a prompt out of Cursor's transcript", async () => {
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "finished", result: null },
      { runId: "run-2", turnNumber: 2, status: "finished", result: "the answer" },
    ],
    {
      "run-1": [sdkMessage({ type: "summary", status: "error" })],
      "run-2": [sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } })],
    },
  ), "agent-1", { transcript: [{ request: "the question", answer: "the answer" }] });

  assert.deepEqual(history.map((turn) => turn.items.map((item) => `${item.type}:${item.text}`)),
    [[], ["userMessage:the question", "agentMessage:the answer"]]);
});

// Two Cursor workers in one project directory is ordinary, and the store they share is scoped to
// that directory, not to either of them. QiYan asked it for one agent's runs with a field the SDK
// does not have (`filter: { agentId }`); an unrecognised filter matches everything, so the panel
// of every worker showed every worker that had ever run there. Measured against @cursor/sdk
// 1.5.4: `{ agentIds: [id] }` returns that agent's run alone where `{ agentId: id }` returned both.
test("a worker's history holds only its own runs, not those of a neighbour in the same project", async () => {
  const seen: unknown[] = [];
  const shared = store(
    [
      { runId: "run-theirs", agentId: "agent-2", turnNumber: 1, status: "completed", result: "theirs" },
      { runId: "run-mine", agentId: "agent-1", turnNumber: 1, status: "completed", result: "mine" },
    ],
    {
      "run-mine": [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "my question" }] } })],
      "run-theirs": [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "their question" }] } })],
    },
  );
  const watched: LocalAgentStoreLike = {
    runs: { list: async (input) => { seen.push(input?.filter); return shared.runs.list(input); } },
    runEvents: shared.runEvents,
  };

  const history = await readAgentHistory(watched, "agent-1");

  assert.equal(history.length, 1);
  assert.equal(JSON.stringify(history).includes("my question"), true);
  assert.equal(JSON.stringify(history).includes("their"), false,
    "the neighbour's conversation reached this worker's history");
  // The query itself must be scoped, not just the result: filtering only after the fact would
  // leave the neighbour's rows eating this worker's page and truncating its own history.
  assert.deepEqual(seen, [{ agentIds: ["agent-1"] }]);
});

test("a history longer than one page is read whole, not cut off at the store's default", async () => {
  // `runs.list` serves 50 rows at a time. Stopping at the first page showed the owner a
  // conversation that ends mid-way with nothing saying why -- and in a shared directory, after
  // the neighbour's rows had already taken part of that page.
  const runs = Array.from({ length: 120 }, (_, index) => ({
    runId: `run-${index}`, turnNumber: index + 1, status: "completed", result: `answer ${index}`,
  }));
  const events = Object.fromEntries(runs.map((run, index) =>
    [run.runId, [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: `question ${index}` }] } })]]));

  const history = await readAgentHistory(store(runs, events), "agent-1");

  assert.equal(history.length, 120);
  assert.equal(JSON.stringify(history[119]!.items).includes("question 119"), true);
});

test("a turn longer than one event page keeps the whole answer", async () => {
  // Events page at 100, and a single answer arrives as hundreds of token deltas. The first page
  // is not the turn: `answerTexts` falls back to the deltas whenever a run has no `result`, which
  // is exactly the cancelled and failed turns where the text has no other source.
  const deltas = Array.from({ length: 260 }, (_, index) =>
    sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `${index} ` }] } }));
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "error", result: null, error: "cancelled" }],
    { "run-1": [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "long one" }] } }), ...deltas] },
  ), "agent-1");

  assert.equal(history.length, 1);
  const text = JSON.stringify(history[0]!.items);
  assert.equal(text.includes("long one"), true);
  // The LAST delta, past the first page of 100, has to be in the answer too.
  assert.equal(text.includes("259"), true, "the answer was cut off at the first page of events");
});

test("a store that attributes no run at all is still read rather than reported as empty", async () => {
  // A row with no agentId cannot be shown to be anyone's. The query is already scoped, so these
  // are kept: dropping them would answer "this worker has said nothing", which is the one answer
  // this reader refuses to invent.
  const history = await readAgentHistory({
    runs: { list: async () => ({ items: [{ runId: "run-1", turnNumber: 1, status: "completed", result: "answer" }] }) },
    runEvents: { list: async () => ({ items: [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "question" }] } })] }) },
  }, "agent-1");

  assert.equal(history.length, 1);
  assert.equal(JSON.stringify(history[0]!.items).includes("question"), true);
});

test("pages past a whole page of a neighbour's runs to reach its own", async () => {
  // The two defences must not cancel each other. The attribution filter exists for a store that
  // does NOT honour `agentIds`; under exactly that store, a first page of nothing but the
  // neighbour's runs must not end the walk -- or the worker's own turn, one page further on,
  // reads as "this worker has said nothing".
  const theirs = Array.from({ length: 50 }, (_, index) => ({
    runId: `run-theirs-${index}`, agentId: "agent-2", turnNumber: index + 1, status: "completed", result: "theirs",
  }));
  const mine = { runId: "run-mine", agentId: "agent-1", turnNumber: 51, status: "completed", result: "mine" };
  const rows = [...theirs, mine];
  const ignoresFilter: LocalAgentStoreLike = {
    // Ignores `agentIds` entirely, which is the case the backstop is for.
    runs: { list: async (input) => {
      const from = input?.filter?.cursor === undefined ? 0 : Number(input.filter.cursor);
      const page = rows.slice(from, from + 50);
      const end = from + page.length;
      return { items: page, ...(end >= rows.length ? {} : { nextCursor: String(end) }) };
    } },
    runEvents: { list: async ({ runId }) => ({ items: runId === "run-mine"
      ? [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "my question" }] } })]
      : [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "their question" }] } })] }) },
  };

  const history = await readAgentHistory(ignoresFilter, "agent-1");

  assert.equal(history.length, 1);
  assert.equal(JSON.stringify(history).includes("their"), false);
  assert.equal(JSON.stringify(history).includes("my question"), true);
});

test("a cursor that cycles ends the walk instead of paging forever", async () => {
  let calls = 0;
  const looping: LocalAgentStoreLike = {
    // A->B->A->B... with non-empty pages: only a record of the tokens already followed ends it.
    runs: { list: async (input) => {
      calls += 1;
      const at = input?.filter?.cursor;
      return {
        items: [{ runId: `run-${at ?? "start"}`, agentId: "agent-1", turnNumber: 1, status: "completed", result: "r" }],
        nextCursor: at === "a" ? "b" : "a",
      };
    } },
    runEvents: { list: async () => ({ items: [] }) },
  };

  await readAgentHistory(looping, "agent-1");

  assert.ok(calls <= 4, `the walk did not terminate: ${calls} pages read`);
});

// The reasoning trace, read back from the store on demand. Measured on a real 26-minute turn:
// 89 thinking events, 57 of them non-empty and every one carrying its own distinct header --
// "Gathering Information", "Locating SSH Access", "Submitting probe job". That is a navigable
// record of what the turn did, and Cursor keeps it permanently, so QiYan stores nothing.
test("a turn's reasoning is read back in order, with the moment of each entry", async () => {
  const entries = await readTurnTrace(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "done" }],
    {
      "run-1": [
        sdkMessage({ type: "thinking", text: "**Gathering Information**\n\nreading the skill" }, 4_000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "noise" }] } }, 5_000),
        sdkMessage({ type: "tool_call", call_id: "c1", name: "read", status: "running" }, 6_000),
        // An empty entry closes a thought rather than being one -- 32 of the 89 measured were
        // empty. They are not rows in a trace.
        sdkMessage({ type: "thinking", text: "   " }, 7_000),
        sdkMessage({ type: "thinking", text: "**Submitting probe job**" }, 8_000),
      ],
    },
  ), "agent-1", "run-1");

  assert.deepEqual(entries, [
    { text: "**Gathering Information**\n\nreading the skill", atMs: 4_000 },
    { text: "**Submitting probe job**", atMs: 8_000 },
  ]);
});

test("Cursor trace groups streamed fragments but keeps consecutive titled summaries distinct", async () => {
  const entries = await readTurnTrace(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished" }],
    { "run-1": ["Read", "ing", " ", "two files", "", "Comparing", " them.", "",
      "**First**\n\nOne", "**Second**\n\nTwo"].map((text, i) =>
      sdkMessage({ type: "thinking", text }, 4_000 + i * 100)) },
  ), "agent-1", "run-1");
  assert.deepEqual(entries, [
    { text: "Reading two files", atMs: 4_000 },
    { text: "Comparing them.", atMs: 4_500 },
    { text: "**First**\n\nOne", atMs: 4_800 },
    { text: "**Second**\n\nTwo", atMs: 4_900 },
  ]);
});

// A turn with no reasoning is an empty trace, not a failure. The panel says so rather than
// showing an error for a model that simply does not emit any.
test("a turn that recorded no reasoning reads as an empty trace", async () => {
  const entries = await readTurnTrace(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "done" }],
    { "run-1": [sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }, 1)] },
  ), "agent-1", "run-1");

  assert.deepEqual(entries, []);
});

// The store is opened per WORKSPACE, and two QiYan workers sharing a cwd share it -- that is
// why `listRuns` filters per row at all. The run id here comes from the caller, so this is the
// only place that can refuse one belonging to a neighbour.
test("a run that belongs to another worker is refused, not read", async () => {
  await assert.rejects(
    readTurnTrace(store(
      [{ runId: "run-1", agentId: "agent-2", turnNumber: 1, status: "finished", result: "done" }],
      { "run-1": [sdkMessage({ type: "thinking", text: "the neighbour's reasoning" }, 1)] },
    ), "agent-1", "run-1"),
    (error: AppError) => error.code === "THREAD_NOT_FOUND",
  );
});

// A missing run is REPORTED. Answering "this turn recorded no reasoning" for an id that does
// not resolve states something false about a trace that may well exist.
test("a run id that resolves to nothing is reported rather than read as silence", async () => {
  await assert.rejects(
    readTurnTrace(store([{ runId: "run-1", turnNumber: 1, status: "finished" }], {}), "agent-1", "run-missing"),
    (error: AppError) => error.code === "THREAD_NOT_FOUND",
  );
});

// The reason is posted to chat, so it is one line and bounded, however much the SDK said.
test("a failure's reason reaches chat as one bounded line", async () => {
  const { failureText } = await import("../../src/cursor-host/terminal.ts");
  assert.equal(failureText("connection\n  stalled.  "), "This turn failed: connection stalled.");
  assert.equal(failureText(undefined, true), "This turn expired before it finished.");
  const long = failureText("x".repeat(2_000));
  assert(long.length < 600 && long.endsWith("…."), long.slice(-10));
});

// The runtime stamps the nth stored steer with the nth send id it sent, so the stored numbering
// must be arrival order. Placement moves a steer with no moment to the end of the turn; its NUMBER
// must not move with it, or two steers trade send ids and each pending bubble pairs with the
// other's text.
test("steers keep their arrival numbers when placement reorders them", async () => {
  const history = await readAgentHistory(store(
    [{ runId: "run-1", turnNumber: 1, status: "finished", result: "Done." }],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "start" }] } }, 1000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Working." }] } }, 2000),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "first steer, no moment" }] } }),
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "second steer" }] } }, 3000),
        sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }, 4000),
      ],
    },
  ), "agent-1");
  const steers = history[0]!.items.filter((item) => item.type === "userMessage" && item.id !== "run-1:request")
    .map((item) => [item.id, item.text]);
  assert.deepEqual(steers.sort(), [
    ["run-1:request:1", "first steer, no moment"],
    ["run-1:request:2", "second steer"],
  ]);
});

// A turn whose connection to Cursor dropped is resumed by the host as a new run, which the store
// files as a run of its own: new id, next turn number, no prompt, `resume` of kind "resume"
// (measured on a real local agent). It is the same conversation turn, so it is read as one.
const said1 = (text: string) => sdkMessage({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const thought = (text: string) => sdkMessage({ type: "thinking", text });
const turnKind = JSON.stringify({ kind: "turn", needs: [], start: "" });
const resumeKind = JSON.stringify({ kind: "resume", needs: [], start: "abc" });

test("a run that resumed a dropped turn is read as part of that turn, which ends the way the resume did", async () => {
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "error", error: "Stream closed with error code NGHTTP2_INTERNAL_ERROR", resume: turnKind },
      { runId: "run-2", turnNumber: 2, status: "finished", resume: resumeKind },
      { runId: "run-3", turnNumber: 3, status: "finished", resume: turnKind },
    ],
    {
      "run-1": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "do it" }] } }),
        said1("step one"),
        sdkMessage({ type: "tool_call", call_id: "t1", name: "shell", status: "running" }),
        said1("step two"),
      ],
      "run-2": [said1("step three, done")],
      "run-3": [
        sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "next" }] } }),
        said1("ok"),
      ],
    },
  ), "agent-1");

  assert.deepEqual(history.map((turn) => [turn.id, turn.status]), [["run-1", "completed"], ["run-3", "completed"]]);
  // Numbered on across the drop, and no "This turn failed" from the run that was then resumed.
  assert.deepEqual(history[0]!.items.map((item) => [item.id, item.phase, item.text]), [
    ["run-1:request", "request", "do it"],
    ["run-1:0", "final_answer", "step one"],
    ["run-1:1", "final_answer", "step two"],
    ["run-1:2", "final_answer", "step three, done"],
  ]);
});

test("a resumed turn that failed again says so once, under the turn's own id", async () => {
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "error", error: "Stream closed", resume: turnKind },
      { runId: "run-2", turnNumber: 2, status: "error", error: "Stream closed again", resume: resumeKind },
    ],
    {
      "run-1": [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "do it" }] } }), said1("partial")],
      "run-2": [said1("more")],
    },
  ), "agent-1");

  assert.equal(history.length, 1);
  assert.deepEqual(history[0]!.items.map((item) => item.id), ["run-1:request", "run-1:0", "run-1:1", "run-1:failure"]);
  assert.match(history[0]!.items.at(-1)!.text, /Stream closed again/u);
});

test("a resume record that does not parse is read as an ordinary turn", async () => {
  const history = await readAgentHistory(store(
    [
      { runId: "run-1", turnNumber: 1, status: "finished", resume: turnKind },
      { runId: "run-2", turnNumber: 2, status: "finished", resume: "not json" },
    ],
    { "run-1": [said1("a")], "run-2": [said1("b")] },
  ), "agent-1");
  assert.deepEqual(history.map((turn) => turn.id), ["run-1", "run-2"]);
});

test("a resumed turn's trace includes the reasoning of the run that resumed it", async () => {
  const entries = await readTurnTrace(store(
    [
      { runId: "run-1", turnNumber: 1, status: "error", resume: turnKind },
      { runId: "run-2", turnNumber: 2, status: "finished", resume: resumeKind },
      { runId: "run-3", turnNumber: 3, status: "finished", resume: turnKind },
    ],
    { "run-1": [thought("before the drop")], "run-2": [thought("after the drop")], "run-3": [thought("another turn")] },
  ), "agent-1", "run-1");
  assert.deepEqual(entries.map((entry) => entry.text), ["before the drop", "after the drop"]);
});

// QiYan's own record of each run's prompt (`prompt-log.ts`). Measured on a real worker: once its
// final checkpoints started failing, Cursor's transcript stopped taking new messages, and after a
// restart the panel showed the replies with none of the owner's messages above them.
test("a run's recorded prompt is the owner's message when the transcript never got it", async () => {
  const history = await readAgentHistory(
    store([{ runId: "run-1", turnNumber: 1, status: "finished", result: "v8 looks good." }], { "run-1": [] }),
    "agent-1",
    { transcript: [], prompts: new Map([["run-1", { text: "is v8 showing good signal?", atMs: 1_000 }]]) },
  );
  assert.deepEqual(history[0]!.items, [
    {
      type: "userMessage", id: "run-1:request", text: "is v8 showing good signal?", phase: "request",
      content: [{ type: "text", text: "is v8 showing good signal?" }], atMs: 1_000,
    },
    { type: "agentMessage", id: "run-1:0", text: "v8 looks good.", phase: "final_answer" },
  ]);
});

test("a recorded prompt claims its transcript exchange, which settles the pairing of the run beside it", async () => {
  // Two runs started in one minute, two stamped messages in that minute, neither answered in the
  // transcript: by the minute alone either run could own either message, so neither is paired.
  // Once run-1's own record claims "first", "second" is the only one left for run-2.
  const stamped = (text: string) => JSON.stringify({ role: "user", message: { content: [{ type: "text",
    text: `<timestamp>Friday, Dec 4, 2026, 1:20 AM (UTC)</timestamp>\n<user_query>\n${text}\n</user_query>` }] } });
  const transcript = parseCursorTranscript([stamped("first"), stamped("second")].join("\n"));
  const at = Date.parse("2026-12-04T01:20:10Z");
  const runs = [
    { runId: "run-1", turnNumber: 1, status: "finished", result: "one", createdAt: at, startedAt: at },
    { runId: "run-2", turnNumber: 2, status: "finished", result: "two", createdAt: at, startedAt: at },
  ] as unknown as StoreRun[];
  const asked = async (prompts?: Map<string, { text: string }>) => (await readAgentHistory(
    store(runs, { "run-1": [], "run-2": [] }), "agent-1", { transcript, ...(prompts ? { prompts } : {}) },
  )).map((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.text));
  assert.deepEqual(await asked(), [[], []]);
  assert.deepEqual(await asked(new Map([["run-1", { text: "first", atMs: at }]])), [["first"], ["second"]]);
});

test("a recorded prompt does not claim an older turn's message that has the same words", async () => {
  // The owner said "check" on Dec 4 (run-1, answered in the transcript by its result's text being
  // absent, so only the minute pairs it) and again on Dec 6 (run-2, recorded, its own entry never
  // written). By text alone run-2's record would claim Dec 4's "check" and leave run-1 bare.
  const entry = (stamp: string, text: string) => JSON.stringify({ role: "user", message: { content: [{ type: "text",
    text: `<timestamp>${stamp}</timestamp>\n<user_query>\n${text}\n</user_query>` }] } });
  const transcript = parseCursorTranscript([entry("Friday, Dec 4, 2026, 1:20 AM (UTC)", "check")].join("\n"));
  const first = Date.parse("2026-12-04T01:20:10Z");
  const second = Date.parse("2026-12-06T09:00:10Z");
  const runs = [
    { runId: "run-1", turnNumber: 1, status: "finished", result: "one", createdAt: first, startedAt: first },
    { runId: "run-2", turnNumber: 2, status: "finished", result: "two", createdAt: second, startedAt: second },
  ] as unknown as StoreRun[];
  const history = await readAgentHistory(store(runs, { "run-1": [], "run-2": [] }), "agent-1", {
    transcript, prompts: new Map([["run-2", { text: "check", atMs: second }]]),
  });
  assert.deepEqual(history.map((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.text)),
    [["check"], ["check"]]);
});

test("the run's own stream still wins over a recorded prompt, and a goal note is not shown as one", async () => {
  const history = await readAgentHistory(
    store([
      { runId: "run-1", turnNumber: 1, status: "finished", result: "ok" },
      { runId: "run-2", turnNumber: 2, status: "finished", result: "working" },
    ], {
      "run-1": [sdkMessage({ type: "user", message: { role: "user", content: [{ type: "text", text: "from the stream" }] } })],
      "run-2": [],
    }),
    "agent-1",
    { transcript: [], prompts: new Map([
      ["run-1", { text: "from the log" }],
      ["run-2", { text: "<system_notification source=\"goal\">\nContinue working toward the active thread goal." }],
    ]) },
  );
  assert.deepEqual(history[0]!.items.filter((item) => item.type === "userMessage").map((item) => item.text), ["from the stream"]);
  assert.deepEqual(history[1]!.items.map((item) => item.type), ["agentMessage"]);
});

test("a recorded run whose entry is written late still competes for it, so no other turn takes it", async () => {
  // run-1: an older cancelled run whose transcript entry was lost. run-2: a queued steer recorded
  // when it was sent (01:10) and written to the transcript only when its run started (01:20),
  // then cancelled. Its entry is too far from the send to be claimed by the record, so the record
  // only captions run-2; were run-2 taken out of the pairing, the positional pass would hand its
  // entry to run-1, a message the owner never sent that turn.
  const entry = JSON.stringify({ role: "user", message: { content: [{ type: "text",
    text: "<timestamp>Friday, Dec 4, 2026, 1:20 AM (UTC)</timestamp>\n<user_query>\nB's message\n</user_query>" }] } });
  const at = (iso: string) => Date.parse(iso);
  const runs = [
    { runId: "run-1", turnNumber: 1, status: "cancelled", result: "", createdAt: at("2026-12-04T01:00:00Z"), startedAt: at("2026-12-04T01:00:00Z") },
    { runId: "run-2", turnNumber: 2, status: "cancelled", result: "", createdAt: at("2026-12-04T01:10:00Z"), startedAt: at("2026-12-04T01:20:00Z") },
  ] as unknown as StoreRun[];
  const history = await readAgentHistory(store(runs, { "run-1": [], "run-2": [] }), "agent-1", {
    transcript: parseCursorTranscript(entry),
    prompts: new Map([["run-2", { text: "B's message", atMs: at("2026-12-04T01:10:00Z") }]]),
  });
  assert.deepEqual(history.map((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.text)),
    [[], ["B's message"]]);
});
