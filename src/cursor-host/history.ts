import { AppError } from "../core/errors.ts";
import type { CursorCheckpointStoreLike } from "./goal.ts";
import type { RecordedPrompt } from "./prompt-log.ts";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { carriesFinalAnswer, failureItemId, failureText, runInProgress, runTerminal } from "./terminal.ts";
import { CursorThinking } from "./thinking.ts";

// A Cursor agent's own conversation, read from the SDK's local store.
//
// Why the store and not an API call: `Agent.messages.list()` returns the decoded protobuf
// conversation turns, whose field names are not in the published types — projecting them would
// be a guess at a shape. The store keeps something better for this purpose: `runs` carries one
// row per turn with its final `result` text, and `runEvents` carries the SDK message stream as
// ORDINARY JSON, the same `SDKMessage` union this host already understands from a live run.
//
// This is also what makes a worker's past survive QiYan: the in-memory record of a turn dies
// with the process, and this does not.

export interface CursorHistoryTurn {
  readonly id: string;
  readonly status: "completed" | "interrupted" | "inProgress";
  // Epoch milliseconds, from the run's own record. Omitted ONLY when the store omits them.
  //
  // These were dropped on the floor, and a missing time is not a cosmetic loss: the panel sorts
  // by it, `toMillis` reads absent as 0, and every turn of a worker's history therefore sorted
  // ABOVE every live message -- the owner saw the whole conversation duplicated in a block at
  // the top. The store has carried them all along: `createdAt`, `startedAt`, `updatedAt` and
  // `endedAt` are on every run document.
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly items: ReadonlyArray<{
    readonly type: string;
    readonly id: string;
    readonly text: string;
    readonly phase: string;
    readonly content?: unknown;
    // A notice QiYan raised to start the turn, shown as one rather than as the owner's message.
    readonly selfStarted?: true;
    // The ITEM's own moment, epoch milliseconds, from the event that carried it.
    //
    // Without one the panel falls back to the TURN's times, and a steer is the case that
    // breaks: the owner's message is recorded inside the run that was already running, so it
    // inherits a start from long before it was typed. It then sorts above answers written
    // hours earlier, and -- because the panel reunites a pending message with its reloaded
    // self only when the reloaded row is not OLDER -- the pending bubble never matches, so the
    // owner sees everything they steered in twice. Measured on a real worker: a 27-minute turn
    // steered 61 seconds in, whose request item claimed the turn's start.
    //
    // This narrows the failure, it does not close it. The pending bubble's time is the VIEWER's
    // clock at send; this is the worker machine's clock when the store wrote the row. The two
    // are seconds apart at most, so a remote worker running behind the viewer can still flip
    // the comparison. Closing it properly needs an id to correlate on, which Cursor's store
    // does not record for the owner's message.
    readonly atMs?: number;
  }>;
}

interface RunDocument {
  readonly runId: string;
  // `LocalAgentRunDocument.agentId`, required on every row both built-in backends return.
  // Optional here only so a stand-in store may omit it; see `listRuns` for what that means.
  readonly agentId?: string;
  readonly turnNumber: number;
  readonly status: string;
  readonly result?: string | null;
  // `LocalAgentRunDocument`'s own clocks, in epoch milliseconds. `startedAt` is when the run
  // began and `createdAt` when it was queued -- a queued-but-never-started run still has the
  // second, so it is the fallback rather than nothing.
  readonly createdAt?: number | null;
  readonly startedAt?: number | null;
  readonly endedAt?: number | null;
  readonly updatedAt?: number | null;
  // `LocalAgentRunDocument.error`, the store's own terminal failure text.
  readonly error?: string | null;
  // `LocalAgentRunDocument.resume`, documented as an opaque record of what the run was started
  // to do. Read for one thing only: `"kind":"resume"` marks a run `agent.resumeTurn()` started
  // to continue the turn before it (see `isContinuation`).
  readonly resume?: string | null;
}

// Whether this run continues the turn before it rather than starting one. The host resumes a
// turn whose connection to Cursor dropped (`CursorSession.consume`), and the store files the
// resumed run as a run of its own -- new run id, next turn number, no prompt. Measured on a
// real local agent: the interrupted run's `resume` was `{"kind":"turn",...}` and the resumed
// one's `{"kind":"resume",...}`. The field is documented as opaque, so anything that does not
// parse to exactly that is read as an ordinary turn, which is what every run was before.
function isContinuation(run: RunDocument): boolean {
  if (typeof run.resume !== "string" || run.resume.length === 0) return false;
  try {
    const parsed = JSON.parse(run.resume) as { kind?: unknown } | null;
    return parsed !== null && typeof parsed === "object" && parsed.kind === "resume";
  } catch {
    return false;
  }
}

// Quoted from `@cursor/sdk/store/local-agent-store.d.ts`, field for field. The previous
// declaration invented `filter: { agentId }`, which the SDK has no such field for -- so the wrong
// call typechecked against QiYan's own wrong copy of the surface, matched nothing, and returned
// the whole workspace. Both lists are PAGED, and neither page token is optional to follow: `runs`
// defaults to 50 rows and `runEvents` to 100.
export interface LocalAgentStoreLike {
  readonly runs: {
    list(input?: {
      filter?: {
        agentIds?: readonly string[];
        runIds?: readonly string[];
        cursor?: string;
        limit?: number;
      };
    }): Promise<{ items: readonly RunDocument[]; nextCursor?: string }>;
  };
  readonly runEvents: {
    list(input: { runId: string; afterOffset?: string | null; limit?: number }): Promise<{
      // `createdAt` is the store's own column on every event row, checked against a real store.
      // It is the ONLY per-item moment available: the SDK's message records carry no time.
      items: ReadonlyArray<{ payload: unknown; offset?: string; createdAt?: unknown }>;
      nextOffset?: string;
    }>;
  };
  // The agent record and its checkpoint blobs, which is where a goal lives -- see `goal.ts`.
  // Optional because only the goal read needs them, and a host without them says so.
  readonly agents?: CursorCheckpointStoreLike["agents"];
  readonly checkpoints?: CursorCheckpointStoreLike["checkpoints"];
  dispose?(): Promise<void>;
}

// A run's status, in the three terminals QiYan reports.
//
// The store's values are LOWERCASE — `LocalAgentRunStatus = "queued" | "running" | "finished" |
// "error" | "cancelled" | "expired"`, declared at
// `@cursor/sdk/dist/esm/store/local-agent-store.d.ts:5`. This compared uppercase names borrowed
// from the cloud API's status enum, so EVERY turn read as "completed": a cancelled turn, a
// running one, all of them. The unit tests agreed because the fixtures were written from the
// same wrong assumption. Matching is case-insensitive now, and both spellings are accepted,
// because this host pins no SDK version.
//
// `cancelled` is interrupted; anything still moving is in progress. `error` and `expired` are
// COMPLETED turns that ended badly rather than interrupted ones — the owner's work was not cut
// short, it failed, and `failureText` below makes sure the turn says so.
function turnStatus(status: string): CursorHistoryTurn["status"] {
  if (runInProgress(status)) return "inProgress";
  const terminal = runTerminal(status);
  if (terminal === "interrupted") return "interrupted";
  // "failed" and an UNRECOGNISED status both land here, and both deliberately. The contract has
  // no failed terminal, and a failed turn is a completed one that ended badly -- the owner's
  // work was not cut short. An unknown word is reported as ended rather than left in progress,
  // because this host pins no SDK version and a turn stuck "inProgress" forever is worse than
  // one reported as finished. What the turn SAID still reaches chat either way: the phase is
  // decided by `carriesFinalAnswer`, not by this.
  return "completed";
}

