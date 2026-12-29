import assert from "node:assert/strict";
import test from "node:test";
import { goalBody, sendBody } from "../../src/client-api/protocol.ts";

const canonical = "4bf89450-3789-47c2-a6e7-2afb8b25b657";

test("message and goal IDs use the same lowercase UUIDs as the Web UI", () => {
  assert.ok(sendBody.safeParse({ clientId: canonical, text: "Hello" }).success);
  for (const id of [
    canonical.toUpperCase(),
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ]) {
    assert.equal(sendBody.safeParse({ clientId: id, text: "Hello" }).success, false);
    assert.equal(goalBody.safeParse({ requestId: id, action: "set", objective: "Ship" }).success, false);
    assert.equal(goalBody.safeParse({ requestId: id, action: "pause" }).success, false);
  }
});

test("goal requests preserve optional worker mapping guards", () => {
  for (const action of [{ action: "set", objective: "Ship" }, { action: "pause" }]) {
    const body = { ...action, requestId: canonical };
    const guarded = { ...body, mappingId: "m1" };
    assert.deepEqual(goalBody.parse(body), body);
    assert.deepEqual(goalBody.parse(guarded), guarded);
    assert.equal(goalBody.safeParse({ ...body, mappingId: 1 }).success, false);
  }
});
