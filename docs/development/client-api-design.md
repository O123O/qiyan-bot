# Client API: one protocol for the Web UI and native apps

Status: proposed (2026-12-29). Builds on `webui-single-timeline-design.md` (row keys, positions,
the parity contract, its §7 known limits) and replaces the part of its step 5b that left
reconciliation in the browser.

## Problem

QiYan's Web UI and backend are separate programs talking over HTTP and one WebSocket, but the
protocol between them is not a client API:

- **The hard logic is in the browser.** A worker panel is assembled client-side from live events
  and history pages. `worker-chat-stream.ts` (470 lines) decides resume versus reload from seq
  numbers, merges pages into live rows under the `atSeq` rule, chooses between a range replace and
  a full replace, and reconciles optimistic sends by client id and then by text.
  `worker-chat-policy.ts` and `App.tsx` decide when reads happen and retry them. The QiYan tab has
  its own merge (`assistant-chat-stream.ts`) of the owner transcript with the assistant's live rows
  and with broadcast `message` events. A second client would have to port all of it exactly, and
  follow every later fix.
- **It is unwritten.** Message shapes are TypeScript types duplicated between `src/webui/` and
  `webui-client/src/`; the behaviour is whatever `App.tsx` does.
- **It assumes a browser.** Auth is a `?token=` query or a cookie, and a refused WebSocket upgrade
  is a dropped connection. Worker status (working, waiting, idle) is derived in the client.

The target is a native Android app as a second client, and possibly others later. Each should be
a thin view.

## Goals

1. One documented, versioned protocol (`v1`) used by the Web UI and a native app for the
   conversation features: list conversations and their status, open one (QiYan or a worker),
   stream it, page older messages, send, stop, goal controls, reasoning traces.
2. The client never merges. It keeps rows by id, applies operations, and follows one written rule
   for resets (§4). Every decision that needs to know about providers, seq gaps or read timing is
   made on the server.
3. The server stays light: it keeps no copy of history. It holds what it holds today (replay
   buffers, status lines, task counts) plus the bodies of rows heard live since a conversation was
   opened and the owner's unacknowledged sends (§3).
4. Types are defined once, in zod, from which the TypeScript types and a checked-in JSON Schema are
   derived. A native client generates or checks its models against the schema and shared fixtures.
5. Native-friendly auth: a bearer token in a header, and a real 401.
6. The Web UI moves to v1 and the old conversation protocol is deleted, so there is one protocol
   to maintain, proven by the existing client before any native code exists.

## Original non-goals