// A run that is over and did not finish cleanly: `error` and `expired`, and anything this host
// does not recognise. It gates the failure sentence every such run ends with, after whatever it
// streamed -- so it is what decides whether the owner is told the turn failed at all.
//
// It enumerated two literals, which made it the one status predicate still defaulting toward
// silence while `turnStatus` and the phase both default toward delivering. A run with a status
// the SDK adds later and no streamed text came out as a `completed` turn with no final answer
// and no warning -- the owner told nothing, which is the shape of the last two bugs here.
// Asked of `terminal.ts` instead: not still running, and not a clean finish, and not the
// owner's own cancel. `failureText` already has a sentence for a status it cannot name.
function endedBadly(status: string): boolean {
  if (runInProgress(status)) return false;
  const terminal = runTerminal(status);
  return terminal !== "completed" && terminal !== "interrupted";
}

// A failed turn QiYan calls "completed" would otherwise render as what it said, or as the owner's
// question and silence. The contract has no "failed" terminal, so the reason has to go into the text — this
// project's rule is success or failure WITH A REASON, and a terminal that renders as nothing is
// exactly the "maybe" it forbids. The store carries one: `LocalAgentRunDocument.error`.
function runFailureText(run: RunDocument): string {
  return failureText(typeof run.error === "string" ? run.error : undefined, run.status.toLowerCase() === "expired");
}

// One committed exchange in Cursor's own transcript: what the owner asked, and the last thing
// the agent said in reply.
export interface CursorTranscriptExchange {
  readonly request: string;
  readonly answer: string;
  // The minute Cursor stamped on the owner's entry, `<timestamp>Thursday, Dec 10, 2026, 1:47 AM
  // (UTC)</timestamp>`, as epoch milliseconds. Minute resolution only; absent when there was no
  // stamp or it would not parse.
  readonly atMs?: number;
}

// Cursor's stamp, read as the minute it names. Anything that does not parse is no time at all,
// never a guessed one.
function stampedMinute(text: string): number | undefined {
  const stamp = /<timestamp>([\s\S]*?)<\/timestamp>/iu.exec(text)?.[1]?.trim();
  if (!stamp) return undefined;
  const normalised = stamp
    .replace(/^[A-Za-z]+,\s*/u, "")
    .replace(/,(\s*\d{1,2}:\d{2})/u, " $1")
    .replace(/\((\w+)\)/u, "$1");
  const at = Date.parse(normalised);
  return Number.isFinite(at) ? at : undefined;
}

// The owner's words, unwrapped from the envelope Cursor stores them in.
//
// Cursor does not persist the prompt as the owner typed it. It stores the string it sent the
// model: a `<timestamp>` line, sometimes a `<user_info>` block, and the real text inside
// `<user_query>`. Rendering the envelope would put a wall of machine text where the owner's
// sentence belongs.
//
// `<user_query>` is also the only thing that tells a prompt apart from a `user` entry CURSOR
// wrote. Those exist: a real transcript on this machine carries a two-kilobyte
// `<agent_transcripts>` block as a `user` entry, directly before the owner's actual question.
// Taking the fallback for it would caption a machine's context dump onto the panel as something
// the owner said. So where a transcript uses `<user_query>` at all, an entry without one is not
// the owner speaking; the stripping fallback is kept only for a transcript that uses it
// nowhere, which is the shape an older or newer Cursor could still write.
function unwrapRequest(text: string, requireQuery: boolean): string {
  const queries = [...text.matchAll(/<user_query>([\s\S]*?)<\/user_query>/giu)]
    .map((match) => (match[1] ?? "").trim())
    .filter((part) => part.length > 0);
  if (queries.length > 0) return queries.join("\n\n");
  if (requireQuery) return "";
  return text
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/giu, "")
    .replace(/<user_info>[\s\S]*?<\/user_info>/giu, "")
    .trim();
}

function entryText(message: unknown): string {
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text
      : ""))
    .join("");
}

// Cursor's `agent-transcripts/<agentId>/<agentId>.jsonl`, one JSON object per line, in order.
//
// A `user` line opens an exchange and every `assistant` line until the next `user` belongs to
// it. Those assistant lines are NOT all answers -- a reasoning model writes its thinking
// summaries as assistant entries too, and only the last one is the reply the owner received --
// so the last is what identifies the exchange below.
export function parseCursorTranscript(text: string): CursorTranscriptExchange[] {
  const lines = text.split("\n").flatMap((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return [];
    // A half-written last line is skipped, not fatal: Cursor appends to this file while a turn
    // runs, and refusing the whole transcript over one torn line would lose every prompt in it.
    try {
      const entry: unknown = JSON.parse(trimmed);
      return typeof entry === "object" && entry !== null ? [entry as { role?: unknown; message?: unknown }] : [];
    } catch { return []; }
  });
  const requireQuery = lines.some((entry) => entry.role === "user" && /<user_query>/iu.test(entryText(entry.message)));
  const exchanges: Array<{ request: string; answers: string[]; atMs?: number }> = [];
  for (const entry of lines) {
    if (entry.role === "user") {
      // ALWAYS opened, even when nothing readable comes out of it. A user entry this reader
      // cannot unwrap -- an attachment-only prompt, a block Cursor wrote itself -- still ENDS
      // the exchange before it. Letting the replies that follow fall into the previous exchange
      // would overwrite its answer with the answer to a different question, and the run holding
      // that answer would then be captioned with the previous owner's message.
      const text = entryText(entry.message);
      const atMs = stampedMinute(text);
      exchanges.push({ request: unwrapRequest(text, requireQuery), answers: [], ...(atMs === undefined ? {} : { atMs }) });
      continue;
    }
    if (entry.role !== "assistant") continue;
    const open = exchanges.at(-1);
    const body = entryText(entry.message).trim();
    // Not every assistant entry is an answer: a reasoning model writes its thinking summaries as
    // assistant entries too, and only the last one is the reply the owner received.
    if (open && body.length > 0) open.answers.push(body);
  }
  return exchanges.map((exchange) => ({
    request: exchange.request, answer: exchange.answers.at(-1) ?? "",
    ...(exchange.atMs === undefined ? {} : { atMs: exchange.atMs }),
  }));
}

// Where Cursor keeps that transcript for an agent.
//
// Derived from the store's OWN `stateRoot` where it has one, because that path is a fact this
// process was handed rather than a guess: it is `<project>/sdk-agent-store/<workspace hash>`,
// and the transcripts sit beside `sdk-agent-store`, not under it. The fallback repeats the
// SDK's published slug rule against `~/.cursor/projects`, which is what `SqliteLocalAgentStore`
// itself does when it builds that root.
export function cursorTranscriptPath(input: {
  readonly agentId: string;
  readonly workspaceRef: string;
  readonly stateRoot?: string;
}): string {
  const file = join("agent-transcripts", input.agentId, `${input.agentId}.jsonl`);
  const root = input.stateRoot;
  if (typeof root === "string" && root.length > 0) {
    const parent = dirname(root);
    if (basename(parent) === "sdk-agent-store") return join(dirname(parent), file);
    if (basename(root) === "sdk-agent-store") return join(dirname(root), file);
  }
  const slug = input.workspaceRef.replace(/[^a-zA-Z0-9]/gu, "-").replace(/-+/gu, "-").replace(/^-+|-+$/gu, "");
  return join(homedir(), ".cursor", "projects", slug, file);
}

