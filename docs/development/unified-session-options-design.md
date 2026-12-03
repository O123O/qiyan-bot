# Design: unified session options (`model`, `effort`, `context_len`)

Status: draft for review. No code written against it yet.

Goal: one way to ask what a worker's session can be configured with, and one way to set it —
replacing two single-purpose tools that each know one setting, and extending the worker panel to
show every setting that is actually settable on that session's model.

Non-goals: changing what a setting MEANS to a provider; adding settings no provider has; a
general config system. This is a surface over options the providers already declare.

## 1. Why

Three separate pressures, one shape:

- **Cursor models declare a parameter space, not a single effort.** The catalogue gives each
  model its own parameters: `effort` / `reasoning` / `reasoning_effort` (ids differ per model),
  `context` (`300k` / `1m`, or `272k` / `1m`), `thinking`, `fast`. The levels differ too —
  `kimi-k3` offers `low|high|max` with no `medium`, `glm-5.2` offers only `high|max`,
  `gemini-4-carbon` tops out at `high`, and `gemini-3.1-pro` declares none at all.
- **A canonical ladder would have to lie.** Mapping QiYan's `low|medium|high|xhigh|max` onto each
  model means rounding — `medium` becomes `low` on `kimi-k3` — and then reporting "will use
  reasoning effort medium", which is not what the turn will do. Enumerating the model's real
  values removes the lie instead of documenting it.
- **Context length has no QiYan concept at all.** Codex and Claude have no such knob, so there is
  nowhere to put Cursor's. A second single-purpose tool (`set_context_length`) would repeat the
  problem the moment a fourth option appears.

## 2. Facts this starts from (verified, not assumed)

- `set_session_model` and `set_reasoning_effort` are assistant tools
  (`src/assistant/tools.ts:43-44`), each with its own operation kind, its own proof branch
  (`production-app.ts:6242-6250`) and its own capability gate.
- `SessionService.setEffortForIdentity` (`src/sessions/service.ts:416`) validates against
  `list_models` → `model.supportedReasoningEfforts`, and refuses when the current model is
  unknown. `setModelForIdentity` validates against the same catalogue. **Both already resolve an
  option against the session's CURRENT model**, which is the behaviour this design generalizes.
- The panel reads `auto_session_info.model.current` and
  `auto_session_info.reasoning_effort.current` (`src/webui/web-reads.ts:122`), each a
  `{ current, pending }` pair declared in `AutoSessionInfoSchema`
  (`src/assistant/dashboard-schema.ts:62-63`). The schema is `.strict()`, so an unknown key is a
  parse failure, and any new field must be added there and be optional to keep stored documents
  readable.
- `ProviderCapabilities.supportsReasoningEffort` exists and is now true for all three providers.
  It is a PROVIDER-level fact; which values a given model accepts is a MODEL-level fact that only
  the runtime can answer.
- Cursor applies options through `ModelSelection.params` on `send`, verified against the real SDK:
  `{ id, params: [{ id: "reasoning_effort", value: "low" }] }` finishes and `agent.model` reads
  the parameters back, while a bare string throws `Cannot use this model: undefined`.

## 3. The option surface

An **option** is a named setting with a declared value set, scoped to a session's current model.
QiYan knows three names; the list is closed, like the provider union, and grows by editing it:

| option | meaning | Codex | Claude | Cursor |
| --- | --- | --- | --- | --- |
| `model` | which model runs the turn | yes | yes | yes |
| `effort` | reasoning effort | yes | yes | per model |
| `context_len` | context window | no | no | per model |

Two new assistant tools:

```
get_options(nickname, option?)
  -> { options: [ { name, values: string[], current: string|null, pending: string|null } ] }

set_option(nickname, option, value)
  -> { pending: true }
```

`get_options` with no `option` returns every option settable on that session right now. With one,
it returns just that option, and **refuses by name** when the provider has no such option at all.

### Why refusing beats an empty list

`get_options('context_len')` on Codex returns no values under either design. The difference is
what that absence claims. An empty list says "this model offers no context lengths", which is a
statement about the model. A refusal says "this provider has no context length", which is the
truth. This is the same distinction `thread/list` got wrong for Cursor: answering emptily where
the honest answer was "that cannot be asked here". So:

- provider has no such option → `UNSUPPORTED_CAPABILITY`, naming the option and the provider
- provider has it, this model does not → empty `values`, `settable: false`
- provider has it and this model does → the model's own values

### Back-compat

`set_session_model` and `set_reasoning_effort` stay, as thin aliases over `set_option`. They are
tools the assistant already calls and that appear in its prompt; removing them would change
behaviour for a reason the owner never asked for. They keep their operation kinds and their proof
branches, so the durable-operation path is untouched. `list_models` also stays: it answers a
catalogue question (what models exist on an endpoint), not a session question.

