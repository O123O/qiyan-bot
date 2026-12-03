# Design: unified session options (`model`, `effort`, `context_len`)

Status: revision 5, after four reviews. Reviewed GO for implementation. Each revision had one structural mistake of the same
shape — a distinction placed where the code cannot see it — and §12 records all of them, because a
design whose corrections are invisible invites them again.

Goal: one way to ask what a worker's session can be configured with, one way to set it, and a
worker panel showing every setting that is actually settable on that session's model.

Non-goals: changing what a setting MEANS to a provider; adding settings no provider has; a
general config system.

## 1. Why

- **Cursor models declare a parameter space, not a single effort.** The parameter id differs per
  model (`effort` / `reasoning` / `reasoning_effort`), so do the values — `kimi-k3` offers
  `low|high|max` with no `medium`, `glm-5.2` only `high|max`, `gemini-4-carbon` stops at `high`,
  the Gemini 3.x line declares none — and `context` (`300k`/`1m`) is a second dial entirely.
- **Context length has no QiYan concept**, so a second single-purpose tool repeats the problem
  the moment a fourth option appears.
- **The owner cannot see what a worker is configured with**, and what the panel does show is
  weaker than it looks (§2).

## 2. Facts this starts from (verified, including both reviews' corrections)

- `set_session_model` / `set_reasoning_effort` are assistant tools (`src/assistant/tools.ts:43-44`).
  They do not have a capability gate each: `assertSettingsSettable` (`production-app.ts:5429`)
  gates both; only `set_reasoning_effort` adds `assertReasoningEffortSupported` (`:5444`), whose
  one read of `supportsReasoningEffort` (`:5449`) is dead code now that all three providers
  answer true.
- **There is no `codex-runtime.ts`.** Claude and Cursor have QiYan-authored dispatchers; a Codex
  endpoint talks to the real Codex app-server, whose method set is generated and closed
  (`src/app-server/generated/ClientRequest.ts:124`). **No new protocol method can be added for
  Codex**, and no new field can be added to its `TurnStartParams`.
- **`auto_session_info.*.current` is NOT provider-confirmed.** It has two writers:
  `thread/settings/updated` notifications and `thread/resume` responses
  (`session-observer.ts:241-245`, `:138-141`), AND — for every provider — `result.appliedSettings`
  (`production-app.ts:4885`), which is literally the settings object just sent
  (`service.ts:186`). **Cursor has no settings notifications, so for Cursor `current` is QiYan
  echoing its own send.** Revision 1 called it "what QiYan set" (wrong), revision 2 called it
  "what the provider reported" (also wrong). §3 names it honestly.
- **`session_controls` has literal `model TEXT, effort TEXT` columns** (`migrations.ts:725-734`),
  with hand-written accessors (`src/storage/session-control-store.ts:4-45`). `consumeSettings` is
  a per-field **compare-and-clear** (`:36-41`), not a plain read. `settings()` is called from
  `SessionDashboard.snapshot()` (`session-dashboard.ts:57`) on every dirty render.
- **`...settings` is spread straight into `startTurn`** (`service.ts:155`), so anything added to
  `PendingSessionSettings` reaches every provider's turn params.
- **Cursor's send path has its own effort validator.** `CursorHost.selection()` rejects any
  non-canonical value (`cursor-host/host.ts:168-170`) and rounds down (`effort.ts:69-81`). It is
  reached per turn and knows nothing about which tool wrote the value.
- **The panel snapshot is synchronous and lease-free** (`session-dashboard.ts:51-73`,
  `web-reads.ts:85`), and `observeCurrentSettings` and its callers are synchronous and DB-only
  (`session-dashboard-store.ts:232-256`, `session-observer.ts:125-144`). **Nothing on that path
  can reach `listModels`.**
- **The panel shows `effort ?? "default"`** (`webui-client/src/App.tsx:1353`), in a hand-duplicated
  `Session` interface (`:117`) typechecked only by `npm run check`.
- **The assistant is not in `registry.sessions`**, so both gates return early for it
  (`:5431-5432`, `:5448-5449`) and the capability check silently does not apply.
- **Cursor applies options through `ModelSelection.params`**, verified live. A bare string throws
  `Cannot use this model: undefined`.
- **Cursor's defaults are invisible.** An agent created with only `{ id }` keeps
  `agent.model == {"id":"…"}` before a turn, after it, and after `reload()`. The catalogue's
  `isDefault` variant is what the Cursor client preselects, not something the SDK applies or
  reports. **A fresh worker has no readable effort or context length.**

## 3. The option surface