// Pairs each run with the exchange that produced it, by matching the run's own `result` against
// the transcript's answers.
//
// Position alone will not do it, in either direction. A cancelled turn can leave a run row and
// no transcript entry at all -- measured on a real worker whose first run was cancelled and
// wrote nothing -- and steering reorders the two lists against each other: the steer's run is
// recorded with a LOWER turn number than the run it interrupted, while the transcript keeps the
// interrupted prompt in the place the owner typed it. So the Nth run is not the Nth exchange.
//
// Matching on the answer text is self-checking, and it runs first. What is left over is the
// second pass: an exchange with NO answer is a prompt that was never replied to, which is
// exactly what a cancelled or failed run is, so those are paired off in order. A run whose
// answer matched nothing reports no request rather than the WRONG owner's message, which is the
// one failure that would be worse than the missing text this fixes.
function matchRequests(
  runs: readonly RunDocument[],
  exchanges: readonly CursorTranscriptExchange[],
  ownRequest: (runId: string) => string,
  // Messages the run's own stream shows were sent into it mid-turn. The run already shows them,
  // so their exchanges are only claimed, never handed to another run as its prompt.
  ownLater: (runId: string) => readonly string[] = () => [],
  // The prompt the host recorded sending a run whose stream carries none (`prompt-log.ts`).
  recorded: (runId: string) => { text: string; atMs?: number } | undefined = () => undefined,
  // Runs a notice started (`PromptRecord.notice`). They stay in `runs` so that their place and
  // time still count, and take no prompt from the transcript.
  notices: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const requests = new Map<string, string>();
  const claimed = new Set<number>();
  if (notices.size > 0) {
    for (const runId of notices) requests.set(runId, "");
    // What Cursor writes where such a run's prompt would be. The same sentence also follows a
    // subagent's result inside an owner's turn, where it is nobody's prompt either.
    exchanges.forEach((exchange, at) => { if (COMPLETION_PROMPT.test(exchange.request)) claimed.add(at); });
  }
  // Pass 0: a run that carries the owner's words in its OWN event stream identifies its
  // exchange by them. This is the steer, and it is the whole reason the lists below can be out
  // of order -- Cursor files a steer's run with a lower turn number than the run it interrupted.
  // Claiming it here on evidence takes the inverted pair off BOTH lists, which leaves the turn
  // it interrupted alone with its own prompt instead of trading messages with it.
  //
  // Measured: the steer's user event text is exactly the exchange's unwrapped request in 14 of
  // the 15 real stores on this machine that have one, and in the 15th the exchange is not in
  // the transcript at all, so nothing matches and nothing is claimed.
  for (const run of runs) {
    const own = ownRequest(run.runId).trim();
    if (own.length === 0) continue;
    const index = exchanges.findIndex((exchange, at) => !claimed.has(at) && exchange.request === own);
    if (index === -1) continue;
    claimed.add(index);
    requests.set(run.runId, own);
  }
  // A run the host recorded starting (`prompt-log.ts`) is captioned with that record by the
  // caller, whatever happens here. Here it only takes its exchange off the list, and only where
  // the stamps agree -- the entry written within a minute of the send. Text alone is not enough:
  // an owner repeats short messages ("check"), and the record exists precisely because the
  // transcript may lack this run's own entry, so an equal text further back is another turn's.
  //
  // A recorded run whose entry is not found this way is NOT taken out of the passes below. Its
  // entry may still be in the transcript -- a queued steer is written when its run starts, which
  // can be minutes after it was sent -- and a run that stopped competing for it would leave it to
  // be handed to a different turn.
  const minuteOfMs = (ms: number): number => Math.floor(ms / 60_000);
  for (const run of runs) {
    if (requests.has(run.runId)) continue;
    const record = recorded(run.runId);
    if (record === undefined || record.text.length === 0 || record.atMs === undefined) continue;
    const sent = minuteOfMs(record.atMs);
    const index = exchanges.findIndex((exchange, at) => !claimed.has(at) && exchange.request === record.text
      && exchange.atMs !== undefined && Math.abs(minuteOfMs(exchange.atMs) - sent) <= 1);
    if (index === -1) continue;
    claimed.add(index);
    requests.set(run.runId, record.text);
  }
  // A message sent mid-turn is an exchange of its own in the transcript, written where the owner
  // typed it -- AFTER the prompt that started the run, which the store did not record. So the
  // run's own stream locates both: each mid-turn message claims its exchange, and the exchange
  // just before the first of them is the run's starting prompt.
  //
  // Both halves matter. Left unclaimed, a mid-turn message with no answer of its own is exactly
  // what the positional pass below hands to an unanswered run, and the owner sees it twice. And
  // matching the run on its answer instead lands on the LAST mid-turn message's exchange, which
  // the reply follows -- captioning the turn with a steer and losing the prompt that started it.
  //
  // The prompt is inferred from a POSITION, so it is inferred only where the position is certain:
  // the run's FIRST mid-turn message was found, and its text occurs once in the whole transcript.
  // An owner repeats short messages ("check" was sent twice on one real worker), and a repeated
  // text may have been claimed above by another run's steer, leaving this run the other copy --
  // whose neighbour is some other turn's prompt. A first message that was not found at all would
  // make the second one's neighbour the first one itself. Both are a real owner message captioning
  // the wrong turn, which is worse than the missing prompt they would replace.
  const occurrences = new Map<string, number>();
  for (const exchange of exchanges) occurrences.set(exchange.request, (occurrences.get(exchange.request) ?? 0) + 1);
  const midTurn = new Set<string>();
  for (const run of runs) {
    let first: number | undefined;
    let firstCertain = false;
    let from = 0;
    ownLater(run.runId).forEach((text, position) => {
      const own = text.trim();
      const index = exchanges.findIndex((exchange, at) => at >= from && !claimed.has(at) && exchange.request === own);
      if (index === -1) return;
      claimed.add(index);
      if (position === 0) firstCertain = occurrences.get(own) === 1;
      first ??= index;
      from = index + 1;
    });
    if (first === undefined) continue;
    midTurn.add(run.runId);
    // A run whose stream holds its own prompt needs no guess, found in the transcript or not: a
    // guess would never be shown, and would only take the exchange away from the run it belongs to.
    if (requests.has(run.runId) || ownRequest(run.runId).trim().length > 0 || !firstCertain) continue;
    const start = first - 1;
    const prompt = exchanges[start]?.request ?? "";
    if (start < 0 || claimed.has(start) || prompt.length === 0) continue;
    claimed.add(start);
    requests.set(run.runId, prompt);
  }
  let next = 0;
  for (const run of runs) {
    // A run whose mid-turn messages were found has been placed on that evidence; its answer
    // follows the last of them in the transcript and would only caption it with a steer.
    if (requests.has(run.runId) || midTurn.has(run.runId)) continue;
    const target = String(run.result ?? "").trim();
    if (target.length === 0) continue;
    // Exact first, across the whole remaining list, and only then a prefix. The loop used to
    // break on whichever came first from the pointer, so a 32-character prefix match could beat
    // an exact match further along -- and run order diverges from transcript order whenever a
    // turn is steered, which is exactly when that can happen.
    const exact = findExchange(exchanges, next, claimed, (answer) => answer === target);
    const index = exact ?? findExchange(exchanges, next, claimed, (answer) =>
      // The prefix arms cover a stored `result` that is a trimmed or extended copy of the
      // transcript's text; the length floor keeps a short, common reply ("Yes.") from matching
      // the wrong exchange by prefix.
      Math.min(answer.length, target.length) >= 32
      && (answer.startsWith(target) || target.startsWith(answer)));
    if (index === undefined) continue;
    next = index + 1;
    claimed.add(index);
    requests.set(run.runId, exchanges[index]?.request ?? "");
  }
  // A run that answered but whose answer is in no exchange, paired by the minute it started.
  //
  // Cursor leaves its reply out of the transcript when the stream fails after the turn ended
  // ("Turn ended before its stream failed; completing without its final checkpoint"): the store
  // keeps the reply as the run's result, the transcript keeps the owner's message followed only
  // by thinking summaries. Measured on a real worker, three turns in a row lost their prompt
  // this way. The owner's entry is stamped with the minute it was written, and the run started
  // within moments of it, so the stamp is the evidence left.
  //
  // A minute can hold two messages or two runs, so the pairing must be the only one possible
  // from BOTH sides: this run has exactly one unclaimed message stamped in its window (below; a
  // message at :59 starts a run at :00, hence the minute before), and that message fits no other
  // run still without a prompt -- running ones included, whose prompt the last pass below
  // places. Anything less is declined, and the turn keeps showing no message, as before.
  //
  // Copies of one text count as one message: Cursor can write the same entry twice (measured: a
  // prompt stamped twice in one minute, with one run). Either copy captions the turn the same
  // way, and both are claimed, so the spare cannot caption another turn.
  const minuteOf = (ms: number | undefined): number | undefined => (ms === undefined ? undefined : Math.floor(ms / 60_000));
  const runMinute = (run: RunDocument): number | undefined => minuteOf(epochMs(run.startedAt) ?? epochMs(run.createdAt));
  // From the minute before the run was QUEUED to the minute it started. A follow-up that waited
  // behind another turn started long after the owner sent it; its window then spans every message
  // sent while it waited, and more than one is declined rather than the latest one guessed.
  const fits = (run: RunDocument, exchange: CursorTranscriptExchange): boolean => {
    const started = runMinute(run);
    const queued = minuteOf(epochMs(run.createdAt) ?? epochMs(run.startedAt));
    const stamped = minuteOf(exchange.atMs);
    if (started === undefined || queued === undefined || stamped === undefined) return false;
    return stamped >= Math.min(queued, started) - 1 && stamped <= started;
  };
  // Every run still without a prompt competes for a message, including one placed by its mid-turn
  // messages whose starting prompt stayed unknown: that prompt is unclaimed and may be the one here.
  const unplaced = runs.filter((run) => !requests.has(run.runId) && !midTurn.has(run.runId));
  const claimants = runs.filter((run) => !requests.has(run.runId));
  const pairs: Array<[RunDocument, number[]]> = [];
  for (const run of unplaced) {
    if (String(run.result ?? "").trim().length === 0) continue;
    const inWindow = exchanges.flatMap((exchange, index) => (!claimed.has(index) && fits(run, exchange) ? [index] : []));
    // A stamped entry this reader could not unwrap (an attachment-only prompt, say) may be the
    // run's own prompt, which would leave the readable one beside it belonging to another turn.
    if (inWindow.some((index) => exchanges[index]!.request.length === 0)) continue;
    if (inWindow.length === 0 || new Set(inWindow.map((index) => exchanges[index]!.request)).size !== 1) continue;
    if (inWindow.some((index) => claimants.filter((other) => fits(other, exchanges[index]!)).length !== 1)) continue;
    pairs.push([run, inWindow]);
  }
  // Applied after the scan, so no pairing depends on the order the runs were visited in.
  for (const [run, indexes] of pairs) {
    for (const index of indexes) claimed.add(index);
    requests.set(run.runId, exchanges[indexes[0]!]!.request);
  }
  // Both sides of the guard below must describe the SAME population, or the count stops being
  // evidence of anything.
  //
  // An exchange with no request can caption nothing -- it is a block Cursor wrote itself, or a
  // prompt this reader could not unwrap -- so it is not a candidate. Dropping it is also what
  // keeps the guard honest when it DID belong to a run: that run is still counted below, the
  // two numbers disagree, and the pass refuses rather than shifting every later pairing.
  const abandoned = exchanges
    .map((exchange, index) => ({ exchange, index }))
    .filter(({ exchange, index }) =>
      exchange.answer.length === 0 && exchange.request.length > 0 && !claimed.has(index));
  // EVERY run that produced no answer is counted, whatever its status, because every one of
  // them could have left an unanswered prompt behind. A run that DID answer but matched nothing
  // is not: that is a matching gap, not an abandoned turn, and it already had its chance above.
  // A run placed by its mid-turn messages is not a candidate either: what could be said about
  // where its prompt is has already been said, and a positional guess would overrule it.
  const unanswered = runs.filter((run) =>
    !requests.has(run.runId) && !midTurn.has(run.runId) && String(run.result ?? "").trim().length === 0);
  // And only when nothing is still moving, and the two lists line up EXACTLY.
  //
  // This pass has no evidence of its own: it zips runs in turn order against exchanges in
  // transcript order, so it is sound only when both lists hold the same turns in the same
  // order. Two things break that, and a count can detect only one of them.
  //
  // LENGTH: a cancelled run can leave a run row and no transcript entry at all, and one such
  // run shifts every later pairing by one, captioning each abandoned turn with the next owner's
  // message.
  //
  // ORDER: a steer and the turn it interrupted can both be unanswered, and then the counts
  // agree while the lists are inverted -- Cursor records the steer's run with a LOWER turn
  // number than the run it interrupted, and with an earlier clock too (measured on a real
  // steered store: the steer's run started at ...147571 and the run it interrupted at
  // ...149483), so sorting by time does not recover the truth either. Each turn would be
  // captioned with the other turn's message, and both texts are real things the owner sent, so
  // there is nothing in the panel to tell them it happened.
  //
  // Pass 0 takes that pair off both lists wherever the steer's own event stream names it. What
  // is left is guarded twice: nothing in progress, and one candidate on each side.
  //
  // And ONE candidate on each side. Order is the half a count cannot check, and with a single
  // candidate each an inversion is impossible by construction. A steer is already off both
  // lists by then -- pass 0 claimed it on evidence -- so what reaches here is a conversation
  // with exactly one unanswered turn and exactly one unanswered prompt, which is every case in
  // the real stores on this machine. More than one of either is the arrangement with no
  // evidence behind it, and it is declined.
  const settled = unanswered.every((run) => turnStatus(run.status) !== "inProgress");
  if (settled && unanswered.length === 1 && abandoned.length === 1) {
    requests.set(unanswered[0]!.runId, abandoned[0]!.exchange.request);
  }
  // The turn the owner just started. Its prompt is in the transcript and nowhere else -- the
  // store records no user event for a run's own prompt -- and it has no result yet to be matched
  // by, so every pass above leaves it bare. It was left to the panel's own copy of the message
  // the owner sent, which a panel switch or a refresh throws away: the owner's latest message
  // vanished for as long as the worker ran, which for a goal turn is hours.
  //
  // The candidate is the transcript's last owner message, stepping back over entries that
  // carry none -- the goal's own continuation prompts, which Cursor writes as user entries of
  // their own while the run goes on. Position alone does not make it this run's: the store can
  // show a run as running before Cursor has written its prompt, and then the last message is
  // the PREVIOUS turn's (measured: earlier runs whose answers do not match their transcript copy
  // leave their exchanges unclaimed, so nothing above takes that message out of the way). Cursor
  // stamps each entry with the minute it was written, so the candidate must be stamped no
  // earlier than the minute this run started -- and where the previous run started in that same
  // minute the stamp cannot tell the two apart, so nothing is claimed.
  //
  // A steer folded into the run is a mid-turn message and claimed above; a steer filed as its
  // own run is claimed in pass 0, or leaves a second run running, which blocks this.
  const newest = runs.at(-1);
  let last = exchanges.length - 1;
  while (last >= 0 && (exchanges[last]?.request ?? "").length === 0) last -= 1;
  const startedMinute = newest === undefined ? undefined : runMinute(newest);
  const previous = runs.at(-2);
  const previousMinute = previous === undefined ? undefined : runMinute(previous);
  const stamped = minuteOf(exchanges[last]?.atMs);
  if (newest !== undefined && turnStatus(newest.status) === "inProgress"
    && unanswered.includes(newest)
    && unanswered.every((run) => run === newest || turnStatus(run.status) !== "inProgress")
    && last >= 0 && !claimed.has(last)
    && startedMinute !== undefined && stamped !== undefined && stamped >= startedMinute
    && previousMinute !== startedMinute) {
    claimed.add(last);
    requests.set(newest.runId, exchanges[last]!.request);
  }
  return requests;
}

