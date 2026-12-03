# Design: Hot Plugin Harness (providers + chat apps) and the self-change loop

Status: draft (revision 6: paused-goal window added)

Goal: one extension point that both worker providers (Codex, Claude, Cursor) and chat apps
(Telegram, Slack, WeChat) register through, where a plugin's code can be replaced in a running QiYan
**without restarting the service**, and a loop in which QiYan can change its own plugin code, review
it, prove it live, and only then merge to main. A swap leaves other plugins serving; for chat, it delays
other adapters' deliveries by at most one drain cycle (§5 rule 5).

Non-goals: swapping core (dispatcher, storage, schema, the harness itself); a package registry or
third-party plugin distribution; generalizing config parsing (still out of scope, as in
`chat-app-plugin-architecture.md`) — see §9 P1, which keeps the catalog union closed.

**What "hot" does and does not mean (corrected in revision 2).** A swap replaces a plugin process
without stopping the service or disturbing *other* plugins. It does **not** migrate live work: a
provider's in-flight turns live inside the plugin (§2), so a provider plugin swaps only when its own
sessions are **idle and goal-free**, and a chat swap delays other adapters by at most one drain cycle
(§5 rule 5). Revision 1 claimed in-flight work survives; that was false, and §2 says why.

## 0. What this supersedes

`docs/development/chat-app-plugin-architecture.md` §3 **A1** — "no runtime/dynamic plugin loading is
wanted". That assumption is now wrong. Everything else in that document stands, and its `ChatApp` /
`ChatAppDeps` / `ChatAppInstance` contracts are the starting shape for the chat family here.

## 1. Facts this design starts from (verified against the code)

- **Providers are a closed union.** `EndpointProvider = "codex" | "claude"` (`src/endpoints/catalog.ts:40`),
  a zod `discriminatedUnion("provider", …)` whose arms carry *different* fields and a `superRefine` tying
  codex+local to the `local` id (`catalog.ts:16-38`), plus the same union in `src/webui/web-reads.ts:18,61`
  and `src/sessions/lifecycle.ts:70`. Endpoint construction is an inline switchboard
  (`src/production-app.ts` ~3527, ~3700-3820).
- **The transport above the endpoint is provider-agnostic; the call sites are not.** Dispatcher, sessions
  and scheduling talk to `ManagedAppServerEndpoint` / `AppServerEndpoint` (`src/endpoints/types.ts`), but
  ~10 live sites branch on `sessionProvider`, several on the turn path: `production-app.ts:3116`
  (`readWorkerTurns` splits Claude vs Codex reads), `:3976` (`SessionService` ctor predicate), `:4389`
  (`historyReadable`), `:4642` (`captureBaselineTurn` on the send path), `:6424`
  (`resumeGoalDrivenClaudeWorker`), plus `:923, :4384, :4483, :5957`. The grep for `provider === …` finds
  6 sites; that is a count of a string, not of provider-dependence. **These ~10 are the real registry work.**
- **`sessionProvider` has a fallback semantic:** unknown endpoint, or catalog unavailable, resolves to
  `"codex"` (`production-app.ts:5242-5253`). An open registry has no such default (§9 P1).
- **Chat apps are already half-way.** `ChatApp`, `ChatAppDeps`, `ChatAppInstance`
  (`src/chat-apps/shared/plugin.ts`), `CHAT_APPS = [telegramApp]` (`src/chat-apps/registry.ts`),
  `ChatAdapterRegistry` (`shared/adapter-registry.ts`). Slack and WeChat are still composed by hand,
  because of app-specific handles — Slack's context service, WeChat's credential and incident router
  (`registry.ts:12-14`).
- **A child-process SDK host is established practice.** `src/claude-host/*.ts` (1,577 lines) runs the
  Claude Agent SDK outside the bot process behind a stdio protocol; `src/endpoints/ssh-claude-host.ts`
  does the remote half.
- **Worker tools already cross a process boundary cleanly.** `scheduling-service.ts:146-155` mints a
  per-session bearer token and `:168-177` writes the worker's HTTP MCP config. Nothing about tools
  requires in-process plugins.
- **In-process code swap is unsound in Node.** The ESM cache cannot be invalidated (only bypassed with a
  cache-busting query, leaking every prior copy), and the old module keeps its timers, listeners,
  `node:sqlite` handles and in-flight promises. There is no way to *prove* such a swap took effect —
  the "maybe" this project does not allow.

A Cursor provider is a child process for the same reason (§8). `@cursor/sdk` runs the agent loop
inside the importing process, so embedding it in QiYan would have put a provider's code in the one
place a swap cannot reach. It is hosted in a plugin process instead — `src/cursor-host/` behind the
plugin protocol — which is the same shape the Claude host already has.

## 2. Decision: a plugin is a process — and what a plugin owns

A plugin runs as a child process speaking a versioned stdio protocol. Replacing it means starting a new
process, attesting it, draining the old, and stopping it.

Revision 1 asserted "core owns all durable state; a plugin holds nothing whose loss changes a
user-visible outcome." **That is false for the Claude provider**, and the host says so itself:

- `runtimeGeneration` exists precisely so a reconnecting backend can tell "same host" from "new host
  that lost my sessions" (`src/claude-host/protocol.ts:35-37`).
- A session holds a long-lived SDK `Query` and an `InputStream` that "must stay open between turns —
  closing it ends the query" (`src/claude-host/session.ts:55-57`).
- Accepted-but-unsettled turn uuids live in submission order in the host (`session.ts:139-140`), as does
  the live background-task set (`protocol.ts:22-28`) — which is the only way idle is derived, because
  `session_state_changed` never fires (`session.ts:12-13`).
- "Events are live fan-out only. Nothing is buffered for replay" (`session.ts:23-26`, `protocol.ts:42-44`).
- `LocalClaudeHost.close()` settles in-flight turns as *interrupted* on the way out (`host.ts:79-92`).

So the corrected invariant (narrowed once more below, after the goal evidence):

> **Core owns all state needed to reconstruct a session. A plugin owns the live turn. Therefore a
> provider plugin is swappable only while its sessions are idle** — and, as the next subsection shows,
> only while they are goal-free.

Reconstructibility (native session + attempt ledger) buys transcript recovery, not turn continuity. The
idle requirement is not a new gate — it is the existing busy-worker guard, which this project already
requires for restarts.