```
get_options(nickname, option?)
  -> { options: [ { name, settable, values: string[],
                    requested: string|null, applied: string|null, note?: string } ] }

set_option(nickname, option, value)  -> { pending: true, dropped: string[] }
```

| option | Codex | Claude | Cursor |
| --- | --- | --- | --- |
| `model` | yes | yes | yes |
| `effort` | yes | yes | per model |
| `context_len` | no | no | per model |

**`requested`** is recorded and not yet sent. **`applied`** is what the most recent turn was sent
with — a self-echo, strengthened by provider notifications where a provider has them (Claude,
Codex) and never strengthened for Cursor. The field is called `applied`, not `current` or
`observed`, because QiYan knows what it sent and does not know what the provider did with it.
There is no third field claiming provider confirmation, since for two of three providers nothing
could write it.

Refusals:

- provider has no such option → `UNSUPPORTED_CAPABILITY`, naming option and provider
- provider has it, this model does not → `settable: false`, empty `values`
- provider has it and this model does → the model's declared values

## 4. No new protocol method: options are a projection over `model/list`

Every provider already answers `model/list`. `SessionService.options(endpoint, thread, mapping)`:

1. reads the session's model (requested, else applied) — the logic `setEffortForIdentity` already
   has (`service.ts:416-432`);
2. calls `listModels(endpoint)`, finds that model's row;
3. projects: `model` from the catalogue ids; `effort` from `supportedReasoningEfforts`
   (Claude/Codex) or the model's effort parameter (Cursor); `context_len` from `context` (Cursor).

The only change below the service is that **Cursor's `model/list` rows carry their parameters** —
`CursorHost.models()` already holds them (`host.ts:123-139`) and `modelList()` is a pass-through
whose annotation widens (`cursor-runtime.ts:420-423`). Nothing new is asked of the Codex
app-server. `options()` caches the catalogue per endpoint for the duration of a tool call.

## 5. One vocabulary in storage: resolve at set time

Revision 2 kept a canonical ladder at the tool layer and declared values at the option layer,
while a third validator sat on the send path with no idea which wrote the value. The sequence
that breaks it: `set_option('effort','extra-high')` stores exactly, the next turn reaches
`selection()`, `isCanonicalEffort('extra-high')` is false, **the turn fails**.

So **resolution moves to set time, and storage holds one vocabulary: the value the provider
declares.**

- `set_option(name, value)` validates `value` against the model's declared values and stores it
  as given.
- `set_reasoning_effort(effort)` (legacy) takes QiYan's ladder, resolves it against the model —
  rounding down, today's behaviour — and stores **the resolved declared value**. Its notice names
  what it resolved to, so `medium` on `kimi-k3` reports `low` rather than reporting `medium` and
  running `low`.
- `CursorHost.selection()` validates against the **catalogue**, not `isCanonicalEffort`. By then
  every stored value is already declared, so the check is a guard, not a translation.
- `CANONICAL_EFFORTS` and `resolveEffort` move to the set-time path and are the legacy tool's
  only users. `isCanonicalEffort` leaves the send path.
- `resolveEffort`'s unrecognised-vocabulary fallback must stop returning `parameter.values[0]`
  (`effort.ts:79`) — silently setting the first declared value is a choice nobody made. It
  refuses instead, naming the values.