// Cursor's instruction to the model after background work ends, the wrapper's fallback note, and
// the notes this host continues a turn with (`LOST_WAIT_NOTE` and `GOAL_NOTE` in session.ts).
const COMPLETION_PROMPT = /^(?:Briefly inform the user about the task result|\[QiYan\] The connection to Cursor (?:kept dropping|dropped before)|\[System note\] (?:These background shell commands have finished|An earlier turn ended before these background subagent results))/u;

function findExchange(
  exchanges: readonly CursorTranscriptExchange[],
  from: number,
  // Exchanges already given to a run on stronger evidence. Matching one again would caption two
  // turns with one message.
  claimed: ReadonlySet<number>,
  matches: (answer: string) => boolean,
): number | undefined {
  for (let index = from; index < exchanges.length; index += 1) {
    if (claimed.has(index)) continue;
    if (matches(exchanges[index]?.answer ?? "")) return index;
  }
  return undefined;
}

// The owner's own words for a run, from the first user message in its event stream.
// One stored run event. `createdAt` is the store's own column -- every row has one, checked
// against a real store rather than assumed -- and it is the only per-item moment there is: the
// SDK's message records carry no timestamp of their own.
interface StoredEvent {
  readonly payload: unknown;
  readonly createdAt?: unknown;
}