**Idle is a reading, not a guarantee.** Two sources of work start a turn with no core RPC at all, so
closing the admission gate does not make idle stable:

1. **Stop-hook auto-continuation.** QiYan's goal feature "drives sessions through Claude's Stop hook,
   i.e. auto-continuation" (`src/claude-host/session.ts:115`). A goal-driven session that reads idle can
   begin another turn on its own the next tick.
2. **Task notifications.** A completing background task produces a top-level end-of-turn with
   `origin: "task-notification"` (`session.ts:435-445, 440, 450, 492`); `emitUncorrelated` exists
   precisely because that turn belongs to no accepted send, and background work "outlives the turn that
   started it" (`session.ts:14-18`).

So a drain cannot be poll-until-idle: whatever starts between the idle read and the stop is settled as
*interrupted* by `close()` (`host.ts:79-92`).

**A goal-driven session has no quiescent state, and QiYan cannot give it one.** A Claude goal is
Claude's own `/goal`, driven by the CLI's own Stop hook; QiYan keeps no goal row and reads the objective
back out of the transcript (`src/endpoints/claude-runtime.ts:558-562`, `:1032-1034`). There is no native
pause — `goalSet` refuses a status-only change outright: "claude goals are native /goal: set an
objective, or clear it — pause/resume has no native equivalent" (`:1036-1041`). Clearing is not an escape
either: `/goal clear` is delivered as an ordinary queued message that only takes effect when the session
next runs a turn, confirmed by polling the transcript, and may come back `clearing` rather than cleared
(`:1056-1074`). The only other lever, `thread/tasks/stop` (`:1047`), *kills* background work rather than
draining it. Nor does a goal time out: `readNativeGoal` hard-codes `status: "active"` because "Claude
drives its own goal to completion … there is no paused or blocked state to distinguish"
(`claude-runtime.ts:1393-1394`). The "50 turns then `budgetLimited`" behaviour in `assistant/tools.ts:100`
is the **Codex** path; a Claude goal has no self-terminating budget.

So the swap rule narrows to what is provable:

> A provider plugin is swappable only for sessions with **no in-flight turn, no background tasks, and no
> installed goal**. An endpoint holding a goal-driven session is restart-only until the owner clears the
> goal.

`quiesce()` is therefore a two-clause primitive the host *can* implement: (i) refuse further `send`, and
(ii) answer "quiesced, N sessions, all empty, none goal-driven", with a per-session `goalDriven` flag so
the swap reports `drain_deferred(goal_driven, <nickname>)` immediately instead of waiting for a window
that will never arrive. Even this does not exist today: `ClaudeHost` offers only
`open/close/send/interrupt/status/setModel/setEffort/models/stopTask/subscribe/evictIdle/shutdown`
(`host.ts:28-48`), and `evictIdle` routes through `close()` (`host.ts:112-124`), which interrupts. But
the machinery is mostly there — `isEvictable()` is already `activity() === "idle"` (`session.ts:289`) and
`evictIdle` already closes idle sessions in production without losing work. Building `quiesce` is P3 work
and is the thing that proves the drain contract.

### 2.1 The paused-goal window (a hypothesis; spike deferred — no Claude goal is in use)

> **Deferred 2026-12-01.** The owner does not currently run Claude workers under `/goal`, so this
> section buys nothing today and its spike is not worth paying for. It is kept whole, because the day a
> goal is installed is the day the §2 restriction starts costing something, and the analysis below is
> what that day needs. The rule it lands on — a paused goal is treated exactly like an active one — is
> already today's behaviour and needs no code either way.


Claude does have a paused goal state — `pauseActiveGoal(reason)` is observed in the `claude` 2.1.333
binary to set a `paused` field carrying a reason (observed, not quoted: the surrounding code is minified
past reliable extraction). QiYan cannot invoke it: the surface is gated to "interactive local sessions …
and only while model-proposed goals are on" and refuses in agent contexts, which is what every managed
session is. So §2's rule stands — QiYan cannot pause a goal, and must not try (§10 records the rejected
attempt).

But **goals pause themselves**. Eleven distinct notices exist in 2.1.333; they do *not* all say the same
thing, and the differences are the whole design question:

```
Goal paused · a hook ended the turn · send a message to continue
Goal paused · the last turn could not finish · send a message to continue
Goal paused · the goal check timed out · send a message to continue
Goal paused · goal checks kept finding it unmet this turn · send a message to continue
Goal paused · the request was rate limited · send a message to retry
Goal paused · the API rejected the last request · send a message to continue, or run /goal clear
Goal paused after ${N} automatic retries · ${reason} · send a message to continue
Goal paused · send a message to continue, or run /goal clear
Goal paused: ${condition} (${r}) … Send a message to continue, or run /goal clear
Goal paused · usage is paused for your organization                          <- no resume instruction
Goal paused · usage limit reached · send a message after it resets to continue
Goal paused · usage limit reached · continues automatically when it resets   <- RESUMES ITSELF
```

**The hypothesis:** if a pause is observable and resuming is just the next send, then a paused goal is a
swap window QiYan can *observe* rather than create — nothing cleared, nothing reinstalled, no custody of
anyone's objective, which is why this is admissible where §10's custody was not.

**The last line is the one that can hurt.** `usage limit reached · continues automatically when it
resets` resumes on a timer QiYan cannot see; a swap taking that window ends with the goal waking against
a half-retired plugin, and `close()` settles that turn as interrupted (`host.ts:79-92`). Its prefix is
identical to the safe variant through `usage limit reached ·`, so it is identifiable only from the
**complete** notice text. Any implementation keying on a prefix or a reason code takes the unsafe window
roughly half the time. That reason is excluded by name.

**Verified, no code change needed: a pause currently fails closed.** `claudeNativeGoal` requires a
`<local-command-stdout>` wrapper before matching anything (`src/sessions/claude-thread.ts:333-335`), and
none of the eleven notices contains `Goal set:` or `Goal cleared`. So a pause cannot be mis-read as an
objective and cannot be mis-read as a clear; a paused goal simply reads as still installed, which
`readNativeGoal` reports as `active`. Today's behaviour is therefore already the safe default, and the
rule until the spike answers is: **a paused goal is treated exactly like an active one —
`drain_deferred(goal_driven)`.**

Three spike preconditions, in order of how likely they are to kill this:

