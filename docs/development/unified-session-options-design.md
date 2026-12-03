# Design: unified session options (`model`, `effort`, `context_len`)

Status: revision 2, after review. Revision 1's layering was wrong in two load-bearing ways; §9
records what changed and why, because a design whose corrections are invisible invites the same
mistakes again.

Goal: one way to ask what a worker's session can be configured with, and one way to set it, plus
a worker panel that shows every setting that is actually settable on that session's model.

Non-goals: changing what a setting MEANS to a provider; adding settings no provider has; a
general config system.

## 1. Why

- **Cursor models declare a parameter space, not a single effort.** Each model carries its own
  parameters: `effort` / `reasoning` / `reasoning_effort` (the id differs per model), `context`
  (`300k`/`1m`, or `272k`/`1m`), `thinking`, `fast`. Value sets differ — `kimi-k3` offers
  `low|high|max` with no `medium`, `glm-5.2` only `high|max`, `gemini-4-carbon` stops at `high`,
  and the Gemini 3.x line declares none.
- **Context length has no QiYan concept at all**, so a second single-purpose tool would repeat
  the problem the moment a fourth option appears.
- **The owner cannot currently see what a worker is configured with.** The panel shows model and
  effort; nothing shows context length, and nothing says which settings this model even has.

## 2. Facts this starts from (verified against the code, with the review's corrections)

- `set_session_model` / `set_reasoning_effort` are assistant tools (`src/assistant/tools.ts:43-44`).
  They do **not** have a capability gate each: `assertSettingsSettable`
  (`production-app.ts:5429`) gates both, and only `set_reasoning_effort` adds
  `assertReasoningEffortSupported` (`:5444`), whose single read of `supportsReasoningEffort`
  (`:5449`) is now dead code because all three providers answer true.
- **There is no `codex-runtime.ts`.** `src/endpoints/` has `claude-runtime.ts` and
  `cursor-runtime.ts`, both QiYan-authored dispatchers. A Codex endpoint's requests go to the real
  Codex app-server, whose method set is generated and closed
  (`src/app-server/generated/ClientRequest.ts:124`). **No new protocol method can be added for
  Codex**, which kills revision 1's `options/list`.
- **`current` is OBSERVED, `pending` is what QiYan set.** `auto_session_info.model.current` is
  `facts.currentSettings.model` (`src/assistant/session-dashboard.ts:64`), backed by
  `session_dashboard_facts.current_model` / `current_effort` (`migrations.ts:202-203`), written by
  `observeCurrentSettings` from `thread/settings/updated` notifications
  (`session-observer.ts:241-245`) and `thread/resume` responses (`:138-141`). Revision 1 claimed
  the opposite.
- **`session_controls` has literal `model TEXT, effort TEXT` columns** (`migrations.ts:725-734`),
  with hand-written `setModel`/`setEffort`/`settings`/`consumeSettings`
  (`src/storage/session-control-store.ts:4-45`). `PendingSessionSettings { model?; effort? }`
  flows through `consumeSettingsIfNative` (`service.ts:437`), the live send path
  (`production-app.ts:5665`), crashed-send recovery (`:5942`) and the recovery proof (`:6247`).
  There is no slot for a third option.
- **The panel snapshot is synchronous and lease-free.** `SessionDashboard.snapshot()`
  (`session-dashboard.ts:51-73`) runs on every dirty render; `listSessions`
  (`web-reads.ts:85`) is documented "reads only the registry + dashboard snapshots (never the
  pool / thread-read)". Nothing async can be added to that path.
- **The panel already shows `effort ?? "default"`** (`webui-client/src/App.tsx:1353`), and that
  file hand-duplicates the `Session` interface (`:117`) and is only typechecked by
  `npm run check`, never by `npm test`.
- **The assistant is not in `registry.sessions`.** Both gates do `if (!session) return`
  (`:5431-5432`, `:5448-5449`), so neither fires for `assistant`; the tool bodies branch on
  `nickname === "assistant"` and use `registry.snapshot().assistant` (`:5069-5072`, `:5083-5086`).
- **Cursor applies options through `ModelSelection.params`**, verified live:
  `{ id, params: [{ id: "reasoning_effort", value: "low" }] }` finishes and `agent.model` reads
  them back; a bare string throws `Cannot use this model: undefined`.
- **Cursor's defaults are invisible.** Creating an agent with only `{ id }` and running a turn
  leaves `agent.model` as `{"id":"gemini-4-carbon"}` — no params, before the turn, after it, and
  after `reload()`. The catalogue's `isDefault` variant is what the Cursor client preselects, not
  something the SDK applies or reports. **So a fresh worker has no readable effort or context
  length**, and QiYan must say "not set" rather than name a value.

## 3. The option surface

An **option** is a named setting with a declared value set, scoped to a session's current model.
The names are a closed union, like the provider union:

| option | Codex | Claude | Cursor |
| --- | --- | --- | --- |
| `model` | yes | yes | yes |
| `effort` | yes | yes | per model |
| `context_len` | no | no | per model |

