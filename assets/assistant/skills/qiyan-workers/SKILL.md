---
name: qiyan-workers
description: QiYan worker management for Codex, Claude, Cursor, and Pi workers. Read before creating or adopting a worker, changing a goal or option, handling a failed or stuck worker, or editing endpoints.
---

# QiYan workers

A worker's `provider` is fixed by its endpoint; `list_managed_sessions` shows it.

## All providers

- Set model and effort with `get_options` then `set_option`. Changes apply from the next new turn; a steer doesn't pick them up.
- Only Codex goals take `token_budget`. Claude silently ignores it; Cursor and Pi refuse it.
- Claude and Cursor goal commands are prompts the worker acts on. `pending` or `clearing` in the reply, or `OPERATION_UNCERTAIN` from a Cursor command sent mid-turn, means sent but unconfirmed. `get_goal` shows the old state until it applies. Don't resend while the worker is busy; if it goes idle unchanged, read its output before trying again.
- `known: false` from `get_goal` means unreadable, not absent.
- Claude, Cursor, and Pi: `native_status: active` with `active_turn_id: null` is background work or subagents left running after a turn. The worker will usually speak again on its own (see Cursor below for the exception). `start` works meanwhile. `interrupt_session` without `turn_id` stops that work, which `archive_session` and endpoint restarts require.
- A Cursor or Pi turn that fails ends with `This turn failed: <reason>.` Its status reads `interrupted` or `completed`, and nothing retries it.
- QiYan sends `[system] The worker runtime restarted...` to a local worker cut off by a QiYan restart (remote turns survive that) and to a Codex or remote Claude worker whose runtime died unexpectedly. Turns killed by a forced `restart_endpoint` or a Cursor host crash stay stopped.
- Whenever a worker is restored, including after `restart_endpoint`, an idle Claude, Cursor, or Pi worker with an active goal gets that same message. If it is already in the conversation, don't send another.
- `token_usage` is one thread's context usage, unrelated to billing or quota.
- `<DATA_DIR>` below is `qiyan_home/data` unless `DATA_DIR` overrides it.

## Recovery

1. Session unavailable or `unknown` on a reachable endpoint: `recover_endpoint` first. It stops nothing and needs no idle proof.
2. Session reporting `error`: only its last turn failed. Allow for an automatic retry (see Codex), then `send_to_session` again and the next turn clears it. `unadopt_session` also works; no endpoint tool repairs it.
3. `restart_endpoint` and `disconnect_endpoint` stop the runtime and are refused unless every managed thread proves idle. `force` skips that and kills live turns.
4. No endpoint tool clears a stale writer lock on a remote host. Report it and stop retrying.

## Codex

- Some failures (overload, 5xx, connection) are retried automatically up to 3 times, 2 minutes apart, as `[system] Your previous turn failed with a transient provider error...`. You can't see the cause, and sending cancels the retry. After a `failed` turn, hold off and check the conversation later; if no retry appeared after 2 minutes, none is coming. The user is warned when retries run out.
- A `budgetLimited` goal needs `set_goal` with a `token_budget` above its `tokensUsed`.

## Claude

- Claude usually folds a `steer` into the running turn. The steer's own turn id then reports `completed` with no final message just before that turn ends; read the answer with `inspect_worker_conversation`.
- `interrupt_session` also stops the session's background work, but a steer still queued runs afterward.
- No `pause_goal` or `resume_goal`. To stop a goal for good, `cancel_goal`.
- A failed turn reports no error and is never retried, so it needs you.
- Background results arrive as more output of the turn before them. Claude's own scheduled wakeups are invisible to your tools and can be lost when the runtime restarts or an idle session is unloaded, so don't rely on them for long waits.

## Cursor