1. **Is the pause observable at all?** Expect no. In the binary the `<local-command-stdout>` wrapper is
   built in the *slash-command dispatch* path; `Goal set:` and `Goal cleared` reach the transcript
   because someone ran `/goal`. A self-pause is nobody running a command, so the notice is probably a UI
   render with no transcript marker.
2. **Does the marker carry the full notice text?** If it carries only "Goal paused", the mechanism is
   unusable whatever items 1 and 3 say, because the auto-resume reason cannot be excluded.
3. **Is resuming just the next ordinary send?** If so the swap is invisible to the worker: QiYan's next
   dispatch resumes the goal as it would have anyway. If a resume needs something QiYan does not do, a
   swap during a pause strands the goal.

Related, and worth stating where §2 says an endpoint is restart-only "until the owner clears the goal":
`Goal cleared after an unrecoverable error (${…})` is also a real notice, and it *does* match
`/Goal cleared/u`. So a goal can end itself; "no installed goal" is not proof the owner ended it. That
fails safe — a cleared goal is genuinely quiescent — but the sentence should not imply otherwise.

**Order matters: gate first, host second.** Core has a window where a turn is starting and the host does
not yet hold it — `abandonStartingTurn` exists for exactly that state (`claude-runtime.ts:1025-1030`),
and `STALE_TURN_SWEEP_MS` (`:87`) sweeps threads "believed to be running" against the host. So a
host-side "all empty" can be true while core is mid-`send`. Always: close the admission gate, let
in-flight RPCs unwind, *then* quiesce the host.

## 3. Two families, one lifecycle

There is no `PluginKind` tagged union; a shared lifecycle module (`start` → `attest` → `serve` →
`drain` → `stop`) is used by two separate domain contracts.

- **provider**: the `ManagedAppServerEndpoint` surface (open session, submit turn, steer, cancel, stream
  items, runtime identity, shutdown).
- **chat**: the `ChatApp` surface. This contract is boundary-hostile in four specific ways that the
  design must answer, not omit:
  1. `isSafeToRetry(error: unknown)` (`shared/contracts.ts:39`) classifies a **live error object** —
     `isRateLimitError` reads `error.status === 429` and `error.response.parameters.retry_after`
     (`delivery-worker.ts:184-192`). Across stdio that object is a serialized shell. **The plugin must
     classify and return a verdict**, never ship an error for core to inspect. The verdict needs all
     three outcomes the worker branches on — `{ outcome: "retry" | "deterministic_fail" | "uncertain";
     retryAfterMs? }` — because `isDeterministicDeliveryError` reads `error.deterministic === true` and
     drives `fail()` rather than `markUncertain()` (`delivery-worker.ts:67, 180-182`). A two-field
     verdict would collapse deterministic failures into uncertain ones: the same bug class this bullet
     fixes. Otherwise rate limits silently degrade into `uncertain` deliveries.
  2. `sendDocument` takes `stream: AsyncIterable<Uint8Array|string>` plus `size`
     (`contracts.ts:30-38`), re-opened per retry (`delivery-worker.ts:155-156`). The protocol needs
     explicit chunked framing with backpressure; designing it is P5 work, not an afterthought.
  3. `reconcileUncertain` is adapter-side and is the only thing that makes a swap-mid-send recoverable.
  4. `ChatHistoryProvider.getHistory`, `primaryBinding` and `onAllReady` (`plugin.ts:31-34`) all cross.

## 4. Manifest and capabilities

```ts
interface PluginManifest {
  readonly id: string;              // "cursor", "telegram", …
  readonly protocolVersion: number; // core refuses what it cannot speak, at start, before any traffic
  readonly contentDigest: string;   // the identity rollback restarts by (§5 rule 4)
  readonly capabilities: Readonly<Record<string, boolean>>;
}
```

The commit sha belongs in the journal event (§5 rule 6), not in the manifest.

Capabilities are **data, not identity**: the dispatcher asks `capabilities.steer`, never
`provider === "cursor"`. Only capabilities that a call site actually branches on exist — today
`{ steer, cancel, resume }`. `nativeHistory` is deliberately **not** one: core asks
`historyReadable(endpointId, threadId)` (`production-app.ts:4389`), which for Codex depends on a
per-*thread* rollout location that no provider-level boolean can express.

## 5. Swap lifecycle

```
staged → started → attested → serving
                 ↘ failed(reason)        (old keeps serving; never a gap)
serving(old) → draining → retired
             ↘ drain_deferred(reason)    (retryable — e.g. goal_driven, window not yet open)
             ↘ fail(no_reconcile)        (permanent until the adapter implements it)
serving(new) → lost(reason)              (crashed after the old retired — see rule 7)
```

Rules:

1. **Never a window with neither**, and **never a swap with a working session**.
2. **One acceptor.** The moment the new plugin is attested, the old accepts no new work.
3. **Drain means idle, not "no leases".** `EndpointWorkLease` is per-RPC: `withWorkLease`
   (`src/endpoints/manager.ts:170,193`) releases when a *request* unwinds, while a Claude turn is
   accepted by `send` and settles later via `onNotification`; `discardLiveWork()` says outright it
   "does NOT cancel work already running" (`admission-gate.ts:50-58`). Draining by lease would report a
   clean drain and then kill a live turn. The provider drain condition is therefore **`quiesce()`
   returning all-empty and goal-free** (§2), plus the lease drain on top — not a poll of `status()`, and
   gate-before-host. A goal-driven session does not wait: it reports `drain_deferred(goal_driven)` at
   once. Exceeding the
   bound is `drain_timeout`: a **deferral to be retried**, not an error an operator must act on. On a
   busy endpoint with several workers, all-idle-at-once may be rare, so a swap is opportunistic by
   design and waits for a window.
