import assert from "node:assert/strict";
import test from "node:test";
import { LocalCursorHost } from "../../src/cursor-host/host.ts";
import {
  declaredEffortValues, effortParameter, maxModeContextValues, resolveEffort,
} from "../../src/cursor-host/effort.ts";
import type { CursorAgent, CursorRun, CursorRunResult, CursorSdk } from "../../src/cursor-host/sdk.ts";

// A catalogue-bearing stand-in. The session fakes elsewhere have no `Cursor.models`, because
// nothing before this needed one; everything here turns on what the catalogue declares.

class StubRun implements CursorRun {
  readonly id = "run-1";
  // eslint-disable-next-line require-yield
  stream(): AsyncIterable<never> { return (async function* () {})(); }
  async steer(): Promise<never> { throw new Error("unused"); }
  async cancel(): Promise<void> {}
  async wait(): Promise<CursorRunResult> { return { status: "finished" }; }
}

class StubAgent implements CursorAgent {
  readonly selections: Array<unknown> = [];
  constructor(readonly agentId: string) {}
  async send(_input: never, options?: { model?: unknown }): Promise<CursorRun> {
    this.selections.push(options?.model);
    return new StubRun();
  }
  async summarize(): Promise<CursorRun> { return new StubRun(); }
}

function sdkWith(parameters: unknown, id = "kimi-k3"): { sdk: CursorSdk; agents: StubAgent[] } {
  const agents: StubAgent[] = [];
  return {
    agents,
    sdk: {
      Agent: {
        async create() { const agent = new StubAgent(`agent-${agents.length + 1}`); agents.push(agent); return agent; },
        async resume() { const agent = new StubAgent(`agent-${agents.length + 1}`); agents.push(agent); return agent; },
      },
      Cursor: { models: { list: async () => [{ id, displayName: id, parameters }] } },
    } as unknown as CursorSdk,
  };
}

// kimi-k3's real shape: low and high and max, NO medium.
const KIMI = [{ id: "effort", values: [{ value: "low" }, { value: "high" }, { value: "max" }] }];

// ---------------------------------------------------------------------------
// THE UPGRADE CASE. Write this before the code it covers.
//
// A `session_controls` row written by the PREVIOUS binary holds a canonical word -- `medium` --
// because that is the vocabulary the old `set_reasoning_effort` stored. The new send path
// validates against the catalogue, where `medium` does not appear on this model.
//
// Cursor is `settingsPersistNatively: false`, so `consumeSettingsIfNative` NEVER clears a pending
// setting. A stale value therefore lives for the life of the SESSION, not of a release: if the
// new validator refused it, EVERY TURN of that session would fail until someone happened to set
// the effort again. This design's own failure mode, arriving through the upgrade instead of
// through a tool.
//
// So tolerance on the send path is permanent, not transitional.
test("an effort stored by the previous binary does not fail the first turn after the upgrade", async () => {
  const fake = sdkWith(KIMI);
  const host = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await host.open({ sessionId: "s1", cwd: "/w", model: "kimi-k3" });

  // `medium` is canonical, not declared. The turn must RUN.
  const accepted = await host.send("s1", "u1", "hello", { effort: "medium" });

  assert.equal(accepted, true, "a stale canonical effort must not fail the turn");
  assert.deepEqual(fake.agents[0]!.selections[0], { id: "kimi-k3", params: [{ id: "effort", value: "low" }] },
    "it resolves down through the ladder: kimi-k3 has no medium, and low is the nearest below");
});

test("a declared value is sent exactly as the catalogue spells it", async () => {
  const fake = sdkWith([{ id: "reasoning_effort", values: [{ value: "low" }, { value: "extra-high" }] }], "gpt-5.4");
  const host = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await host.open({ sessionId: "s1", cwd: "/w", model: "gpt-5.4" });

  // `extra-high` is the model's own spelling and is NOT in QiYan's ladder. Resolution at set
  // time stores exactly this, so the send path must pass it through untouched -- the sequence
  // that failed in an earlier revision, where a canonical-only validator sat on this path and
  // refused a value the tool layer had just accepted.
  assert.equal(await host.send("s1", "u1", "hi", { effort: "extra-high" }), true);
  assert.deepEqual(fake.agents[0]!.selections[0],
    { id: "gpt-5.4", params: [{ id: "reasoning_effort", value: "extra-high" }] });
});

test("an effort that is neither declared nor canonical is refused, naming the values", async () => {
  const fake = sdkWith(KIMI);
  const host = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await host.open({ sessionId: "s1", cwd: "/w", model: "kimi-k3" });

  await assert.rejects(host.send("s1", "u1", "hi", { effort: "ludicrous" }), /ludicrous/u);
});

// ---------------------------------------------------------------------------
// The resolver's inputs.

// Claude and Codex declare efforts as OBJECTS (`supportedReasoningEfforts: [{reasoningEffort}]`),
// Cursor as parameter values. Handing the object shape to a string ranker makes every rank
// undefined -- and with the silent `values[0]` fallback removed, that would REFUSE EVERY EFFORT
// on both of the other two providers. A silent wrong answer would have become a loud outage.
test("one extractor normalizes both shapes the providers declare", () => {
  assert.deepEqual(declaredEffortValues([{ reasoningEffort: "low" }, { reasoningEffort: "high" }]), ["low", "high"]);
  assert.deepEqual(declaredEffortValues(["low", "high"]), ["low", "high"]);
  assert.deepEqual(declaredEffortValues(undefined), []);
  assert.deepEqual(declaredEffortValues([{ reasoningEffort: "low", description: "cheap" }]), ["low"]);
});