```
get_options(nickname, option?)
  -> { options: [ { name, settable, values: string[], set: string|null,
                    observed: string|null, note?: string } ] }

set_option(nickname, option, value)  -> { pending: true }
```

`set` is what QiYan recorded; `observed` is what the provider reported. They are reported
SEPARATELY rather than collapsed into one "current", because for `context_len` there is no
observation source at all (§5) and collapsing them would show a set value as confirmed.

Refusal rules, unchanged from revision 1 because the review did not fault them:

- provider has no such option → `UNSUPPORTED_CAPABILITY`, naming option and provider
- provider has it, this model does not → `settable: false`, empty `values`
- provider has it and this model does → the model's declared values

## 4. No new protocol method

Revision 1 put `options/list` on each runtime. Codex has no runtime to put it on. So:

**Options are a `SessionService` projection over `model/list`,** which every provider already
answers. `SessionService.options(endpoint, thread, mapping)`:

1. reads the session's model (pending, else observed) — the logic `setEffortForIdentity` already
   has (`service.ts:416-432`);
2. calls `listModels(endpoint)` and finds that model's row;
3. projects the row into options:
   - `model` — the catalogue's ids;
   - `effort` — `supportedReasoningEfforts` (Claude/Codex) or the model's effort parameter
     (Cursor, carried on the same row, see below);
   - `context_len` — the model's `context` parameter, Cursor only.

The only change below `SessionService` is that **Cursor's `model/list` carries each model's
parameters**, which `CursorHost.models()` already has in hand. Claude and Codex rows are read
exactly as they are today. No generated protocol is touched, and nothing new is asked of the
Codex app-server.

`listModels` is an uncached paginated `pool.request` (`service.ts:600-609`), so `options()` caches
per endpoint for the duration of a tool call rather than re-fetching the catalogue per option.

## 5. Storage, and what cannot be observed

**Pending options** need a slot. `session_controls` gains an `options TEXT` column holding a JSON
object, and `PendingSessionSettings` gains `options?: Record<string, string>`. `model` and
`effort` KEEP their existing columns — they are read by the live send path, two recovery paths and
the recovery proof, and moving them would put a migration under the crash-recovery path for no
gain. `consumeSettings` returns all three; a provider that is handed an option it does not
understand is a bug in `options()`, not something the send path silently drops.

**Observed options** are a different matter. `session_dashboard_facts` has fixed `current_model` /
`current_effort` columns, merged per-field under a sequence guard
(`session-dashboard-store.ts:232-246`). **There is no observation source for `context_len`** —
no notification carries it, and Cursor has no `thread/settings/updated` at all. So:

- No observed column is added for `context_len`. Inventing one that nothing writes would produce
  a field that is permanently null and indistinguishable from "not yet seen".
- `get_options` and the panel report `set` and `observed` separately, and an option with no
  observation source carries `note: "QiYan cannot read this back from the provider"`.

This is the honest shape, and it is also what Cursor's own measurement demands: a fresh worker
genuinely has no effort or context length that anyone can read.

## 6. Operations, proof and recovery

Revision 1 said the old tools keep their kinds and proof branches "untouched". That is not
achievable; the review is right. Revised:

- `set_session_model` and `set_reasoning_effort` keep their kinds, their proof branches and their
  notices, and are **not** thin aliases — they call the same `SessionService` method but remain
  their own entry points. They keep today's behaviour exactly, including the canonical-ladder
  mapping for Cursor (§7).
- `set_option` is a **new** operation kind with its own proof branch, reading the option back out
  of the controls store: `settings.options?.[args.option] === args.value` for a new option, and
  the existing column for `model` / `effort`. It needs a `recoverableOperationTarget` case
  (`production-app.ts:766-768`) alongside the two existing kinds.
- **The notice is built by one function**, taking the operation and the settings that resulted,
  and called from both the live path and the recovery path (`:6250-6252`). Revision 1 would have
  let a recovered notice contradict the live one when a model change dropped an option; a shared
  builder makes that impossible by construction rather than by matching two strings by hand.
- `get_options` goes in `READ_ONLY_TOOLS` (`tools.ts:117-119`). Missing that classifies it
  `side_effecting` (`:178`), gives it `markDispatched`, and on a crash leaves a row no branch can
  settle — uncertain forever, which is the failure this project refuses on principle.

**Invalidation on a model change** moves into `SessionService.setOption`, so both entry points get
it. Options the new model does not declare are dropped, and the dropped names are returned so the
shared notice builder can name them. A dropped option is reported when the owner makes the change,
not when the next turn fails.

## 7. Cursor's two validators, stated explicitly

Today `CursorHost.models()` advertises **every canonical level** for any model with a dial
(`cursor-host/host.ts:131-137`) and `selection()` rejects a non-canonical value
(`:168-170`) then rounds down (`effort.ts:69-81`). A pure pass-through would make
`set_reasoning_effort('medium')` on `kimi-k3` — which works today by rounding to `low` — invalid.