4. **Rollback is a start, not an undo.** The previous build stays on disk, re-startable by digest.
5. **Chat drain must repair `dispatched` rows.** `DeliveryWorker.processOne` sets `dispatched` *before*
   calling the adapter (`delivery-worker.ts:57`), `listReady()` selects only `prepared`/`uncertain`
   (`delivery-store.ts:177`), and the sole recovery is `recoverAfterCrash()` (`delivery-store.ts:163-169`)
   called once at startup (`production-app.ts:4275`). Kill a chat plugin mid-`sendMessage` and the row
   sits in `dispatched` with nothing to retry it until the next restart — which this design exists to
   avoid; `prepare()` is id-keyed and will not re-queue it. So the chat drain contract is: (a) the old
   plugin finishes or fails every `dispatched` row it owns, then (b) a bounded per-adapter
   `recoverAfterSwap(adapterId)` converts any remaining `dispatched` row for the retiring adapter to
   `uncertain`, so the new plugin's `reconcileUncertain` picks it up. Four conditions make that safe,
   and without them it is not:

   - **(b) runs only after (a) completes.** They race otherwise: flipping a row to `uncertain` while the
     old plugin's `sendMessage` for it is still in flight lets the worker `markDispatched` and re-send
     while the first call is live, and the old call's `confirm` (`delivery-worker.ts:62`) then lands on
     a row the new plugin is also sending. Two sends.
   - **The bound aborts the swap.** If (a) exceeds its bound, (b) does **not** run: the swap fails and
     the old plugin keeps serving. "Bounded" without saying what expiry *does* is not a rule.
   - **`reconcileUncertain` is required for swappability.** It is implemented by WeChat alone
     (`weixin/delivery-adapter.ts:155`); Telegram, Slack (`slack/delivery-adapter.ts:74` has only
     `isSafeToRetry`) and web (`webui/web-adapter.ts:59`) lack it. Without it, `processOne` skips the
     reconcile branch (`delivery-worker.ts:32`) and a `dispatched → uncertain` row becomes a **guaranteed
     duplicate** for a mandatory delivery (re-sent with a `[recovery retry]` envelope, `:56`) or a
     **guaranteed drop** for an optional one (`:51-54`). So a plugin without it is not swappable: the
     swap reports `fail(no_reconcile)` and the old plugin keeps serving. Telegram and Slack must gain
     `reconcileUncertain` before P5 can swap them — and Telegram has no server-side lookup by delivery
     id, so it may need a different answer or stay unswappable. That is P5 scope, named here.
   - **`recoverAfterSwap(adapterId)` needs an indexed query.** `listReady()` filters by state only
     (`delivery-store.ts:177`) and the adapter lives in the hydrated `binding.adapterId`, so this needs a
     new index on `(adapter_id, state)` rather than a full scan of an NFS-latency-sensitive table.

   Note also that there is **one** `DeliveryWorker`, not one per adapter (`production-app.ts:4327`), and
   its `stop()` awaits a single global `draining` (`delivery-worker.ts:119-125`). P5 adds a per-adapter
   pause — cheap, because `drain()` already iterates `listReady()` per row (`:80-87`) and `processOne`
   resolves the adapter per row (`:31`), so `pauseAdapter(id)` is a filter plus an await on the current
   cycle. Two details that bite: `armRetry` keeps a 1s timer alive while `listReady()` is non-empty
   (`:112-117`), so it must filter paused rows too or it spins forever against rows it will never
   process; and `this.draining` is one global sequential promise, so pausing one adapter still waits
   behind whatever another is mid-send on. **The honest promise is therefore: a chat swap pauses only
   the retiring adapter's rows, and other adapters' deliveries are delayed by at most one drain cycle.**
   Not "undisturbed".
6. Every transition is an operational-log event with a `safeToken` reason and the commit sha.
7. **`lost` is a real state.** If the new plugin dies after the old retired, recovery is rule 4 (restart
   the previous digest); sessions opened against the dead plugin are reported failed with reason, never
   left unsettled.
8. **The swap unit is an endpoint, not a provider.** The Claude "plugin" is 1 + N processes: one
   `LocalClaudeHost` for the local endpoint, plus a separate `qiyan-claude-host` per ssh endpoint driven
   by its own `SshClaudeHostRuntime` (`production-app.ts:3762-3768`). Swapping Claude's code is N
   independent swaps, each with its own quiesce window, its own `staged → … → retired` state and its own
   rollback digest. A swap that succeeds on 3 of 4 endpoints is reported as such, per endpoint.
9. **The remote half is an installed asset, not a local file.** `assets/remote/qiyan-claude-host.mjs` is
   bundled from `src/claude-host/bin.ts` and installed over ssh (`src/endpoints/ssh-runtime.ts:742-743`,
   started by `start-claude-host`, `ssh-claude-host.ts:213`). So a remote plugin swap includes pushing a
   new asset to N machines and restarting N tmux-supervised hosts — each with its own failure and
   rollback. This also means most real Claude-plugin changes touch `src/endpoints/**`, which §7's
   allowlist excludes: **they are deliberately not self-approvable.**
10. `ChatAdapterRegistry` gains an atomic `replace(id, adapter)`; its duplicate-id guard
   (`adapter-registry.ts:8-13`) becomes replace-on-swap. `DeliveryWorker` already resolves per call
   (`delivery-worker.ts:31`), so this is cheap. `replace` does **not** re-route a send already in
   flight: the worker captured the old adapter at `:31` and its `confirm` at `:62` belongs to that
   adapter's receipt.
11. **Codex needs none of this.** Its app-server is already a separate, surviving process; replacing the
   client is the existing endpoint reconnect path, not an idle-only swap — which makes it the cheapest
   first swap to demonstrate.

## 6. Where the line sits

| Hot-swappable | Condition | Restart-required core |
| --- | --- | --- |
| Codex adapter | none — the app-server survives; this is the existing reconnect path | dispatcher, conversation/delivery stores, schema |
| Claude, Cursor | a quiesce window: no in-flight turn, no background tasks, **no installed goal** | the plugin harness and swap path itself |
| chat plugins | drain + `recoverAfterSwap` + `reconcileUncertain` (§5 rule 5), not idleness | config schema, assistant runtime |

**The harness never swaps itself.** A core change is staged and waits for a guarded restart in a window
with no busy workers, and QiYan says so explicitly rather than implying the change is live.

## 7. The self-change loop

QiYan may self-review and self-approve a *plugin* change; validation is required before anything merges
to main.

1. **Branch and edit** — `mxin/<name>`.
2. **Scope check, mechanically.** A literal path allowlist in the repo (e.g. `src/cursor-host/**`,
   `src/chat-apps/<id>/**` — explicitly **not** `src/chat-apps/shared/**`, `src/endpoints/**`,
   `src/storage/**`, the harness, or credential code). Any diff hunk outside it is a hard stop for the
   user. This replaces revision 1's prose guardrail, which had no mechanical definition and which the
   proposing agent itself would have had to adjudicate.
