import assert from "node:assert/strict";
import test from "node:test";
import { createQiyanExtension, MAX_FAILED_LAPS, MAX_IDLE_LAPS, restoreGoal } from "../../src/pi/extension.ts";
import { goalOf, type PiEntry } from "../../src/pi/session-file.ts";

// A fake of the slice of Pi's ExtensionAPI the extension uses: it records what was appended and lets a
// test fire events and run commands and tools by name.
function loaded(branch: PiEntry[] = []) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map<string, (args: string, ctx: any) => unknown>();
  const tools = new Map<string, { execute: (id: string, params: any) => Promise<unknown> }>();
  const appended: Array<{ customType: string; data: any }> = [];
  createQiyanExtension({ now: () => 42 })({
    on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerCommand: (name, options) => { commands.set(name, options.handler); },
    registerTool: (tool) => { tools.set(tool.name, tool); },
    appendEntry: (customType, data) => { appended.push({ customType, data }); },
  });
  const ctx = { sessionManager: { getBranch: () => branch } };
  const fire = (event: string, payload: Record<string, unknown> = {}) =>
    (handlers.get(event) ?? []).map((handler) => handler({ type: event, ...payload }, ctx)).at(-1);
  fire("session_start");
  return {
    appended,
    fire,
    command: (name: string, args: string) => commands.get(name)!(args, ctx),
    tool: (name: string, params: unknown) => tools.get(name)!.execute("call-1", params),
    // A lap: the model runs some tools, then Pi asks whether to settle. `canContinue: false` is what
    // Pi really passes when a lap ends on an assistant reply -- the extension must not obey it.
    lap: (outcome = "completed", toolCalls = 1) => {
      for (let index = 0; index < toolCalls; index += 1) fire("tool_execution_start");
      return fire("agent_before_settle", { outcome, entries: [], continue: false, context: { canContinue: false } }) as
        { entries: Array<{ type: string; customType: string; data?: any; content?: string }>; continue: boolean } | undefined;
    },
    goal: () => goalOf(appended.map((entry) => ({ type: "custom", customType: entry.customType, data: entry.data }))),
  };
}

test("a turn marker records QiYan's turn id, and the turn's end is recorded under it", () => {
  const pi = loaded();
  pi.command("qiyan-turn", " t-1 ");
  pi.fire("agent_settled", { aborted: false });
  assert.deepEqual(pi.appended, [
    { customType: "qiyan.turn", data: { turnId: "t-1" } },
    { customType: "qiyan.settled", data: { turnId: "t-1", aborted: false } },
  ]);
});

test("a steer's id is recorded before it is sent", () => {
  const pi = loaded();
  pi.command("qiyan-steer", "c-7");
  assert.deepEqual(pi.appended, [{ customType: "qiyan.steer", data: { clientId: "c-7" } }]);
  pi.command("qiyan-steer", "cancel c-7");
  assert.deepEqual(pi.appended[1], { customType: "qiyan.steer", data: { clientId: "c-7", cancelled: true } });
});

test("a pause can carry its reason", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set ship it");
  pi.command("qiyan-goal", "pause the goal's run could not start: no model");
  assert.deepEqual([pi.goal()?.status, pi.goal()?.reason], ["paused", "the goal's run could not start: no model"]);
});

test("an active goal continues at the settle boundary, restating the objective", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set ship the release");
  const result = pi.lap();
  assert.equal(result?.continue, true);
  const reminder = result!.entries.find((entry) => entry.type === "custom_message");
  assert.match(reminder!.content!, /ship the release/u);
  assert.match(reminder!.content!, /qiyan_goal_update/u);
  assert.equal(result!.entries.find((entry) => entry.customType === "qiyan.goal")!.data.continuations, 1);
});

test("the model completing the goal ends the loop", async () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set ship it");
  await pi.tool("qiyan_goal_update", { status: "complete", summary: "shipped" });
  assert.equal(pi.lap(), undefined);
  assert.deepEqual(pi.goal(), { goalId: pi.goal()!.goalId, objective: "ship it", status: "complete", continuations: 0, reason: "shipped", updatedAt: 42 });
});

test("pause stops the loop, resume restarts it, clear removes the goal", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set work");
  pi.command("qiyan-goal", "pause");
  assert.equal(pi.goal()?.status, "paused");
  assert.equal(pi.lap(), undefined);
  pi.command("qiyan-goal", "resume");
  assert.equal(pi.lap()?.continue, true);
  pi.command("qiyan-goal", "clear");
  assert.equal(pi.goal(), null);
  assert.equal(pi.lap(), undefined);
});

test("an abort alone does not pause the goal: Pi aborts its own run on shutdown", () => {
  const pi = loaded();
  pi.command("qiyan-turn", "t-1");
  pi.command("qiyan-goal", "set keep going");
  pi.fire("agent_settled", { aborted: true });
  assert.equal(pi.goal()?.status, "active");
});

test("the owner's interrupt pauses an active goal, with the reason", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set keep going");
  pi.command("qiyan-goal", "interrupt");
  assert.deepEqual([pi.goal()?.status, pi.goal()?.reason], ["paused", "interrupted by the owner"]);
});

test("failed laps keep going, until too many in a row pause the goal", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set retry me");
  for (let lap = 1; lap < MAX_FAILED_LAPS; lap += 1) assert.equal(pi.lap("error", 0)?.continue, true);
  const last = pi.lap("error", 0);
  assert.equal(last?.continue, false);
  const goal = last!.entries.find((entry) => entry.customType === "qiyan.goal")!.data;
  assert.equal(goal.status, "paused");
  assert.match(goal.reason, /failed attempts/u);
});

test("laps with no tool call and no goal update pause the goal as no progress", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set idle");
  for (let lap = 1; lap < MAX_IDLE_LAPS; lap += 1) assert.equal(pi.lap("completed", 0)?.continue, true);
  assert.equal(pi.lap("completed", 0)?.continue, false);
  assert.equal(pi.lap("completed", 0), undefined);
});

test("a lap that did work resets the idle count", () => {
  const pi = loaded();
  pi.command("qiyan-goal", "set busy");
  for (let lap = 0; lap < MAX_IDLE_LAPS * 2; lap += 1) {
    assert.equal(pi.lap("completed", lap % 2 === 0 ? 0 : 1)?.continue, true);
  }
});

test("the goal is restored from the session when a process reopens it", () => {
  const branch: PiEntry[] = [
    { type: "custom", customType: "qiyan.goal", data: { goalId: "g", objective: "o", status: "active", continuations: 4, updatedAt: 1 } },
  ];
  const pi = loaded(branch);
  assert.equal(pi.lap()?.continue, true);
  assert.equal(restoreGoal([...branch, { type: "custom", customType: "qiyan.goal", data: { cleared: true } }]), null);
});

test("the goal tool refuses when there is no active goal", async () => {
  const pi = loaded();
  const answer = await pi.tool("qiyan_goal_update", { status: "complete", summary: "x" }) as { content: Array<{ text: string }> };
  assert.match(answer.content[0]!.text, /no active goal/u);
  assert.deepEqual(pi.appended, []);
});