So both are kept, and the difference is deliberate and documented:

- `set_reasoning_effort` (legacy) takes QiYan's ladder `low|medium|high|xhigh|max` and resolves it
  against the model, rounding down. Unchanged behaviour, for a tool already in the assistant's
  prompt.
- `set_option('effort', …)` takes a value the model **declares**, exactly. `extra-high` stays
  `extra-high`; `medium` on `kimi-k3` is refused, with the model's real values listed.

`get_options` reports the declared values, so the exact path is discoverable and the lossy one
stays available. `CANONICAL_EFFORTS`, `resolveEffort` and `isCanonicalEffort` remain, used only by
the legacy path, and `models().supportedReasoningEfforts` keeps advertising the ladder so the
legacy validator in `setEffortForIdentity` (`service.ts:428`) still passes.

## 8. The panel

The panel cannot call `options()` — its snapshot is synchronous and lease-free. So:

- `AutoSessionInfoSchema` gains optional `options: z.record(...)` carrying `{ set, observed }` per
  option, written on the **dashboard write path** where settings are already recorded, not read at
  render time.
- `model` and `reasoning_effort` stay exactly as they are. They are the same values, and three
  readers plus a hand-duplicated client interface depend on them.
- `WebSessionSummary` gains `options`. `assistantSessionSummary()` (`production-app.ts:5272-5283`)
  is **pending-first** while worker rows are `current`-only; the new field follows the worker
  semantics in both, and that divergence is noted as a pre-existing inconsistency this design does
  not fix.
- `webui-client/src/App.tsx` renders options in a fixed order, omitting any the model does not
  have. Today it shows `effort ?? "default"` (`:1353`) — which asserts a default QiYan cannot see
  (§2) — so that is replaced by "not set" for an option with no value, and the row is absent for
  an option the model does not declare.
- **Downgrade is not free**: `SessionDashboard.init` hard-fails on a schema mismatch
  (`session-dashboard.ts:44-45`), and `version` stays `z.literal(3)`, so a rolled-back binary
  cannot tell a new document from an old one and will refuse to start until the file is removed.
  Stated here rather than discovered during a rollback.

## 9. Capabilities

`supportsReasoningEffort` is replaced by `settableOptions: readonly OptionName[]`. It has exactly
one reader today (`production-app.ts:5449`) and is true everywhere, so the swap is low risk.

It does **not** subsume `settingsSettablePerSession`, read by `assertSettingsSettable`
(`:5435`), which answers a different question: whether this session takes settings at all.
Order: `settingsSettablePerSession` first (can this session be configured), then `settableOptions`
(does this provider have this option), then the model's declared values (does this model). The
registry comment at `provider-registry.ts:151-155` claiming the tool layer refuses an effortless
model by name is **wrong** and is corrected: that refusal comes from `setEffortForIdentity`
(`service.ts:427-429`).

**The assistant identity is resolved explicitly.** Both gates return early when the nickname is
not in `registry.sessions`, which the assistant never is, so the capability check silently does
not apply to it today. `options()` and `setOption()` get `*ForIdentity` variants, and the gates
resolve `assistant` through `registry.snapshot().assistant` instead of returning early.

## 10. What this does NOT fix

- `thinking` and `fast` — Cursor booleans with no cross-provider meaning. Adding them later is
  editing one table.
- Cursor's `last_sent` defects (harness design §11) — a chat-surface problem, its own branch.
- `assistantSessionSummary()`'s pending-first/current-only divergence from worker rows.
- Reading options back from Cursor. `agent.model` echoes only what was set, so it cannot confirm
  a server-side default; `observed` stays null for Cursor options.

## 11. Test plan

- **Seam test**: drive the REAL `SessionService.options()` against the REAL Cursor runtime and
  assert the projection — the pairing that caught three defects when acceptance tests did not.
- **Contract test**: Cursor's parameter ids (`EFFORT_PARAMETER_IDS`, `cursor-host/effort.ts:19`)
  checked against the live catalogue, since a rename would silently make every option unsettable.
- **Refusals**: `get_options('context_len')` on Codex and Claude refuses by name;
  `get_options('effort')` on `gemini-3.1-pro` returns `settable: false`.
- **Two validators**: `set_reasoning_effort('medium')` on `kimi-k3` still resolves to `low`;
  `set_option('effort','medium')` on the same model is refused and lists `low|high|max`.
- **Invalidation**: setting a model that lacks the recorded option drops it, and the notice names
  it — asserted on BOTH the live notice and the one recovery rebuilds.
- **Effect class**: `get_options` is in `READ_ONLY_TOOLS`, asserted directly, because the failure
  it prevents is invisible until a crash.
- **Acceptance**: an option set through `set_option` is carried into a real Cursor turn and read
  back from `agent.model` — the effect, not the tool's return.
- **Panel**: a session on a model with no effort shows no effort row; one with an unset effort
  shows "not set", never "default". `npm run check`, since `App.tsx` is not typechecked by tests.
