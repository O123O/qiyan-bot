import assert from "node:assert/strict";
import test from "node:test";
import { SessionService } from "../../src/sessions/service.ts";
import { SessionControlStore } from "../../src/storage/session-control-store.ts";
import { createTestDatabase } from "../../src/storage/database.ts";

// The option surface, driven through the identity variants so the test needs no registry.
//
// MOST OF THIS FILE IS ABOUT CLAUDE AND CODEX, not Cursor. The risk this change carries is not
// that Cursor's new dials misbehave -- those are new, and nothing depended on them -- but that
// unifying the surface quietly changes what the other two providers already do.

function service(options: {
  models: Record<string, any[]>;
  settable?: Record<string, readonly string[]>;
  observed?: { model?: string | null; effort?: string | null };
}): { service: SessionService; controls: SessionControlStore } {
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = {
    request: async (endpointId: string, method: string) => {
      assert.equal(method, "model/list");
      return { data: options.models[endpointId] ?? [], nextCursor: null };
    },
  };
  const created = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined,
    () => true, () => undefined,
    () => options.observed ?? {},
    () => true,
    (endpointId) => options.settable?.[endpointId] ?? ["model", "effort"],
  );
  return { service: created, controls };
}

// Claude's real catalogue shape: the full ladder, as objects, and NO per-model effort parameter.
const CLAUDE = [{
  id: "opus", model: "opus",
  supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map((reasoningEffort) => ({ reasoningEffort })),
}];

// Cursor's: the model's own parameter, with a gap in the middle and no `medium`.
const CURSOR = [{
  id: "kimi-k3",
  supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map((reasoningEffort) => ({ reasoningEffort })),
  effortParameter: { id: "effort", values: ["low", "high", "max"] },
  contextLengths: ["300k", "1m"],
}];

test("a Claude session reports its declared efforts and stores the word it was given", async () => {
  const { service: sessions, controls } = service({ models: { "claude-local": CLAUDE }, observed: { model: "opus" } });

  const [effort] = await sessions.optionsForIdentity("claude-local", "t", "m", "effort");
  assert.equal(effort!.settable, true);
  assert.deepEqual(effort!.values, ["low", "medium", "high", "xhigh", "max"]);

  // Resolution is IDENTITY here. Claude declares no per-model effort parameter, so nothing is
  // ranked and nothing is rounded: the stored value is the word the owner used, exactly as it
  // was before this change.
  const resolved = await sessions.resolveEffortForIdentity("claude-local", "t", "m", "medium");
  assert.equal(resolved, "medium");
  sessions.commitEffortForIdentity("claude-local", "t", "m", resolved);
  assert.equal(controls.settings("claude-local", "t", "m").effort, "medium");
});

test("a Claude session refuses an effort its model does not declare, by name", async () => {
  const narrow = [{ id: "opus", model: "opus", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }];
  const { service: sessions } = service({ models: { "claude-local": narrow }, observed: { model: "opus" } });

  // UNCHANGED BEHAVIOUR, and deliberately so. Rounding `medium` down to `low` here would be a
  // silent downgrade on a provider that has always refused instead, which is a different
  // contract from the one Cursor needs.
  await assert.rejects(sessions.resolveEffortForIdentity("claude-local", "t", "m", "medium"),
    /reasoning effort medium is not supported/u);
});

test("context_len refuses by name on a provider that has no such option", async () => {
  const { service: sessions } = service({
    models: { "codex-local": [{ id: "gpt-5", model: "gpt-5" }] },
    settable: { "codex-local": ["model", "effort"] },
    observed: { model: "gpt-5" },
  });

  await assert.rejects(sessions.optionsForIdentity("codex-local", "t", "m", "context_len"),
    /has no option context_len/u);
  await assert.rejects(sessions.setOptionForIdentity("codex-local", "t", "m", "context_len", "1m"),
    /has no option context_len/u);
});

