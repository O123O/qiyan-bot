# Web UI worker chat: one timeline, keyed on the server

Status: proposed (2026-12-16). Supersedes the browser-side reconciliation in
`webui-active-worker-stream-design.md` §"Snapshot/live merge", `webui-worker-item-reconciliation.md`
and `webui-worker-message-flow-repair.md`. Their subscription model, foreground-only reads and
bounded browser retention stay.

## Problem

The worker chat panel is rebuilt in the browser from sources that do not share identities:

- live events relayed from the provider runtime;
- history pages read from each provider's native record (Codex rollout, Claude transcript, Pi
  session file, Cursor agent store), each with its own id scheme, clock and ordering;
- optimistic rows for messages the owner just sent;
- a draft cache across tab switches, and per-turn recovery queues after reconnects.

`mergeSnapshotMessage` (`webui-client/src/worker-chat-stream.ts`) reunites a live row with its
reloaded copy by id, then clientId, then turn+role+body, then any live row with the same body.
Every difference between how a provider reports a message live and on reload therefore shows up as
a duplicate, a vanished message, or a misordered one. The record since July: 41 fixes to this flow,
in nine classes (catalogue below). The fixes converge on nothing because the seam is structural.

Fact-finding (2026-12-16, one pass per provider plus a bug catalogue) found:

| Provider | Live id | History id | Exact match possible? |
|---|---|---|---|
| Codex | `turnId:itemId` | `threadId:byteOffset` (rollout reader) | Yes: the rollout's `item_completed` lines carry `turn_id` + item id |
| Claude | `turnId:rowUuid:block` | `turnId:rowUuid:block` | Yes, if the turn id is dropped from the key (turn attribution differs live vs reload) |
| Pi | `turnId:ordinal` | `turnId:ordinal` | Yes, except three places that assign random ids |
| Cursor | `clientMessageId:i` | `runId:i`, re-keyed to the turn id while the runtime holds the mapping | Yes while the mapping is held; owner prompts of SDK-resumed runs are not stored |

Times also disagree: live rows mostly take the browser's `Date.now()`, history rows take a native
timestamp (and Codex history used the turn's start for every item before v1.9.3). Ordering then
falls back to page-relative `turnOrder`/`itemOrder` that restart on every page.

Concrete case, nt4-qaopd 2026-12-15: 7 of 8 final answers in a long Codex turn were
`delivery:"async"` replies the history reader never read, so each existed only in the browser and
vanished on reload. Fixed narrowly in #125; the class it belongs to is what this design removes.

## Goals

1. A message has **one key**, the same live and on reload, and one well-defined place in the
   order, decided on the server.
2. The browser renders what the server sends. It matches nothing by text and keeps no recovery
   queues.
3. The server stays light (owner's constraint, the reason QiYan has no history store):
   - no timeline state for a worker whose panel is not open (the small per-worker task-count and
     status-line entries the bus records today stay: one entry each, replaced, not accumulated);
   - no copy of history, on disk or in memory, beyond what one open panel is streaming;
   - per-panel state bounded and freed when the panel closes;
   - a history page reads a bounded slice of the native record.
4. The native record stays the only source of truth.

Non-goals: the render window, composer drafts in localStorage, chat-adapter (Slack/Telegram)
delivery, the QiYan assistant tab.

## Design

### 1. The row contract (per provider adapter)

Every provider's live path and history path produce the same row type:

```ts
interface TimelineRow {
  key: string;          // stable identity; equal live and on reload
  at?: number;          // native completion time in ms, when the source carries one
  role: "you" | "worker" | "event";
  body: string;
  turnId: string;       // display grouping only; never part of the key
  phase?: string;       // final_answer | commentary | ...
  clientId?: string;    // the send id, when the row is the owner's message
  status: "streaming" | "complete" | "failed" | "interrupted";
}
```

`role: "event"` is for messages neither the owner nor the worker wrote, which today render as the
owner's: a Pi run that mypi started itself with a visible message (a subagent's report -- mypi's own
text says "it is not a message from the user" --, a finished background task, a scheduled prompt),
and Claude's self-started prompts ("Another Claude session sent a message", task notifications,
continuations). The panel shows them as a notice, as Pi's own CLI does (a labelled
`[mypi-agent]` box), not as a bubble from either side.

Keys per provider:

- **Codex:** the item id from `item_completed` (`UserMessage`; `AgentMessage`, async or not); live
  uses the same id from `item/started`/`item/completed`. `at` = `completed_at_ms` in the rollout,
  `completedAtMs` live -- the completion time, because a panel opened mid-item never sees
  `item/started`. The format is decided **per turn, not per file**: a June thread resumed under a
  newer Codex holds both. For a turn with no `AgentMessage` `item_completed`, agent rows come from
  `response_item` with the byte-offset key, as today (no live twin can exist for those turns).
