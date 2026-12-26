import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { describeAge, describeSchedule, formatGoalStatus, plainStatusText, selectedWorkerGoal } from "../../webui-client/src/goal-presentation.ts";

const sessions = [
  { nickname: "with-goal", goal: { objective: "Ship the migration", status: "active" } },
  { nickname: "without-goal", goal: null },
];

test("shows a goal only for the selected worker that owns it", () => {
  assert.deepEqual(selectedWorkerGoal(sessions, "with-goal"), {
    objective: "Ship the migration",
    status: "active",
  });
  assert.equal(selectedWorkerGoal(sessions, "without-goal"), null);
  assert.equal(selectedWorkerGoal(sessions, null), null);
  assert.equal(selectedWorkerGoal(sessions, "missing"), null);
});

test("formats protocol goal statuses for display", () => {
  assert.equal(formatGoalStatus("active"), "active");
  assert.equal(formatGoalStatus("budgetLimited"), "budget limited");
  assert.equal(formatGoalStatus("usageLimited"), "usage limited");
});

test("renders the selected worker goal above the composer and reflows pinned chat on live changes", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  const row = source.indexOf('{goal && <div className="goal-row"');
  const composer = source.indexOf('<div className={`composer');

  assert.notEqual(composer, -1, "composer is rendered");

  assert.notEqual(row, -1, "goal row is conditionally rendered");
  assert.ok(row < composer, "goal row precedes the composer");
  assert.match(source, /className="goal-status"[^>]*>\{formatGoalStatus\(goal\.status\)\}<\/span>/u);
  assert.match(source, /className="goal-objective">\{goal\.objective\}<\/div>/u);
  assert.match(source, /\[rendered\.length, tailRevision, selected, loadingOlder, goal\?\.objective, goal\?\.status\]/u);

  const shipped = await readFile(new URL("../../assets/webui/index.html", import.meta.url), "utf8");
  assert.match(shipped, /goal-row/u, "the shipped client contains the goal row");
});

// Cursor writes a status as markdown with a bold header and a paragraph under it. The row is one
// clamped line beside a spinner, not a document, so the markers are stripped and the newlines
// folded -- rendering them would put a heading element in the status bar.
test("a status is folded into one readable line", () => {
  assert.equal(
    plainStatusText("**Analyzing Mismatch Script**\n\nI'm diving into `zero_train_gen_mismatch.py`,\nthe first 260 lines."),
    "Analyzing Mismatch Script — I'm diving into `zero_train_gen_mismatch.py`, the first 260 lines.",
  );
});

// Coarse on purpose: the question is "is it still alive", and the gaps that matter are minutes.
// Measured, the longest between two updates on a real turn was 364 seconds.
test("the age of a status is reported at the scale the gaps actually have", () => {
  assert.equal(describeAge(1_000_000, 1_000_000), "just now");
  assert.equal(describeAge(1_000_000, 1_009_000), "just now");
  assert.equal(describeAge(1_000_000, 1_042_000), "42s ago");
  assert.equal(describeAge(1_000_000, 1_364_000), "6m ago");
  // A clock that went backwards reads as now, never as a negative age.
  assert.equal(describeAge(1_000_000, 999_000), "just now");
});

test("a worker's scheduled prompts read as when it next wakes", () => {
  const at = new Date(2026, 11, 23, 9, 56).getTime();
  const clock = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  assert.equal(describeSchedule({ count: 1, nextAt: at }, at - 3 * 60_000), `Next scheduled prompt ${clock}, in 3m`);
  assert.equal(describeSchedule({ count: 2, nextAt: at }, at - 90 * 60_000), `2 scheduled prompts, next ${clock}, in 1h 30m`);
  assert.equal(describeSchedule({ count: 1, nextAt: at }, at + 1_000), `Next scheduled prompt ${clock}, due now`);
  assert.equal(describeSchedule({ count: 1 }, at), "1 scheduled prompt");
  assert.equal(describeSchedule({ count: 3 }, at), "3 scheduled prompts");
});
