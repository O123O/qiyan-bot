# Design: Hot Plugin Harness (providers + chat apps) and the self-change loop

Status: draft (for review)

Goal: one extension point that both worker providers (Codex, Claude, Cursor) and chat apps
(Telegram, Slack, WeChat) register through, where a plugin's code can be replaced in a running
QiYan **without restarting the service and without killing in-flight work** — and a loop in which
QiYan can change its own plugin code, review it, prove it live, and only then merge to main.

Non-goals: swapping core (dispatcher, storage, schema, the harness itself); a package registry or
third-party plugin distribution; generalizing config parsing (still out of scope, as in
`chat-app-plugin-architecture.md`).

## 0. What this supersedes

`docs/development/chat-app-plugin-architecture.md` §3 **A1** — "Compile-time registration (an array of
apps) is acceptable; no runtime/dynamic plugin loading is wanted." That assumption is now wrong: runtime
replacement is the point. Everything else in that document stands, and its `ChatApp` / `ChatAppDeps` /
`ChatAppInstance` contracts are the starting shape for the chat family here.

## 1. Facts this design starts from (verified, not assumed)

- **Providers are a closed union, not a plugin point.** `EndpointProvider = "codex" | "claude"`
  (`src/endpoints/catalog.ts:40`), a zod `discriminatedUnion("provider", …)`, `sessionProvider()`
  (`src/production-app.ts:5242`), and the same union pinned in `src/webui/web-reads.ts` and
  `src/sessions/lifecycle.ts:70`. Endpoint construction is an inline switchboard
  (`src/production-app.ts` ~3728–3800). Only **6** `provider === …` branch sites exist in `src/`.
- **But the layer above is already provider-agnostic.** Dispatcher, sessions, scheduling and the web UI
  talk to `ManagedAppServerEndpoint` / `AppServerEndpoint` (`src/endpoints/types.ts`). A third provider
  changes no code that a Codex or Claude turn executes.
- **Chat apps are already half-way.** `ChatApp`, `ChatAppDeps`, `ChatAppInstance`
  (`src/chat-apps/shared/plugin.ts`), `CHAT_APPS` (`src/chat-apps/registry.ts`), `ChatAdapterRegistry`
  (`src/chat-apps/shared/adapter-registry.ts`). Today `CHAT_APPS = [telegramApp]`; Slack and WeChat are
  still composed by hand because of app-specific handles (Slack's context service feeds the MCP search
  tool at `production-app.ts:2989`; WeChat's credential and incident router).
- **A child-process SDK host is established practice.** `src/claude-host/` (~1,250 lines) exists so the
  Claude Agent SDK runs outside the bot process behind a stdio protocol; `ssh-claude-host.ts` does the
  remote half.
- **Cursor's SDK forces that choice.** `@cursor/sdk` local mode runs the agent loop *in the calling Node
  process*. In QiYan's process, any swap or restart kills live Cursor turns — unlike Codex (`app-server`
  over SSH) and Claude (host child), which survive. So a Cursor provider must be a child process.
- **Worker tools already cross a process boundary cleanly.** `scheduling-service.ts:158` hands workers an
  HTTP MCP endpoint with a per-session bearer token. Nothing about tools requires in-process plugins.
- **In-process code swap is unsound in Node.** The ESM module cache cannot be invalidated (only bypassed
  with a cache-busting query, leaking every prior copy), and the old module keeps its timers, listeners,
  `node:sqlite` handles and in-flight promises. There is no way to *prove* such a swap took effect, which
  is the "maybe" this project does not allow in the background.

## 2. Decision: a plugin is a process, not a module

A plugin runs as a child process speaking a versioned stdio protocol. Replacing a plugin is starting a new
process, attesting it, draining the old, and stopping it — all verbs this codebase already implements for
endpoints (`RuntimeIdentity`, `lifecycleGeneration`/`endpointGeneration`, `EndpointWorkLease`, the
drain-and-attest path, `RuntimeDestroyReport`).

The load-bearing invariant:

> **Core owns all durable state; a plugin owns only transport and session mechanics. A plugin must hold
> nothing whose loss changes a user-visible outcome.**

That is what makes a swap safe to *prove* rather than hope about: inbound chat events are durable in the
conversation store before a plugin can be replaced, outbound deliveries are durable in `DeliveryStore` with
dedupe, and worker turns are reconstructible from the native session plus the attempt ledger.

## 3. Two families, one vocabulary

```ts
type PluginKind = "provider" | "chat";
```

Shared by both: manifest, protocol-version negotiation, lifecycle (`start` → `attest` → `serve` →
`drain` → `stop`), a capabilities record, and the swap state machine (§5).

Different per family — the domain contract carried over the same transport:

- **provider**: the `ManagedAppServerEndpoint` surface (open session, submit turn, steer, cancel, stream
  items, runtime identity, shutdown).
- **chat**: the existing `ChatApp` surface — inbound `onMessage(source, effects)` as an RPC *to* core,
  outbound `ChatDeliveryAdapter.sendMessage` / `sendDocument` as an RPC *to* the plugin.

## 4. Manifest and capabilities

```ts
interface PluginManifest {
  readonly id: string;              // "cursor", "telegram", …
  readonly kind: PluginKind;
  readonly protocolVersion: number; // core refuses what it cannot speak, at start, before any traffic
  readonly build: { gitSha: string; contentDigest: string };
  readonly capabilities: Readonly<Record<string, boolean>>;
}
```

Capabilities are **data, not identity**. The dispatcher asks `capabilities.steer`, never
`provider === "cursor"`. This is where Cursor's missing mid-turn steering lives honestly — and where
Claude's absorb-and-fold behaviour and Codex's are described rather than special-cased.