3. **`npm run check`** — full suite; failure stops the loop and names the failing test.
4. **Build the artifact**, record `contentDigest`.
5. **Self-review** — one reviewer subagent on the aggregate diff, findings fixed, re-reviewed until
   clean. Same reviewer throughout; no gate beyond this loop.
6. **Canary swap on a dedicated endpoint with no user work on it.** Precondition: the target endpoint has
   no busy worker (a swap interrupts nothing only if nothing is running — §2). The exercise must produce
   three named artifacts, so "validated" has something to check: a turn id, a steer ack, and a cancel
   terminal event. Any failure rolls back to the previous digest.
7. **Merge** — the loop opens a PR and **never merges it itself**; merge requires CI `npm run check`
   green plus the recorded canary artifacts. (If branch protection is wanted, it is configured in GitHub,
   not asserted in prose.)
8. **Record** — swap and canary outcome are journal events, so "what is running" is answerable from the log.

There is no separate soak gate: it had no pass predicate, which is exactly the "maybe" the project bans.
CI plus the canary artifacts are the gate.

## 8. The new provider: Cursor

**Transport: `@cursor/sdk`, not `cursor-agent acp`.** Both were built. ACP was tried second and
reverted, and the round trip is worth keeping because it corrects a reading of the SDK that was wrong
in four places — the comparison that argued for ACP was mostly a comparison against QiYan's first SDK
implementation, not against the SDK.

**What decided it: steer.** ACP has no steer and no queue. A second concurrent `session/prompt`
CANCELS the running turn — observed against the live server, not inferred. The SDK has
`run.steer(text)`, returning a `SteerAckOutcome` that states what the caller must do with the text:
`"complete_delivered"` and `{ outcome: "queued" }` transfer ownership, `"revert_to_followup"` leaves
it with the caller, who must send it. A worker that cannot be redirected mid-turn is a worker whose
owner must wait out every mistake, so this is not a trade among equals.

**The four "SDK limitations" that were defects in QiYan's first implementation, not the SDK's:**

| Claimed limitation | What the SDK actually offers |
| --- | --- |
| Attachments silently dropped | `SDKUserMessage { text, images }` — the host now refuses an unrepresentable item rather than dropping it |
| Model fixed at agent creation | `send(message, { model })` sets the model for the turn and keeps it |
| History unreachable | The local store, below |
| No session listing | `Agent.list({ runtime: "local" })` |

**History comes from the SDK's own local store**, not from `Agent.messages.list()` — that returns
decoded protobuf turns whose field names are not in the published types, and projecting them would be
a guess at a shape. The store keeps something better: `runs` carries one row per turn with its final
`result`, and `runEvents` carries the SDK message stream as ORDINARY JSON, the same `SDKMessage` union
this host already understands from a live run. `src/cursor-host/history.ts` reads it. This is also why
a Cursor worker's past survives QiYan restarting: the in-memory record of a turn dies with the
process, and the store does not.

Three facts about that store, each established by probing the installed SDK and each one QiYan had
wrong first — the version here is 1.5.3, and the host pins none:

- It is on the **`@cursor/sdk/sqlite` subpath**, exported as `SqliteLocalAgentStore`. The main entry
  has no `openDefaultLocalAgentStore`; assuming it did would have refused every history read.
- `open({ workspaceRef })` with no `stateRoot` resolves the same directory the SDK's own runs write
  to — `~/.cursor/projects/<slug>/sdk-agent-store/<sha256(workspaceRef)>`. That is the only reason
  reading it returns a real conversation rather than an empty one.
- **`auth` is a static on the exported `Cursor` class**, not a top-level export. Reading the top level
  made `qiyan-bot cursor-login` answer "exposes no auth.login" on a machine where login works.

**What the SDK costs, stated rather than discovered later:**

- **A credential of its own.** It accepts a minted user API key and nothing else — the CLI's OAuth
  tokens at `~/.config/cursor/auth.json` are not usable, verified by probing with the CLI logged in
  and no key present. So `qiyan-bot cursor-login` exists, the owner performs an interactive login
  once per account, and QiYan holds a Cursor credential it would not otherwise hold. ACP needed
  neither. This is the real price of steer.
- **The SDK must be installed on the machine**, exactly as the Claude Agent SDK is, and the bundled
  plugin cannot resolve a bare specifier from outside a `node_modules` tree — hence `CURSOR_SDK_PATH`.

