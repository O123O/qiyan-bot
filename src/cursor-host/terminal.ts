// How a Cursor turn ended, and what that means for the messages it carried.
//
// This exists because the question was answered in two places with two different vocabularies
// and the two quietly disagreed. The live stream settles on the SDK's run result ("finished" |
// "error" | "cancelled", normalised by `terminalStatus` in session.ts), while the stored view
// reads `LocalAgentRunDocument.status` ("queued" | "running" | "finished" | "error" |
// "cancelled" | "expired"). Each side had its own expression for "did this turn produce a final
// answer", and on an `error` run they came out opposite: the live path phased every message
// `response` and the relay posted only a warning, while the stored path phased them
// `final_answer` and the relay posted the worker's words as chat messages. Same turn, two
// readings, and whichever path committed first decided what the owner saw.
//
// One predicate, one vocabulary, used by both.

export type CursorTerminal = "completed" | "failed" | "interrupted";

// A turn's final answers are the messages the relay posts to chat.
//
// A FAILED turn has them. That was tried the other way and it was wrong: the relay posts a
// warning only when a turn has no final message AND does not report `completed`, and the
// stored view reports a failed run `completed` (see `turnStatus`). So phasing a failed turn's
// messages `response` meant a turn resolved through the stored path -- a reconcile after
// endpoint loss, an adoption scan, a retry -- told the owner NOTHING: no reason, no warning.
// What a turn said before it failed, and the reason it failed, is exactly what the owner needs.
//
// An INTERRUPTED turn does not. The owner cut it short themselves, so they know; nothing it had
// said yet was offered as the answer.
export function carriesFinalAnswer(terminal: CursorTerminal): boolean {
  return terminal !== "interrupted";
}

// The sentence a failed turn ends with, in both views, under one id (`failureItemId`).
//
// It is added even when the turn said things first. A turn the SDK abandons after repeated stream
// failures has usually streamed an answer -- sometimes several replays of one -- and the owner who
// received those, with no line saying the turn then failed and why, saw a worker that simply
// stopped: a goal still active and nothing running. The reason is the SDK's own text.
export function failureText(reason: string | undefined, expired = false): string {
  // One line, and bounded: it is posted to chat, and an SDK error can be kilobytes of detail.
  const text = reason?.replace(/\s+/gu, " ").trim().replace(/[.\s]+$/u, "");
  const bounded = text !== undefined && text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}\u2026` : text;
  const said = bounded === undefined || bounded.length === 0 ? undefined : bounded;
  if (expired) return `This turn expired before it finished${said === undefined ? "" : `: ${said}`}.`;
  return `This turn failed${said === undefined ? " without a reported reason" : `: ${said}`}.`;
}

const MAX_REASON_CHARS = 500;

// `<turn>:failure`: the stored view writes it under the run id, the live view under the turn id it
// re-keys that run to, so the panel's merge-by-id folds the two into one row.
export function failureItemId(turnId: string): string {
  return `${turnId}:failure`;
}

// THE one mapping from a status string to a terminal, for every spelling either the SDK's run
// result or the local store uses. There were three of these -- here, `terminalStatus` in
// session.ts and `turnStatus` in history.ts -- each with its own default, which is how the
// phase decision came to disagree with itself in the first place. Callers keep their own
// default for an unrecognised value, because they genuinely differ (see each call site), but
// the recognised spellings are decided once.
//
// `undefined` is "this is not a terminal", which covers both a run still in progress and a
// word this host has never seen.
export function runTerminal(status: string): CursorTerminal | undefined {
  const value = status.toLowerCase();
  if (value === "finished" || value === "completed" || value === "success") return "completed";
  if (value === "cancelled" || value === "canceled" || value === "interrupted") return "interrupted";
  if (value === "error" || value === "expired" || value === "failed") return "failed";
  return undefined;
}

// Whether a stored run has ended at all. The store's in-progress spellings, listed rather than
// inferred: `LocalAgentRunStatus` has "queued" and "running", and a run can also be recorded
// mid-flight as creating or waiting on background work.
export function runInProgress(status: string): boolean {
  const value = status.toLowerCase();
  return value === "running" || value === "queued" || value === "creating"
    || value === "waiting_for_background_work";
}
