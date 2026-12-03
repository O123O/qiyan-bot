import assert from "node:assert/strict";
import test from "node:test";
import { isLocalEndpointId } from "../../src/production-app.ts";

// The shared predicate behind the workspace router and worker file bridge.
// Regression guard for "SSH workspace host is unavailable: claude-local": the local Claude
// endpoint must count as local so it is never routed through the ssh path.
test("isLocalEndpointId treats the Codex local and the configured local Claude endpoint as local", () => {
  assert.equal(isLocalEndpointId("local", "claude-local"), true);
  assert.equal(isLocalEndpointId("claude-local", "claude-local"), true);
  // remote endpoints (ssh Codex, catalog claude-code) are never local
  assert.equal(isLocalEndpointId("devbox", "claude-local"), false);
  assert.equal(isLocalEndpointId("dfw-claude", "claude-local"), false);
});

test("isLocalEndpointId degrades to the Codex local id when no local Claude endpoint is configured", () => {
  assert.equal(isLocalEndpointId("local", undefined), true);
  assert.equal(isLocalEndpointId("claude-local", undefined), false); // a real id never equals undefined
});

// The local Cursor endpoint is local by construction -- its plugin runs beside QiYan and the
// catalogue refuses an ssh entry for it -- but the web layer did not know that, so the file
// explorer answered `undefined` for a Cursor session and rendered "unknown session".
test("isLocalEndpointId treats the configured local Cursor endpoint as local", () => {
  assert.equal(isLocalEndpointId("cursor-local", "claude-local", "cursor-local"), true);
  assert.equal(isLocalEndpointId("cursor-local", "claude-local"), false); // the bug, pinned
  assert.equal(isLocalEndpointId("devbox", "claude-local", "cursor-local"), false);
  assert.equal(isLocalEndpointId("cursor-local", undefined, undefined), false);
});