Goals are unavailable over **all three** transports — SDK, ACP, and the Cloud Agents REST API — and
§11 records why: `CreateGoalToolCall` / `UpdateGoalToolCall` are tools the MODEL calls, with no client
entry point anywhere. For Cursor `supportsGoals: false` is permanent, unlike Claude's, where `known:
false` is transient.

Permission requests ARE answered — with `allow_once`, never `allow_always`, because `allow_always`
writes a lasting rule into the owner's own Cursor configuration. Read-only modes set
`approveTools: false` rather than being silently overridden.

## 9. Phases

- **P1 — registry. A refactor, not behaviour-neutral; it must be test-pinned.** Replace the closed union
  with a registry keyed by id plus a capabilities record, and convert the ~10 `sessionProvider` branches
  (§1) to capability questions. Two things must be decided here, not discovered:
  (a) what an unknown provider id resolves to, now that `sessionProvider`'s `"codex"` fallback has no
  home; (b) config parsing **stays closed** — the catalog remains a `discriminatedUnion` edited centrally,
  and the registry is runtime-only. Plugins contributing config schemas would be exactly the
  config-parsing generalization this document lists as a non-goal.
- **P2 — plugin host + swap lifecycle.** Protocol, manifest, lifecycle, swap state machine. Exit
  criterion: measured restart wall-clock no worse than before the phase (the budget is <15s against a
  measured ~32s, and this phase adds child processes).
- **P3 — Claude adopts the harness, before the swap state machine is declared final.** Claude is the only
  existing provider whose process semantics can *prove* the drain contract — and it is the provider that
  falsified revision 1's invariant. Proving the drain against new Cursor code only would prove nothing.
  P3's value is **proving the contract Cursor inherits**, not making Claude swaps routine: if the
  measurement in §10 shows goals are common, Claude swaps are rare-but-possible and this phase should be
  judged on the contract, not on swap frequency. (Measured since: no Claude goal is in use, so goal-free
  is the common case and Claude swaps are not rare — see §10.)
- **P4 — Cursor as a plugin**, once the drain contract is proven.
- **P5 — chat plugins.** Telegram first (already a `ChatApp`), then Slack and WeChat. Named now rather
  than discovered: an out-of-process chat plugin cannot keep today's inbound exactly-once, because
  `acceptChatSource` calls `effects.commitNativeCheckpoint?.()` **inside** its sqlite transaction
  (`conversation-store.ts:80,90,120`) and every adapter's checkpoint is a synchronous write in that same
  transaction (`slack/ingress-worker.ts:33`, `weixin/ingress-worker.ts:79`, `telegram/app.ts:13`).
  `node:sqlite` is synchronous on the main thread; a cross-process RPC cannot be awaited there. So an
  out-of-process chat plugin must append to a **core-side durable inbox** and nothing else. Slack and
  WeChat already have one; **Telegram's offset does not, and needs one built.**
- **P6 — the self-change loop**, once a swap is routine and provable.

Codex may never need to move out of process: its `app-server` already is a separate process with its own
lifecycle. Registering it through the registry is enough.

## 10. Risks and open questions

- **Slack's context service is both core and adapter.** `SlackContextService implements ChatHistoryProvider`
  (`src/chat-apps/slack/context-service.ts:39`) while also backing the `search_slack` /
  `get_slack_mentions` MCP tools (`production-app.ts:4992-4995`, `:5133-5135`, wired at `:2888`, `:3419`).
  So "RPC or stays core-side" is a false dichotomy: it is both, and P5 must split it or expose both paths.
- **Memory.** Each plugin is a Node process (~50-80 MB); three providers plus three chat apps is real.
- **Artifact location.** Local plugin builds and digests belong in `dataDir`, not NFS `/home`, given the
  known lock-latency stalls. Remote plugin artifacts are a separate problem: they ship as installed ssh
  assets (§5 rule 9), so a swap must version them per machine and roll back per machine.
- **`abandonUncertain` leaves the row `uncertain`** while releasing its attachment
  (`delivery-store.ts:152-157`), so the row stays in `listReady()` with a possibly-collected attachment
  that `sendAttachment` would re-open (`delivery-worker.ts:156`). Pre-existing, but rule 5 makes it
  reachable far more often. (`confirm` is idempotent at `:117`, and the double-release guard at
  `:187-193` is sound.)
- **Closed:** the per-adapter `DeliveryWorker` pause (§5 rule 5) now has the test that kills a
  plugin mid-send and proves neither a drop nor a duplicate results
  (`tests/plugins/chat-drain.test.ts`). It also found a hole while being written: the pause
  awaited the worker's global drain cycle, which does not track a send entered through a DIRECT
  `processOne` — the path the web surface uses — so it could return while one was still inside
  `sendMessage`.
- **Rejected, kept on the record: "goal custody"** — QiYan reads the objective, takes durable custody,
  sends `/goal clear`, swaps, then reinstalls. Reviewed and cut, because three things the code
  contradicts or cannot establish:
  1. **The objective cannot be recovered faithfully.** `claudeNativeGoal` parses the CLI's echo with
     `/Goal set:\s*([^<\n]+)/u` (`src/sessions/claude-thread.ts:329-343`), so a multi-line objective —
     the normal shape — truncates at its first newline. Custody would clear the owner's real goal and
     reinstall its first line, and `T → T` is stable afterwards, so nothing would ever detect the loss.
  2. **The clear needs a gap the goal removes.** `/goal clear` is delivered as ordinary text via
     `turnStart`, and a send arriving mid-turn is absorbed into the running turn
     (`src/claude-host/session.ts:453-470`); a goal-driven session auto-continues, so there is no gap for
     it to land in. Whether a folded slash command still executes is CLI-internal.
  3. **Whether a confirmed clear stops the hook is unknowable from here.** QiYan installs no hooks —
     `settingSources` is deliberately omitted (`src/claude-host/sdk-query.ts:46-47`) — so the loop is the
     CLI's own, observed and never controlled (`claude-runtime.ts:1360`).

  Entry condition if it is ever revisited: a spike answering (a) can a mid-turn `/goal clear` be confirmed
  to stop continuation, and (b) can the objective be captured verbatim — with custody storing the verbatim
  objective from `set_goal` (`production-app.ts:6199`) and **refusing** whenever it has no verbatim record.
  Also unresolved: `confirmGoal` gives up after `GOAL_CONFIRM_MS` (15s, `claude-runtime.ts:98`) and returns
  false rather than throwing, so the "wait for the clear" path needs its own outer bound and an expiry rule.
- **Answered (2026-12-01, by the owner): Claude `/goal` is not in use at present.** This was the
  question of how often endpoints are goal-free in practice, and it decides the §2.1 spike with it. The
  goal-free restriction in §2 costs nothing today: every Claude session is swappable whenever it is
  idle, and the drain contract P3 proves is exercised by ordinary idle sessions rather than by a rare
  window. **The §2.1 spike is therefore deferred, not cancelled** — it buys nothing while no goal is
  installed, and its three parts stand unchanged for whenever one is. Nothing in the goal machinery is
  removed on the strength of this: `goalNeedsRestartResume`, `resumeGoalDrivenClaudeWorker` and the
  `drain_deferred(goal_driven)` rule all stay, because "not in use at present" is a fact about today's
  usage, not about the code. Entry condition for the spike: a Claude worker is run under `/goal`.

- **`last_sent` echoes the PROMPT, and the web input path does not update it at all.** Two
  separate chat-surface defects found while writing the Cursor deployment test, recorded here
  rather than fixed in a transport branch.
  - A probe — or a human scanning the dashboard — that reads `last_sent` to see whether a worker
    answered gets the question back. "Reply with exactly the word ACCEPTED" contains ACCEPTED, so
    a check for the answer passes while the worker has said nothing. The deployment test made
    exactly this mistake and reported success for several runs before it was caught; anyone
    reading the dashboard can make it too. A label change or a separate field would end it.
  - A message sent through `POST /api/input` never updates `last_sent`, so the field is maintained
    by the tool path and not the web one, and is simply wrong for every web-originated message.
    That is an inconsistency between two input paths rather than a labelling choice, and it will
    be debugged from scratch by whoever meets it.

## 11. What is built, and what is not

Written after P1–P6 were implemented, because a design that does not say which of it exists is a
document someone will act on as though all of it does.

### Built and test-pinned

- **P1 — the provider registry.** `src/endpoints/provider-registry.ts`. The ~12 provider branches
  above the endpoint layer are capability questions. An endpoint's provider is pinned at
  activation, so editing or removing a catalog entry cannot change what a live endpoint is.
- **P2 — the harness.** `src/plugins/`: manifest and protocol check, the content-addressed
  artifact store, `PluginProcess` (spawn, manifest-before-traffic, every in-flight request
  settled on death), and `runPluginSwap`.
- **P3 — the provider drain contract.** `ClaudeHost.quiesce()` plus
  `src/plugins/provider-drain.ts`: gate first, then leases, then host emptiness, with an
  installed goal deferring at once.
- **P4 — the Cursor provider.** `src/cursor-host/` (the plugin process: session, host, history,
  SDK surface, bin) and `src/endpoints/cursor-runtime.ts`: agent creation and resume, prompts with
  attachments and a per-turn model, steer, cancel, permission answering, history from the SDK's
  local store, and quiesce. Tested against a stand-in SDK, at the reader seam, and end to end
  against the real SDK where a credential exists.
- **P5 — the chat drain contract.** Per-adapter pause in `DeliveryWorker`,
  `DeliveryStore.recoverAfterSwap`, `ChatAdapterRegistry.replace`/`swappable`, and
  `src/plugins/chat-drain.ts`.
- **P6 — the self-change gates.** `src/plugins/self-change.ts`: the path allowlist, which refuses
  to widen itself, and the canary artifact check.

### Decided while building, and not in the sections above

- **An abandoned swap must reopen admission, and a failure to reopen is louder than the deferral
  that caused it.** §5 said what to do when a drain defers but not what happens to the gate that
  was closed for it. Left as it was, a deferred swap would leave the unit alive, healthy and
  unable to accept anything again. Reopening is now part of every exit, and a reopen that fails
  reports `admission_stuck` rather than a retryable deferral.
- **`historyFromRollout` could not survive a third provider.** As a boolean it forced Cursor to
  claim one of the two existing answers, and "not a rollout" would have routed Cursor threads
  into Claude's reader. It is now `historySource: "rollout" | "ready-work" | "plugin"`.
- **The chat drain's step (a) is "the delivery cycle has settled", not "no rows are dispatched".**
  Waiting for the dispatched count to reach zero would have made step (b) dead code, since the
  count only reaches zero when there is nothing left to convert. The real invariant is that once
  no `processOne` is executing, any row still `dispatched` is stranded rather than in flight —
  and that had to include sends entered through a DIRECT `processOne`, which the web surface
  uses and which the worker's global drain promise does not track.
- **Telegram and Slack reconcile from a local ledger** (`outbound_attempts`), which answers §5
  rule 5's open question. Both transports lack an idempotency key, and Telegram also has no way
  for a bot to look up what it sent, so an adapter that could only reconcile by ASKING could
  never reconcile at all. WeChat's existing implementation already works this way; this
  generalizes it. The genuinely unresolvable window — the call began and never returned — is
  reported as unresolved for a bounded number of reads and then falls back to re-sending, which
  is the choice QiYan already makes for an adapter with no reconcile, now as a last resort
  rather than a first move.
- **Slack's `client_msg_id` is NOT used for reconciliation.** Every send already carries a
  deterministic id derived from the delivery id, so a `conversations.history` lookup looks
  possible — but whether Slack echoes that field back on a bot's own message has not been
  watched happening, and this project does not ship on "looks possible". It stays available as a
  strict improvement once someone can confirm it against a live workspace.

- **An acceptance test proves the wiring EXISTS; a seam test proves the shapes AGREE. Using the
  first to discover the second is expensive.** The Cursor provider passed 2221 unit tests, five
  live tests against the real `cursor-agent`, and two full review rounds, and could not create a
  single session in a real deployment. Five defects sat in the joins between components that were
  each internally consistent: the runtime against the tool layer's `requireFreshThread`
  preconditions, the runtime's history shape against the conversation reader's expectations, a
  capability against the router that was still refusing it. Finding them through
  `tests/integration/cursor-acceptance.test.ts` took sixteen runs at roughly a minute each,
  because an acceptance failure says "this does not work" and leaves the layer to be found.
  `tests/endpoints/cursor-history-read.test.ts` reproduces the same class in 7ms by driving the
  REAL reader against the REAL runtime — two modules this repo owns, with nothing faked between
  them. The rule for the next provider: write the acceptance test to prove the path is connected,
  and a seam test for every pair of modules that exchange a shape. Neither replaces the other,
  and checking a new runtime against the contract its CALLER enforces is the step that was missed
  here, twice, by two readers.

### Not built

- **The Cursor provider runs on `@cursor/sdk`.** It was built on the SDK, rebuilt on
  `cursor-agent acp`, and rebuilt on the SDK again; §8 records why, and the deciding fact is steer.
  Most of what the ACP round "gained" was gained by fixing QiYan's first implementation, and came
  back with it:
  - **Steering — BUILT, and it is why this transport won.** `run.steer(text)` delivers the owner's
    words into a turn in flight. All three `SteerAckOutcome` cases are handled, including the
    object-shaped `{ outcome: "queued" }` that a `!== "complete_delivered"` string check takes the
    wrong branch on. ACP has no steer at all: a second concurrent `session/prompt` CANCELS the
    running turn, which a live test pinned before the transport was abandoned.
  - **History — BUILT, and durable.** `src/cursor-host/history.ts` reads the SDK's local store:
    `runs` for one row per turn with its final `result`, `runEvents` for the SDK message stream as
    ordinary JSON. `historySource` stays `"plugin"`, and it is now accurate in a stronger sense —
    the endpoint serves a conversation that outlives QiYan's process, which the in-memory version
    did not. A store that cannot be read is REPORTED, never answered as an empty conversation:
    "this worker has said nothing" and "QiYan could not find out" are different answers.
  - **Attachments — BUILT, and the silent drop is gone.** Input items become `SDKUserMessage
    { text, images }`. An item with no representation REFUSES the turn. The first implementation
    joined non-text items into the empty string, so an attachment could vanish while the turn
    looked healthy — the worst available failure, since the answer still reads fine.
  - **Per-turn model — BUILT.** `send(message, { model })` applies a model to the turn and the
    agent keeps it, so `settingsSettablePerSession` is true.
  - **Reasoning effort — REFUSED, at the moment the owner asks.** Cursor encodes effort inside the
    model id (`grok-4.7[reasoning_effort=xhigh]`), so there is no separate setting. This needed its
    own capability (`supportsReasoningEffort`): conflated with the one above, Cursor accepted an
    effort, told the owner it would be used on the next turn, and then failed that turn.
  - **Goals — refused, for a reason that holds over ALL THREE transports.**
    `CreateGoalToolCall{objective}` and `UpdateGoalToolCall{status}` (`GoalStatus = UNSPECIFIED |
    ACTIVE | PAUSED | COMPLETE | CLEARED`) are tools the MODEL calls; `goal_state` is
    `ConversationStateStructure` field 32, exposed on no public method; `createLocalGoalContinuation`
    only CONTINUES an existing goal, is gated on the server flag `agent_goal_continuation`, and
    declines by leaving `continuation_count` unchanged. There is no client entry point to set, clear
    or read one on the SDK, on ACP, or on the Cloud Agents REST API, so all three `thread/goal/*`
    refuse and `supportsGoals` is false — PERMANENTLY, unlike Claude's transient `known: false`.
  - **The machine's Cursor configuration — BUILT, after shipping without it.** `settingSources`
    fails closed: the SDK's normalizer returns every ambient layer false when the option is
    absent, so workers ran with no skills, no `AGENTS.md`, no `.cursor/rules/` and no user, team,
    mdm or plugin settings, while `cursor-agent` on the same machine read all of them. The two
    are separate embedders of the same core and share no defaults; no config file,
    `Cursor.configure` field or environment variable supplies this. Measured, not assumed: with
    it omitted no settings service starts at all; with `["all"]` the run loads the project rule
    and 43 skills. Passed on resume as well as create, because the SDK does not persist it with
    the agent. No override is offered on purpose — QiYan owns none of this configuration. One
    consequence worth stating: the skill set is bound when the agent is CREATED, so a skill
    installed mid-conversation reaches new and resumed sessions but not a worker already running.
  Still unwired: session listing (`Agent.list({ runtime: "local" })` exists; `thread/list` answers
  an empty page), token accounting (`Agent.getUsage` exists), archive (`Agent.archive` exists),
  worker-initiated scheduling (`mcpServers` is passed per host, not per send), remote endpoints,
  and `thread/tasks/stop` — `turn/interrupt` ends the turn a task lives in, and the SDK offers no
  stop for an individual one. Each refuses BY NAME rather than answering emptily, so nothing reads
  a gap as a fact about the session.
- **Three facts about the installed SDK were wrong on first reading, and each would have failed at
  the first real call.** The host pins no version; these were probed against 1.5.3. `auth` is a
  static on the exported `Cursor` class, not a top-level export — so `cursor-login` refused every
  machine. The local store is on the `@cursor/sdk/sqlite` subpath as `SqliteLocalAgentStore`, and
  the main entry has no `openDefaultLocalAgentStore` — so every history read would have refused.
  And `pathToFileURL` applied to a bare specifier yields a path under the CWD, so a from-source run
  reported the SDK "not installed" on a machine where it is. All three are now pinned by tests that
  accept both the observed shape and the one assumed before it.
- **The acceptance test is the only proof the real thing behaves this way, and it skips where the
  credential is absent.** `tests/integration/cursor-acceptance.test.ts` boots the production app,
  drives the real MCP tool surface over HTTP and `POST /api/input`, and states its skip reason,
  because a skip that does not say why cannot be told from a pass. Everything else about this
  provider is tested against a stand-in SDK — and the seam between the runtime and the conversation
  reader has a test of its own, which is where three defects actually lived.
- **An unresolvable delivery costs about four reads at 1 Hz, measured and accepted.** A row the
  ledger cannot resolve stays in the ready queue and is re-read on the worker's retry interval
  until the bound gives up on it — so it self-terminates in a few seconds rather than spinning
  until something intervenes, which is what it did before the bound. Not worth new shared retry
  machinery on a path that only opens after an ambiguous transport failure. What would change
  the answer: uncertain deliveries ceasing to be rare.
- **`revert_to_followup` is RESOLVED, and the cautious guess was the wrong one.** The SDK
  defines `SteerAckOutcome` as what the caller must do: `complete_delivered` → drop it, the turn
  has it; `revert_to_followup` → **send it as an ordinary follow-up**; `{ outcome: "queued" }` →
  drop it, the server queued it. Ownership transfers on the first and third and STAYS WITH THE
  CALLER on the second. So a re-send is required there, and the "cautious" reading — report it
  uncertain and send nothing — would have dropped the owner's steer entirely. There is also a
  third, object-shaped outcome that a `!== "complete_delivered"` string check takes the wrong
  branch on. All three are handled, and `confirm_steering` is documented as never observable.
- **The credential blocker is REAL again, and it is the accepted price of steer.** The SDK accepts
  a minted user API key and nothing else — the CLI's OAuth tokens at `~/.config/cursor/auth.json`
  are not usable, verified by probing with the CLI logged in and no key present. So no Cursor turn
  runs until the owner performs `qiyan-bot cursor-login` once, and the acceptance test skips with
  that reason until they do. ACP needed no credential of its own; it also could not steer, and a
  worker that cannot be redirected mid-turn makes its owner wait out every mistake.
- **Nothing drives a swap yet.** `runPluginSwap` and both drain contracts exist and are tested;
  no operator surface, tool or scheduler calls them. That is deliberate: a swap path with no
  caller is inert, while a swap path wired to a live endpoint before the Cursor integration
  exists would have nothing safe to practise on.
- **Telegram still has no core-side durable inbox,** so an out-of-process Telegram plugin
  remains impossible for the reason P5 gives: `acceptChatSource` commits its native checkpoint
  inside a synchronous sqlite transaction, which a cross-process RPC cannot be awaited in. The
  ledger above makes Telegram's OUTBOUND half swappable; the inbound half still needs the inbox.
- **The chat protocol has no chunked `sendDocument` framing** (§3 item 2). It is only needed once
  a chat adapter actually runs out of process, which nothing does yet, and a streaming protocol
  with no consumer would be designed against guesses.
- **No canary has run,** so §7's three artifacts have never been produced by a real swap. The
  check that demands them exists; the thing it checks does not yet happen.
