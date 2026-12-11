# Design: Pi as a worker provider

Status: draft (revision 2: review findings H1-H2, M1-M5 and the Lows folded in; see §13)

Goal: QiYan manages [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`, measured on 1.9.1) workers the
way it manages Codex, Claude and Cursor ones: create, resume, send, steer, interrupt, compact, set model
and effort, read history, and run a goal — from chat and from the web UI.

Non-goals for this revision: remote (ssh) Pi endpoints; keeping a Pi turn alive across a QiYan
restart (the detached relay, §10); giving Pi workers QiYan's worker MCP tools (no provider receives
them today, see `scheduling-service.ts`); subagents (Pi has none built in).

## 1. Decision: one `pi --mode rpc` process per worker

Pi offers an in-process SDK and a long-lived JSONL RPC mode. The SDK would need a QiYan host process
(as Cursor has) that re-assembles what the `pi` command assembles itself — the codemode, tool_search
and MCP extensions, packages, settings — and that copy drifts when Pi changes. RPC runs the real
`pi`: the owner's settings, packages, `mcp.json`, skills and context files load exactly as they do
in a terminal. RPC is a documented wire protocol; the SDK's surface changes between releases.

Cost: one process per *active* worker, ~115 MB idle (measured). §5 reaps idle ones.

What RPC does not give us — hot-swapping QiYan's own Pi adapter without a bot restart — does not
apply: the adapter is a translation layer inside the bot, and a Pi upgrade is picked up by the next
process each worker starts.

## 2. Facts this design starts from (measured against Pi 1.9.1 over RPC)

Probe: `pi --mode rpc` in a scratch git project with an `AGENTS.md`, a `.pi/skills/` skill and an
`-e` extension.

- `get_state` → model (provider, id, `contextWindow`, `reasoning`, `thinkingLevelMap`), thinking
  level, `sessionId`, `sessionFile`, `isStreaming`. `get_available_models` → 119 models.
- `set_model {provider, modelId}` and `set_thinking_level` take effect and are **persisted in the
  session** (`model_change`, `thinking_level_change` entries): a reopened session keeps both.
- `get_available_thinking_levels` is per model (`low/medium/high` for gemini-4-neon).
- `get_session_stats.contextUsage` = `{tokens, contextWindow, percent}`. The window is fixed per
  model; there is no context-length setting.
- Project `AGENTS.md` is read (always; it is not behind project trust). Project `.pi/skills` load
  only with project trust; `--approve` grants it for one run.
- An `-e` extension loads, its tools run, and it sees the process environment.
- An extension command (`/name`) is `disposition: "handled"` and **runs even while a run is
  streaming**. Its `ctx.ui.confirm` reaches the client as `extension_ui_request`.
- `agent_before_settle` can append entries and return `continue: true`: the model answered "ONE",
  then "TWO" with no second prompt. Its event carries `outcome` ("completed", …) and
  `context.canContinue`. An aborted run skips it; `agent_settled` reports `aborted: true`.
- `pi.appendEntry(type, data)` writes a `custom` entry; the client sees it as
  `entry_appended {entry: {id, type, customType, data, …}}` and in `get_entries`.
- `steer` while a tool runs: delivered at the next step boundary, same run ("…STEERED").
- `abort`: the run settles with `aborted: true`.
- `--session-id <uuid>` lets the **caller choose the session id**. A reopened process with the same
  id and cwd resumes it (messages, model, thinking level, name all kept).
- **The session file is written lazily**, at the first message; a session with no message leaves
  no file. Reopening such an id with `--session-id` creates it afresh *under the same id*, with a
  stderr warning. Lookup by id is scoped to the cwd's session directory.
- Session files: `<agentDir>/sessions/--<cwd with / → ->--/<timestamp>_<id>.jsonl`, a header line
  then entries forming a tree by `parentId`. Measured: `~/.pi/agent/sessions/--home-mxin--/`.
- `message_end` carries the final message (`role`, `content`, `usage`, `stopReason`,
  `errorMessage`), but **no entry id**. `turn_start` carries nothing.
- Pi has no goal feature; pi.dev has several third-party goal packages, none a standard.

## 3. Shape

```
EndpointManager ── PiRuntime (src/endpoints/pi-runtime.ts)        one per pi endpoint
                     │  app-server surface (same as CursorRuntime)
                     ├─ PiThread ── PiProcess (src/pi/rpc-process.ts)   one child per active worker
                     │               `pi --mode rpc --approve --session-dir D --session-id T
                     │                    -e <qiyan-pi-extension> [--append-system-prompt RULES]`
                     └─ history / goal / list read from the session FILE (src/pi/session-file.ts)
assets/qiyan-pi-extension.ts   the goal loop + turn marker, loaded into every worker's pi
```

- **Thread id = Pi session id**, chosen by QiYan (`randomUUID()`) and passed as `--session-id`. QiYan
  stores no mapping; the user's own `pi --resume` in that project lists the same session.
- **Session directory** is passed explicitly: `--session-dir <agentDir>/sessions/--<slug>--`, where
  `agentDir = PI_CODING_AGENT_DIR ?? ~/.pi/agent`. That is Pi's own default layout, made
  deterministic: QiYan must find the file without asking a process (history after a restart, §6),
  and an owner `sessionDir` setting would otherwise move it. The cost — a custom `sessionDir`
  setting is ignored for QiYan workers — is documented.
- **Resume** opens the same `--session-id` in the same cwd. Because an id with no file is silently
  recreated (§2), "never materialized" and "lost" are indistinguishable to Pi; QiYan therefore never
  needs materialization (`requiresThreadMaterialization: false`) and a never-used worker resumes as
  the empty session it was.

## 4. Turns

- **Turn id = the caller's `clientUserMessageId`** (as Claude and Cursor), made **durable** by a
  marker: before each prompt the runtime sends `/qiyan-turn <turnId>`, an extension command that
  appends `custom{customType:"qiyan.turn", data:{turnId}}`. It is handled synchronously and the
  process has one client, so the marker is the entry immediately before the turn's user message.
  The history reader (§6) keys each turn by its marker; there is no in-memory run→turn map to lose
  on restart (Cursor's `runTurnIds` problem does not exist here).
- Every run QiYan causes is started by the runtime with a marker — including goal turns (§7), which
  the runtime starts itself and announces with `turn/started` as Codex announces its own goal turns.
  QiYan's extension never starts a run. A run nobody asked for (a third-party extension) is still
  reported: `agent_start` with no pending turn allocates an id and emits `turn/started`, but it has
  no marker, so its stored view is keyed `pi:<entryId>` and the panel may show it twice until
  reopened. Defensive only; nothing QiYan ships produces one.
- `turn/start` on a busy thread is refused `SESSION_BUSY` (one run per session), as Cursor.
- **Settings before the marker.** `set_model` / `set_thinking_level` write entries of their own, so
  they are sent BEFORE `/qiyan-turn`; turns are grouped by marker, never by adjacency (Pi or another
  extension may still write entries between a marker and its user message).
- **Steer** → `/qiyan-steer <clientUserMessageId>` (records `custom qiyan.steer {clientId}`) then Pi
  `steer`; the result is `{turnId: running}`. The record is what lets recovery and the live
  steer-failure check find the steered `userMessage` by `clientId` (`selectRecoveredSendTurn`,
  `service.ts` steer catch): the reader gives each `qiyan.steer` clientId to the next user message
  after it, FIFO. A steer read after Pi's last queue check is left queued when the run settles (Pi's
  `steer` does not check that a run is streaming); the runtime tracks `queue_update`, and on settle
  with a non-empty steering queue it `clear_queue`s and runs the leftovers as a new turn it starts
  itself (first as the prompt, the rest steered in), so the owner's words are never stranded. Steering
  mode is `all` so several steers sent during one tool call arrive together.
- **Interrupt** → `/qiyan-goal interrupt` (pauses an active goal: the owner said stop) then `abort`;
  the turn settles `interrupted`. The pause is QiYan's, NOT the extension's reading of an abort:
  Pi aborts its own run when it shuts down (`dispose()` → `abort()`), so "abort means pause" would
  pause every goal on every bot restart.
- **Settle** on `agent_settled`: `aborted` → interrupted; the last assistant message
  `stopReason: "error"` → failed (with the shared failure sentence, now in
  `endpoints/turn-terminal.ts`); otherwise completed. The extension also records
  `custom qiyan.settled {turnId, aborted}`, so the FILE knows where a turn ended (§6).
- **Items.** Pi has real message boundaries. Each assistant message with text becomes one
  `agentMessage` item `<turnId>:<n>`, `n` = ordinal among the turn's text-bearing assistant
  messages — whatever its `stopReason`, since live text is shown before the reason is known (an
  errored message that streamed text before a retry counts in both views). Compaction items are
  `<turnId>:compaction:<k>`, `k` = ordinal of the compaction within the turn (the live
  `compaction_end` carries no entry id). Live: `text_delta` → `item/agentMessage/delta`, `message_end` → `item/completed`
  (phase `response`); settle re-emits all with phase `final_answer`, then `turn/completed`
  (the Cursor contract, so the relay delivers every message). **Stored and live views split by the
  same rule in one shared function**, held by a split-agreement test like Cursor's.
- **Status line**: `tool_execution_start` → `thread/status/updated` ("<tool> <short args>");
  thinking deltas → the current thinking text, throttled. Never stored.
- **Token usage**: each assistant `message_end` → `thread/tokenUsage/updated` from its `usage`
  (`last`) and the running sum (`total`), with `modelContextWindow` from the model.
- **Compaction**: `compaction_end` → a `contextCompaction` item on the running or last turn;
  `thread/compact/start` → Pi `compact`.
- **Extension UI**: `confirm` → declined, `select/input/editor` → cancelled, each reported once as a
  status line and an operational warning (`pi_extension_ui_declined`). There is no owner on the
  other end of an RPC dialog today; declining is the safe default (e.g. pi-google-workspace's write
  confirmation fails closed). `notify` → status line.

## 5. Processes

- `PiProcess`: spawn, strict LF framing (not `readline`, which splits on U+2028), id-correlated
  requests with a timeout, event fan-out, stderr to a private per-host log
  (`<DATA_DIR>/logs/pi.<host>.log`, the Cursor host log's helper and throttled journal line).
- **Lazy and reaped.** `thread/start` / `thread/resume` record the thread; the process starts on
  first need (a send, a setting, a goal command, a live read). A process idle for 15 minutes with no
  running turn is closed (stdin EOF, then SIGTERM after 5 s). The thread stays "loaded" to QiYan, so
  nothing above sees the reaping.
- **Exit while a turn runs** settles it `interrupted` and drops the process; the next use starts a
  new one on the same session. This is per thread: one worker's crash is not an endpoint loss — so the
  endpoint-level `RuntimeRestartRecovery` never hears of it. The runtime takes an
  `onThreadRuntimeLost(threadId)` hook instead, which production-app wires to the same
  `enqueueRuntimeRecovery(…, RUNTIME_RESTART_RESUME_MESSAGE)`, bounded to 3 per thread per 30 minutes
  so a `pi` that dies on every start cannot loop.
- **Current settings are reported without a process.** `thread/start` starts the process eagerly (a
  deliberate act; it returns Pi's real model and thinking level). `thread/resume` reads the file's last
  `model_change` / `thinking_level_change`, falling back to the endpoint's configured model; it
  reports `reasoningEffort` only when known. That is what `currentSessionSettings` observes, and the
  effort option needs a model to project against.
- **`model/list`** comes from a short-lived catalogue process (`pi --mode rpc --no-session`), cached
  for 10 minutes; nothing at startup waits on it.
- Settings are applied when the process starts and before each prompt: `set_model` (QiYan's model id
  is `<provider>/<modelId>`, split at the first `/`) and `set_thinking_level`. Pi persists both, so
  `settingsPersistNatively: true`.
- Environment: the bot's environment minus QiYan's own secrets (an allowlist like Cursor's would
  break provider credentials the owner set for Pi; a denylist of `QIYAN_*`, Slack/Telegram tokens).

## 6. History, read from the session file

`thread/turns/list`, `thread/turn/trace`, `thread/goal/get` and `thread/list` read the JSONL file,
never a process: they work for idle (reaped) workers and after a restart. The reader takes the
active branch (walk `parentId` from the last entry), groups entries into turns at each
`qiyan.turn` marker (a user message without one — a session started in a terminal — opens a turn
keyed `pi:<entryId>`), and maps messages to items by the shared split rule. A failed run ends with
the failure sentence under `<turnId>:failure`, as Cursor's does. Reads are cached by (size, mtime)
— `~/.pi` is on NFS here — and served with the same id-cursor paging as Cursor.

A turn ends at its `qiyan.settled` entry. Its status: the runtime's running turn → `inProgress`;
settled `aborted` → `interrupted`; settled with a final `stopReason: "error"` → `completed` plus the
failure sentence (Cursor's stored convention); settled otherwise → `completed`; **no settled entry and
not running → `interrupted`** (cut off by a crash or restart — never `inProgress`, which `latestTurn`
would adopt as the active turn). A user message after a settled entry with no new marker opens a
`pi:<entryId>` turn (terminal use); inside a marked, unsettled turn it is a steer. The `:request`
item of a marked turn carries `clientId = turnId`; steered user messages carry the clientId their
`qiyan.steer` record gives them (§4).

A running turn's live items and its stored ones share ids by construction (§4), so the panel's
merge-by-id folds them.

## 7. Goals: the loop runs in Pi, QiYan controls it

`assets/qiyan-pi-extension.ts` (loaded with `-e`) owns the goal:

- State is a `custom{customType:"qiyan.goal"}` entry `{goalId, objective, status, continuations,
  failures, reason?, updatedAt}`; the latest one is current. Restored on `session_start`.
- Commands (handled, never model turns): `/qiyan-goal set <objective>`, `pause`, `resume`, `clear`.
- Tool `qiyan_goal_update({status: "complete" | "paused", summary})` — how the model ends or parks it.
- **Continuation** in `agent_before_settle`: when the goal is active, return `continue: true` with a
  hidden `custom_message` restating the objective and how to finish (call the tool). Counted in
  `continuations`.
- **Failures**: an `outcome` of error still continues (Pi already ran its own retries); three
  consecutive failed laps pause the goal with the error as `reason`.
- **No progress**: three consecutive laps with no tool call and no goal update pause it.
- **Abort** does NOT pause by itself (Pi aborts on its own shutdown, §4). QiYan's interrupt sends
  `/qiyan-goal interrupt` first, which pauses an active goal with reason "interrupted by the owner".
- A `tokenBudget` is refused (`UNSUPPORTED_CAPABILITY`), as Cursor does. Clear is recorded as
  `{cleared: true}`; `goal/get` then answers `null`.

QiYan side: `thread/goal/get` reads the latest `qiyan.goal` entry (the live one from
`entry_appended` when newer); each `entry_appended` of that type emits `thread/goal/updated` /
`cleared` at once — no polling. `set` on an idle worker sends the command and then starts a turn
(`Work toward your goal: …`) carrying pending settings; `resume` likewise; `clear`/`pause` are the
command alone (they take effect at the next boundary of a running turn). An idle set/resume is
therefore a TURN, carrying the pending settings: `goalCommandsAreTurns: true`. After a QiYan restart
an `active` goal has no process: `goalNeedsRestartResume: true` makes `resumeGoalDrivenClaudeWorker`
enqueue `RUNTIME_RESTART_RESUME_MESSAGE` as an ordinary turn, and the extension continues the goal
from inside it.

## 8. Configuration

```json
"pi": { "provider": "pi", "transport": "local", "projects_root": "~/qiyan-projects",
        "model": "nvidia-inference/gcp/google/eccn-gemini-4-neon", "rules_file": "~/rules.md",
        "command": "pi" }
```

`model` optional (Pi's own default otherwise); `rules_file` → `--append-system-prompt <file>` (Pi
reads project `AGENTS.md`/`CLAUDE.md` itself; this carries the owner's global rules without writing
into the repo); `command` defaults to `pi` on PATH. Local only, at most one, as Cursor. Projects are
trusted (`--approve`): the owner chose the project.

## 9. Provider capabilities

| capability | Pi | why |
|---|---|---|
| historySource | `plugin` | the endpoint serves `thread/turns/list` (from the file) |
| supportsGoals | true | §7 |
| goalObjectiveRestated | false | the extension stores the text verbatim |
| goalCommandsAreTurns | true | an idle set/resume starts a turn, which must carry pending settings |
| settingsPersistNatively | true | `model_change` / `thinking_level_change` entries |
| requiresThreadMaterialization | false | resume recreates an unmaterialized id (§2) |
| resumeNeedsCwd | true | session lookup is per cwd |
| recoveryNeedsBaselineTurn | true | as Cursor; history is file-backed but the turn id is the caller's |
| turnIdIsClientMessageId | true | §4 |
| settingsSettablePerSession | true | |
| settableOptions | model, effort | effort = thinking level; values from the model's `thinkingLevelMap` |
| threadsDiscoverableBySource | false | `threadSource` is not persisted; like Cursor, a resume after restart echoes `threadSource: null`, so adoption by creation nonce only works within the creating process |
| goalNeedsRestartResume | true | the process dies with QiYan |

`thread/archive` and `thread/tasks/stop` are refused by name (`UNSUPPORTED_CAPABILITY`);
`thread/name/set` → `set_session_name`.

## 10. Later: surviving a restart

A small relay that owns each `pi`'s stdio and offers it on a unix socket, so the bot reconnects
after a restart and the run continues. The runtime's `PiProcess` is the seam: a relay-backed
implementation replaces spawn with connect. Out of scope here.

## 11. Risks

- **Pi protocol drift.** Contract tests against the installed Pi (skipped when absent), like
  `sdk-contract.test.ts` for Cursor: commands, event fields, entry shapes this design reads.
- **Marker/prompt adjacency** assumes one client per process — true by construction (QiYan owns the
  pipe). A session also opened in a terminal at the same time is unsupported, as for every provider.
- **Lazy file** (§2): a goal set on a never-used worker exists only in memory until the turn that
  starts right after it writes the first message; the runtime reads the live value meanwhile.

## 13. Review record

Revision 2 answers the design review: H1 (shutdown abort paused goals) → explicit
`/qiyan-goal interrupt`; H2 (no turn end in the file; steers split turns) → `qiyan.settled` and
marker-scoped steers; M1 (steers not correlatable) → `qiyan.steer` clientIds; M2 (steer stranded at
the settle boundary) → queue tracking + `clear_queue` + resend; M3 → `goalCommandsAreTurns: true`;
M4 (settings never observed with lazy processes) → eager start / file read; M5 (per-thread crash
triggers no resume) → `onThreadRuntimeLost`. Lows: settings before the marker, the split rule counts
every text-bearing message, derivable compaction ids, `tokenBudget` refused, cached `model/list`.

## 12. Implementation plan

Each step lands as its own commit with its tests; `npm run check` green at every step.

1. **Neutral terminal module.** Move `failureText` / `failureItemId` / `carriesFinalAnswer` from
   `cursor-host/terminal.ts` to `src/endpoints/turn-terminal.ts` (Cursor re-imports). No behaviour change.
2. **`src/pi/rpc-process.ts`** — `PiProcess`: spawn, LF framing, request ids + timeout, events,
   extension-UI auto-decline, stderr callback, orderly close. Tests drive a fake `pi` (a node script
   speaking the protocol).
3. **`src/pi/session-file.ts`** — locate (`sessionDir(agentDir, cwd)`, `findSessionFile(dir, id)`),
   parse active branch, `turnsOf(entries)`, `goalOf(entries)`, `traceOf(turn)`, `listSessions(dir)`;
   the shared split rule `assistantItems(turnId, messages)`. Tests on fixture JSONL incl. compaction,
   failure, a terminal-started session, a branch.
4. **`src/pi/extension.ts` → `assets/qiyan-pi-extension.mjs`** (built by `scripts/build.mjs`, added to
   `files`): turn marker command, goal state/commands/tool/continuation/failure/no-progress/abort.
   Unit tests against a fake `ExtensionAPI`.
5. **`src/endpoints/pi-runtime.ts`** — `PiRuntime implements ManagedAppServerEndpoint`: threads, lazy
   processes + reaping, turn start/steer/interrupt/settle, live→notification mapping, settings,
   compaction, model list, history/trace/list/goal reads from the file, goal commands, name set.
   Tests with a fake process factory; a split-agreement test feeding one message sequence through
   the live mapper and the file reader.
6. **Wiring** — catalog arm (`provider: "pi"`), `PI_PROVIDER` capabilities, `production-app.ts`
   (construct, pin, local-endpoint id, workspace router, log file, env), `isLocalEndpointId`, README
   and `assets/endpoints.example.jsonc`.
7. **Contract + live tests** — `tests/pi/rpc-contract.test.ts` against the installed `pi` (skipped
   without it): commands/events/entries this design reads, the extension loading from the built
   asset, a goal continuation, resume by `--session-id`. One manual end-to-end on a scratch worker
   through the running bot before calling it done (no existing workers touched).
