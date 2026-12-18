import assert from "node:assert/strict";
import test from "node:test";
import { SessionLanes } from "../../src/cursor-host/bin.ts";
import type { PluginFrame } from "../../src/plugins/frames.ts";

const frame = (method: string, ...params: unknown[]): PluginFrame => ({ id: 1, request: { method, params } }) as PluginFrame;
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a request the SDK never answers holds up only later changes to its own session", async () => {
  const lanes = new SessionLanes();
  const ran: string[] = [];
  // The steer into a dead turn: it never settles.
  lanes.run(frame("steer", "s1", "hello"), () => { ran.push("steer s1"); return new Promise<void>(() => {}); });
  for (const [method, session] of [["history", "s1"], ["interrupt", "s1"], ["status", "s1"], ["send", "s2"], ["models"]] as const) {
    lanes.run(frame(method, session), async () => { ran.push(`${method} ${session ?? ""}`.trim()); });
  }
  lanes.run(frame("send", "s1", "turn", "next"), async () => { ran.push("send s1"); });
  await tick();

  // Everything ran except the second change to s1, which waits for the steer.
  assert.deepEqual(new Set(ran), new Set(["steer s1", "history s1", "interrupt s1", "status s1", "send s2", "models"]));
});

test("changes to one session keep the order they were sent in, including a failed one", async () => {
  const lanes = new SessionLanes();
  const ran: string[] = [];
  let openDone!: () => void;
  lanes.run(frame("open", { sessionId: "s1" }), () => { ran.push("open"); return new Promise<void>((resolve) => { openDone = resolve; }); });
  lanes.run(frame("send", "s1"), async () => { ran.push("send"); throw new Error("refused"); });
  lanes.run(frame("steer", "s1"), async () => { ran.push("steer"); });
  await tick();
  assert.deepEqual(ran, ["open"]);

  openDone();
  await tick();
  assert.deepEqual(ran, ["open", "send", "steer"]);
});