- Pass the project directory as `cwd` to both `discover_sessions` and `adopt_session`. Cursor lists agents per directory.
- A steer Cursor hasn't confirmed in 15s is reported as accepted and may land minutes later, sometimes as a separate follow-up turn. Don't resend while the turn runs. If the turn ended and `inspect_worker_conversation` doesn't show it, it was dropped and you can resend. Images in a steer are always dropped.
- A long silence is often the worker waiting on purpose. If a steer waits 5 minutes on a silent turn with no open tool, QiYan cuts that wait and continues the turn with your message. Dropped connections are resumed inside the same turn.
- With `cursor-sdk-subagents`, subagents run in the background and the turn stays open until they report. To message, check, or stop one, ask the worker. `interrupt_session` stops them all. A background command can outlive its turn and starts a new one when done. After an interrupted or failed turn, commands keep running and their results wait for the next message.
- `context_len` is Cursor-only. Values in `maxModeValues` (usually `1m`) cost more, so tell the user before setting one. Effort levels vary by model and some have none; an unlisted low–max level maps to the nearest below (or the lowest) and comes back as `resolved`.
- Goals: commands wait up to 30s for confirmation. An objective can't begin with clear, resume, pause, cancel, stop, or reset. The model rewords it. A worker that ignored the command may have done it as an ordinary task.
- No `pause_goal`. Cursor pauses an idle goal itself. Interrupting leaves the goal `active` with nothing running, and `resume_goal` continues that as well as a paused one. To keep it stopped across restarts, `cancel_goal`. A `complete` goal can't be resumed.
- `cancel_goal` ends the goal as `complete`. `interrupt_active_turn` is refused: cancel, wait for `complete`, then interrupt.
- Rules reach the model only from `<project>/AGENTS.md` and `<project>/.cursor/rules/*.mdc` (with `alwaysApply: true`), not from `~/.cursor/rules` or a parent directory. The endpoint's `rules_file` is copied there once, at `create_session`; edit the copy for an existing worker.
- A missing or expired key needs the user to run `qiyan-bot cursor-login`; then `restart_endpoint` to load it. Diagnostics: `<DATA_DIR>/logs/cursor-host.<host>.log`.

## Pi

- Goals, schedules, background commands, and subagents come from the mypi package. Without it goal commands are refused; install with `pi install git:github.com/mxinO/mypi@v0.3.2`.
- Each goal lap, due schedule, and finished background task starts a turn of its own. A command still running after 2 minutes moves to the background.
- `interrupt_session` on a turn pauses an active goal and drops steers not yet delivered, but leaves background work running. Call it again without `turn_id` to stop that.
- Schedules (up to 20; recurring ones expire after 30 days) survive interrupts and restarts and fire only while the worker is adopted. Runs missed while stopped are skipped, and a missed one-shot is removed. To list or remove them, ask the worker. Notices about them go only to the user.
- Don't send Pi extension commands (`/goal`, `/tasks`, `/schedule`) through `send_to_session`: Pi runs them and then reports an error.
- Goal commands apply immediately. `pause_goal` and `cancel_goal` let the running turn finish. After 3 idle or 3 failed laps a goal turns `blocked`; `get_goal` has the `reason`. `resume_goal` continues paused, blocked, and active-but-idle goals. An active goal on an idle worker is usually waiting for the worker's own schedule, and any message continues it early. Leave it unless the user wants it pushed or it looks stalled.
- Model ids are `<provider>/<modelId>`; the list is cached 10 minutes.
- A turn cut off by a `pi` crash is resumed automatically, at most 3 times in 30 minutes. Background work dies with the process; if no turn was running, nothing resumes the worker, even with an active goal. Dialogs opened by extensions are declined. Logs: `<DATA_DIR>/logs/pi.<host>.log`.

## Endpoint configuration

`qiyan_home/endpoints.json`, mode 0600, strict JSON with no comments or unknown keys: `{"version":1,"endpoints":{"<id>":{...}}}`. Ids are lowercase. Every entry has `provider` and `transport` (`local` or `ssh`); ssh entries need `host` (an ssh alias you have verified). Never change SSH trust without user intent. `projects_root` is optional (default `~/qiyan-projects`).

- `codex`: ssh, except the built-in local id `local`.
- `claude`: optional `model`, `effort`; `command` applies to the local entry only.
- `cursor`: local only; required `model`; optional `rules_file` (`.mdc`).
- `pi`: local only; optional `model`, `command`, `rules_file` (added to every worker's system prompt).

At most one local endpoint each for Claude, Cursor, and Pi. Local changes need a QiYan restart. A new ssh entry is read on first use.