**The resolver is fed normalized strings, through one extractor.** `resolveEffort` takes
`values: readonly string[]` and ranks each entry, but Claude and Codex declare
`supportedReasoningEfforts: Array<{ reasoningEffort: string }>` (`endpoints/claude-models.ts:32`,
built at `:51`; Codex's `ReasoningEffortOption` adds a `description`). Handing those arrays to the
resolver makes every `RANKS.get(...)` undefined, `ranked` empty — and, with the `values[0]`
fallback now removed, **`set_reasoning_effort` would refuse every effort on two providers**. A
silent wrong answer would have become a loud outage. `service.ts:428` already accepts both shapes
(`candidate.reasoningEffort === effort || candidate === effort`); that normalization is hoisted
into one extractor used by the resolver and by `options()`.

**The rank table is a closed vocabulary over an open provider enum.** Codex's `ReasoningEffort` is
`string`, so a provider-side addition (`minimal`, say) is outside `RANKS`. With other values
present it rounds; with none recognised it refuses. Refusing is correct — QiYan must not rank a
level it has never heard of — but the asymmetry is deliberate and stated rather than discovered.

**Values already in `session_controls` must not break the first turn after deploy.** A Cursor
session with pending `effort = 'medium'` on `kimi-k3`, written by the current binary, survives the
upgrade. The new catalogue-based `selection()` would refuse it, and because Cursor is
`settingsPersistNatively: false` (`provider-registry.ts:129`), `consumeSettingsIfNative` never
clears it (`service.ts:438-439`) — so **every turn fails until someone sets the effort again**.
That is this design's own failure mode arriving through the upgrade instead of through a tool.
**Not resolved by a migration.** `Migration = string | ((db: DatabaseSync) => void)`
(`migrations.ts:3`) is synchronous by type and runs at startup under the database lease, so a
catalogue fetch there is impossible rather than merely misplaced — and forcing one would hold the
DB lease on a network call during a startup with a <15s budget on an NFS-latency-sensitive
database.

Resolved instead by **permanent tolerance plus self-heal**:

- `selection()` tries the model's declared values first and falls back to resolving through the
  ladder. This is not a new concession — it is exactly what `selection()` does today
  (`cursor-host/host.ts:178`) — and it is **permanent**, not "one release". Because Cursor never
  clears a pending setting, a stale value lives for the life of the SESSION, not of a release;
  retiring tolerance on a schedule would re-open the outage for every session nobody happened to
  re-set.
- `refreshSessionOptions` **re-resolves a non-declared stored `effort` and writes it back**. It
  already holds the catalogue, is async, is backgrounded, and already runs for every managed
  session at resume. Tolerance then becomes removable on evidence — no stale rows remain — rather
  than on a calendar. Failure there is harmless, which a migration failure would not be.

Cursor rows still carry `supportedReasoningEfforts` (the ladder, for the legacy validator at
`service.ts:428`) alongside `parameters` (declared). Two vocabularies on one row is a real cost;
it buys the legacy tool's unchanged behaviour. `get_options` reports the declared values only.

## 6. Storage

`session_controls` gains an `options TEXT` column holding a JSON object. `model` and `effort` keep
their columns: they are read by the live send path, two recovery paths and the recovery proof, and
moving them puts a migration under crash recovery for no gain.

Three things the review found under-specified, now required:

- **One `optionSlot(name)` helper** decides column-vs-JSON, and is the only place that knows.
  Three sites would otherwise each decide: `setOption`'s write, `settings()`'s read, and the
  proof branch. **Invariant: `model` and `effort` never appear as JSON keys.**
- **`settings()` parses defensively**, returning `{}` on malformed JSON. It is on the synchronous
  dashboard hot path, so a parse throw would break rendering for *every* session, not one.
- **`consumeSettings` stays a compare-and-clear, per key.** For the JSON column that is a
  read-modify-write (or `json_remove`) inside the existing transaction — materially different code
  from the column case, not a one-line extension.

**`options` is NOT added to the `...settings` spread** (`service.ts:155`). It would land in the
real Codex app-server's closed `TurnStartParams`. The send path projects per provider: Cursor
receives them, Claude and Codex receive nothing new.

## 7. Operations, proof and recovery

- The two existing tools keep their kinds, proofs and notices.
- `set_option` is a new kind with its own proof branch reading through `optionSlot`, and a
  `recoverableOperationTarget` case (`production-app.ts:766-768`).
- `get_options` goes in `READ_ONLY_TOOLS` (`tools.ts:117-119`). Missing that classifies it
  `side_effecting` (`:178`) and a crash leaves a row no branch can settle — uncertain forever.

**Invalidation is durable before the write.** Setting `model` drops recorded options the new model
does not declare. The drop is destructive, so the post-crash store cannot say what was removed:
the recovery path would rebuild a notice naming nothing while the live path named `effort`.
Revision 2 claimed a shared builder made that impossible "by construction"; a shared function over
different inputs is not a shared outcome. So:

1. the operation checkpoints `{ dropped, resolved }` into its receipt **before** writing — ONE
   checkpoint, because the notice names both what it resolved to and what it dropped;
2. the write — column update and JSON update — happens in **one `inTransaction`**
   (`session-control-store.ts:2` already imports it);
3. the notice builder takes `operation.receipt.dropped`, so the live and recovered notices are
   built from the same durable record;
4. the tool's return is built from that record too, since a replayed call returns
   `operation.receipt` verbatim (`tools.ts:182`).

**Why the transaction is not optional:** `setModel` is one `UPDATE` and the drop would be another.
A crash between them leaves `settings.model === args.model` true, so the proof at `:6248` declares
the operation proven while a stale `effort` is still recorded and ships on the next turn —
"accepted, then the turn fails", reintroduced through the recovery path.

**The legacy effort tool's proof must read the receipt, not its arguments.** `:6247` proves
`settings.effort === args.effort`, where `args` is the UNRESOLVED canonical word. Once
`set_reasoning_effort('medium')` on `kimi-k3` stores `low`, that comparison is false and the
branch calls `failRecoveredNoEffect` (`:6256`) — **a false claim of no effect about a setting
that committed and that the next turn will run at.** That is the same class of false proof this
codebase refuses elsewhere (`provider-registry.ts:148-157`). The proof becomes
`settings.effort === (operation.receipt.resolved ?? args.effort)`, and the fallback is not
cosmetic: an operation written by the current binary and recovered by the new one has no
`resolved` in its receipt and a canonical value in the store. `currentRecoveryProtocol`
(`storage/operation-store.ts:8`) is the existing hook if the fallback is judged insufficient.
`set_session_model` is unaffected (a model is never resolved) and `set_option` is unaffected (it
stores what it validated).

**Inherited, not fixed:** the proof reads the *pending* store, which `consumeSettingsIfNative`
nulls after a turn (`service.ts:438-439`), so a crash spanning a turn makes a committed and
applied setting read as `failRecoveredNoEffect`. Pre-existing for `set_session_model`; named here
rather than silently inherited.

## 8. The panel

The panel cannot call `options()`: its snapshot is synchronous, and `observeCurrentSettings` and
every caller are synchronous and DB-only. They know *settings*, never *declared values*. So a
cached projection needs a writer, and it must be named rather than assumed:

**`refreshSessionOptions(endpoint)`** — async, fetches the catalogue ONCE PER ENDPOINT, and
writes the projection for that endpoint's sessions. Two call sites, not three: the
`resumeManagedSessions` loop (`production-app.ts:6657-6700`, beside `observeResume` at `:6696`),
which is also what "endpoint ready" reaches (`:6618` delegates to it, as does `:4224`); and after
a successful set.

Two constraints that are not optional:

- **It must not extend startup recovery.** That loop is startup recovery, and `listModels` is an
  uncached paginated `pool.request` (`service.ts:600-609`). Per-session fetching would mean N
  catalogue fetches of one catalogue during startup. So: per endpoint, once, and through
  `runBackground`, exactly as the loop already does for `resumeGoalDrivenClaudeWorker`
  (`:6701-6702`). A slow or unreachable catalogue cannot delay or fail a resume.
- **It must never be awaited in a setting tool's failure path.** Tool bodies run inside the
  durable-operation wrapper: a throw reaches `tools.ts:224` and becomes
  `operations.fail(..., true, ...)` → `OPERATION_UNCERTAIN` for a write that definitely
  committed. A catalogue refresh is a display concern. It is best-effort and backgrounded after
  the notice, the way `renderDashboardSafely()` already is (`:5076`, `:5090`).

**Before it has ever run**, a session reports its options as unknown, and the panel shows the
option rows it already has values for and nothing else. "Unknown" is a state the panel displays,
not an empty list pretending the model has no options.

- **The projection is held IN MEMORY, not persisted.** There is no existing per-session
  catalogue store to reuse — `endpoint_bindings` is a destination hash, `discovery_snapshots` an
  expiring cache for another question, `session_controls` pending settings,
  `session_dashboard_facts` observations — and both providers that have a catalogue already cache
  it in memory (`cursor-host/host.ts:69`, `claude-runtime.ts:159`). The projection is a map
  rebuilt by `refreshSessionOptions` at its two call sites and read synchronously by `snapshot()`.
  A restart re-enters the "unknown" state this section already defines, and the call site that
  clears it is the resume loop, which runs on restart anyway.

  This is deliberately NOT a column on `session_dashboard_facts`: that is the observation table,
  every write to it passes `observeCurrentSettings`'s monotonic sequence guard
  (`session-dashboard-store.ts:232-256`), and catalogue data must not join that guard. Putting
  non-observation data in the observation table under a different write discipline is how the next
  reader gets it wrong. Keeping it in memory removes the question rather than answering it.
- `AutoSessionInfoSchema` gains optional `options`, carrying `{ requested, applied, settable }`
  per option — **`values` is deliberately excluded**. `session-status.json` is rendered on every
  dirty render and read by the assistant; writing every declared value of every option of every
  session into it is bloat for a list only `get_options` needs. `model` and `reasoning_effort`
  stay — same values, three readers plus a hand-duplicated client interface.
- `WebSessionSummary` gains `options`. `assistantSessionSummary()` (`:5272-5283`) is pending-first
  while worker rows are current-only; the new field follows worker semantics in both, and that
  divergence is recorded as pre-existing and unfixed.
- `App.tsx` renders options in a fixed order, omits rows for options the model does not declare,
  and replaces `effort ?? "default"` — which asserts a default QiYan cannot see (§2) — with
  "not set".
- **Downgrade is not free**: `SessionDashboard.init` hard-fails on a schema mismatch
  (`session-dashboard.ts:44-45`) and `version` stays `z.literal(3)`, so a rolled-back binary
  cannot tell a new document from an old one and refuses to start until the file is removed.

## 9. Capabilities

`supportsReasoningEffort` → `settableOptions: readonly OptionName[]`. One reader today
(`:5449`), true everywhere, so the swap is low risk.

It does **not** subsume `settingsSettablePerSession` (`:5435`), which answers whether the session
takes settings at all. Order: `settingsSettablePerSession`, then `settableOptions`, then the
model's declared values. The registry comment at `provider-registry.ts:151-155` claiming the tool
layer refuses an effortless model by name is **wrong** — that refusal comes from
`setEffortForIdentity` (`service.ts:427-429`) — and is corrected.

**The assistant identity is resolved explicitly** through `registry.snapshot().assistant`, with
`*ForIdentity` variants of `options()` and `setOption()`, instead of inheriting a gate that
returns early for it.

## 10. What this does NOT fix

- `thinking` and `fast` — Cursor booleans with no cross-provider meaning.
- Cursor's `last_sent` defects (harness design §11).
- `assistantSessionSummary()`'s pending-first divergence.
- The pending-store proof hole spanning a turn (§7).
- Two effort vocabularies on Cursor's catalogue rows (§5), the price of the legacy tool's
  unchanged behaviour.

## 11. Test plan

- **Seam test**: the REAL `SessionService.options()` against the REAL Cursor runtime.
- **Contract test**: `EFFORT_PARAMETER_IDS` (`cursor-host/effort.ts:19`) against the live
  catalogue — a rename would silently make every option unsettable.
- **The sequence that broke revision 2**: `set_option('effort','extra-high')` on a model declaring
  it, then a real turn, asserting the turn RUNS. This test exists because that exact path failed.
- **Legacy unchanged**: `set_reasoning_effort('medium')` on `kimi-k3` still resolves to `low`, its
  notice says `low`, and **its recovery proof passes** — the case revision 3 turned into a false
  "no effect".
- **Resolution is identity on Claude and Codex**, driven through their real
  `supportedReasoningEfforts` object shape, because feeding that shape to the resolver unnormalized
  would refuse every effort on both providers.
- **Upgrade**: a `session_controls` row holding a canonical value written before the change must
  not fail the first turn after it, and `refreshSessionOptions` must re-resolve it.

**Write the legacy-proof test and the pre-upgrade-row test BEFORE the code they cover.** They are
the two that would have caught revisions 3 and 4, and a test written after the fact tends to
assert what the code does.
- **Invalidation**: a model change drops a stale option, the notice names it, and the notice
  REBUILT BY RECOVERY names it too — the case a shared builder alone would not catch.
- **Atomicity**: a crash between the model write and the drop must not let the proof declare
  success. Asserted by driving the store, not by reasoning about it.
- **Effect class**: `get_options` is in `READ_ONLY_TOOLS`, asserted directly.
- **Refusals**: `context_len` on Codex/Claude refuses by name; `effort` on `gemini-3.1-pro`
  returns `settable: false`.
- **Panel**: a model with no effort shows no effort row; an unset effort shows "not set", never
  "default"; a session whose options were never refreshed shows "unknown". `npm run check`, since
  `App.tsx` escapes `npm test`.

## 12. The three structural mistakes, recorded

Each revision put a distinction where the code could not see it:

1. **Revision 1 — `options/list` per runtime.** Codex has no runtime; its protocol is generated
   and closed. Fixed by projecting over `model/list`, which every provider already answers.
2. **Revision 2 — a per-tool effort vocabulary.** The validator that matters sits on the per-turn
   send path and has no provenance. Fixed by resolving at set time so storage holds one vocabulary.
3. **Revision 2 — a shared notice builder over divergent inputs.** The drop is destructive, so
   recovery cannot reconstruct it. Fixed by checkpointing `dropped` into the receipt before the
   write, and making that write one transaction.

4. **Revision 3 — a resolved value under an unresolved proof.** Changing what the legacy tool
   stores broke the branch that reads it, turning a committed setting into a false "no effect".
   Fixed by proving against the receipt.
5. **Revision 3 — a resolver fed two different shapes.** Claude and Codex declare efforts as
   objects; the resolver ranks strings. Fixed by one extractor.

The common shape: **a rule is only enforceable where the information it needs survives** — and its
corollary, **changing what is stored breaks whatever reads it.** Worth checking against the next
design before it is written rather than after.
