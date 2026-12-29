import assert from "node:assert/strict";
import test from "node:test";
import { browserPresence } from "../../webui-client/src/presence.ts";

test("a focused tab reconnects without reclaiming priority unless there was fresh input", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100_000 });
  const tab = new EventTarget();
  const page = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true });
  Object.assign(globalThis, { window: tab, document: page });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  });
  const states: string[] = [];
  const presence = browserPresence();
  t.after(() => presence.dispose());
  function connect() {
    const socket = { readyState: Number(WebSocket.OPEN), send: (msg: string) => states.push(JSON.parse(msg).state) };
    presence.attach(socket as unknown as WebSocket);
    return () => { socket.readyState = WebSocket.CLOSED; };
  }

  const disconnect = connect();
  assert.deepEqual(states, ["active"]);
  disconnect();
  t.mock.timers.tick(2_000);
  const disconnectAgain = connect();
  assert.deepEqual(states, ["active", "heartbeat"]);
  tab.dispatchEvent(new Event("keydown"));
  assert.equal(states.at(-1), "active");
  disconnectAgain();
  t.mock.timers.tick(2_000);
  tab.dispatchEvent(new Event("pointerdown"));
  connect();
  assert.deepEqual(states, ["active", "heartbeat", "active", "active"]);
  t.mock.timers.tick(15_000);
  assert.equal(states.at(-1), "heartbeat");
});
