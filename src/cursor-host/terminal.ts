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

// A turn's final answers are the messages the relay posts to chat. Only a turn that actually
// COMPLETED has them: a failed turn is reported by its warning and its reason, and an
// interrupted one was cut short before any message could be called the answer.
export function carriesFinalAnswer(terminal: CursorTerminal): boolean {
  return terminal === "completed";
}

// The store's run status in the same three terms. `undefined` for a run that has not ended --
// a turn still in progress has no terminal, and nothing it has said yet is a final answer.
export function runTerminal(status: string): CursorTerminal | undefined {
  const value = status.toLowerCase();
  if (value === "finished" || value === "completed" || value === "success") return "completed";
  if (value === "cancelled" || value === "canceled" || value === "interrupted") return "interrupted";
  if (value === "error" || value === "expired" || value === "failed") return "failed";
  return undefined;
}
