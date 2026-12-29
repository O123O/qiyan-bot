import test from "node:test";
import assert from "node:assert/strict";
import type { WebSocket } from "ws";
import { Presence } from "../../src/client-api/notification-policy.ts";

test("stale activity expires and one phone never silences a different pairing", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const presence = new Presence();
  const web = {} as WebSocket,
    phone = {} as WebSocket;
  const quiet = (device = "one") => presence.suppress(device, "worker:mobile", undefined, false);
  presence.update(web, "active");
  assert.ok(quiet());
  t.mock.timers.tick(15000);
  presence.update(web, "heartbeat");
  t.mock.timers.tick(22000);
  assert.ok(quiet());
  presence.update(phone, "active", "one", "worker:other");
  assert.ok(!quiet());
  assert.ok(quiet("two"));
  presence.update(phone, "heartbeat", "one", "worker:mobile");
  assert.ok(quiet());
  t.mock.timers.tick(36000);
  assert.ok(!quiet());
  assert.ok(!quiet("two"));
  presence.update(web, "active");
  assert.ok(quiet());
  presence.update(web, "idle");
  assert.ok(!quiet());
});
