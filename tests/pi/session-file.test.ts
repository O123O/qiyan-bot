import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  activeBranch, findSessionFile, goalOf, hasLiveSchedule, listSessions, parseSessionText, readSessionEntries, sessionDir, traceOf, turnsOf,
  type PiEntry,
} from "../../src/pi/session-file.ts";

// A tiny builder for a linear session: each entry's parent is the previous one.
function session(...specs: Array<Partial<PiEntry> & { type: string }>): PiEntry[] {
  let parent: string | null = null;
  return specs.map((spec, index) => {
    const id = spec.id ?? `e${index}`;
    const entry = { parentId: parent, timestamp: new Date(1_000_000 + index * 1000).toISOString(), ...spec, id } as PiEntry;
    parent = id;
    return entry;
  });
}
const marker = (turnId: string) => ({ type: "custom", customType: "qiyan.turn", data: { turnId } });
const settled = (turnId: string, aborted = false) => ({ type: "custom", customType: "qiyan.settled", data: { turnId, aborted } });
const steerId = (clientId: string) => ({ type: "custom", customType: "qiyan.steer", data: { clientId } });
const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const said = (text: string, stopReason = "stop", extra: Record<string, unknown> = {}) =>
  ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason, ...extra } });
const tool = () => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash" }], stopReason: "toolUse" } });
const result = () => ({ type: "message", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }] } });

test("the session directory is Pi's own layout", () => {
  assert.equal(sessionDir("/a/agent", "/home/mxin"), "/a/agent/sessions/--home-mxin--");
  assert.equal(sessionDir("/a", "/x/y:z"), "/a/sessions/--x-y-z--");
});

test("a marker opens a turn under QiYan's id; each message that says something is one item", () => {
  const turns = turnsOf(session(
    { type: "model_change" }, marker("t1"), user("hi"), tool(), result(), said("first"), said("second"), settled("t1"),
    marker("t2"), user("again"), said("third"), settled("t2"),
  ));
  assert.deepEqual(turns.map((turn) => turn.id), ["t1", "t2"]);
  assert.deepEqual(turns[0]!.items.map((item) => [item.id, item.type, item.text, item.phase]), [
    ["t1:request", "userMessage", "hi", "request"],
    ["t1:0", "agentMessage", "first", "final_answer"],
    ["t1:1", "agentMessage", "second", "final_answer"],
  ]);
  assert.equal(turns[0]!.status, "completed");
  assert.deepEqual(turns[0]!.items[0]!.content, [{ type: "text", text: "hi" }]);
  assert.equal(turns[0]!.items[0]!.clientId, "t1");
});

test("a turn that never recorded its end was cut off, not left running", () => {
  const [turn] = turnsOf(session(marker("t1"), user("hi"), said("partial")));
  assert.equal(turn!.status, "interrupted");
  assert.equal(turn!.items[1]!.phase, "response");
});

test("a user message after a settled turn, with no marker, is a turn of its own", () => {
  const turns = turnsOf(session(marker("t1"), user("a"), said("b"), settled("t1"), user("typed in a terminal"), said("c")));
  assert.deepEqual(turns.map((turn) => turn.id), ["t1", "pi:e4"]);
});

test("a user message inside a marked turn is a steer, carrying the id it was sent under", () => {
  const [turn] = turnsOf(session(marker("t1"), user("go"), tool(), steerId("c-9"), result(), user("also this"), said("done"), settled("t1")));
  assert.deepEqual(turn!.items.map((item) => [item.id, item.clientId]), [["t1:request", "t1"], ["t1:request:1", "c-9"], ["t1:0", undefined]]);
});

test("a steer stranded at settle and re-sent as its own turn does not take the next steer's id", () => {
  const turns = turnsOf(session(
    marker("t1"), user("go"), steerId("c-1"), said("done"), settled("t1"),
    marker("c-1"), user("the stranded steer"), steerId("c-2"), user("a later steer"), said("ok"), settled("c-1"),
  ));
  assert.deepEqual(turns[1]!.items.filter((item) => item.type === "userMessage").map((item) => item.clientId), ["c-1", "c-2"]);
});