## 4. Where each layer does its work

```
assistant tool          get_options / set_option          validates the NAME is one QiYan knows
  -> SessionService     options(endpoint, thread, mapping)  resolves against the CURRENT model
    -> endpoint runtime "options/list"                     per-provider, per-model values
      -> provider        catalogue / declared efforts
```

- **Tool layer** owns the closed option-name union and the provider-level refusal, read from a new
  capability `settableOptions: readonly OptionName[]` that replaces `supportsReasoningEffort`.
  One capability for one question, rather than a boolean per option as options are added.
- **`SessionService`** keeps doing what `setEffortForIdentity` already does: find the session's
  current (or pending) model, ask the endpoint what that model allows, reject a value outside it.
  Exactly one new method, `options()`, plus `setOption()` replacing the two setters' bodies.
- **Each runtime** answers `options/list` for a thread:
  - **Cursor** — from the catalogue entry for the session's model: `model` from the catalogue
    ids, `effort` from whichever of `effort` / `reasoning` / `reasoning_effort` that model
    declares, `context_len` from `context`. Values are passed through EXACTLY as declared, so
    `extra-high` stays `extra-high` and nothing is rounded.
  - **Claude / Codex** — `model` and `effort` from the existing `list_models` shape
    (`supportedReasoningEfforts`); `context_len` is absent from `settableOptions`, so the tool
    layer refuses before reaching them.

### Applying a Cursor option

`set_option` records the value in the existing controls store; the next `turn/start` carries it;
the host turns the recorded options into `ModelSelection.params` for the session's model. Options
are carried as `{ name: value }` and resolved to the model's own parameter id at send time, since
that id is a property of the model, not of the setting.

**A model change invalidates the other options.** `effort: xhigh` is meaningless on a model whose
dial stops at `high`, and `context_len: 1m` is meaningless on a model with no `context`. When
`model` is set, any recorded option the new model does not declare is DROPPED and reported in the
tool's notice, rather than silently carried and rejected at send time — the owner finds out when
they made the change, not when the next turn fails.

### `maxMode` is not an option

Every Cursor `1m` context variant carries `isMaxMode: true`, and the SDK sets `maxMode` when all
variants consistent with the chosen params require it. So selecting `context_len: 1m` moves the
turn into max mode, which is a PRICING change. It is not exposed as a separate option (nothing
would set it independently), but `get_options` reports it on the value: `1m` is labelled as max
mode so the owner is not surprised by a bill.

## 5. The panel

`AutoSessionInfoSchema` gains one optional field:

```
options: z.record(z.string(), z.object({ current: nullable, pending: nullable })).optional()
```

Optional because the schema is `.strict()` and stored dashboard documents predate it. `model` and
`reasoning_effort` stay as they are — same values, now derived from the same source — so nothing
that reads them breaks while the panel moves over.

`WebSessionSummary` gains `options`, and the worker panel renders every option the session
reports, in a fixed order (`model`, `effort`, `context_len`), showing only what is settable on
that session's model. An option the model does not have is **absent from the panel**, not shown
empty: a blank "Effort:" beside a Gemini 3.1 Pro worker reads as "QiYan does not know", when the
truth is "this model has no effort to set".

## 6. What this does NOT fix

- **`thinking` and `fast`** are Cursor parameters this design leaves alone. They are booleans
  rather than levels and have no cross-provider meaning; adding them later is editing one table.
- **Cursor's `last_sent` defects** (§11 of the harness design) are untouched; they are a chat
  surface problem and get their own branch.
- **Nothing reads the options back from the provider.** `current` is what QiYan set, not what the
  provider confirms, exactly as `model.current` works today. Cursor's `agent.model` DOES report
  the applied selection, so a later change could make `current` observed rather than remembered —
  recorded here as a known gap, not closed by this design.

## 7. Test plan

- **Seam test, per provider**: drive the REAL runtime's `options/list` and assert the values
  against what that provider declares — the pairing that caught three defects in the Cursor
  provider when acceptance tests did not.
- **Contract test**: Cursor's option values read from the live catalogue, asserting the parameter
  ids this code looks for (`effort` / `reasoning` / `reasoning_effort` / `context`) are ids the
  catalogue actually uses. A rename would otherwise silently make every option unsettable.
- **Refusal tests**: `get_options('context_len')` on Codex and Claude refuses BY NAME;
  `get_options('effort')` on `gemini-3.1-pro` returns `settable: false` with empty values.
- **Invalidation test**: setting a model that lacks the recorded effort drops it and says so.
- **Acceptance**: a Cursor worker's effort set through `set_option` is carried into a real turn,
  asserted through `agent.model` reading the parameters back — the effect, not the tool's return.
- **Panel test**: a session on a model with no effort shows no effort row, rather than a blank one.