test("resolution is identity where the provider declares the whole ladder", () => {
  // Claude's real catalogue shape, through the extractor, as the legacy tool will feed it.
  const claude = { id: "effort", values: declaredEffortValues(
    ["low", "medium", "high", "xhigh", "max"].map((reasoningEffort) => ({ reasoningEffort }))) };
  for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
    assert.equal(resolveEffort(claude, level), level, `${level} must not move on a full ladder`);
  }
});

test("an unrecognized vocabulary is refused rather than guessed at", () => {
  // Returning the first declared value would set an effort nobody chose and report success for
  // it. Codex's `ReasoningEffort` is an open string, so a provider-side addition lands here.
  assert.throws(() => resolveEffort({ id: "effort", values: ["brisk", "stately"] }, "high"),
    /brisk/u);
});

test("the ladder clamps at both of a model's ends", () => {
  const glm = effortParameter([{ id: "reasoning", values: [{ value: "high" }, { value: "max" }] }])!;
  assert.equal(resolveEffort(glm, "low"), "high", "below the floor is the floor, not nothing");
  const carbon = effortParameter([{ id: "reasoning_effort", values: [{ value: "low" }, { value: "high" }] }])!;
  assert.equal(resolveEffort(carbon, "max"), "high", "above the ceiling is the ceiling");
});

// Cursor's other dial, end to end through the host's own send path. Storing a context length
// that never reaches a turn would be the "accepted, then no effect" failure this design exists
// to prevent, and nothing else in the suite drives this parameter.
test("a context length reaches the turn as a declared parameter", async () => {
  const fake = sdkWith([
    { id: "effort", values: [{ value: "low" }, { value: "high" }] },
    { id: "context", values: [{ value: "300k" }, { value: "1m" }] },
  ], "composer-2.5");
  const host = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await host.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  assert.equal(await host.send("s1", "u1", "hi", { effort: "high", contextLen: "1m" }), true);
  assert.deepEqual(fake.agents[0]!.selections[0], {
    id: "composer-2.5",
    params: [{ id: "effort", value: "high" }, { id: "context", value: "1m" }],
  });
});

test("a context length the model does not declare is refused, not rounded", async () => {
  // Deliberately unlike effort: context lengths are not ranked, so there is no nearest value to
  // settle for and a guess would silently change what the owner pays for.
  const fake = sdkWith([{ id: "context", values: [{ value: "300k" }] }], "composer-2.5");
  const host = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await host.open({ sessionId: "s1", cwd: "/w", model: "composer-2.5" });

  await assert.rejects(host.send("s1", "u1", "hi", { contextLen: "1m" }), /1m/u);
});

test("a model with no context parameter refuses one by name", async () => {
  const fake = sdkWith([{ id: "effort", values: [{ value: "low" }] }], "gemini-3.1-pro");
  const host = new LocalCursorHost(fake.sdk, { apiKey: "key-1" });
  await host.open({ sessionId: "s1", cwd: "/w", model: "gemini-3.1-pro" });

  await assert.rejects(host.send("s1", "u1", "hi", { contextLen: "1m" }), /no context length/u);
});

// Max mode is a BILLING tier, and Cursor's catalogue hides it one level down from the values
// the owner picks between: `context` offers `272k` and `1m` side by side, and only the model's
// variants say that every `1m` of them is `isMaxMode`.
//
// The rule below is the SDK resolver's own, read from its bundle: no params means max mode is
// off outright, and with params it is on only when EVERY matching variant is a max-mode one.
test("a context value is called max mode only when every variant it selects is one", () => {
  const parameters = [{ id: "context", values: [{ value: "272k" }, { value: "1m" }] }];
  const variants = [
    { params: [{ id: "context", value: "272k" }, { id: "reasoning", value: "high" }] },
    { params: [{ id: "context", value: "1m" }, { id: "reasoning", value: "low" }], isMaxMode: true },
    { params: [{ id: "context", value: "1m" }, { id: "reasoning", value: "high" }], isMaxMode: true },
  ];
  assert.deepEqual(maxModeContextValues(parameters, variants), ["1m"]);
});

test("a value with one ordinary variant among its max-mode ones is not called max mode", () => {
  // Over-claiming here would put a cost warning on a setting that has none, and an owner who
  // learns the warning is wrong stops reading it on the value that does cost.
  const parameters = [{ id: "context", values: [{ value: "1m" }] }];
  assert.deepEqual(maxModeContextValues(parameters, [
    { params: [{ id: "context", value: "1m" }], isMaxMode: true },
    { params: [{ id: "context", value: "1m" }] },
  ]), []);
});

test("a catalogue that declares no variants claims no max mode", () => {
  // Absent is not false-with-confidence: with nothing to read, nothing is marked.
  const parameters = [{ id: "context", values: [{ value: "1m" }] }];
  assert.deepEqual(maxModeContextValues(parameters, undefined), []);
  assert.deepEqual(maxModeContextValues(undefined, [{ params: [{ id: "context", value: "1m" }], isMaxMode: true }]), []);
});
