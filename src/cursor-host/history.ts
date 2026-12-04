import { AppError } from "../core/errors.ts";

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
  }>;
}

interface RunDocument {
  readonly runId: string;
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
}

export interface LocalAgentStoreLike {
  readonly runs: {
    list(input?: { filter?: { agentId?: string } }): Promise<{ items: readonly RunDocument[] }>;
  };
  readonly runEvents: {
    list(input: { runId: string; limit?: number }): Promise<{ items: ReadonlyArray<{ payload: unknown }> }>;
  };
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
  const value = status.toLowerCase();
  if (value === "cancelled" || value === "canceled") return "interrupted";
  if (value === "running" || value === "queued" || value === "creating"
    || value === "waiting_for_background_work") {
    return "inProgress";
  }
  return "completed";
}

function endedBadly(status: string): boolean {
  const value = status.toLowerCase();
  return value === "error" || value === "expired";
}

// A turn QiYan calls "completed" that carries no answer renders as the owner's question and
// silence. The contract has no "failed" terminal, so the reason has to go into the text — this
// project's rule is success or failure WITH A REASON, and a terminal that renders as nothing is
// exactly the "maybe" it forbids. The store carries one: `LocalAgentRunDocument.error`.
function failureText(run: RunDocument): string {
  const reason = typeof run.error === "string" && run.error.length > 0 ? run.error : undefined;
  if (run.status.toLowerCase() === "expired") {
    return `This turn expired before it finished${reason === undefined ? "" : `: ${reason}`}.`;
  }
  return `This turn failed${reason === undefined ? " without a reported reason" : `: ${reason}`}.`;
}

// The owner's own words for a run, from the first user message in its event stream.
function requestText(events: ReadonlyArray<{ payload: unknown }>): string {
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "object" || message === null) continue;
    const typed = message as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (typed.type !== "user") continue;
    const content = typed.message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) continue;
    const text = content
      .map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""))
      .join("");
    if (text.length > 0) return text;
  }
  return "";
}

// What the worker said. The run's own `result` is preferred: the SDK declares it on both
// `RunResult.result` and `LocalAgentRunDocument.result` as the run's result, beside a separate
// `error` for terminal failure detail — it is the answer, not a summary of the turn (summaries
// are their own `SDKSummaryMessage`). Checked at `@cursor/sdk/dist/esm/run.d.ts:44-50` and
// `store/local-agent-store.d.ts:11-19` rather than assumed. The streamed assistant messages are the fallback, because a run that ended without
// a result still said things, and reporting nothing would be a transcript that lies by omission.
function answerTexts(result: string | null | undefined, events: ReadonlyArray<{ payload: unknown }>): string[] {
  if (typeof result === "string" && result.length > 0) return [result];
  // THE STREAMED PARTS ARE TOKEN-LEVEL DELTAS, NOT MESSAGES. Measured against a real stored run:
  // one short answer arrived as 66 parts -- "No", " personal", " Git", "/de", "velopment". An
  // earlier version pushed each part as its own turn item, so the owner's panel showed 66
  // messages of a word or half a word each and a cancelled turn became a wall of fragments.
  //
  // `"/de"` + `"velopment"` is what settles the question: neither is a snapshot of the answer so
  // far, so they CONCATENATE. Joining them yields the one message the owner actually received,
  // which is also the shape the `result` branch above returns.
  let text = "";
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "object" || message === null) continue;
    const typed = message as { type?: unknown; message?: { content?: unknown } };
    if (typed.type !== "assistant") continue;
    const content = typed.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
        && typeof (part as { text?: unknown }).text === "string") {
        text += (part as { text: string }).text;
      }
    }
  }
  return text.length > 0 ? [text] : [];
}

// A finite, positive epoch value, or nothing. A zero or a null is "the store did not say",
// which must stay absent: the reader downstream treats 0 as "sorts before everything".
function epochMs(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

// Oldest first, which is the order `thread/turns/list` pages over.
export async function readAgentHistory(
  store: LocalAgentStoreLike,
  agentId: string,
  options: { readonly eventLimit?: number } = {},
): Promise<CursorHistoryTurn[]> {
  let runs;
  try {
    runs = (await store.runs.list({ filter: { agentId } })).items;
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
  for (const run of ordered) {
    const events = (await store.runEvents.list({
      runId: run.runId,
      ...(options.eventLimit === undefined ? {} : { limit: options.eventLimit }),
    })).items;
    const request = requestText(events);
    const items: Array<{ type: string; id: string; text: string; phase: string; content?: unknown }> = [];
    if (request.length > 0) {
      // A userMessage carries `content` as typed parts, NOT a bare `text` field: the reader that
      // serves the owner's transcript reads `item.content` for a user message and `item.text`
      // for an agent one, and an item in the wrong shape is dropped without a word.
      items.push({
        type: "userMessage", id: `${run.runId}:request`, text: request, phase: "request",
        content: [{ type: "text", text: request }],
      });
    }
    const answers = answerTexts(run.result, events);
    if (answers.length === 0 && endedBadly(run.status)) answers.push(failureText(run));
    answers.forEach((text, index) => {
      items.push({
        type: "agentMessage", id: `${run.runId}:${index}`, text,
        phase: index === answers.length - 1 ? "final_answer" : "response",
      });
    });
    const startedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
    const completedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? startedAt;
    turns.push({
      id: run.runId, status: turnStatus(run.status), items,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(completedAt === undefined ? {} : { completedAt }),
    });
  }
  return turns;
}
