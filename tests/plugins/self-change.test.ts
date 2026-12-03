import assert from "node:assert/strict";
import test from "node:test";
import type { AppError } from "../../src/core/errors.ts";
import {
  assertMergeable,
  checkCanary,
  checkChangeScope,
  DEFAULT_PLUGIN_SCOPE,
  NEVER_IN_SCOPE,
} from "../../src/plugins/self-change.ts";

test("a change confined to a plugin is in scope", () => {
  const verdict = checkChangeScope(["src/cursor-host/session.ts", "src/chat-apps/telegram/app.ts"]);

  assert.equal(verdict.inScope, true);
  assert.deepEqual(verdict.violations, []);
});

test("every out-of-scope path is named at once, not one failed run at a time", () => {
  const verdict = checkChangeScope([
    "src/cursor-host/session.ts",
    "src/production-app.ts",
    "scripts/build.mjs",
  ]);

  assert.equal(verdict.inScope, false);
  assert.deepEqual(verdict.violations, ["src/production-app.ts", "scripts/build.mjs"]);
  assert.deepEqual(verdict.allowed, ["src/cursor-host/session.ts"]);
});

// The check that makes reading an allowlist from the repo safe at all: an agent that may edit
// the allowlist may grant itself anything, so the harness and its own limits are never in scope
// however the allowlist is written.
test("the loop cannot widen its own limits", () => {
  const generous = [...DEFAULT_PLUGIN_SCOPE, "src/plugins/**", "src/endpoints/**"];

  const verdict = checkChangeScope(
    ["src/plugins/self-change.ts", "src/endpoints/manager.ts", "src/cursor-host/x.ts"],
    generous,
  );

  assert.equal(verdict.inScope, false);
  assert.deepEqual(verdict.violations, ["src/plugins/self-change.ts", "src/endpoints/manager.ts"]);
});

// A change to the contract every adapter implements is a change to all of them at once, which
// is core work by any honest reading.
test("the shared chat contract is never plugin scope", () => {
  assert.equal(NEVER_IN_SCOPE.includes("src/chat-apps/shared/**"), true);
  assert.equal(checkChangeScope(["src/chat-apps/shared/contracts.ts"]).inScope, false);
});

// Most real Claude-plugin changes touch src/endpoints/**, so they are deliberately not
// self-approvable (§5 rule 9).
test("a remote Claude host change is not self-approvable", () => {
  assert.equal(checkChangeScope(["src/endpoints/ssh-claude-host.ts"]).inScope, false);
});

test("an empty diff is not in scope, because there is nothing to have validated", () => {
  assert.equal(checkChangeScope([]).inScope, false);
});

// "The canary passed" with nothing to point at is the kind of claim this project does not take.
test("a canary must produce all three artifacts", () => {
  const partial = checkCanary({ endpointId: "canary", digest: "sha256:x", turnId: "turn-1" });

  assert.equal(partial.validated, false);
  assert.deepEqual(partial.missing, ["steerAck", "cancelTerminal"]);

  const full = checkCanary({
    endpointId: "canary", digest: "sha256:x", turnId: "turn-1", steerAck: "complete_delivered", cancelTerminal: "cancelled",
  });
  assert.equal(full.validated, true);
});

test("merge is blocked by scope, by a failed check, and by a thin canary alike", () => {
  const scope = checkChangeScope(["src/cursor-host/a.ts"]);
  const canary = checkCanary({
    endpointId: "canary", digest: "sha256:x", turnId: "t", steerAck: "ack", cancelTerminal: "cancelled",
  });

  assert.doesNotThrow(() => assertMergeable(scope, canary, true));

  assert.throws(() => assertMergeable(checkChangeScope(["src/production-app.ts"]), canary, true), (error: AppError) => {
    assert.equal(error.code, "PERMISSION_BLOCKED");
    assert.match(error.message, /outside plugin scope/u);
    return true;
  });
  assert.throws(() => assertMergeable(scope, canary, false), /npm run check did not pass/u);
  assert.throws(() => assertMergeable(scope, checkCanary({ endpointId: "c", digest: "d" }), true), /no turnId, steerAck, cancelTerminal/u);
});