function eventMs(event: StoredEvent): number | undefined {
  // `createdAt` is `unknown` here on purpose: it is the store's column, not something the SDK
  // declares on an event, so it is checked rather than trusted to be a number.
  return typeof event.createdAt === "number" ? epochMs(event.createdAt) : undefined;
}

// What the owner put into this run: the prompt that started it, when the store recorded one, and
// every message sent while it was running.
//
// A `user` event is the run's OWN prompt only if no work came before it. Cursor does not always
// give a message sent mid-turn a run of its own: measured on real workers, such a message is
// stored as another `user` event inside the run that was already running -- and in every run
// holding more than one, the starting prompt was NOT stored at all, so the first `user` event
// was itself a mid-turn message arriving after assistant, thinking or tool events. Taking the
// first event as the prompt would have shown a steer as the request and lost the real prompt,
// which the transcript still supplies when this leaves `request` empty.
//
// An empty event before any work still counts as the prompt's place, so the transcript fills
// it, as before. The goal's own "continue" notification is not the owner's message, and is left
// out of what was sent mid-turn: one goal run measured carried ten of them seconds apart.
const WORK_EVENTS = new Set(["assistant", "thinking", "tool_call", "summary"]);
// The prompt the host recorded for a run, shaped as the run's own request. Treated exactly as if
// the run's stream had carried it: it is shown, it claims its exchange in the transcript (pass 0
// of `matchRequests`), and it keeps the moment it was sent. A goal's own continuation note is not
// the owner's message and is left out, as it is when the stream carries one mid-turn.
function recordedPrompt(
  prompts: ReadonlyMap<string, RecordedPrompt> | undefined,
  runId: string,
): { text: string; atMs?: number } {
  const record = prompts?.get(runId);
  if (record === undefined || GOAL_NOTIFICATION.test(record.text)) return { text: "" };
  const text = record.text.trim();
  return text.length === 0 ? { text: "" } : { text, ...(record.atMs === undefined ? {} : { atMs: record.atMs }) };
}

const GOAL_NOTIFICATION = /^\s*<system_notification\s+source="goal"/u;

// `promptless`: the run was started without a prompt, so every message in it was sent into it.
function ownMessages(events: ReadonlyArray<StoredEvent>, promptless = false): {
  request: { text: string; atMs?: number };
  later: Array<{ text: string; atMs?: number }>;
} {
  let request: { text: string; atMs?: number } | undefined;
  const later: Array<{ text: string; atMs?: number }> = [];
  let worked = promptless;
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "object" || message === null) continue;
    const typed = message as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (typeof typed.type === "string" && WORK_EVENTS.has(typed.type)) { worked = true; continue; }
    if (typed.type !== "user") continue;
    const at = eventMs(event);
    const content = typed.message?.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
          .map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : ""))
          .join("")
        : "";
    const entry = { text, ...(at === undefined ? {} : { atMs: at }) };
    if (!worked && request === undefined) { request = entry; continue; }
    if (text.length > 0 && !GOAL_NOTIFICATION.test(text)) later.push(entry);
  }
  return { request: request ?? { text: "" }, later };
}

// What the worker said. The run's own `result` is preferred: the SDK declares it on both
// `RunResult.result` and `LocalAgentRunDocument.result` as the run's result, beside a separate
// `error` for terminal failure detail — it is the answer, not a summary of the turn (summaries
// are their own `SDKSummaryMessage`). Checked at `@cursor/sdk/dist/esm/run.d.ts:44-50` and
// `store/local-agent-store.d.ts:11-19` rather than assumed. The streamed assistant messages are the fallback, because a run that ended without
// a result still said things, and reporting nothing would be a transcript that lies by omission.
function answerTexts(
  result: string | null | undefined,
  events: ReadonlyArray<StoredEvent>,
): Array<{ text: string; atMs?: number }> {
  // THE STREAMED PARTS ARE TOKEN-LEVEL DELTAS, NOT MESSAGES. Measured against a real stored run:
  // one short answer arrived as 66 parts -- "No", " personal", " Git", "/de", "velopment". An
  // earlier version pushed each part as its own turn item, so the owner's panel showed 66
  // messages of a word or half a word each and a cancelled turn became a wall of fragments.
  //
  // `"/de"` + `"velopment"` is what settles the question: neither is a snapshot of the answer so
  // far, so they CONCATENATE. What ENDS a run of them is a `tool_call`, which the store keeps
  // beside the assistant parts. Measured by paging ONE real stored run to the end -- 160
  // events: 138 assistant, 9 tool_call, 9 thinking, and request/status/usage -- and the detail
  // that matters is in those 9 frames: 3 distinct calls, every frame carrying `call_id` on
  // `payload.message`, each one stored as "running", "running", "completed". So the store
  // keeps the SAME first frame the live stream sees, and the duplicate frames are stored too,
  // which is why both splitters have to gate on the call id rather than the status.
  //
  // That is the same boundary the live stream splits on (cursor-runtime's `content/tool`), and
  // it has to be, or the two views of one turn carry different item ids and the same answer is
  // delivered twice under two keys. `tests/cursor-host/split-agreement.test.ts` drives one
  // sequence down both paths and compares, so the agreement is checked and not just asserted.
  //
  // `result` is NOT preferred over this. The SDK declares it as the run's result, and measured
  // against the run above it is exactly the LAST message -- "Step three: here are both files..."
  // -- with the narration before it absent. Returning it alone was a transcript that dropped
  // everything the worker said before its final sentence. It stays as the fallback for a run
  // whose events are gone, where one message is better than none.
  // Each message carries the moment of the LAST event that fed it -- when it was finished, not
  // when it began -- so the panel orders it where it actually belongs among the turn's items.
  const texts: Array<{ text: string; atMs?: number }> = [];
  // Call ids already used as a boundary, so a repeat frame of one call closes nothing. The same
  // rule as the live stream's, and it has to be the same: cursor-runtime gates `content/tool` on
  // the call id too, and a view that split a turn differently would key its items differently.
  const boundaries = new Set<string>();
  let open = "";
  let openAt: number | undefined;
  const close = (): void => {
    if (open.length > 0) texts.push({ text: open, ...(openAt === undefined ? {} : { atMs: openAt }) });
    open = "";
    openAt = undefined;
  };
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "object" || message === null) continue;
    const typed = message as { type?: unknown; message?: { content?: unknown } };
    // Only the FIRST frame of a given call is a boundary: the SDK reports each call at least
    // twice ("running", then "completed", and measured duplicates of each), and closing on every
    // frame would split the text arriving between two frames of ONE call into two messages.
    if (typed.type === "tool_call") {
      const callId = (message as { call_id?: unknown }).call_id;
      // An unidentifiable call is no boundary, for the same reason: it cannot be told apart from
      // the next one, so honouring it would close the open message twice.
      if (typeof callId !== "string") continue;
      if (boundaries.has(callId)) continue;
      boundaries.add(callId);
      close();
      continue;
    }
    // A user message taken into the run -- a steer, the goal's note -- ends the message too: what
    // follows answers it. The live stream closes on the same event (`content/user`).
    if (typed.type === "user") { close(); continue; }
    if (typed.type !== "assistant") continue;
    const content = typed.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
        && typeof (part as { text?: unknown }).text === "string") {
        open += (part as { text: string }).text;
        openAt = eventMs(event) ?? openAt;
      }
    }
  }
  close();
  if (texts.length > 0) return texts;
  return typeof result === "string" && result.length > 0 ? [{ text: result }] : [];
}