The deployed API has since added device pairing, optional push and [scoped conversation previews](client-api-running.md#file-previews). Control devices can upload and preview files. General browsing, raw file access, Git and execution remain owner tools.

- Files, git, exec, uploads and file preview (`/api/files`, `/api/filesystem`, `/api/fs`,
  `/api/git/*`, `/api/exec`, `/api/raw`, `/api/upload`) stay as they are: Web UI tools,
  documented as such, not redesigned. They accept the bearer token like everything else.
- Push delivery through a vendor service (FCM). A phone reaches QiYan only over a VPN. §7 defines
  best-effort attention events for a connected client.
- Multi-user auth. One owner, one token.
- Changing how providers produce rows. Keys, positions and the parity tests are unchanged.

## Design

### 1. Conversations and rows

A **conversation** is what a client opens. Its id is `{ kind: "qiyan" }` or
`{ kind: "worker", nickname }`, so a worker named like QiYan's own stream cannot collide with it
(today the stream name `"assistant"` shares the nickname namespace).

A conversation is a set of **rows**:

```ts
interface Row {
  id: string;          // stable key, see below
  order: string;       // opaque; plain string comparison gives display order
  role: "you" | "agent" | "notice";
  author?: string;     // a QiYan row relayed from a worker: that worker's nickname
  body: string;        // markdown for agent rows, verbatim text for "you" and "notice"
  at?: number;         // display time in ms, never used to order
  turnId?: string;
  state: "streaming" | "complete" | "pending";
  clientId?: string;   // on rows the owner sent from a client
  turnStatus?: "completed" | "failed" | "interrupted";
}
```

**Ids.** Worker rows keep provider-native keys (`u|a|e:<itemId>`) even if the send ID is missing
from some events. Older Codex rollouts identify a user message by its thread and file offset.
When the saved row and a live item share a send ID, the server removes the temporary live row
and supplies the saved row at its recorded position. Clients treat every row ID as opaque.
QiYan rows use the owner transcript's ids (`assistant:<turnId>`, `assistant-commentary:<turn>:<item>`,
the owner's own rows), and the assistant's live rows keep `a:<itemId>` until the durable row lands
(§3). Pending rows are `pending:<clientId>`.

**Order.** For worker rows, the server encodes the history reader's position
`[completedAt, turnOrder, itemOrder]` in fixed width; a live-only row gets a key after every
positioned row, ordered by arrival. QiYan rows are ordered by the bot's own clock (`at`), then id.
Clients never interpret `order`.

Client-local cards (exec output, error notices) are not rows. A client places them by `at` against
rows' `at`, or at the tail; the Web UI keeps its current interleaving.

### 2. Connection, versioning, auth

- The client connects to `/ws` and sends `hello { protocol: 1 }`. The server sends nothing before
  answering `welcome { protocol: 1, serverVersion }`, then the conversation list.
- A command before `hello`, a `hello` with an unsupported version, or a command from the old
  protocol gets `error { code: "protocol" }`. The Web UI reloads the page when it sees it, which is
  how a tab left open across a deploy picks up the new bundle.
- **Until step 5** a socket that never sends `hello` is a legacy socket and gets today's protocol
  unchanged (the `sessions` push on connect, `worker/*`). The two rules above apply only to
  sockets that sent `hello`, and to every socket from step 5 on. So that a tab opened before the
  step-5 deploy reloads instead of reconnecting forever to a server that no longer speaks its
  protocol, step 1 ships the reload trigger in the current Web UI: it reloads on
  `error { code: "protocol" }`, and on a `serverVersion` change in the `sessions` push.
- **Compatibility within v1:** clients ignore unknown fields, unknown op and event types, and
  unknown enum values (shown as a generic state). Adding any of those is not a version bump;
  removing or changing the meaning of one is.
- **Auth:** `Authorization: Bearer <token>` on HTTP and on the WebSocket upgrade. The browser keeps
  its `?token=` query and cookie. A bad or missing token on the upgrade gets HTTP 401 instead of a
  dropped socket, so a client can tell "wrong token" from "network down". The token is compared in
  constant time, as today.
- **One subscription per socket**, as the bus allows today. Subscribing to another conversation
  ends the previous subscription. Resume works across a reconnect of the same subscription, not
  across switching conversations; a client that switches back starts fresh.

### 3. What the server holds

Per open subscription, in addition to today's replay buffer:

- **Live rows heard since the subscription opened:** their current bodies and the seq that last
  wrote each. A structure of its own, bounded at 500 rows and 2 MB; past that the oldest complete
  rows are forgotten. A forgotten row is complete, so if a later page contains it, the page's body
  goes out as an ordinary `upsert`.
- Nothing from history. A page is read, turned into operations, sent and dropped.

Per worker, not per subscription:

- **The owner's unacknowledged sends**, by the id the provider will carry (`to:web:<uuid>` today).
  Both the Web UI worker route and v1 use the same in-memory queue in `ClientApi`. The key
  includes the nickname, endpoint, thread and mapping. A worker send appears in the queue before
  dispatch. HTTP success alone does not confirm delivery. `worker-stream` forwards acknowledgments
  even when nobody has the conversation open. An exact client ID in a live event or the newest
  history page retires the row. For history without an ID, a matching body can claim one send
  whose timestamp is no later than that history row. A rejection or a late Cursor delivery notice
  clears the corresponding pending row. A turn ending does not. The queue holds the latest 20
  outstanding sends per worker and is discarded on remap or server restart. It never resends input.

The list keeps live activity, replies and status in memory per worker. It also reads saved reply
times (§6) in the same database transaction as the worker list.

Estimated cost: a few hundred KB per open conversation in normal use. The bound per subscription
is the replay buffer (2 MB) plus the live-row store (2 MB); the acceptance criteria cap the total
(below).

### 4. Operations (server → client) and the client's rule

Sequenced operations, each carrying the subscription's `seq`:

| Op | Meaning |
|---|---|
| `reset-begin { from, hasOlder, olderCursor }` | starts a snapshot of `upsert` and optional `reuse` operations |
| `reset-end` | the reset is complete |
| `upsert { row, revision? }` | insert or replace the row and its optional revision |
| `reuse { revision }` | add the matching cached row to the first reset |
| `reorder { id, order }` | the row moves; its content is unchanged |
| `append { id, text }` | append to a streaming row; always preceded by an `upsert` of that row |
| `remove { id }` | the row is gone |

A reset is split into begin, rows and end so that no single message is large: the socket closes
any payload over 1 MB (`web-bus.ts`), and a reset carries at most the newest page plus live rows.
Resets are not put in the replay buffer; a resume whose `afterSeq` falls before or inside a reset
gets a fresh reset.

Unsequenced messages, never replayed, always sent after `subscribed`:

- `state { activity?, tasks?, schedule? }`: the conversation's current status line, task counts
  and scheduled prompts, always all three together (built from the bus's `workerStatus` and
  `workerTasks`), so each message replaces the previous one whole and an absent field means none.
  The optional `tasks.agents` array pairs each subagent's description with its model.
  Both fields are optional. Cursor supplies the task's requested model. Pi supplies the
  model in the latest queued or running `mypi-agent` entry owned by this session, including
  the resolved provider when available. Counts remain authoritative. Clients can expand
  the count without another request and display up to 32 rows. The legacy `descriptions`
  list can omit unnamed tasks and include background commands, so its indexes cannot be
  used to match models. Prompts, task identifiers and workspace paths are excluded from
  agent metadata.
- `ended { reason: "remapped" | "unknown-conversation" }`: the subscription is over. This is the
  one remap mechanism: whenever the session list changes (the `onSessionsChanged` hook), the
  server checks every open subscription against the current mapping and sends
  `ended { remapped }` to each that no longer matches; today's lazy `stale-worker` prune in
  `worker-stream` stays as a second path. The client subscribes again and starts fresh. A
  `mappingId` change in the conversation list is only a fallback for an `ended` the client missed.

Backpressure is not an `ended`: the server closes the socket with code 1013 and keeps the
subscription for the 30 s resume window, so the client reconnects and resumes.

**The client's whole rule.** It holds `rows: Map<id, Row>`, a set `paged` of ids it received from
`GET …/rows?before=` (older pages), `lastSeq`, `olderCursor`, `hasOlder` and the latest `state`.

1. Apply `upsert`, `reorder`, `append`, `remove` to the map. Discard a row's revision whenever
   it changes unless the server supplies a new revision. Display rows sorted by `order`.
2. On `reset-begin { from }`, collect the rows until `reset-end`, then:
   - `from: null` (full reset): replace the whole map, clear `paged`, take `olderCursor` and
     `hasOlder`.
   - otherwise (range reset): remove every row whose `order >= from` that is not in `paged` and
     not in the reset; then upsert the reset's rows. Pending rows get no exception: the server puts
     every still-pending send for the worker into every reset, full or range, so one missing from
     a reset was acknowledged while the client was away. Preserve the older cursor for a paged
     history only when the new window overlaps the loaded history. Android checks the oldest
     durable row by ID and order. If that row is missing, replace the window and use the
     new cursor so that paging can recover the gap. An empty deletion range keeps older pages.
3. A `seq` that is not `lastSeq + 1` cannot happen on a working connection; if it does, the client
   reconnects and resumes, and the server answers with a reset.

**When the server sends which:**

- New subscription, discontinuity, or a Cursor run-to-turn mapping loss: full reset. A reset for
  any reason whose newest page has `hasOlder: false` is also sent as a full reset, since that page
  covers the whole record. This applies to resets only, never to the turn-completed read below.
- Every reset contains the newest page, every live row the subscription heard after the read began
  (with its live content), every row still streaming in a turn still open, and the worker's
  pending sends. These are the rows today's client keeps through a range replace; under the new
  rule the client keeps only what the reset names.
- Resume past the replay buffer, or a seq gap on the server's side: range reset from the newest
  page's lowest position.
- Turn completed: merge the newest page with `upsert` and `reorder`. A matching legacy Codex
  send can also trigger `remove` for its live copy. A missing row alone never triggers removal.
- A page row the subscription heard live after the read began: `reorder` only, so the live content
  wins and the row takes the page's position (today's `atSeq` rule).