test("a Cursor session reports the values its model declares, not QiYan's ladder", async () => {
  const { service: sessions } = service({
    models: { cursor: CURSOR },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  // `medium` is in `supportedReasoningEfforts` -- the ladder the legacy tool validates against --
  // and reporting it here would offer the owner a level `set_option` then refuses.
  assert.deepEqual(effort!.values, ["low", "high", "max"]);

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  assert.deepEqual(context!.values, ["300k", "1m"]);
  // A row whose provider declares no default still reports none: nothing is invented for it.
  assert.equal(context!.applied, null);
});

// "Not set" was true of the OWNER's choice and told nobody what the worker was running, because
// the provider picked unseen and reported nothing back. The host now sends the provider's own
// declared default on every turn the owner has set nothing on, so the panel has a real answer.
test("a dial the owner has not set reports the default the provider declares and the host sends", async () => {
  const withDefaults = [{
    ...CURSOR[0]!,
    defaultEffort: "high",
    defaultContextLength: "300k",
    defaultContextDowngradedFrom: "1m",
  }];
  const { service: sessions } = service({
    models: { cursor: withDefaults },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.requested, null, "the owner has set nothing");
  assert.equal(effort!.applied, "high");
  assert.match(effort!.note ?? "", /own default/u);

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  assert.equal(context!.applied, "300k");
  // The owner is told which tier they are on and that it is not the one the provider's own
  // default names -- QiYan picking the dearer tier silently is the failure being avoided.
  assert.match(context!.note ?? "", /1m, which is max mode/u);
  assert.match(context!.note ?? "", /300k/u);
});

// The owner's OWN stored level, not the model default, is what every Cursor send carries --
// nothing ever populates `observed.effort` on this provider. Reporting the default over it would
// print a level the worker is not running, which is worse than the "not set" this replaced.
test("a dial the owner HAS set reports their level, not the model's default", async () => {
  const withDefaults = [{ ...CURSOR[0]!, defaultEffort: "high" }];
  const { service: sessions, controls } = service({
    models: { cursor: withDefaults },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  controls.setEffort("cursor", "t", "m", "low");

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.requested, "low");
  assert.equal(effort!.applied, "low");
  // And no note claiming the default is what gets sent, because it is not.
  assert.equal(effort!.note, undefined);
});

// A model whose every declared variant is max mode has no ordinary tier to fall back to, so the
// host sends nothing of its own rather than buying the dearer one. "Not set" is then the truth,
// and the panel says why instead of leaving the owner to guess.
test("a model with no ordinary tier reports nothing applied, and says why", async () => {
  const allMaxMode = [{ ...CURSOR[0]!, defaultsAllMaxMode: true }];
  const { service: sessions } = service({
    models: { cursor: allMaxMode },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.applied, null);
  assert.match(effort!.note ?? "", /every setting this model declares is max mode/u);

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  assert.equal(context!.applied, null);
  assert.match(context!.note ?? "", /every context length this model declares is max mode/u);
});

// A turn now carries one whole declared variant, so it sends parameters the panel has no dial
// for. Those are the provider's own values, but sending them unannounced is still sending them.
test("parameters beyond the two dials are named rather than sent in silence", async () => {
  const withExtras = [{ ...CURSOR[0]!, defaultEffort: "high", defaultOtherParams: [{ id: "fast", value: "false" }] }];
  const { service: sessions } = service({
    models: { cursor: withExtras },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.match(effort!.note ?? "", /fast=false/u);
});

test("a model with no effort dial reports settable:false with a reason, not an empty list", async () => {
  const gemini = [{ id: "gemini-3.1-pro", supportedReasoningEfforts: [] }];
  const { service: sessions } = service({
    models: { cursor: gemini }, settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "gemini-3.1-pro" },
  });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.settable, false);
  assert.match(effort!.note ?? "", /no reasoning effort/u);
});

test("a session whose model is not known yet says so rather than reporting no options", async () => {
  const { service: sessions } = service({ models: { cursor: CURSOR }, settable: { cursor: ["model", "effort"] } });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.settable, false);
  assert.match(effort!.note ?? "", /not known yet/u);
});

test("setting an option stores exactly the declared value, and refuses anything else", async () => {
  const { service: sessions, controls } = service({
    models: { cursor: CURSOR }, settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  await sessions.setOptionForIdentity("cursor", "t", "m", "context_len", "1m");
  assert.deepEqual(controls.settings("cursor", "t", "m").options, { context_len: "1m" });

  await assert.rejects(sessions.setOptionForIdentity("cursor", "t", "m", "context_len", "2m"),
    /must be one of 300k, 1m/u);
});

// Invalidation. The model change and the drop are ONE write, and what was dropped is reported.
test("changing the model drops an option the new model does not offer", async () => {
  const models = [
    ...CURSOR,
    { id: "gemini-3.1-pro", supportedReasoningEfforts: [] },
  ];
  const { service: sessions, controls } = service({
    models: { cursor: models }, settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  await sessions.setOptionForIdentity("cursor", "t", "m", "context_len", "1m");
  sessions.commitEffortForIdentity("cursor", "t", "m", "high");

  const dropped = await sessions.planModelChange("cursor", "t", "m", "gemini-3.1-pro");
  assert.deepEqual(dropped.sort(), ["context_len", "effort"]);

  sessions.commitModelChange("cursor", "t", "m", "gemini-3.1-pro", dropped);
  const after = controls.settings("cursor", "t", "m");
  assert.equal(after.model, "gemini-3.1-pro");
  assert.equal(after.effort, undefined, "a stale effort must not ship on the next turn");
  assert.equal(after.options, undefined);
});

test("a model that still offers the recorded value drops nothing", async () => {
  const models = [...CURSOR, { id: "kimi-k3-mini", effortParameter: { id: "effort", values: ["low", "high", "max"] }, contextLengths: ["300k", "1m"] }];
  const { service: sessions } = service({
    models: { cursor: models }, settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  await sessions.setOptionForIdentity("cursor", "t", "m", "context_len", "1m");
  sessions.commitEffortForIdentity("cursor", "t", "m", "high");

  assert.deepEqual(await sessions.planModelChange("cursor", "t", "m", "kimi-k3-mini"), []);
});

// The self-heal that makes the send path's permanent tolerance removable on evidence.
test("refreshing the projection rewrites an effort stored by an earlier binary", async () => {
  const { service: sessions, controls } = service({
    models: { cursor: CURSOR }, settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  // The shape an upgrade leaves behind: a canonical word this model does not declare.
  controls.setEffort("cursor", "t", "m", "medium");

  await sessions.refreshSessionOptions("cursor", [{ thread_id: "t", mapping_id: "m" }]);

  assert.equal(controls.settings("cursor", "t", "m").effort, "low", "rounded down to the nearest declared level");
  const views = sessions.sessionOptions("cursor", "t", "m");
  assert.ok(views, "the panel's projection is populated after a refresh");
  assert.equal(views!.find((view) => view.name === "context_len")?.settable, true);
});

test("a session that was never refreshed has no projection, which the panel shows as unknown", () => {
  const { service: sessions } = service({ models: { cursor: CURSOR } });
  assert.equal(sessions.sessionOptions("cursor", "t", "m"), undefined);
});

// Atomicity, asserted by DRIVING THE STORE rather than by reasoning about the transaction.
//
// Why it matters: `setModel` is one UPDATE and the drop is another. A crash between them leaves
// `settings.model === args.model` true -- exactly what the recovery proof reads -- while a stale
// option is still recorded and would ship on the next turn. The operation would be declared
// proven and the turn would then fail.
test("a failed drop takes the model change down with it", () => {
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  controls.setModel("cursor", "t", "m", "kimi-k3");
  controls.setEffort("cursor", "t", "m", "high");

  const broken = controls as unknown as { clearOptions(): void };
  const original = broken.clearOptions;
  broken.clearOptions = () => { throw new Error("drop failed"); };
  try {
    assert.throws(() => controls.applyModelChange("cursor", "t", "m", "gemini-3.1-pro", ["effort"]), /drop failed/u);
  } finally {
    broken.clearOptions = original;
  }

  const after = controls.settings("cursor", "t", "m");
  assert.equal(after.model, "kimi-k3", "the model must not be left changed with the stale option still recorded");
  assert.equal(after.effort, "high");
});

// A malformed `options` blob must not break the panel. `settings()` is on the SYNCHRONOUS
// dashboard path, so a parse throw there would stop rendering for every session, not for the
// one row that is bad.
test("a malformed options column reads as no options, not as a crash", () => {
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  controls.setModel("cursor", "t", "m", "kimi-k3");
  db.prepare("UPDATE session_controls SET options = ? WHERE endpoint_id = ?").run("{not json", "cursor");

  const settings = controls.settings("cursor", "t", "m");
  assert.equal(settings.model, "kimi-k3");
  assert.equal(settings.options, undefined);
});

// `model` and `effort` keep their own columns. A JSON key with either name would give one
// setting two homes, and the readers would disagree about which is authoritative.
test("model and effort never land in the options blob", () => {
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  controls.setOption("cursor", "t", "m", "model", "kimi-k3");
  controls.setOption("cursor", "t", "m", "effort", "high");

  const row = db.prepare("SELECT model, effort, options FROM session_controls WHERE endpoint_id = ?").get("cursor") as
    { model: string; effort: string; options: string | null };
  assert.equal(row.model, "kimi-k3");
  assert.equal(row.effort, "high");
  assert.equal(row.options, null, "neither may be written as a JSON key");
});

// The self-heal must not touch the two providers this change is meant to leave alone.
//
// Claude's live overlay can narrow a model's effort set, so a stored effort can stop being
// declared without any upgrade. Rewriting it would be a silent downgrade of an owner's setting,
// in the background, with no notice.
test("a stored effort is never rewritten on a provider with no per-model effort parameter", async () => {
  const narrowed = [{ id: "opus", model: "opus", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }];
  const { service: sessions, controls } = service({ models: { "claude-local": narrowed }, observed: { model: "opus" } });
  controls.setEffort("claude-local", "t", "m", "medium");

  await sessions.refreshSessionOptions("claude-local", [{ thread_id: "t", mapping_id: "m" }]);

  assert.equal(controls.settings("claude-local", "t", "m").effort, "medium",
    "the owner's setting stands; only Cursor's own vocabulary is re-resolved");
});

// One catalogue fetch per endpoint, not one per session. `model/list` is uncached and paginated,
// and this runs right after startup recovery on every managed session.
test("refreshing several sessions on one endpoint fetches the catalogue once", async () => {
  let fetches = 0;
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = { request: async () => { fetches += 1; return { data: CURSOR, nextCursor: null }; } };
  const sessions = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined, () => true, () => undefined,
    () => ({ model: "kimi-k3" }), () => true, () => ["model", "effort", "context_len"],
  );

  await sessions.refreshSessionOptions("cursor", [
    { thread_id: "t1", mapping_id: "m" }, { thread_id: "t2", mapping_id: "m" }, { thread_id: "t3", mapping_id: "m" },
  ]);

  assert.equal(fetches, 1);
  assert.ok(sessions.sessionOptions("cursor", "t3", "m"));
});

// A session whose model is not known yet is left UNPROJECTED, so the panel keeps rendering it as
// unknown. Projecting it would mark every option but `model` unsettable, and the panel renders
// what is settable -- so the effort row would vanish, saying "this model has no effort" when the
// truth is "we do not know this session's model".
test("a session with no known model gets no projection rather than a projection of nothing", async () => {
  const { service: sessions } = service({
    models: { cursor: CURSOR }, settable: { cursor: ["model", "effort", "context_len"] },
  });

  await sessions.refreshSessionOptions("cursor", [{ thread_id: "t", mapping_id: "m" }]);

  assert.equal(sessions.sessionOptions("cursor", "t", "m"), undefined);
});

// The warm-up case, which shipped broken in v1.6.0 and was found on live sessions.
//
// Claude's catalogue is a static FLOOR (`default`, `opus`, `sonnet`, …) plus a live OVERLAY of
// the concrete ids those aliases resolve to (`claude-opus-5-5`). The overlay is built from a
// loaded thread, and at startup recovery there is none -- so a session whose pending model is
// one of those concrete ids resolved to nothing and was left unprojected. Nothing re-ran it, so
// the panel showed that session as unknown for the life of the process.
test("a session left unprojected by a cold catalogue is projected once the catalogue warms up", async () => {
  const FLOOR = [{ id: "default", model: "default", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }];
  const WARM = [...FLOOR, { id: "claude-opus-5-5", model: "claude-opus-5-5", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }] }];
  let catalogue = FLOOR;
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = { request: async () => ({ data: catalogue, nextCursor: null }) };
  const sessions = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined, () => true, () => undefined,
    () => ({ model: "default" }), () => true, () => ["model", "effort"],
  );
  // The shape the live sessions were in: a pending model that only the overlay knows.
  controls.setModel("claude-local", "t", "m", "claude-opus-5-5");

  await sessions.refreshSessionOptions("claude-local", [{ thread_id: "t", mapping_id: "m" }]);
  assert.equal(sessions.sessionOptions("claude-local", "t", "m"), undefined,
    "a cold catalogue cannot resolve the pending model, and must not invent an answer");

  // A turn has now loaded a thread, so the overlay exists.
  catalogue = WARM;
  await sessions.refreshSessionOptions("claude-local", [{ thread_id: "t", mapping_id: "m" }]);

  const views = sessions.sessionOptions("claude-local", "t", "m");
  assert.ok(views, "the projection must fill in once the model resolves");
  assert.deepEqual(views!.find((view) => view.name === "effort")?.values, ["high", "max"],
    "and it must describe the PENDING model, which is what the next turn will run");
});

// Catalogue reads are uncached round trips, and the triggers can coincide: a resume and a first
// turn land close together.
test("concurrent refreshes of one endpoint collapse into a single catalogue fetch", async () => {
  let fetches = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = { request: async () => { fetches += 1; await gate; return { data: CURSOR, nextCursor: null }; } };
  const sessions = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined, () => true, () => undefined,
    () => ({ model: "kimi-k3" }), () => true, () => ["model", "effort", "context_len"],
  );

  const first = sessions.refreshSessionOptions("cursor", [{ thread_id: "t", mapping_id: "m" }]);
  const second = sessions.refreshSessionOptions("cursor", [{ thread_id: "t", mapping_id: "m" }]);
  release();
  await Promise.all([first, second]);

  assert.equal(fetches, 1, "the second refresh must not issue its own catalogue read");
  assert.ok(sessions.sessionOptions("cursor", "t", "m"));
});

// ...but a session the running pass never saw is NOT the same work. A refresh walks the list it
// was handed at call time, so a session created after that snapshot is not in it, and dropping
// its request left a brand new worker reading "unknown" in the panel until its first turn --
// which is the exact state `create_session`'s refresh exists to prevent. Two workers created on
// one endpoint inside a single catalogue read (~14s against Cursor) is all it takes.
test("a session the running refresh never saw is refreshed after it, not dropped", async () => {
  let fetches = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = { request: async () => { fetches += 1; await gate; return { data: CURSOR, nextCursor: null }; } };
  const sessions = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined, () => true, () => undefined,
    () => ({ model: "kimi-k3" }), () => true, () => ["model", "effort", "context_len"],
  );

  const first = sessions.refreshSessionOptions("cursor", [{ thread_id: "first", mapping_id: "m1" }]);
  // The second worker was created while the first fetch was still in the air.
  const second = sessions.refreshSessionOptions("cursor", [{ thread_id: "second", mapping_id: "m2" }]);
  release();
  await Promise.all([first, second]);

  assert.ok(sessions.sessionOptions("cursor", "second", "m2"),
    "the worker created mid-fetch must still reach the panel projected");
  assert.ok(sessions.sessionOptions("cursor", "first", "m1"), "and the first one is unaffected");
  assert.equal(fetches, 2, "one re-run for everything held back, not one fetch per caller");
});

// The queue must survive the pass it was waiting on FAILING. A catalogue read failing is when
// refreshes cluster -- an endpoint coming back is what triggers them -- so abandoning the held
// sessions there would reinstate the bug exactly where it is most likely.
test("a session held during a refresh that fails is still refreshed afterwards", async () => {
  let fetches = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = {
    request: async () => {
      fetches += 1;
      if (fetches === 1) { await gate; throw new Error("endpoint went away"); }
      return { data: CURSOR, nextCursor: null };
    },
  };
  const sessions = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined, () => true, () => undefined,
    () => ({ model: "kimi-k3" }), () => true, () => ["model", "effort", "context_len"],
  );

  const first = sessions.refreshSessionOptions("cursor", [{ thread_id: "first", mapping_id: "m1" }]);
  const second = sessions.refreshSessionOptions("cursor", [{ thread_id: "second", mapping_id: "m2" }]);
  release();

  // The failure still reaches the caller -- the drain must not swallow the error it ran after.
  await assert.rejects(() => first, /endpoint went away/u);
  await second;

  assert.ok(sessions.sessionOptions("cursor", "second", "m2"),
    "the held session is refreshed even though the pass it waited on failed");
  assert.equal(sessions.sessionOptions("cursor", "first", "m1"), undefined,
    "and the session whose own fetch failed stays unprojected, not invented");
});

// Three callers, one of them for a session already covered: the re-run is still single, and the
// request that was genuinely the same work adds nothing to it.
test("sessions held back during one refresh are served by a single re-run", async () => {
  let fetches = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  const pool = { request: async () => { fetches += 1; await gate; return { data: CURSOR, nextCursor: null }; } };
  const sessions = new SessionService(
    pool as never, {} as never, {} as never, controls, {} as never, {} as never,
    {} as never, {} as never, undefined, () => true, () => undefined,
    () => ({ model: "kimi-k3" }), () => true, () => ["model", "effort", "context_len"],
  );

  const calls = [
    sessions.refreshSessionOptions("cursor", [{ thread_id: "a", mapping_id: "m" }]),
    sessions.refreshSessionOptions("cursor", [{ thread_id: "b", mapping_id: "m" }]),
    sessions.refreshSessionOptions("cursor", [{ thread_id: "c", mapping_id: "m" }]),
    sessions.refreshSessionOptions("cursor", [{ thread_id: "a", mapping_id: "m" }]),
  ];
  release();
  await Promise.all(calls);

  for (const thread of ["a", "b", "c"]) {
    assert.ok(sessions.sessionOptions("cursor", thread, "m"), `${thread} must be projected`);
  }
  assert.equal(fetches, 2, "the first fetch, then one re-run covering both held sessions");
});

test("a context length that switches the model into max mode is marked, and the others are not", async () => {
  // Cursor's `1m` is not a bigger window at the same price: it is a billing tier. The panel and
  // the tool listed it beside `300k` with nothing to tell them apart, so choosing it read as a
  // context tweak.
  const { service: sessions } = service({
    models: { cursor: [{ ...CURSOR[0]!, maxModeContextLengths: ["1m"] }] },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  assert.deepEqual(context!.values, ["300k", "1m"]);
  assert.deepEqual(context!.maxModeValues, ["1m"]);
  assert.match(context!.note ?? "", /1m switch(es)? this model into max mode/u);

  // The option that costs nothing extra carries no warning, so the warning keeps its meaning.
  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.maxModeValues, undefined);
});

test("a model whose catalogue marks no max mode carries no cost note", async () => {
  const { service: sessions } = service({
    models: { cursor: CURSOR }, settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  assert.equal(context!.maxModeValues, undefined);
  assert.equal(context!.note, undefined);
});

// A turn carries one whole declared variant, so setting one dial moves the other. Reporting the
// no-setting default beside the owner's own setting would name a pair no turn carried -- the
// same failure as reporting a default over their setting, arriving by the other door.
test("a dial the owner has not set reports the value their OTHER setting pairs it with", async () => {
  const coupled = [{
    ...CURSOR[0]!,
    defaultEffort: "high",
    defaultContextLength: "300k",
    defaultContextByEffort: { low: "128k", high: "300k" },
    defaultEffortByContext: { "128k": "low", "300k": "high" },
  }];
  const { service: sessions, controls } = service({
    models: { cursor: coupled },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  controls.setEffort("cursor", "t", "m", "low");

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  // `low` lives only on the 128k variant, so that is the window the turn runs in -- not the
  // 300k the no-setting default names.
  assert.equal(context!.applied, "128k");
});

// Where the owner's choice is carried only by a max-mode variant, QiYan sends nothing on the
// other dial at all. "Not set" is then the truth, and inventing a value to avoid it would be the
// fabrication this whole change exists to end.
test("a choice only max mode carries reports no paired value, and says why", async () => {
  const coupled = [{
    ...CURSOR[0]!,
    defaultEffort: "high",
    defaultContextLength: "300k",
    defaultEffortByContext: { "300k": "high" },
  }];
  const { service: sessions, controls } = service({
    models: { cursor: coupled },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  controls.setOption("cursor", "t", "m", "context_len", "1m");

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.applied, null);
  assert.match(effort!.note ?? "", /only a max-mode variant carries the context length you chose/u);
});

// QiYan lowering the owner's reasoning level to stay off the dearer billing tier is a real
// trade. Reporting the substitute as "this model's own default" would conceal that it made one.
test("an effort QiYan substituted to avoid max mode is named as a substitution", async () => {
  const downgraded = [{ ...CURSOR[0]!, defaultEffort: "low", defaultEffortDowngradedFrom: "high" }];
  const { service: sessions } = service({
    models: { cursor: downgraded },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.applied, "low");
  assert.match(effort!.note ?? "", /own default runs at high, which is max mode/u);
  assert.match(effort!.note ?? "", /QiYan sends low instead/u);
});

// A stored level this model does not declare is ordinary, not hypothetical: the owner set it on
// a model that spells it that way and switched. `healStoredEffort` deliberately leaves such a
// row alone, so it lives for the whole session, and the send path refuses it by name when the
// turn comes. A projection that threw on it would take down this session's entire option panel
// -- `projectFrom` maps every option -- and every session after it in `refreshEndpointOptions`.
test("a stored effort this model does not declare does not break the option panel", async () => {
  const coupled = [{
    ...CURSOR[0]!,
    defaultEffort: "high",
    defaultContextLength: "300k",
    defaultContextByEffort: { low: "128k", high: "300k" },
  }];
  const { service: sessions, controls } = service({
    models: { cursor: coupled },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  controls.setEffort("cursor", "t", "m", "extra-high");

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  // No pairing can be read for a level the model has no name for, so the no-setting default
  // stands rather than the panel failing.
  assert.equal(context!.applied, "300k");
  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.equal(effort!.requested, "extra-high");
});

// The downgrade sentence describes what QiYan sends WHEN THE OWNER SETS NOTHING. Printed beside
// their own choice it contradicts `applied` in the same object.
test("the max-mode downgrade is not explained to an owner who set the dial themselves", async () => {
  const downgraded = [{
    ...CURSOR[0]!, maxModeContextLengths: ["1m"],
    defaultContextLength: "300k", defaultContextDowngradedFrom: "1m",
  }];
  const { service: sessions, controls } = service({
    models: { cursor: downgraded },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  controls.setOption("cursor", "t", "m", "context_len", "1m");

  const [context] = await sessions.optionsForIdentity("cursor", "t", "m", "context_len");
  assert.equal(context!.applied, "1m");
  assert.doesNotMatch(context!.note ?? "", /QiYan sends 300k/u);
  // The billing warning on `1m` itself still stands -- that one is about their own choice.
  assert.match(context!.note ?? "", /max mode, which is billed at a higher rate/u);
});

// The extra parameters are the zero-setting answer, so they are reported only as that. Under an
// owner's own setting the chosen variant can carry different values for them.
test("the parameters beyond the two dials are named only when the owner has set nothing", async () => {
  const withExtras = [{
    ...CURSOR[0]!, defaultEffort: "high", defaultOtherParams: [{ id: "fast", value: "false" }],
  }];
  const { service: sessions, controls } = service({
    models: { cursor: withExtras },
    settable: { cursor: ["model", "effort", "context_len"] },
    observed: { model: "kimi-k3" },
  });
  controls.setEffort("cursor", "t", "m", "low");

  const [effort] = await sessions.optionsForIdentity("cursor", "t", "m", "effort");
  assert.doesNotMatch(effort!.note ?? "", /fast=false/u);
});

test("every effort a Cursor model declares can be set by its own name", async () => {
  const models = [{ ...CURSOR[0]!, effortParameter: { id: "effort", values: ["none", "low", "extra-high"] } }];
  const { service: sessions } = service({ models: { cursor: models }, observed: { model: "kimi-k3" } });
  for (const value of ["none", "low", "extra-high"]) {
    assert.equal(await sessions.resolveEffortForIdentity("cursor", "t", "m", value), value);
  }
  assert.equal(await sessions.resolveEffortForIdentity("cursor", "t", "m", "xhigh"), "extra-high");
  await assert.rejects(sessions.resolveEffortForIdentity("cursor", "t", "m", "ultra"), /not supported/u);
});