Concretely: `{ steer, cancel, resume, nativeHistory, documents, attachments }`.

## 5. Swap lifecycle

```
staged → started → attested → serving
                 ↘ failed(reason)        (old plugin keeps serving; never a gap)
serving(old) → draining → retired
             ↘ drain_timeout(reason)     (explicit failure, not a silent kill)
```

Rules:

1. **Never a window with neither.** The new process must attest before the old stops accepting work. A
   failed attest leaves the old plugin serving and reports `fail(reason)`.
2. **One acceptor.** The moment the new plugin is attested, the old accepts no new work; it only finishes
   what it holds.
3. **Draining is bounded and reported.** Provider plugins drain by lease; chat plugins drain by the
   delivery queue. Exceeding the bound is `drain_timeout`, a failure with a reason — not a kill that
   reports success.
4. **Rollback is a start, not an undo.** The previous build stays on disk, re-startable by digest.
5. **Terminal states are `success` or `fail(reason)`.** No `unknown`, no "applied, probably".
6. Every transition is an operational-log event with a `safeToken` reason (`src/core/operational-log.ts`).

## 6. Where the line sits

| Hot-swappable | Restart-required core |
| --- | --- |
| provider plugins (Cursor, Claude, Codex adapter) | dispatcher, conversation/delivery stores, schema |
| chat plugins (Telegram, Slack, WeChat) | the plugin harness and swap path itself |
| | config schema, assistant runtime |

**The harness never swaps itself.** A core change is staged and waits for a guarded restart in a window with
no busy workers (the existing rule), and QiYan says so explicitly instead of implying the change is live.

## 7. The self-change loop

Decided scope: QiYan may self-review and self-approve a *plugin* change; validation is required before
anything merges to main.

1. **Branch and edit** — `mxin/<name>`, per CLAUDE.md.
2. **`npm run check`** — full suite. Failure stops the loop and names the failing test.
3. **Build the plugin artifact**, record `gitSha` + `contentDigest`.
4. **Self-review** — one reviewer subagent on the aggregate diff, findings fixed, re-reviewed until clean.
   Same reviewer for the whole change (CLAUDE.md), no new gate invented beyond that loop.
5. **Canary swap** — swap the new plugin in and run a scripted exercise against it: for a provider, open a
   session, run a turn, steer it, cancel it; for a chat app, a send/receive round trip on a test
   conversation. Any failure rolls back to the previous digest automatically.
6. **Validation before merge** — main accepts the change only when CI `npm run check` is green, the canary
   exercise passed, and the swapped plugin is still healthy after a soak (N turns or N minutes, whichever
   first). Otherwise the branch stays unmerged and QiYan reports which of the three failed.
7. **Record** — swap, soak result and merge decision are journal events, so "what is running" is always
   answerable from the log.

Guardrails that are not negotiable by the loop itself:

- QiYan may **not** self-approve changes to core, the harness, the swap path, the validation gate, or
  credential/security code. Those stop for the user.
- "Validated" means evidence recorded, never "no error observed".
- A plugin that cannot drain does not get swapped; it reports `drain_timeout` and keeps serving.

## 8. First tenant: Cursor

`src/cursor-host/` wraps `@cursor/sdk` in a child process (mirroring `src/claude-host/`), registered as a
provider plugin with `capabilities = { steer: true, cancel: true, resume: true, nativeHistory: false }`.
Scheduling tools reach it through inline `mcpServers` on `Agent.create()`/`send()` — per-session bearer
token, no `.cursor/mcp.json` written into the user's repo. Auth is a new `qiyan-bot cursor-login`
(`Cursor.auth.login({ openBrowser: false, onLoginUrl })`), mirroring `src/assistant/login.ts`; the minted
key is account-level, so one login covers every host, and its `apiKeyExpiresAtMs` drives an expiry warning
on the existing auth-warning path.

## 9. Phases

- **P1 — registry, no behaviour change.** Replace the closed union with a registry keyed by id plus a
  capabilities record; register Codex and Claude through it exactly as they run today. Proves the seam
  without touching any runtime. The 6 branch sites become data.
- **P2 — plugin host + swap.** Protocol, manifest, lifecycle, swap state machine. Cursor is the first
  out-of-process provider plugin — new code, so nothing can regress.
- **P3 — Claude adopts the harness.** It is already a child process; mostly protocol alignment.
- **P4 — chat plugins.** Telegram first (already a `ChatApp`), then Slack and WeChat, whose app-specific
  handles must cross as RPC or stay in core (§10).
- **P5 — the self-change loop**, once a swap is routine and provable.

Codex may never need to move out of process: its `app-server` already *is* a separate process with its own
lifecycle. Registering it through the registry is enough.

## 10. Risks and open questions

- **Slack's context service** feeds the MCP search tool in core (`production-app.ts:2989`). Either it
  crosses the boundary as RPC or Slack's search stays core-side. Decide in P4, not now.
- **Startup budget.** The goal is <15s and the last measured restart was 31.98s. N child processes must
  start lazily and in parallel, or this gets worse. P2 must measure, not assume.
- **Memory.** Each plugin is a Node process (~50–80 MB). Three providers plus three chat apps is real.
- **Artifact location.** Plugin builds and digests belong in `dataDir`, not on NFS `/home`, given the known
  lock-latency stalls.
- **Per-plugin dependencies.** A plugin pinning its own npm versions (e.g. `@cursor/sdk`) is attractive but
  adds install surface; P2 should keep one lockfile and revisit only if a conflict appears.
- **Open:** whether a chat plugin swap can lose an unacknowledged provider webhook (durable storage says no;
  the ack window says prove it).