// An orphan record -- its steer never reached Pi -- must not shift the ids of the steers after it.
test("a withdrawn steer record gives no id, and none is carried past the turn's end", () => {
  const cancelled = (clientId: string) => ({ type: "custom", customType: "qiyan.steer", data: { clientId, cancelled: true } });
  const turns = turnsOf(session(
    marker("t1"), user("go"), steerId("lost"), cancelled("lost"), steerId("c-1"), user("first steer"), steerId("never-sent"), said("done"), settled("t1"),
    marker("t2"), user("go again"), steerId("c-2"), user("second steer"), said("ok"), settled("t2"),
  ));
  assert.deepEqual(turns.map((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.clientId)),
    [["t1", "c-1"], ["t2", "c-2"]]);
});

test("a steer record from a turn cut off by a crash names nothing in the next turn", () => {
  const turns = turnsOf(session(
    marker("t1"), user("go"), steerId("orphan"), said("partial"),
    marker("t2"), user("go again"), steerId("c-2"), user("a steer"), said("ok"), settled("t2"),
  ));
  assert.deepEqual(turns[1]!.items.filter((item) => item.type === "userMessage").map((item) => item.clientId), ["t2", "c-2"]);
});

test("a marker whose prompt never followed is not a turn, unless it is the one running", () => {
  const entries = session(marker("t1"), user("go"), said("ok"), settled("t1"), marker("t2"), marker("t3"));
  assert.deepEqual(turnsOf(entries).map((turn) => turn.id), ["t1"]);
  assert.deepEqual(turnsOf(entries, { runningTurnId: "t3" }).map((turn) => turn.id), ["t1", "t3"]);
});

test("a compaction under a marker that is not a turn goes to the turn kept before it", () => {
  const turns = turnsOf(session(marker("t1"), user("go"), said("ok"), settled("t1"), marker("t2"), { type: "compaction", summary: "s" }));
  assert.deepEqual(turns.map((turn) => turn.id), ["t1"]);
  assert.deepEqual(turns[0]!.items.filter((item) => item.type === "contextCompaction").map((item) => item.id), ["t1:compaction:0"]);
});

test("a session begun in a terminal has turns keyed by their first entry", () => {
  const turns = turnsOf(session(user("from a terminal"), said("ok"), user("second"), said("ok2"), marker("t9"), user("via qiyan"), said("ok3"), settled("t9")));
  assert.deepEqual(turns.map((turn) => turn.id), ["pi:e0", "pi:e2", "t9"]);
});

test("the running turn is in progress and its messages are not yet final answers", () => {
  const [turn] = turnsOf(session(marker("t1"), user("hi"), said("partial")), { runningTurnId: "t1" });
  assert.equal(turn!.status, "inProgress");
  assert.equal(turn!.items[1]!.phase, "response");
});

test("a failed turn keeps what it said and ends with the reason", () => {
  const [turn] = turnsOf(session(marker("t1"), user("hi"), said("so far"), said("", "error", { errorMessage: "boom\nbang." }), settled("t1")));
  assert.equal(turn!.status, "completed");
  assert.deepEqual(turn!.items.slice(1).map((item) => [item.id, item.text, item.phase]), [
    ["t1:0", "so far", "final_answer"],
    ["t1:failure", "This turn failed: boom bang.", "final_answer"],
  ]);
});

test("an aborted turn is interrupted, and nothing it said is offered as the answer", () => {
  const [turn] = turnsOf(session(marker("t1"), user("hi"), said("half", "aborted"), settled("t1", true)));
  assert.equal(turn!.status, "interrupted");
  assert.equal(turn!.items[1]!.phase, "response");
});

