# Design: Hot Plugin Harness (providers + chat apps) and the self-change loop

Status: draft (revision 2, after review)

Goal: one extension point that both worker providers (Codex, Claude, Cursor) and chat apps
(Telegram, Slack, WeChat) register through, where a plugin's code can be replaced in a running QiYan
**without restarting the service**, and a loop in which QiYan can change its own plugin code, review
it, prove it live, and only then merge to main.

Non-goals: swapping core (dispatcher, storage, schema, the harness itself); a package registry or
third-party plugin distribution; generalizing config parsing (still out of scope, as in
`chat-app-plugin-architecture.md`) — see §9 P1, which keeps the catalog union closed.

**What "hot" does and does not mean (corrected in revision 2).** A swap replaces a plugin process
without stopping the service or disturbing *other* plugins. It does **not** migrate live work: a
provider's in-flight turns live inside the plugin (§2), so a provider plugin swaps only when its own
sessions are idle. Revision 1 claimed in-flight work survives; that was false, and §2 says why.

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
  `ChatAdapterRegistry` (`shared/adapter-registry.ts`). Slack and WeChat are still composed by hand.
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

External, not verifiable from this repo (spike before relying on it): `@cursor/sdk` local mode runs the
agent loop in the calling Node process, which is why a Cursor provider must be a child process (§8).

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

So the corrected invariant:

> **Core owns all state needed to reconstruct a session. A plugin owns the live turn. Therefore a
> provider plugin is swappable only while its sessions are idle.**

Reconstructibility (native session + attempt ledger) buys transcript recovery, not turn continuity. The
idle requirement is not a new gate — it is the existing busy-worker guard, which this project already
requires for restarts.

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
     classify and return a verdict** (`{ retry: boolean; retryAfterMs?: number }`), never ship an error
     for core to inspect. Otherwise rate limits silently degrade into `uncertain` deliveries.
  2. `sendDocument` takes `stream: AsyncIterable<Uint8Array|string>` plus `size`
     (`contracts.ts:30-38`), re-opened per retry (`delivery-worker.ts:155-156`). The protocol needs
     explicit chunked framing with backpressure; designing it is P4 work, not an afterthought.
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
             ↘ drain_timeout(reason)     (explicit failure, not a silent kill)
serving(new) → lost(reason)              (crashed after the old retired — see rule 7)
```

Rules:

1. **Never a window with neither**, and **never a swap with a working session**.
2. **One acceptor.** The moment the new plugin is attested, the old accepts no new work.
3. **Drain means idle, not "no leases".** `EndpointWorkLease` is per-RPC: `withWorkLease`
   (`src/endpoints/manager.ts:170,193`) releases when a *request* unwinds, while a Claude turn is
   accepted by `send` and settles later via `onNotification`; `discardLiveWork()` says outright it
   "does NOT cancel work already running" (`admission-gate.ts:50-58`). Draining by lease would report a
   clean drain and then kill a live turn. The provider drain condition is therefore: **every session
   reports idle with empty `inFlightTurns` and empty background tasks**, and the lease drain on top.
   Exceeding the bound is `drain_timeout` — a failure with a reason, not a kill reported as success.
4. **Rollback is a start, not an undo.** The previous build stays on disk, re-startable by digest.
5. **Chat drain must repair `dispatched` rows.** `DeliveryWorker.processOne` sets `dispatched` *before*
   calling the adapter (`delivery-worker.ts:57`), `listReady()` selects only `prepared`/`uncertain`
   (`delivery-store.ts:177`), and the sole recovery is `recoverAfterCrash()` (`delivery-store.ts:163-169`)
   called once at startup (`production-app.ts:4275`). Kill a chat plugin mid-`sendMessage` and the row
   sits in `dispatched` with nothing to retry it until the next restart — which this design exists to
   avoid; `prepare()` is id-keyed and will not re-queue it. So the chat drain contract is: (a) the old
   plugin finishes or fails every `dispatched` row it owns, and (b) a bounded per-adapter
   `recoverAfterSwap()` converts any remaining `dispatched` row for the retiring adapter to `uncertain`,
   so the new plugin's `reconcileUncertain` picks it up.
6. Every transition is an operational-log event with a `safeToken` reason and the commit sha.
7. **`lost` is a real state.** If the new plugin dies after the old retired, recovery is rule 4 (restart
   the previous digest); sessions opened against the dead plugin are reported failed with reason, never
   left unsettled.
8. `ChatAdapterRegistry` gains an atomic `replace(id, adapter)`; its duplicate-id guard
   (`adapter-registry.ts:8-13`) becomes replace-on-swap. `DeliveryWorker` already resolves per call
   (`delivery-worker.ts:31`), so this is cheap.

## 6. Where the line sits

| Hot-swappable (idle-only) | Restart-required core |
| --- | --- |
| provider plugins (Cursor, Claude, Codex adapter) | dispatcher, conversation/delivery stores, schema |
| chat plugins (Telegram, Slack, WeChat) | the plugin harness and swap path itself |
| | config schema, assistant runtime |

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

## 8. First tenant: Cursor

`src/cursor-host/` wraps `@cursor/sdk` in a child process (mirroring `src/claude-host/`), registered as a
provider with `capabilities = { steer: true, cancel: true, resume: true }`. Scheduling tools reach it
through inline `mcpServers` on `Agent.create()`/`send()` — per-session bearer token, no `.cursor/mcp.json`
written into the user's repo. Auth is a new `qiyan-bot cursor-login`
(`Cursor.auth.login({ openBrowser: false, onLoginUrl })`), mirroring `src/assistant/login.ts`; the minted
key is account-level, so one login covers every host, and `apiKeyExpiresAtMs` drives an expiry warning on
the existing auth-warning path.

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
- **Artifact location.** Plugin builds and digests belong in `dataDir`, not NFS `/home`, given the known
  lock-latency stalls.
- **Open:** whether the idle-only swap rule is tolerable for chat plugins, which are never meaningfully
  "idle" — §5 rule 5 is the proposed answer, and it needs a test that kills a plugin mid-send.