- **Claude:** owner rows `clientId ?? rowUuid` (reconstruction sets `clientId = uuid` for the
  owner's own turns, which today it drops); worker rows `rowUuid:blockIndex`. Live rows carry no
  native time (the SDK stream has none, and the host's `at` is its own clock), so `at` is set only
  by history. A live row's phase can read `commentary` until its transcript row replaces it (the
  stream carries a message before its stop reason settles); the panel renders no phase, and the
  relay already gets the promoted phase from the turn-completed payload, so the server timeline
  (step 5) takes phase from that payload rather than from the item.
- **Pi:** `turnId:ordinal`, `turnId:request[:n]`, `turnId:failure`, as today, with the random ids
  removed: a self-run turn (`pi-runtime.ts` ~987) and a goal run (~680) take their id from the
  `qiyan.turn` marker (announce the turn when the marker is seen), and a rescued steer (~1170) keeps
  its own clientId. Owner and custom (scheduled, subagent) messages get live rows from
  `message_end` -- to be confirmed in step 3 that Pi emits it for `custom_message` entries, and with
  what time; until then `at` is asserted only for user and assistant rows. `at` = Pi's
  `message.timestamp` (the entry's own `timestamp` when absent), on both paths.
- **Cursor:** live keeps keying by turn id (`turnId:index`), and history maps run id to turn id
  through `runTurnIds`, as today. That mapping is lost on a bot restart, an endpoint loss and
  `thread/unsubscribe`; history then keys by run id, while an open panel may still hold the live
  rows keyed by turn id. So whenever the mapping is dropped, the server sends that worker's open
  panels a **full reset** (replace every row, not a range), and nothing pairs across the two.
  The runtime stamps the clientId on owner rows it sent, steers included (it knows the id when
  it sends, as Pi's runtime does). `at` only from history (store `createdAt`).

A **parity test per provider** pins the contract: recorded live notifications and a history read
of the same native record must produce identical `key`, `role` and `body` for every completed row,
in the same relative order; `at` is asserted too for Codex and Pi, whose live paths carry the native
time. Pi and Cursor already have split-agreement tests to extend; Codex and Claude get fixtures cut
from real records.

### 2. Order

The server decides order. Each row it sends carries its position (or none, if it is live-only),
and the browser inserts the row by that position -- not by when the upsert arrived.

- Every history row carries an **absolute** position in its record: the byte offset (Codex, Claude),
  the entry index counted from the start of the file (Pi), or the store's own sequence (Cursor).
  Never a position counted from the end, which shifts as the record grows.
- A row with a history position sorts by it. When a long turn ends, the newest page can
  cover only the last part of the turn. Keep earlier live rows in order immediately before
  the earliest history position among their former successors. A queued send that moves
  to the next turn therefore cannot drag earlier rows past the reply. Live rows with no such neighbour
  stay at the end in arrival order. Rows first discovered in history cannot establish
  that relationship. After a sequence gap, restart pagination at the replacement page
  so older messages can be recovered even if the previous cursor was exhausted.
- Within the range a snapshot covers, the snapshot's order wins: a live row it contains takes its
  position from it.
- Ties are broken by position or arrival, **never by key** (keys are random strings; `:10` sorts
  before `:2` as text).
- The bot's clock is never mixed with a remote host's clock: a row without a native time is placed by
  arrival, not stamped with the server's receive time.

### 3. The server timeline (per open panel)

`worker-stream.ts` becomes a per-subscription `PanelTimeline`:

- **Open:** subscribe to live events first, then read the newest history page. The snapshot is
  stamped with the seq at which the read started; live events after that seq are applied on top.
  An upsert never moves a row backwards: `complete` is not replaced by `streaming`, and longer live
  text is not replaced by a shorter snapshot body for a row still streaming.
- **Live:** normalize each notification into a `TimelineRow` (or a delta for a streaming row) and
  send `upsert { row, seq }` / `delta { key, text, seq }`. Status line and task counts travel as
  today.
- **Older:** `page { before } → { rows, olderCursor }`; the browser prepends.
- **Reconnect:** the browser sends its last `seq`. Within the replay buffer the server replays;
  otherwise it sends a fresh snapshot of the newest page, and the browser replaces the rows in the
  range that snapshot covers, keeping older pages it had scrolled back to (keys are exact, so this is
  a plain upsert plus removal within the range).
- **State held:** only the text of rows still streaming and the clientIds of this panel's pending
  sends, dropped on unsubscribe. The browser upserts by key, so the server needs no record of what it
  already sent.

The bus replay buffer (500 events / 2 MB per subscription) stays, with two changes so a long turn's
reconnect replays instead of forcing a reload: status lines stop taking its slots (they are state,
re-sent on reconnect as #110/#116 already do), and consecutive deltas for the same key are coalesced
into one upsert inside the buffer.

### 4. The owner's sends

The sending tab draws an optimistic row immediately. A server advertising `sharedPending` on
`worker/subscribed` supplies the same queue to every browser panel and native subscriber.
After subscription or resume, the browser drops stale optimistic rows and receives current
`worker/pending` frames, one per outstanding send. A frame with a message adds a bubble by
`clientId`. A frame without a message removes only that optimistic bubble. Confirmed history wins.
These frames use the current subscription and request IDs and consume no replay slots. The server
also checks the newest history page for a missed acknowledgment. See
[the client API design](client-api-design.md) for the queue limits and fallback matching rules.

Each runtime stamps the clientId on the owner rows it sent. The one place that cannot is a Cursor run
the SDK resumed after a dropped stream, whose prompt the store does not record. There is no stored
owner row to stamp: the prompt exists only as the live row the runtime emitted, with its clientId,
and on reload it is absent (§7). With shared pending enabled the browser matches only by ID.
Older servers retain the sending tab's local fallback. Nothing matches across workers.

### 5. History read cost

Reads stay bounded per page:

- **Codex:** unchanged bound (8–32 MB from the end); the item-id change adds no reads.
- **Claude:** unchanged (256 KB tail windows). "Load older" stops re-reading windows it has read.
- **Pi:** unchanged until measured. The parsed-entries cache also serves goal, schedule and other
  readers that need the whole file, and the active branch can point far back in the file, so a tail
  read only works for a linear branch. Measure first; if the cache is a real cost, bound it to
  threads with an open panel or a live process.
- **Cursor:** read only the runs a page needs (runs list is paged; events per run), instead of
  decoding the whole store and transcript per read; remove the per-worker `historyCache`.

### 6. What the browser loses

From `WorkerStreamState`: `retainedMessageIds`, `initialHistoryPending`, `recoveryTurnIds`,
`pendingRecoveryTurnIds`, `reconcilePending`, `recoveredTurnIds`, `observedTurnIds`,
`terminalTurns`, `recentBoundaryPending`, and per-message `live`/`turnOrder`/`itemOrder`.
Functions: `mergeSnapshotMessage`, `mergeStreamingText`, `matchingClaudeOptimistic`,
`queueRecovery` and the recovery drain, `discardWorkerHistoryCursor`, `beginWorkerReconnect`, the
draft cache, and in `App.tsx` the recovery/completion/reconciliation retry timers. What stays:
subscription ids, `lastSeq`, a `Map<key, row>` rendered in server order, pending sends by clientId,
`hasOlder`/`olderCursor`, tasks, status, composer drafts and scroll state. A draft cache left in a
browser across the deploy is ignored.

### 7. Known limits, by design

- A row that streamed live and was never written to the native record (a turn interrupted
  mid-message) disappears on reload. The record is the truth.
- A Codex rollback (`thread_rolled_back`) has no live event; rolled-back rows leave on the next
  snapshot.
- Claude's self-started prompts appear only from history (no live emission).
- A visible mypi message appended while no run is going (no trigger) has no live turn to belong
  to; it appears on the next reload, in the turn before it.
- A Pi run started by something that writes no `qiyan.turn` marker (an extension other than mypi,
  or an older mypi) is live under a made-up turn id, and on reload its messages join the turn
  before it: they show twice until the panel reloads.
- A Cursor run whose starting prompt was not stored and whose first stored owner message is a
  steer that arrived before any work reads that steer as its prompt: it is stamped with the turn's
  send id and later steers shift by one.
- After a restart a Cursor run QiYan started is no longer re-keyed, so its prompt carries no send
  id; recovery of an uncertain start that looks for it (`reconcileAbsentRecoveredSendStart`, which
  has no turn-id fallback) can still judge it absent. Pre-existing.
- A Pi custom message's live time is the message's own `timestamp`; on reload it is the entry's,
  written a moment later. Step 5, which orders by native time, uses one of them on both sides.
- QiYan's own harness prompts to a Claude worker (e.g. "Your previous turn ended while waiting…")
  are sent through the SDK like yours and indistinguishable in the transcript, so they render as
  yours.
- The owner's prompt of a Cursor run the SDK resumed after a dropped stream is not in the store, so
  it shows live and is absent on reload.
- Rows the record has and the live stream never carried (a Claude self-raised prompt, a Pi message
  while idle, a Cursor follow-up run) appear at the next newest read: on subscribe, after a gap, or
  the one merge-only read each completed turn triggers.
- A panel opened in the middle of a streamed message shows it from the next delta until the item
  completes.
- Display order is the history reader's `[completedAt, turnOrder, itemOrder]`. Codex pages by byte
  offset, so in the rare case its record completes items out of order, rows from different pages
  can sort by time against the record's order. A range replace never removes a row from an older
  page for that reason; only a full reset (new subscription, discontinuity) does.

## Failure catalogue the design must pass

| Class | Past fixes | Outcome under this design |
|---|---|---|
| Live/history identity mismatch | 7 | Removed: one key per provider, parity-tested |
| History reader drops messages | 9 | Not removed by design; each reader gets the parity test, which catches it |
| Paging / bounded reads | 11 | Moves to the server; the browser holds only an opaque cursor |
| Optimistic send / draft | 6 | Exact clientId acknowledgement only |
| Timestamp / ordering | 3 (+2 shared) | Removed: order from absolute native position, then arrival; no clocks compared |
| Status line seeding | 4 | Unchanged mechanism, server-held as today |
| Reconnect / replay gap | 4 | Removed: replay or replace, never merge |
| Streaming deltas | 3 | Coalesced on the server under the row's key |
| Render window | 1 | Out of scope |

## Implementation plan

Each step is its own PR with tests; the panel works at every step.

1. **Codex keys + parity harness.** `TimelineRow`, the parity-test helper, the Codex reader building
   rows from `item_completed` with item ids and `completed_at_ms` (per-turn format rule), remote
   helper filter to match; parity test on a real-rollout fixture.
2. **Claude keys.** `clientId = uuid`, `event` role for self-started prompts; parity test.
   (Done in #130. Turn-free keys and live phase move to step 5.)
3. **Pi keys.** Live owner/custom rows, `event` role for mypi's own messages, byte-capped parse
   cache; parity test. (Done in the step-3 PR. The "random ids" mostly do not diverge: a goal run and
   a rescued steer start through `startRun`, which writes that id as the turn marker, and a self run
   takes its marker's id. The exception, a run with no marker at all, is in §7.)
4. **Cursor keys.** clientId stamping (prompt, steers, a steer's follow-up run), live owner rows;
   parity test. (Done in the step-4 PR. Paged run reads and dropping `historyCache` move to step 6:
   the prompt matcher pairs runs with Cursor's transcript across the whole history, so a page
   cannot be built from its own runs alone, and the cost is to be measured before it is redesigned.)
5a. **Turn-free keys.** Live and history ids drop the turn (`u|a|e:${itemId}`), which ends the
   duplicates that come from turn attribution (a Claude reply to a prompt it raised itself). The
   browser's text and turn fallbacks stay until 5b, where the full reset replaces the one case
   they still cover (a Cursor panel holding live rows across a lost run-to-turn mapping).
5b. **Server `PanelTimeline`, protocol and browser together** (the client bundle ships with the
   server, so they change in one PR): subscribe-then-snapshot, upsert/delta/page/range-replace,
   replay-buffer coalescing and status lines out of it, and the key-only browser reducer with §6
   deleted.
   As built, it needed no new server object: the bus and the history reader already were the
   per-panel timeline. Each history page carries `atSeq`, the subscription's seq when the native
   read began (0 when it joined another viewer's read); a row the panel last heard about after
   that seq keeps its live content and takes only the page's position. Position is the reader's
   own page order `[completedAt, turnOrder, itemOrder]` -- the key its paging cursor already sorts
   by -- rather than a new byte-offset field. Status lines and task counts travel as
   `worker/state`, outside the seq stream, re-sent after every `worker/subscribed`. A coalesced
   delta entry records each delta's offset, so a resume inside it replays the rest, and carries
   `firstSeq` so the panel checks continuity from there. A gap, a discontinuity or a non-resumed
   subscribe makes the next newest page replace its range; nothing else reloads.
6. **Measure and soak.** Bot memory and CPU with 0, 1 and 4 panels open on long-running workers of
   each provider, before and after; live acceptance per provider.

Steps 1–4 kept the id format the browser built (`u|a:${turnId}:${itemId}`), so each helped on its
own where live and history already agreed on the turn: Codex fully (its `item_completed` carries
`turn_id`), Pi and Cursor mostly. Duplicates from turn attribution (Claude) ended at 5a, when the key
stopped carrying the turn id.

## Acceptance

- Parity tests pass for all four providers on real-record fixtures.
- For each provider, a live acceptance run shows no duplicate and no vanished row across: reload
  mid-turn, tab switch, reconnect after the replay buffer is exceeded, a mid-turn send, compaction,
  a panel opened mid-message, and bot restart -- apart from the limits in §7.
- A Codex thread whose rollout mixes the old and new formats reads every message once.
- Messages from mypi's own runs and Claude's self-started prompts render as notices, not as the
  owner's.
- With no panel open the bot holds no per-worker timeline state; with four open on long-running
  workers, the RSS increase stays within the replay buffers plus streaming rows.
- `npm run check` passes; the deleted browser state is gone, not unused.