test("compaction is an item of the turn it happened in", () => {
  const [turn] = turnsOf(session(marker("t1"), user("hi"), said("a"), { type: "compaction", id: "cmp" }, said("b"), settled("t1")));
  assert.deepEqual(turn!.items.map((item) => item.id), ["t1:request", "t1:0", "t1:compaction:0", "t1:1"]);
});

test("only the active branch is read", () => {
  const entries: PiEntry[] = [
    { type: "custom", customType: "qiyan.turn", data: { turnId: "t1" }, id: "a", parentId: null },
    { type: "message", message: { role: "user", content: "q" }, id: "b", parentId: "a" },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "abandoned" }], stopReason: "stop" }, id: "c", parentId: "b" },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "kept" }], stopReason: "stop" }, id: "d", parentId: "b" },
    { type: "custom", customType: "qiyan.settled", data: { turnId: "t1", aborted: false }, id: "f", parentId: "d" },
  ];
  assert.deepEqual(activeBranch(entries).map((entry) => entry.id), ["a", "b", "d", "f"]);
  assert.deepEqual(turnsOf(entries)[0]!.items.map((item) => item.text), ["q", "kept"]);
});

test("the goal is mypi's latest record, and a cleared goal reads as none", () => {
  const goal = (data: Record<string, unknown>) => ({ type: "custom", customType: "mypi-goal", data });
  assert.equal(goalOf(session(marker("t1"))), null);
  const set = goalOf(session(goal({ goalId: "g1", objective: "ship it", status: "active", laps: 0 }),
    goal({ goalId: "g1", objective: "ship it", status: "blocked", laps: 3, reason: "stuck" })));
  assert.deepEqual(set, { goalId: "g1", objective: "ship it", status: "blocked", continuations: 3, reason: "stuck" });
  assert.equal(goalOf(session(goal({ goalId: "g1", objective: "x", status: "active" }), goal({ cleared: true }))), null);
});

test("a turn's trace is its thinking, in order", () => {
  const entries = session(marker("t1"), user("q"),
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "a" }], stopReason: "stop" } },
    marker("t2"), user("q2"),
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "other" }], stopReason: "stop" } });
  assert.deepEqual(traceOf(entries, "t1").map((entry) => entry.text), ["hmm"]);
  assert.deepEqual(traceOf(entries, "t2").map((entry) => entry.text), ["other"]);
  assert.deepEqual(traceOf(entries, "nope"), []);
});

test("a half-written last line is skipped, not fatal", () => {
  const text = `${JSON.stringify({ type: "session", id: "s" })}\n${JSON.stringify({ type: "message", id: "a", parentId: null, message: { role: "user", content: "x" } })}\n{"type":"mess`;
  assert.deepEqual(parseSessionText(text).map((entry) => entry.id), ["a"]);
});

test("files are found by id, read with a cache, and listed newest first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-pi-sessions-"));
  assert.equal(await findSessionFile(join(dir, "missing"), "x"), undefined);
  const header = (id: string) => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: "/p" });
  const first = JSON.stringify({ type: "message", id: "a", parentId: null, message: { role: "user", content: "first prompt" } });
  await writeFile(join(dir, "2026-01-01T00-00-00-000Z_s-old.jsonl"), `${header("s-old")}\n${first}\n`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(join(dir, "2026-01-02T00-00-00-000Z_s-new.jsonl"), `${header("s-new")}\n`);
  const path = await findSessionFile(dir, "s-old");
  assert.ok(path?.endsWith("_s-old.jsonl"));
  assert.equal((await readSessionEntries(path!)).length, 1);
  const listed = await listSessions(dir);
  assert.deepEqual(listed.map((row) => [row.sessionId, row.cwd, row.preview]), [["s-new", "/p", ""], ["s-old", "/p", "first prompt"]]);
});

const selfMarker = (turnId: string, customType: string, lap?: number) =>
  ({ type: "custom", customType: "qiyan.turn", data: { turnId, self: true, customType, ...(lap === undefined ? {} : { lap }) } });