// Whether this run is a compaction rather than a turn of the conversation, and whether that
// compaction actually happened.
//
// `summarize()` runs as a RUN LIKE ANY OTHER: measured against a real local agent, it is written
// to the store with its own `runId` and the next `turnNumber`, and its `result` is the summary
// text (2698 characters on the run measured). So a reader that did not tell the two apart served
// the compaction as an ordinary turn whose answer was the summary -- the owner's panel showed a
// wall of text nobody had asked for, and the tool waiting for a compaction boundary never saw
// one, because an `agentMessage` is not the evidence it looks for.
//
// A `summary` MESSAGE IS NOT ENOUGH ON ITS OWN. The SDK documents it as "context compaction,
// from `agent.summarize()` or AUTOMATIC compaction" (`messages.d.ts:84`), and this host already
// relies on that -- `CursorSession.project` reports an automatic compaction off the same message
// while an ordinary turn is streaming. So a turn that auto-compacted halfway through carries
// `user, assistant, summary` and must stay a turn: reading it as a boundary would delete the
// owner's question and the worker's reply from the panel. The discriminator is the ABSENCE of
// an assistant message, which no conversational run lacks.
//
// Nor is any summary enough. `status: "error"` is documented as leaving the conversation
// unchanged, so it is not a boundary -- and a boundary is exactly what `compact_session` reads
// back as proof the command took effect. Reporting one for a compaction that failed would
// confirm a compaction that never happened.
//
// Measured on this machine: all 11 runs carrying summary events in a real store are pure
// `request, status, summary` with no assistant message. The mixed shape is unobserved rather
// than impossible, which is why this checks rather than assumes.
function summaryOutcome(events: ReadonlyArray<{ payload: unknown }>): {
  readonly summarized: boolean;
  readonly completed: boolean;
} {
  let summary = false;
  let completed = false;
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "object" || message === null) continue;
    const type = (message as { type?: unknown }).type;
    // One assistant message -- or one the owner wrote -- and this is a turn, whatever else it
    // carries. The `user` arm covers an auto-compaction inside a turn that produced no assistant
    // text at all (tool-only, or interrupted right after compacting), which the `assistant` arm
    // alone would still read as a pure boundary and strip the owner's prompt from. Safe by the
    // same evidence: every measured summarize run carries `request`, never `user`.
    //
    // Thinking and tool calls settle it too. Measured on a real worker: a turn that thought and
    // ran 23 tool calls, compacted its context partway through, and had not written any text yet
    // -- read as a pure boundary, it was served as a compaction divider while it ran, and the
    // owner's message that started it vanished with it. A summarize run is never more than
    // `request`, `status` and `summary`.
    if (type === "assistant" || type === "user" || type === "thinking" || type === "tool_call") {
      return { summarized: false, completed: false };
    }
    if (type !== "summary") continue;
    summary = true;
    if ((message as { status?: unknown }).status === "completed") completed = true;
  }
  return { summarized: summary, completed };
}