- A pending send: `upsert` of `pending:<clientId>` when accepted; `remove` of it plus `upsert` of
  the provider's row when matched.
- QiYan conversation: a live assistant row is `upsert`ed as `a:<itemId>`. When its durable row
  lands, the server sends `remove a:<itemId>` and `upsert` of the durable row (a commentary row
  replaces its live item; a durable final replaces the turn's live `final_answer`). Messages that
  today arrive as unsequenced broadcast `message` events (worker finals, relays) become sequenced
  `upsert`s of the QiYan subscription, so a reconnect replays them instead of refetching.

### 5. Requests (client → server)

WebSocket commands: `hello`, `subscribe { conversation, historyLimit?: number, cached?: string[], resume?: { subscriptionId, afterSeq } }`
→ `subscribed { subscriptionId, conversation }` then a reset or the replay, `unsubscribe`, and
`refresh` (asks for a full reset; used after a stale cursor).

The optional `historyLimit` sets the subscription's page size from 1 to 20 messages. It defaults
to 20. Android requests six. A resumed subscription keeps its original size. The server also uses
this size for older pages unless the client supplies `limit`. Older servers ignore the hint.
For smaller pages the server compares row fingerprints during turn reconciliation and sends
only changes. When a long turn outgrows the page, reconciliation can read up to 50 messages
to apply the recorded order to live rows. A reset still covers the whole requested page and
any live or queued rows.

A compact client opts into reuse by including `cached: []` on subscribe. The server can then
attach an opaque revision to each complete history row. On reopening, the client can supply up
to six such revisions for that server, conversation and mapping. The server reads the authorized
page as usual. Only the first reset of a new timeline can reference matches with `reuse`.
Other rows arrive in full, including changed text or metadata. Omitted rows disappear when the
snapshot commits. Older servers ignore `cached` and return the ordinary snapshot.

Keep the offered rows unchanged until `reset-end`, even if live edits arrive before `reset-begin`.
If a reference cannot be resolved, subscribe again with an empty array and no resume cursor.
A reconnect during the initial read uses the new socket's hints. After initialization, resume
uses the normal sequence replay or reset without references to an earlier cache.

HTTP, under `/api/v1/`, JSON, errors as `{ error: { code, message } }`:

- `GET conversations` → the list (§6), also pushed on the socket.
- `GET conversations/:id/rows?subscriptionId=&before=&limit=` → `{ rows, hasOlder, olderCursor }`.
  Requires the caller's subscription, checked against the current mapping before and after the
  read, as today. If the server's own read for that subscription is running, the request waits for
  it rather than failing `busy`. A cursor the record no longer honours fails `stale-cursor`; the
  client then sends `refresh`. Treat each cursor as opaque and URL-encode it. The QiYan
  conversation now uses a timestamp and row ID to handle ties and accepts legacy timestamps.
  WebSocket rows with very large bodies show a marked excerpt. HTTP paging retains full bodies.
- `GET conversations/:id/turns/:turnId/trace?subscriptionId=`: same gate; one trace read per
  subscription at a time. Each subscription admits up to eight outstanding history requests
  and eight traces. Excess requests return HTTP 503. Concurrent refreshes share a follow-up read.
- `POST conversations/:id/messages { clientId, text, mappingId? }` → `{ ok }`. In the QiYan conversation the
  server parses `@nickname text` and sends it to that worker if the nickname exists (otherwise it
  is a message to QiYan, as today), echoing it in the QiYan conversation. The Web UI's `!command`
  (exec) and `/goal …` commands stay client syntax mapped to `/api/exec` and the goal route. QiYan
  sends get a clientId stamped into the owner transcript, so they are acknowledged like worker
  sends. Use a canonical lowercase UUID for a new message or goal. A repeated v1 send with
  the same ID and content shares the in-flight result or checks the stored delivery outcome.
- `POST conversations/:id/interrupt { mappingId?, turnId? }`.
- `POST conversations/:id/goal { requestId, action, objective?, mappingId? }`.

Error codes: `unauthorized`, `protocol`, `unknown-conversation`, `stale` (mapping changed),
`stale-cursor`, `invalid`, `too-large`.

### 6. Conversation list

```ts
interface ConversationSummary {
  conversation: { kind: "qiyan" } | { kind: "worker"; nickname: string };
  title: string;
  provider: string;            // codex | claude | cursor | pi
  mappingId: string;
  status: "working" | "waiting" | "idle" | "error" | "unavailable";
  lastActivityAt?: number;
  lastReplyAt?: number;
  goal?: { objective: string; status: string };
  options?: Array<{ name: string; settable: boolean; requested: string | null; applied: string | null; maxModeValues?: string[] }>;
  model?: string; effort?: string;
  host: string; projectDir: string;
}
```

- `status` is computed on the server with today's `worker-status.ts` rule, which moves there.
- `lastActivityAt` tracks item completions, status updates and replies in 10-second buckets.
- `lastReplyAt` is the latest successful final answer time in milliseconds. Each snapshot uses
  the later of the live reply time and the saved completion time for that endpoint and thread.
  Zero means neither source has a reply. Clients can fall back to `lastActivityAt` when older
  servers omit the field.
- In `activity { conversation, at, lastReplyAt? }` events, an omitted `lastReplyAt` preserves
  the previous value. A final reply
  updates the list even within the same bucket and regardless of notification settings. This
  avoids rebuilding the list from the database snapshot on each update.
- A client resubscribes when a conversation's `mappingId` changes, as the Web UI does today.

### 7. Attention events

`attention { conversation, kind, turnId?, at }`, best-effort and unsequenced:

- `turn-finished`, `turn-failed`: from `worker-stream`'s `turn/completed`, which sees every worker
  whether or not a panel is open.
- `blocked`: a worker hit a permission it is not allowed (the existing `permissionBlocked` event).
  There is no "needs input" state: approvals are auto-declined today.

A success requires a final answer and five seconds of idle time. Explicit failures and permission denials take effect immediately. A device can opt into cursor replay. The server applies [delivery and presence rules](client-api-running.md#mobile-notifications) per pairing before push, live delivery and replay. Normal conversation updates continue regardless of notification settings.

### 8. Types and schema

The protocol is defined in zod (already a dependency) in `src/client-api/protocol.ts`. TypeScript
types are inferred from it; `z.toJSONSchema` writes `assets/client-api/v1.schema.json`, checked in
and checked for freshness by `npm run check`, like the Web UI asset. The server validates incoming
commands with the same schemas. `tests/client-api/fixtures/*.json` holds an example of every
message; tests validate them against the schema, and a native client's tests decode the same files.

### 9. Where the native app lives

A separate repository: a different toolchain (Gradle, Kotlin), its own release cadence, and no
reason for this repo's CI to build Android. It pins a protocol version and copies the schema and
fixtures from a tagged QiYan release. It gets its own design note when it starts.

## What the browser loses

`worker-chat-stream.ts` and `assistant-chat-stream.ts` are replaced by one reducer implementing
§4's rule. From `App.tsx`: `loadWorkerPage`'s reload-pending and retry logic, the reload timers,
`pendingSendsRef` and `reconcilePendingSends`, the `@worker` parse, the assistant history fetch,
its merge and the refetch on reconnect. `worker-chat-policy.ts` keeps scroll handling and the
older-page auto-fill, which now only requests pages.

## Risks

- **Moving subtle logic.** The `atSeq` rule, range versus full replacement and pending matching have
  a long fix history. Their test cases (`tests/webui/*stream*`, `history-window`,
  `codex-timeline-parity`) are ported to the server before the browser code is deleted, and the
  timeline design's live acceptance is repeated per provider.
- **Server memory.** Bounded per subscription by the replay buffer plus the live-row store (2 MB
  each, §3); measured in step 7.
- **One switch for the Web UI.** The bundle ships with the server, so both change in the same
  release. A tab open across the deploy reloads on `error { code: "protocol" }`.

## Implementation plan

Each step is one PR with tests; the Web UI keeps working at every step, on the old protocol until
step 5.

1. **Protocol, schema, auth.** zod definitions, schema generation and freshness check, fixtures,
   bearer auth, 401 on upgrade, `hello`/`welcome` for sockets that send it (others stay legacy,
   §2), the error shape, `serverVersion` added to the legacy `sessions` push, and the Web UI's
   reload trigger. No other behaviour change.
2. **Conversation list.** `GET /api/v1/conversations`, its push to v1 sockets, server-side
   `status`, `activity` messages. The Web UI, still on a legacy socket, re-fetches the list over
   HTTP whenever the legacy `sessions` push arrives and ignores `activity` until step 5;
   `worker-status.ts` moves to the server.
3. **Worker conversations on the server.** §3's per-subscription live rows and per-worker pending
   sends, §4's operations for workers, the rows and trace routes, `refresh`. Served beside the old
   `worker/*` protocol, which the Web UI still uses. Ported reducer tests run against it.
4. **QiYan conversation on the server.** The QiYan subscription, durable-row replacement of live
   rows, broadcast messages as sequenced upserts, clientIds on QiYan sends, server-side `@worker`.
5. **Web UI on v1.** The client reducer, sends through `/api/v1`, pending rows from the server. The
   old `worker/*` messages, `/api/sessions/:name/messages`, `/api/assistant/messages`, `/api/input`
   and the deleted browser modules go in the same PR.
6. **Attention events.**
7. **Measure and live acceptance** per provider, as in the timeline design.
8. **Android app**, in its own repository.

## Acceptance

- The v1 schema is generated, checked in and validated against every fixture by `npm run check`.
- The Web UI uses only v1 for conversations; the deleted modules and routes are gone.
- The browser's conversation state is the map, `paged`, `lastSeq`, the older cursor and the latest
  state; it contains no merge, seq-gap or reload logic.
- Ported reducer tests pass against the server; the timeline design's per-provider live acceptance
  passes again (reload mid-turn, tab switch, reconnect past the replay buffer, mid-turn send,
  compaction, panel opened mid-message, bot restart), apart from its §7 limits.
- A pending send survives switching conversations away and back, and a message queued behind a
  running turn stays pending until the worker takes it in.
- A test client in `tests/client-api/` that imports nothing from `webui-client/` can list, open,
  stream, page, send and stop using only this document's rules.
- Memory: under 20 MB above baseline with four conversations open on long-running workers; no
  measurable change in idle CPU.
- `npm run check` passes.