const mypiMessage = (customType: string, content: string, display: boolean) => ({ type: "custom_message", customType, content, display });

test("a run mypi started is a turn: its visible starting message is a notice, and owner messages in it are steers", () => {
  const turns = turnsOf(session(
    marker("t1"), user("set a reminder"), said("done"), settled("t1"),
    selfMarker("s1", "mypi-scheduled-prompt"), mypiMessage("other-note", "patch", false),
    mypiMessage("mypi-scheduled-prompt", "[Scheduled prompt s1] check CI", true), said("CI is green"),
    steerId("c-9"), user("also check lint"), said("lint is clean"), settled("s1"),
    selfMarker("s2", "mypi-goal-message", 1), mypiMessage("mypi-goal-message", "[Goal, lap 1]", false), said("lap work"), settled("s2"),
  ));
  assert.deepEqual(turns.map((turn) => [turn.id, turn.status]), [["t1", "completed"], ["s1", "completed"], ["s2", "completed"]]);
  const [, scheduled, lap] = turns;
  assert.deepEqual(scheduled!.items.map((item) => [item.id, item.type, item.text, item.clientId, item.selfStarted]), [
    ["s1:custom:0", "userMessage", "[Scheduled prompt s1] check CI", undefined, true],
    ["s1:0", "agentMessage", "CI is green", undefined, undefined],
    ["s1:request:1", "userMessage", "also check lint", "c-9", undefined],
    ["s1:1", "agentMessage", "lint is clean", undefined, undefined],
  ]);
  assert.deepEqual(lap!.items.map((item) => [item.id, item.text]), [["s2:0", "lap work"]], "a goal lap has no request item");
});

// A subagent's report delivered into the owner's own run: mypi wrote it, so it is a notice there
// too -- never the owner's message, and never a hidden one.
test("a visible mypi message inside the owner's run is a notice; a hidden one is not shown", () => {
  const [turn] = turnsOf(session(
    marker("t1"), user("review the PR"), said("started a reviewer"),
    mypiMessage("mypi-agent", "[Subagent r1 finished. Its report follows; it is not a message from the user.]", true),
    mypiMessage("prompt-update", "tools changed", false), said("the reviewer found nothing"), settled("t1"),
  ));
  assert.deepEqual(turn!.items.map((item) => [item.id, item.selfStarted, item.clientId]), [
    ["t1:request", undefined, "t1"],
    ["t1:0", undefined, undefined],
    ["t1:custom:0", true, undefined],
    ["t1:1", undefined, undefined],
  ]);
});

test("a self marker with nothing after it is not a turn; with only its message it is", () => {
  const turns = turnsOf(session(
    selfMarker("s1", "mypi-task-note"), selfMarker("s2", "mypi-task-note"), mypiMessage("mypi-task-note", "[Command b1 finished]", true),
  ));
  assert.deepEqual(turns.map((turn) => [turn.id, turn.status]), [["s2", "interrupted"]]);
});

test("a live schedule is the latest record per id, this session's, not removed and not expired", () => {
  const record = (data: Record<string, unknown>) => ({ type: "custom", customType: "mypi-schedule", data: { owner: "me", ...data } });
  const now = 10_000;
  assert.equal(hasLiveSchedule(session(), "me", now), false);
  assert.equal(hasLiveSchedule(session(record({ id: "s1", recurring: false, next: 5 })), "me", now), true, "a past-due one-shot still counts");
  assert.equal(hasLiveSchedule(session(record({ id: "s1", recurring: true }), record({ id: "s1", recurring: true, removed: true })), "me", now), false);
  assert.equal(hasLiveSchedule(session(record({ id: "s1", recurring: true, expiresAt: 9_000 })), "me", now), false);
  assert.equal(hasLiveSchedule(session(record({ id: "s1", recurring: true, owner: "a-fork-parent" })), "me", now), false);
});
