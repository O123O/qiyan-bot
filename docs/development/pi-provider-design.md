# Design: Pi as a worker provider

Status: draft (revision 3: Pi workers run mypi, whose goals, schedules and background tasks replace
QiYan's own goal loop; see §0. Revision 2 answered review findings H1-H2, M1-M5 and the Lows, §13)

Goal: QiYan manages [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`, measured on 1.9.1) workers the
way it manages Codex, Claude and Cursor ones: create, resume, send, steer, interrupt, compact, set model
and effort, read history, and run a goal — from chat and from the web UI.

## 0. Revision 3: the worker runs mypi

Pi workers now run [mypi](https://github.com/mxinO/mypi), the owner's Pi harness (v0.3.1 or later),
installed as a Pi package in the agentDir QiYan's `pi` reads. mypi already gives Pi what revision 2
had QiYan add, plus what Codex and Claude workers have and revision 2 left out:

- **Goals:** `/goal` and the `goal_update` tool, with laps, failure and no-progress limits, and
  waiting for background work. QiYan's own goal loop (`qiyan.goal`, `qiyan_goal_update`, the
  `agent_before_settle` handler) is removed; QiYan drives mypi's `/goal` (§7).
- **Scheduled prompts** (`schedule_create`, cron, once or recurring, 30-day expiry), which fire in
  RPC when the host sets `MYPI_SCHEDULES=1`. QiYan's own scheduler is NOT used for Pi workers (owner
  decision, 2026-12-13): the worker schedules itself, as Claude Code does with its own cron.
- **Goal laps as runs:** with `MYPI_GOAL_LAP_RUNS=1` (mypi 0.3.0) each goal lap is a run of its own,
  so QiYan reports and delivers it as a turn without splitting anything.
- **Background commands and subagents** (`bash` runs long commands in the background; `agent`), whose
  end starts a turn.

What QiYan must do in return (mypi's `docs/scheduled-prompts.md`, "a host that sets the variable"):
run one process per session file (it does), **keep the process running while the session has
schedules or running background work, start it again after a QiYan restart, and handle runs it did
not start** (§4.1, §5). QiYan's extension keeps only the turn, steer and settle markers.

Pi 1.10.0 facts this revision relies on (re-measured by the contract test, §12):
- `before_agent_start` carries `messageType: "user" | "custom"`: a run started by a client `prompt`
  is `user`; one an extension starts (`sendMessage(..., {triggerTurn: true})`) is `custom`.
- Entries an extension returns from a settle boundary are committed with an `entry_appended` event
  each, so a goal lap's continuation message is visible live as well as in the file.
- `ctx.ui.setStatus` and `ctx.ui.notify` reach an RPC client as fire-and-forget
  `extension_ui_request`s (`setStatus` with `statusKey`/`statusText`). mypi sets `schedule` (the
  count and next run) and `tasks` (running background work) this way.
- Extensions given with `-e` load before package extensions, so their handlers run first.
- An extension command runs at once even mid-run; a `prompt` while a run is going (or a compaction
  is) is refused ("already processing"). `_prepareRun` may compact before `before_agent_start`.

Non-goals for this revision: remote (ssh) Pi endpoints (the next step, once local is done); keeping a Pi turn alive across a QiYan
restart (the detached relay, §10); giving Pi workers QiYan's worker MCP tools (mypi's own schedules,
goals and background tasks cover what those tools do for Claude).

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
assets/qiyan-pi-extension.ts   turn, steer and settle markers, loaded into every worker's pi
mypi (the owner's Pi package)  goals, schedules, background tasks, subagents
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
  QiYan's extension never starts a run. Runs mypi starts by itself are marked and reported as turns
  (§4.1). A run with no marker at all is still reported: `agent_start` with no pending turn
  allocates an id and emits `turn/started`, and its stored view is keyed `pi:<entryId>`. Defensive
  only.
- `turn/start` on a busy thread is refused `SESSION_BUSY` (one run per session), as Cursor. An owner
  message on a busy thread is steered by `SessionService.send` (mode `auto`), whoever started the run.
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
- **Interrupt** → `abort`, then `/goal pause interrupted by the owner` when a goal is active (any
  turn of the session: steer and interrupt act on whatever run is going); the
  turn settles `interrupted`. The pause is QiYan's, NOT a reading of the abort: Pi aborts its own run
  when it shuts down, and mypi leaves a goal active on an RPC abort for that reason. The abort comes
  first: mypi tells a running model about a pause with a steer, which Pi would deliver in a new run
  after the abort; paused while idle, the note is only appended. Background work keeps running and
  its end still starts a turn, as in a terminal.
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
- **Compaction**: `compaction_end` → a `contextCompaction` item on the running or last turn; one that
  ends before the running turn's `agent_start` (Pi compacting in `_prepareRun`, before the marker is
  written) goes on the last turn, as the file has it;
  `thread/compact/start` → Pi `compact`.
- **Extension UI**: `confirm` → declined, `select/input/editor` → cancelled, each reported once as a
  status line and an operational warning (`pi_extension_ui_declined`). There is no owner on the
  other end of an RPC dialog today; declining is the safe default (e.g. pi-google-workspace's write
  confirmation fails closed). `notify` → delivered to the owner as a worker notice (mypi uses it for
  what the user must see: each schedule the model creates, a schedule missed or expired), except
  while one of QiYan's `/goal` commands is in flight (mypi reports "no active goal" and the like that
  way; that is the command's answer, not news). `setStatus` → kept per thread (§5),
  not shown.

### 4.1 Runs QiYan did not start (revision 3)

mypi starts runs by itself: a schedule that comes due, a background command or subagent that ends
while the worker is idle, and each goal lap (`MYPI_GOAL_LAP_RUNS=1`). Each is reported and
delivered as a turn of its own, with ids the file agrees with:

- **Every marker is written in `before_agent_start`.** `/qiyan-turn <id>` now only stores a pending
  id. The extension's `before_agent_start` writes `qiyan.turn {turnId: pending}` for a `user` run and
  `qiyan.turn {turnId: <uuid>, self: true, customType, lap?}` for a `custom` run (the trigger's
  type, and `details.lap` for a goal lap), and always clears the pending id. So a run mypi starts
  between QiYan's `/qiyan-turn` and its `prompt` is marked as mypi's, never under QiYan's id. Its
  settle is recorded the same way (`qiyan.settled {turnId}`).
- **QiYan's prompt refused** because a run (or a compaction) started first ("already processing" is
  definite: Pi did nothing with it): the runtime clears the pending id (`/qiyan-turn` with no id),
  replays the events it buffered, and waits, bounded, for either a self marker (then answers
  `SESSION_BUSY` carrying that turn's id) or the compaction to end with no run (then starts the turn
  itself). `SessionService.send` in mode `auto`, on that definite `SESSION_BUSY` only, re-checkpoints
  the operation as a steer and steers once into the named turn; a flag stops the steer's own
  fall-back-to-start from looping back. Mode `start` is unchanged (restart recovery reads
  `SESSION_BUSY` as "already running").
- **Live:** the runtime takes the id from the self marker's `entry_appended`, which arrives before the
  run's `agent_start`, and emits `turn/started`; the rest is the ordinary projection and settle. The
  relay delivers its final message to the owner like any other (it has no notion of who started a
  turn); the assistant is not woken, as for a Codex goal turn.
- **Stored:** a self turn's request item is its starting custom message when that is meant to be seen
  (`display: true`: a scheduled prompt, a task's end), as a user item without a clientId; a goal lap
  has none. Every user message in a self turn is a steer. A self turn is kept if it holds any
  message; a QiYan-marked turn still needs its user message (a marker whose prompt never followed is
  not a turn).
- A schedule that fires between the owner's interrupt and the pause that follows it (§4) runs, and a
  goal still active then gets a lap from it. Accepted: the window is one command long.

## 5. Processes

- `PiProcess`: spawn, strict LF framing (not `readline`, which splits on U+2028), id-correlated
  requests with a timeout, event fan-out, stderr to a private per-host log
  (`<DATA_DIR>/logs/pi.<host>.log`, the Cursor host log's helper and throttled journal line).
- **Lazy and reaped.** `thread/start` / `thread/resume` record the thread; the process starts on
  first need (a send, a setting, a goal command, a live read). A process idle for 15 minutes with no
  running turn is closed (stdin EOF, then SIGTERM after 5 s), **unless mypi's last `schedule` or
  `tasks` status for it is non-empty**: a schedule only fires in a live process, and background work
  dies with it. The thread stays "loaded" to QiYan, so nothing above sees the reaping.
- **Started again** when it should be running and is not:
  - after a QiYan restart, by `thread/resume` (which the restore path already calls for every managed
    session), when the file holds a live schedule: over all entries (not just the branch, as mypi
    reads them), the latest `mypi-schedule` record per id, owned by this session, not `removed`, and
    for a recurring one not past `expiresAt` (a past-due one-shot counts: mypi must run to report it). In the background,
    one process at a time, so restore is not slowed. mypi then restores the schedules, moves recurring
    ones to their next run and reports one-shots that passed; if none is left the status says so and
    the process is reaped as usual;
  - after the process exits while its last `schedule` or `tasks` status was non-empty (a crash), in
    the background, within the existing loss bound (3 per 30 minutes).
  Background commands and subagents end with the old process, as they do when a terminal `pi` exits.
- **Environment:** `MYPI_SCHEDULES=1` and `MYPI_GOAL_LAP_RUNS=1`.

## 6. History, read from the session file

`thread/turns/list`, `thread/turn/trace`, `thread/goal/get` and `thread/list` read the JSONL file,
never a process: they work for idle (reaped) workers and after a restart. The reader takes the
active branch (walk `parentId` from the last entry), groups entries into turns at each
`qiyan.turn` marker (a user message without one — a session started in a terminal — opens a turn
keyed `pi:<entryId>`), reads self markers as §4.1 says, drops a QiYan marker whose prompt never followed,
and maps messages to items by the shared split rule. A failed run ends with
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

## 7. Goals: mypi's loop, QiYan's commands (revision 3)

The goal is mypi's: state in `mypi-goal` custom entries (`goalId`, `objective`, `status` active |
paused | blocked | complete, `laps`, `reason`), the loop at Pi's settle boundary, `goal_update` for the
model, failure and no-progress limits, and waiting while background work or the model's schedules
are pending. QiYan only issues commands and reads the state:

- **Set:** `/goal set <objective>` (`/goal <objective>` when the objective starts with the word `up`,
  which mypi reads as "set up …"), then, if idle, a turn carrying the pending settings; mypi restates
  the goal to the model as that run starts (in RPC, `/goal` itself starts no run).
  `goalCommandsAreTurns` stays true.
- **Pause:** `/goal pause <reason>`; **resume:** `/goal resume`, then a turn if idle; **clear:**
  `/goal clear`. Interrupt pauses after the abort (§4).
- **Read:** `thread/goal/get` takes the latest `mypi-goal` entry (the live one from `entry_appended`
  when newer); each such entry emits `thread/goal/updated` / `cleared`. `laps` is reported as
  `continuationCount`. `blocked` is a QiYan goal status already.
- **After a QiYan restart** an active goal has no process: `goalNeedsRestartResume` stays true, and the
  resume turn lets mypi continue it. (If the goal was only waiting for the model's own schedule, that
  turn is an early lap; mypi counts it toward its no-progress limit. Accepted: rare, and bounded.)
- **Laps:** each is a self-started turn (§4.1); `laps` is reported as `continuationCount`.
- A `tokenBudget` is refused (`UNSUPPORTED_CAPABILITY`): mypi goals have none (owner decision).
- **mypi is required.** The process's `get_commands` must list `goal`; otherwise every goal call is
  refused with "this pi worker does not have mypi installed", instead of the command reaching the
  model as a prompt.

## 8. Configuration

```json
"pi": { "provider": "pi", "transport": "local", "projects_root": "~/qiyan-projects",
        "model": "nvidia-inference/gcp/google/eccn-gemini-4-neon", "rules_file": "~/rules.md",
        "command": "pi" }
```

Pi must have mypi installed (§0); QiYan checks for its `/goal` command. `model` optional (Pi's own default otherwise); `rules_file` → `--append-system-prompt <file>` (Pi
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

`thread/archive` closes the worker's `pi` and tombstones the thread in the same endpoint-keyed
store Claude uses, so discovery lists it as archived; a resume revives it.

Background work, as Claude's: while mypi's `tasks` status line names running background commands
or subagents and no turn runs, the thread reads `active` with `nativeActivity`
(`{backgroundTasks, subagents}`), so archive and restart refuse it. `thread/tasks/stop` (the
owner's interrupt of such a worker) sends mypi's `/tasks stop all` (mypi ≥ 0.3.1), whose ends the
model is shown with its next message rather than in runs of their own, and is proven by the status
line emptying. An interrupt of a turn aborts the turn only; background work outlives it, as in
mypi's terminal.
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

- **mypi drift.** QiYan reads mypi's entry kinds (`mypi-goal`, `mypi-schedule`), its `/goal`
  grammar, its `schedule`/`tasks` status keys and its two environment switches. The
  contract test runs against the installed mypi and fails loudly when one changes.
- **Two QiYan instances on one home.** A worker with a live schedule is warmed at restore (§5),
  so a second bot instance sharing the NFS home would start a second `pi` on the same session:
  two writers on one file, and every schedule firing twice. Lazy start only made this rarer; the
  cause is the second instance, which QiYan does not support. A per-session lock is the fix if
  that ever changes.

## 13. Review record

Revision 3's review: H1 (a send racing a run mypi starts lost that run and could mislabel a steer)
→ markers written in `before_agent_start`, refusal → `SESSION_BUSY` with events replayed, `auto`
retries as a steer; H2 (self turns dropped by the reader, steer ids shifted) → self-turn rules; H3
and M1 (lap turns read as interrupted; owner races at a split) → no split at all: mypi's
`MYPI_GOAL_LAP_RUNS` (M2); M3 → restart after a crash while busy; M4 → no notices during QiYan's
commands; M5 → warm only on a live schedule, in `thread/resume`, in the background (the
`warmOnRestore` capability is dropped). Re-review: N1 (a lap started from `agent_settled` held back
other settle work and nested) → mypi starts it from a timer, only if idle; N2 (a send during a
compaction found nothing to steer) → the bounded wait above; N3 → the retry's exact rules; N4 → mute
only `/goal`; N5 → clear the pending id on a refusal; Lows → the predicate reads all entries; a
pre-run compaction is placed by `agent_start`, with a test. Lows: interrupt/schedule window and the restart lap
accepted and stated; pre-run compaction placement; the trigger's type in the self marker.

Revision 2 answers the design review: H1 (shutdown abort paused goals) → explicit
`/qiyan-goal interrupt`; H2 (no turn end in the file; steers split turns) → `qiyan.settled` and
marker-scoped steers; M1 (steers not correlatable) → `qiyan.steer` clientIds; M2 (steer stranded at
the settle boundary) → queue tracking + `clear_queue` + resend; M3 → `goalCommandsAreTurns: true`;
M4 (settings never observed with lazy processes) → eager start / file read; M5 (per-thread crash
triggers no resume) → `onThreadRuntimeLost`. Lows: settings before the marker, the split rule counts
every text-bearing message, derivable compaction ids, `tokenBudget` refused, cached `model/list`.

## 12. Implementation plan

Revision 2's steps 1-7 are done (on `mxin/pi-provider`). Revision 3, each step a commit with its tests:

1. **Extension:** drop the goal loop, `qiyan.goal`, the goal command and tool; write every marker in
   `before_agent_start` (pending id for `user`, self marker for `custom`); record each run's settle.
2. **Session file:** goal from `mypi-goal`; self turns (request item, steers, kept with any message);
   a live-schedule predicate for warming.
3. **Runtime:** self-turn ids from the marker's `entry_appended`; busy/compacting refusal →
   `SESSION_BUSY` with the buffered events replayed; goal commands as mypi `/goal`; interrupt = abort
   then pause; `notify` → worker-notice hook (not during QiYan's commands); `setStatus` honoured by
   the reaper; restart after a crash while busy; warm on resume; both environment switches; mypi
   presence check.
4. **Service + wiring:** `SessionService.send` (`auto`) retries a `SESSION_BUSY` start once as a steer;
   the notice hook to `deliveries.prepare` for the owner binding; README and the example config say
   mypi is required.
5. **Contract + live:** contract tests against the installed Pi 1.10 + mypi (self marker, lap runs,
   status keys, `/goal` handled); a live acceptance on a scratch worker through a test bot instance
   (not the live service, no existing workers): send, steer, interrupt, goal with two laps delivered,
   a schedule firing and delivered, a background command's end delivered, restart warm-up.

Revision 2's plan, for the record. Each step landed as its own commit with its tests; `npm run check` green at every step.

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
