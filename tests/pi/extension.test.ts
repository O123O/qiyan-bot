import assert from "node:assert/strict";
import test from "node:test";
import { createQiyanExtension } from "../../src/pi/extension.ts";

// A fake of the slice of Pi's ExtensionAPI the extension uses: it records what was appended and lets a
// test fire events and run commands by name.
function loaded() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map<string, (args: string, ctx: any) => unknown>();
  const appended: Array<{ customType: string; data: any }> = [];
  let ids = 0;
  createQiyanExtension(() => `self-${++ids}`)({
    on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerCommand: (name, options) => { commands.set(name, options.handler); },
    appendEntry: (customType, data) => { appended.push({ customType, data }); },
  });
  const fire = (event: string, payload: Record<string, unknown> = {}) =>
    (handlers.get(event) ?? []).map((handler) => handler({ type: event, ...payload }, {})).at(-1);
  return { appended, fire, command: (name: string, args: string) => commands.get(name)!(args, {}) };
}

test("QiYan's turn is marked under its id when its run starts, and its end recorded under it", () => {
  const pi = loaded();
  pi.command("qiyan-turn", " t-1 ");
  assert.deepEqual(pi.appended, [], "nothing is written until a run starts");
  pi.fire("before_agent_start", { messageType: "user", prompt: "go" });
  pi.fire("agent_settled", { aborted: false });
  assert.deepEqual(pi.appended, [
    { customType: "qiyan.turn", data: { turnId: "t-1" } },
    { customType: "qiyan.settled", data: { turnId: "t-1", aborted: false } },
  ]);
});

test("a run mypi starts by itself is marked as its own, with what started it", () => {
  const pi = loaded();
  pi.fire("before_agent_start", { messageType: "custom", message: { customType: "mypi-goal-message", details: { goalId: "g", lap: 2 } } });
  pi.fire("agent_settled", { aborted: true });
  assert.deepEqual(pi.appended, [
    { customType: "qiyan.turn", data: { turnId: "self-1", self: true, customType: "mypi-goal-message", lap: 2 } },
    { customType: "qiyan.settled", data: { turnId: "self-1", aborted: true } },
  ]);
});

test("a run mypi starts between QiYan's marker command and its prompt never takes QiYan's id", () => {
  const pi = loaded();
  pi.command("qiyan-turn", "t-1");
  pi.fire("before_agent_start", { messageType: "custom", message: { customType: "mypi-scheduled-prompt" } });
  pi.fire("agent_settled", { aborted: false });
  // QiYan's prompt was refused; its next turn sends a new marker command.
  pi.command("qiyan-turn", "t-2");
  pi.fire("before_agent_start", { messageType: "user", prompt: "go" });
  assert.deepEqual(pi.appended.filter((entry) => entry.customType === "qiyan.turn").map((entry) => entry.data.turnId), ["self-1", "t-2"]);
});

test("a marker command with no id withdraws the pending one", () => {
  const pi = loaded();
  pi.command("qiyan-turn", "t-1");
  pi.command("qiyan-turn", "");
  pi.fire("before_agent_start", { messageType: "user", prompt: "typed elsewhere" });
  assert.deepEqual(pi.appended, [{ customType: "qiyan.turn", data: { turnId: "self-1" } }]);
});

test("a steer's id is recorded before it is sent, and can be withdrawn", () => {
  const pi = loaded();
  pi.command("qiyan-steer", "c-7");
  pi.command("qiyan-steer", "cancel c-7");
  assert.deepEqual(pi.appended, [
    { customType: "qiyan.steer", data: { clientId: "c-7" } },
    { customType: "qiyan.steer", data: { clientId: "c-7", cancelled: true } },
  ]);
});

test("a settle with no run marked records nothing", () => {
  const pi = loaded();
  pi.fire("agent_settled", { aborted: false });
  assert.deepEqual(pi.appended, []);
});
