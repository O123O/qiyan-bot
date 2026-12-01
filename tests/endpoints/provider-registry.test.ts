import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import {
  BUILT_IN_PROVIDERS,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ProviderRegistry,
  UNKNOWN_PROVIDER_ID,
} from "../../src/endpoints/provider-registry.ts";

const resolver = (endpointId: string): string | undefined => ({
  local: "codex",
  "claude-local": "claude",
  "third-party": "grok",
}[endpointId]);

// The table these questions replace was ~10 `=== "claude"` branches. Pinning every flag means a
// capability silently flipped for a provider fails here rather than in production.
test("the built-in providers answer every capability question", () => {
  assert.deepEqual(CODEX_PROVIDER.capabilities, {
    historyFromRollout: true,
    settingsPersistNatively: true,
    requiresThreadMaterialization: true,
    resumeNeedsCwd: false,
    recoveryNeedsBaselineTurn: false,
    turnIdIsClientMessageId: false,
    goalNeedsRestartResume: false,
  });
  assert.deepEqual(CLAUDE_PROVIDER.capabilities, {
    historyFromRollout: false,
    settingsPersistNatively: false,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    goalNeedsRestartResume: true,
  });
  assert.deepEqual(BUILT_IN_PROVIDERS.map((provider) => provider.id), ["codex", "claude"]);
});

test("a configured endpoint resolves to its provider's capabilities", () => {
  const registry = new ProviderRegistry(resolver);
  assert.equal(registry.require("local").id, "codex");
  assert.equal(registry.require("claude-local").id, "claude");
  assert.equal(registry.require("claude-local").capabilities.resumeNeedsCwd, true);
  assert.equal(registry.providerId("claude-local"), "claude");
});

// The behaviour change this phase makes deliberately. An unresolvable endpoint used to answer
// "codex", which is a wrong protocol choice stated as a fact; it is now unavailable.
test("an endpoint that cannot be resolved is unavailable, not a default", () => {
  const registry = new ProviderRegistry(resolver);
  assert.equal(registry.describe("deleted"), undefined);
  assert.equal(registry.providerId("deleted"), UNKNOWN_PROVIDER_ID);
  assert.throws(() => registry.require("deleted"), (error: AppError) => {
    assert.equal(error.code, "ENDPOINT_UNAVAILABLE");
    assert.match(error.message, /unknown endpoint: deleted/u);
    return true;
  });
});

// A catalog naming a provider this build does not carry is the same situation: nothing to act
// with. It must not fall through to another provider's capabilities.
test("a provider this build does not carry does not resolve", () => {
  const registry = new ProviderRegistry(resolver);
  assert.equal(registry.describe("third-party"), undefined);
  assert.equal(registry.providerId("third-party"), UNKNOWN_PROVIDER_ID);
  assert.throws(() => registry.require("third-party"), (error: AppError) => error.code === "ENDPOINT_UNAVAILABLE");
});

test("a registry can carry a provider beyond the built-ins", () => {
  const extra = { id: "cursor", capabilities: { ...CLAUDE_PROVIDER.capabilities } };
  const registry = new ProviderRegistry(() => "cursor", [...BUILT_IN_PROVIDERS, extra]);
  assert.equal(registry.require("anything").id, "cursor");
});
