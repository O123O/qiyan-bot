import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import {
  BUILT_IN_PROVIDERS,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  CURSOR_PROVIDER,
  PI_PROVIDER,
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
    historySource: "rollout",
    supportsGoals: true,
    goalObjectiveRestated: false,
    goalCommandsAreTurns: false,
    compactionJoinsLastTurn: false,
    backgroundWorkHoldsNoStart: false,
    settingsPersistNatively: true,
    settingsSettablePerSession: true,
    settableOptions: ["model", "effort"] as const,
    threadsDiscoverableBySource: true,
    requiresThreadMaterialization: true,
    resumeNeedsCwd: false,
    threadListNeedsCwd: false,
    recoveryNeedsBaselineTurn: false,
    turnIdIsClientMessageId: false,
    goalNeedsRestartResume: false,
  });
  assert.deepEqual(CLAUDE_PROVIDER.capabilities, {
    historySource: "ready-work",
    supportsGoals: true,
    goalObjectiveRestated: false,
    goalCommandsAreTurns: true,
    compactionJoinsLastTurn: false,
    backgroundWorkHoldsNoStart: false,
    settingsPersistNatively: false,
    settingsSettablePerSession: true,
    settableOptions: ["model", "effort"] as const,
    threadsDiscoverableBySource: true,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    threadListNeedsCwd: false,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    goalNeedsRestartResume: true,
  });
  assert.deepEqual(CURSOR_PROVIDER.capabilities, {
    historySource: "plugin",
    // Readable, from the checkpointed conversation state; set and clear have no client call.
    supportsGoals: true,
    // The model writes the goal, so the objective is its restatement of the request.
    goalObjectiveRestated: true,
    goalCommandsAreTurns: true,
    compactionJoinsLastTurn: false,
    backgroundWorkHoldsNoStart: true,
    settingsPersistNatively: false,
    // True: `send({ model })` applies a model to the next turn and the agent keeps it.
    settingsSettablePerSession: true,
    // NOT implied by the line above — the two were once conflated, and Cursor then accepted a
    // reasoning effort it had nowhere to put and failed the turn that used it. Whether a given
    // MODEL offers effort or a context length is a separate, later question, answered from the
    // catalogue rather than from this list.
    settableOptions: ["model", "effort", "context_len"] as const,
    // False: Cursor cannot persist a creation source, so an empty thread list from it means
    // "cannot answer", never "no such thread". Recovery must not read it as proof.
    threadsDiscoverableBySource: false,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    threadListNeedsCwd: true,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    // The SDK continues a goal inside the host process, which dies with QiYan.
    goalNeedsRestartResume: true,
  });
  assert.deepEqual(PI_PROVIDER.capabilities, {
    // Read from Pi's own session file, which outlives both processes.
    historySource: "plugin",
    // QiYan's extension inside Pi holds the goal and continues it; set and clear are commands.
    supportsGoals: true,
    goalObjectiveRestated: false,
    goalCommandsAreTurns: true,
    // Pi files a compaction run while idle under the turn before it: it records entries, not runs.
    compactionJoinsLastTurn: true,
    backgroundWorkHoldsNoStart: false,
    // Pi writes every model and thinking-level change into the session and restores it on reopen.
    settingsPersistNatively: true,
    settingsSettablePerSession: true,
    settableOptions: ["model", "effort"] as const,
    threadsDiscoverableBySource: false,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    threadListNeedsCwd: false,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    // The goal loop runs in the worker's pi, a child of QiYan.
    goalNeedsRestartResume: true,
  });
  assert.deepEqual(BUILT_IN_PROVIDERS.map((provider) => provider.id), ["codex", "claude", "cursor", "pi"]);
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

// Forward-looking, not a live guard: catalog.ts's discriminated union rejects any other provider
// at parse time today, so this is unreachable in production until config parsing opens up. It is
// pinned because the registry is what a later phase adds providers through, and falling through
// to another provider's capabilities is the failure that would not announce itself.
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

// The configuration document an endpoint is read from is mutable: EndpointManager reloads the
// catalog on every remote activation, and an already-activated endpoint keeps serving after its
// entry is removed. Resolving from the document alone therefore let an unrelated edit change what
// a running endpoint IS — ENDPOINT_UNAVAILABLE on every send to an endpoint that was answering.
test("a live endpoint keeps the provider it was activated with when its entry is removed", () => {
  const configured = new Map([["box-a", "claude"]]);
  const registry = new ProviderRegistry((endpointId) => configured.get(endpointId));
  registry.pin("box-a", "claude");

  configured.delete("box-a");

  assert.equal(registry.require("box-a").id, "claude");
  assert.equal(registry.require("box-a").capabilities.resumeNeedsCwd, true);
  assert.equal(registry.providerId("box-a"), "claude");
});

// And an edit to a live endpoint's entry does not take effect until it is activated again, which
// is the only moment its provider can actually change.
test("an edited entry does not change a live endpoint's provider until it is activated again", () => {
  const configured = new Map([["box-a", "claude"]]);
  const registry = new ProviderRegistry((endpointId) => configured.get(endpointId));
  registry.pin("box-a", "claude");

  configured.set("box-a", "codex");
  assert.equal(registry.require("box-a").id, "claude");

  registry.pin("box-a", "codex");
  assert.equal(registry.require("box-a").id, "codex");
});

// An endpoint that has never been activated has nothing pinned, so the document answers.
test("an endpoint that was never activated resolves from the configuration", () => {
  const registry = new ProviderRegistry(resolver);
  assert.equal(registry.require("claude-local").id, "claude");
  assert.equal(registry.describe("deleted"), undefined);
});
