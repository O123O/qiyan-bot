// How a worker turn ended, and what that means for the messages it carried. Shared by every
// provider whose endpoint builds its own items (Cursor, Pi), so the rule for which turns carry a
// final answer, and the sentence a failed turn ends with, are decided once.
//
// Originally Cursor's (see cursor-host/terminal.ts for the history of why one predicate matters):
// its live stream and its stored view each had their own expression for "did this turn produce a
// final answer", and on an error run they came out opposite.

export type TurnTerminal = "completed" | "failed" | "interrupted";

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
export function carriesFinalAnswer(terminal: TurnTerminal): boolean {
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