// A finite, positive epoch value, or nothing. A zero or a null is "the store did not say",
// which must stay absent: the reader downstream treats 0 as "sorts before everything".
function epochMs(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

// Oldest first, which is the order `thread/turns/list` pages over.
// Every page, not the first 50. `runs.list` pages with an opaque `filter.cursor` and reports
// `nextCursor` while more remain; stopping at the default page silently truncated a worker's
// history, and the owner saw a conversation that ends mid-way with nothing saying why.
//
// The attribution is re-applied over the result as well. The query is correct now, but this
// function's whole job is to answer "what did THIS worker say", and a row belonging to another
// agent is the one answer that must never come out of it.
export async function listRuns(store: LocalAgentStoreLike, agentId: string): Promise<readonly RunDocument[]> {
  const collected: RunDocument[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  const visited = new Set<string>();
  for (;;) {
    const page = await store.runs.list({ filter: { agentIds: [agentId], ...(cursor === undefined ? {} : { cursor }) } });
    for (const run of page.items) {
      // Per row: a row attributed to another agent is dropped, and an UNATTRIBUTED row is kept.
      // The query is already scoped, so this is a backstop, and refusing a row because a
      // stand-in store records no attribution would answer "this worker has said nothing" --
      // the one answer this reader never invents.
      if (run.agentId !== undefined && run.agentId !== agentId) continue;
      if (seen.has(run.runId)) continue;
      seen.add(run.runId);
      collected.push(run);
    }
    // The walk ends on the TOKEN, never on what the filter above kept: a page whose rows all
    // belong to another agent still has to be paged past, or a store that ignores `agentIds`
    // would stop the walk on its first foreign page and report a worker with nothing to say.
    // A token already followed ends it, so a repeating or cycling cursor cannot page forever.
    if (page.nextCursor === undefined || page.items.length === 0 || visited.has(page.nextCursor)) return collected;
    visited.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

// Same again for one run's events, which page on `afterOffset`/`nextOffset` and default to 100.
// An answer of any length arrives as hundreds of token-level deltas, so the first page is not the
// turn: a truncated stream cuts off the answer that `answerTexts` falls back to when a run has no
// `result`, and can hide the `summary` message that marks a compaction as one. No page size is
// passed -- the store's own default is as good as any, and every page is read either way.
async function listRunEvents(
  store: LocalAgentStoreLike,
  runId: string,
): Promise<ReadonlyArray<StoredEvent>> {
  const collected: Array<StoredEvent & { offset?: string }> = [];
  let afterOffset: string | undefined;
  const walked = new Set<string>();
  for (;;) {
    const page = await store.runEvents.list({
      runId,
      ...(afterOffset === undefined ? {} : { afterOffset }),
    });
    collected.push(...page.items);
    const next = page.nextOffset;
    // An offset already walked ends it, so a repeating or cycling token cannot page forever.
    if (next === undefined || page.items.length === 0 || walked.has(next)) return collected;
    walked.add(next);
    afterOffset = next;
  }
}

// One turn's reasoning trace: what the model said it was doing, in order, with the moment of
// each entry.
//
// Read ON DEMAND and never in a history page, for two costs rather than one.
//
// The OUTPUT is 18 KB in 57 entries on a real 26-minute turn, and the panel walks twelve turns
// per page -- so carrying traces along would add a hundred kilobytes or more to every panel
// load and every reconnect, to serve a view most turns never have opened.
//
// The READ is heavier than that again, and it is the reason this must not be casual: finding
// the `thinking` events means paging the WHOLE run, hundreds of pages of token-level assistant
// deltas on a long turn, through a synchronous SQLite driver on the cursor host's main thread
// -- the same process running turns, on an NFS home where lock latency is already the thing
// that stalls this bot. The HTTP route in front of it allows one read at a time per
// subscription for exactly that reason.
//
// Cursor's own store keeps the entries permanently either way, so there is nothing for QiYan
// to store: this reads them back when someone actually asks.
//
// Headers are not stripped. The model writes each entry as "**Gathering Information**\n\n..."
// and the header is what makes the trace navigable -- measured, 57 of 57 non-empty entries on
// that turn carried one, all distinct.
export async function readTurnTrace(
  store: LocalAgentStoreLike,
  agentId: string,
  runId: string,
  prompts?: ReadonlyMap<string, RecordedPrompt>,
): Promise<Array<{ atMs?: number; text: string }>> {
  // ATTRIBUTION FIRST, the same rule `listRuns` enforces per row: the store is opened per
  // WORKSPACE, and two QiYan workers sharing a cwd share it. A caller-supplied run id taken
  // straight to `runEvents.list` would hand one worker's panel another worker's reasoning --
  // and the id does come from the caller, so this is the only place that can refuse.
  //
  // An unattributed row is accepted, as there: a stand-in store that records no `agentId` must
  // not make this answer "there is no reasoning", which is the one answer it may not invent.
  const runs = await listRuns(store, agentId);
  const own = runs.find((run) => run.runId === runId);
  if (!own) {
    // Said, not swallowed. An id that does not resolve is a different thing from a turn that
    // recorded no reasoning, and reporting the second for the first is a confident falsehood
    // about a trace that may well exist -- which is exactly what a stale turn id would produce.
    throw new AppError("THREAD_NOT_FOUND", `no run ${runId} belongs to cursor agent ${agentId}`);
  }
  // The turn's whole reasoning: runs that continued it after a dropped connection are folded
  // into it in history (see `foldContinuations`), so its trace reads them too.
  const ordered = [...runs].sort((left, right) => left.turnNumber - right.turnNumber);
  const turnRuns = [own];
  for (const run of ordered.slice(ordered.indexOf(own) + 1)) {
    if (!isContinuation(run) && prompts?.get(run.runId)?.continues !== true) break;
    turnRuns.push(run);
  }
  const entries: Array<{ atMs?: number; text: string }> = [];
  for (const run of turnRuns) {
    const thinking = new CursorThinking("trace", (text, atMs) => {
      entries.push({ text, ...(atMs === undefined ? {} : { atMs }) });
    });
    for (const event of await listRunEvents(store, run.runId)) {
      const message = (event.payload as { message?: unknown } | null)?.message;
      if (typeof message === "object" && message !== null) thinking.push(message, eventMs(event));
    }
    thinking.finish();
  }
  return entries;
}

export async function readAgentHistory(
  store: LocalAgentStoreLike,
  agentId: string,
  options: {
    // Cursor's own transcript for this agent, already parsed. Injected rather than read here so
    // this function stays free of the filesystem and the pairing stays testable.
    readonly transcript?: readonly CursorTranscriptExchange[];
    // What the host recorded sending each run, by run id (`prompt-log.ts`). A run's prompt is
    // taken from its own stream first, then from here, and only then paired out of the transcript.
    readonly prompts?: ReadonlyMap<string, RecordedPrompt>;
  } = {},
): Promise<CursorHistoryTurn[]> {
  let runs: readonly RunDocument[];
  try {
    // The store is scoped to the WORKSPACE, not to the agent: every agent that has ever run in
    // this cwd has its runs in here. `agentIds` is what scopes the query to one of them --
    // measured, with two agents in one cwd: `{ agentIds: [id] }` returned that agent's run alone
    // where the old `{ agentId: id }` returned both agents'. An unrecognised filter field matches
    // everything, which is how a wrong field name became the previous worker's conversation in
    // the next worker's panel.
    runs = await listRuns(store, agentId);
  } catch (error) {
    // A store that cannot be read is reported, never treated as an empty conversation: "this
    // worker has said nothing" and "QiYan could not find out" are different answers, and only
    // one of them is true.
    throw new AppError("OPERATION_FAILED", `cursor history is unreadable for ${agentId}`, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  const ordered = [...runs].sort((left, right) => left.turnNumber - right.turnNumber);
  const turns: CursorHistoryTurn[] = [];
  // Every run's stream is read BEFORE the turns are built, because the pairing needs it: a
  // steered run names its own prompt in its event stream, and that is the evidence that keeps
  // the steer and the turn it interrupted from trading messages.
  //
  // Only what each stream YIELDS is kept, never the stream. A short answer arrives as dozens of
  // token-level deltas, so holding every run's raw events for the length of the call would make
  // a long worker's reload cost memory in proportion to its whole history; these two strings
  // are what the turns are built from either way. Same reads as before, ordered so the matcher
  // can see them.
  const read = new Map<string, {
    request: { text: string; atMs?: number };
    // The prompt the host recorded sending this run (`prompt-log.ts`), when its stream has none.
    recorded?: { text: string; atMs?: number } | undefined;
    // Messages the owner sent into the run after the one that started it.
    later: Array<{ text: string; atMs?: number }>;
    answers: Array<{ text: string; atMs?: number }>;
    summarized: boolean;
    completed: boolean;
  }>();
  const notices = new Set<string>();
  const continued = new Set<string>();
  for (const run of ordered) {
    const events = await listRunEvents(store, run.runId);
    // A run a notice started is a turn whatever its stream holds.
    const notice = options.prompts?.get(run.runId)?.notice === true;
    const continues = options.prompts?.get(run.runId)?.continues === true;
    if (notice || continues) notices.add(run.runId);
    const outcome = notice || continues ? { summarized: false, completed: false } : summaryOutcome(events);
    const own = outcome.summarized ? { request: { text: "" }, later: [] } : ownMessages(events, notice);
    if (continues) {
      // Whatever started this run was sent into the turn it continues.
      continued.add(run.runId);
      const first = recordedPrompt(options.prompts, run.runId);
      read.set(run.runId, {
        request: { text: "" },
        later: [...(first.text.length > 0 ? [first] : []), ...own.later],
        answers: answerTexts(run.result, events),
        ...outcome,
      });
      continue;
    }
    read.set(run.runId, {
      request: own.request,
      // Only where the stream has none: the run's own stream is the better evidence.
      recorded: own.request.text.length > 0 || outcome.summarized ? undefined : recordedPrompt(options.prompts, run.runId),
      later: own.later,
      answers: outcome.summarized ? [] : answerTexts(run.result, events),
      ...outcome,
    });
  }
  // Compaction runs are kept OUT of the pairing. They have no prompt of their own and Cursor's
  // transcript holds no exchange for them, so leaving them in would let the positional pass hand
  // one of them the next prompt in the file and shift every later turn's prompt by one.
  // Continuations are kept out too: they have no prompt either, and are folded into the turn
  // they continue below.
  const requests = matchRequests(ordered.filter((run) => !read.get(run.runId)?.summarized && !isContinuation(run)),
    options.transcript ?? [], (runId) => read.get(runId)?.request.text ?? "",
    (runId) => (read.get(runId)?.later ?? []).map((message) => message.text),
    (runId) => read.get(runId)?.recorded, notices);
  for (const run of ordered) {
    const own = read.get(run.runId);
    // The event stream FIRST, and Cursor's transcript when it has nothing.
    //
    // Measured against a real worker: the stored stream carries no user message whatsoever --
    // its types are request, status, thinking, tool_call, assistant, usage, and `request` holds
    // only ids. So every reload rebuilt the panel out of the worker's replies alone and the
    // owner's own messages vanished. The event stream is still consulted first because a
    // version of the SDK that does record the prompt there needs no transcript to be right.
    const items: Array<{ type: string; id: string; text: string; phase: string; content?: unknown; atMs?: number; selfStarted?: true }> = [];
    if (own?.completed) {
      // The boundary itself, under the item type the rest of QiYan already means by it: the
      // compaction tool waits for a `contextCompaction` item to appear after the turn it
      // baselined on, and the panel renders one as a divider rather than as a message. The
      // summary text is deliberately NOT carried -- it is the compacted context, not something
      // the worker said to its owner.
      items.push({ type: "contextCompaction", id: `${run.runId}:compaction`, text: "", phase: "completed" });
      const summaryStartedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
      const summaryCompletedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? summaryStartedAt;
      turns.push({
        id: run.runId, status: turnStatus(run.status), items,
        ...(summaryStartedAt === undefined ? {} : { startedAt: summaryStartedAt }),
        ...(summaryCompletedAt === undefined ? {} : { completedAt: summaryCompletedAt }),
      });
      continue;
    }
    if (own?.summarized) {
      // A compaction that did not complete. It is not a boundary -- an errored summary leaves
      // the conversation unchanged -- and it is not a turn either: it has no prompt and nothing
      // the worker said. Served as an empty turn rather than given a prompt out of Cursor's
      // transcript, which would caption it with a question the owner asked of something else.
      const failedStartedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
      const failedCompletedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? failedStartedAt;
      turns.push({
        id: run.runId, status: turnStatus(run.status), items,
        ...(failedStartedAt === undefined ? {} : { startedAt: failedStartedAt }),
        ...(failedCompletedAt === undefined ? {} : { completedAt: failedCompletedAt }),
      });
      continue;
    }
    // The run's own stream, then what the host recorded sending it, then the transcript's pairing.
    const request = (own?.request.text ?? "") || (own?.recorded?.text ?? "") || requests.get(run.runId) || "";
    if (request.length > 0) {
      // The owner's own moment when the stream or the host's record has one. A request taken
      // from Cursor's transcript instead has none, and falls back to the turn's start as before --
      // which is right for it, because a transcript request is the one that STARTED the turn.
      const requestAt = own?.request.text === request
        ? own.request.atMs
        : own?.recorded?.text === request ? own.recorded.atMs : undefined;
      // A userMessage carries `content` as typed parts, NOT a bare `text` field: the reader that
      // serves the owner's transcript reads `item.content` for a user message and `item.text`
      // for an agent one, and an item in the wrong shape is dropped without a word.
      items.push({
        type: "userMessage", id: `${run.runId}:request`, text: request, phase: "request",
        content: [{ type: "text", text: request }],
        ...(notices.has(run.runId) ? { selfStarted: true as const } : {}),
        ...(requestAt === undefined ? {} : { atMs: requestAt }),
      });
    }
    const answers = [...(own?.answers ?? [])];
    // EVERY message of a finished turn is phased `final_answer`, not just the last.
    //
    // The phase is what the relay delivers on: it takes the `final_answer` items and posts one
    // chat message each, ignoring the rest. Cursor has no notion of commentary -- every run of
    // text is something the worker said to the owner, and the owner received all of it when a
    // turn was one joined message. Marking only the last would have turned splitting into a
    // silent loss: Slack would get "Step three: here are both files" and never the two
    // sentences before it.
    // Each later message goes in front of the first reply that was still being written when
    // it arrived, which is where the owner sent it. A reply's moment is its LAST event, so a
    // reply finished before the message stays above it. Without a moment on either side the
    // message cannot be placed, and it goes after everything rather than nowhere.
    // Numbered by ARRIVAL, before placement moves any of them: the runtime numbers the steers it
    // sends in the order it sends them and stamps the nth with the nth send id, so a message placed
    // out of stream order (one with no moment goes last) must keep its own number.
    const later = (own?.later ?? []).map((message, index) => ({ ...message, ordinal: index + 1 }));
    const pushLater = (message: { text: string; atMs?: number; ordinal: number }): void => {
      // Its own id, and the same shape as the first: the runtime stamps it with the send id of the
      // steer it was, so the panel pairs it with the bubble it showed at send by id.
      items.push({
        type: "userMessage", id: `${run.runId}:request:${message.ordinal}`, text: message.text, phase: "request",
        content: [{ type: "text", text: message.text }],
        ...(message.atMs === undefined ? {} : { atMs: message.atMs }),
      });
    };
    const placeLaterBefore = (answerAt: number | undefined): void => {
      if (answerAt === undefined) return;
      for (let at = 0; at < later.length;) {
        const sentAt = later[at]!.atMs;
        if (sentAt !== undefined && sentAt <= answerAt) pushLater(later.splice(at, 1)[0]!);
        else at += 1;
      }
    };
    answers.forEach((answer, index) => {
      placeLaterBefore(answer.atMs);
      items.push({
        type: "agentMessage", id: `${run.runId}:${index}`, text: answer.text,
        ...(answer.atMs === undefined ? {} : { atMs: answer.atMs }),
        // THE SHARED PREDICATE, the same one `finalAnswer` in cursor-runtime applies to the
        // live stream. Two independent expressions stood here before and came out opposite on
        // an `error` run -- see the note in terminal.ts for what that cost. A failed turn then
        // ends with its own `final_answer` item saying so (`failureItemId`, below).
        // `runTerminal` returns undefined for a run that has not ENDED as well as for one whose
        // status this host cannot name, and both default to `completed` here, matching
        // `turnStatus` above: a turn this host cannot name must not swallow what the worker
        // said. The in-progress half costs nothing -- the relay delivers only a turn that has
        // reached a terminal, so a running turn's items are phased and then not acted on.
        phase: carriesFinalAnswer(runTerminal(run.status) ?? "completed") ? "final_answer" : "response",
      });
    });
    for (const message of later) pushLater(message);
    // Last, after whatever the turn said: the reason it then failed. The live view adds the same
    // sentence under the same id when it settles the turn (see `failureText`).
    if (endedBadly(run.status)) {
      items.push({ type: "agentMessage", id: failureItemId(run.runId), text: runFailureText(run), phase: "final_answer" });
    }
    const startedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
    const completedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? startedAt;
    turns.push({
      id: run.runId, status: turnStatus(run.status), items,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(completedAt === undefined ? {} : { completedAt }),
    });
  }
  return foldContinuations(ordered, turns, continued);
}

// One turn per conversation turn, not per run: a run that continues the turn before it (see
// `isContinuation`) is merged into that turn, under the FIRST run's id -- the id the live view
// re-keys and the trace is asked for by. Its messages are numbered on from the turn's, the same
// way the live view numbers one turn's messages across the drop; the turn ends the way its LAST
// run ended, so a failure line from a run that was then resumed is dropped, and an earlier run's
// messages are re-phased by how the whole turn ended.
function foldContinuations(runs: readonly RunDocument[], built: readonly CursorHistoryTurn[], continued: ReadonlySet<string>): CursorHistoryTurn[] {
  type Item = CursorHistoryTurn["items"][number];
  const folded: Array<{ turn: CursorHistoryTurn; answers: number; later: number; compaction: boolean }> = [];
  runs.forEach((run, index) => {
    const turn = built[index]!;
    const compaction = turn.items.some((item) => item.type === "contextCompaction");
    const head = folded.at(-1);
    if ((!isContinuation(run) && !continued.has(run.runId)) || head === undefined || head.compaction) {
      folded.push({
        turn, compaction,
        answers: turn.items.filter((item) => item.type === "agentMessage" && item.id !== failureItemId(turn.id)).length,
        later: turn.items.filter((item) => item.type === "userMessage" && item.id !== `${turn.id}:request`).length,
      });
      return;
    }
    const id = head.turn.id;
    const phase = carriesFinalAnswer(runTerminal(run.status) ?? "completed") ? "final_answer" : "response";
    const items: Item[] = head.turn.items
      .filter((item) => item.id !== failureItemId(id))
      .map((item) => (item.type === "agentMessage" ? { ...item, phase } : item));
    for (const item of turn.items) {
      if (item.id === `${run.runId}:request`) continue;
      if (item.id === failureItemId(run.runId)) {
        items.push({ ...item, id: failureItemId(id) });
      } else if (item.type === "userMessage") {
        head.later += 1;
        items.push({ ...item, id: `${id}:request:${head.later}` });
      } else {
        items.push({ ...item, id: `${id}:${head.answers}` });
        head.answers += 1;
      }
    }
    head.turn = {
      id, status: turn.status, items,
      ...(head.turn.startedAt === undefined ? {} : { startedAt: head.turn.startedAt }),
      ...(turn.completedAt === undefined ? {} : { completedAt: turn.completedAt }),
    };
  });
  return folded.map((entry) => entry.turn);
}
