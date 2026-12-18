import assert from "node:assert/strict";
import test from "node:test";
import { SessionLanes } from "../../src/cursor-host/bin.ts";
import type { PluginFrame } from "../../src/plugins/frames.ts";

const frame = (method: string, ...params: unknown[]): PluginFrame => ({ id: 1, request: { method, params } }) as PluginFrame;
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a request the SDK never answers holds up only later changes to its own session", async () => {
  const lanes = new SessionLanes();
  const ran: string[] = [];
  // A send the SDK never answers: it never settles.
  lanes.run(frame("send", "s1", "turn", "hello"), () => { ran.push("send s1"); return new Promise<void>(() => {}); });
  for (const [method, session] of [["history", "s1"], ["interrupt", "s1"], ["status", "s1"], ["steer", "s1"], ["send", "s2"], ["models"]] as const) {
    lanes.run(frame(method, session), async () => { ran.push(`${method} ${session ?? ""}`.trim()); });
  }
  lanes.run(frame("close", "s1"), async () => { ran.push("close s1"); });
  await tick();

  // Everything ran except the later change to s1, which waits for the send.
  assert.deepEqual(new Set(ran), new Set(["send s1", "history s1", "interrupt s1", "status s1", "steer s1", "send s2", "models"]));
});

// A steer waits for Cursor's answer as long as its turn runs. A close queued behind it would wait
// as long, while the close is what ends the turn.
test("a steer still waiting for Cursor's answer does not hold up a close of its session", async () => {
  const lanes = new SessionLanes();
  const ran: string[] = [];
  lanes.run(frame("steer", "s1", "hello"), () => { ran.push("steer"); return new Promise<void>(() => {}); });
  lanes.run(frame("close", "s1"), async () => { ran.push("close"); });
  await tick();
  assert.deepEqual(ran, ["steer", "close"]);
});

test("changes to one session keep the order they were sent in, including a failed one", async () => {
  const lanes = new SessionLanes();
  const ran: string[] = [];
  let openDone!: () => void;
  lanes.run(frame("open", { sessionId: "s1" }), () => { ran.push("open"); return new Promise<void>((resolve) => { openDone = resolve; }); });
  lanes.run(frame("send", "s1"), async () => { ran.push("send"); throw new Error("refused"); });
  lanes.run(frame("compact", "s1"), async () => { ran.push("compact"); });
  await tick();
  assert.deepEqual(ran, ["open"]);

  openDone();
  await tick();
  assert.deepEqual(ran, ["open", "send", "compact"]);
});
