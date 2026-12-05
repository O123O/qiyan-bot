export interface WorkerGoal {
  objective: string;
  status: string;
}

export function selectedWorkerGoal(
  sessions: readonly { nickname: string; goal: WorkerGoal | null }[],
  selected: string | null,
): WorkerGoal | null {
  if (selected === null) return null;
  return sessions.find((session) => session.nickname === selected)?.goal ?? null;
}

export function formatGoalStatus(status: string): string {
  return status.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase();
}

// "2 background tasks", "1 subagent", or both — pluralised, and never showing a zero.
// This is work Claude started for itself; it is shown as a live indicator beside the
// composer rather than as conversation, because the agent reports its result as an
// ordinary turn when it finishes.
export function describeWorkerTasks(tasks: { background: number; subagents: number }): string {
  const parts: string[] = [];
  if (tasks.background > 0) parts.push(`${tasks.background} background task${tasks.background === 1 ? "" : "s"}`);
  if (tasks.subagents > 0) parts.push(`${tasks.subagents} subagent${tasks.subagents === 1 ? "" : "s"}`);
  return `${parts.join(", ")} running`;
}

// The status line's text, as one readable line.
//
// Cursor writes these as markdown with a bold header and a paragraph under it
// ("**Analyzing Mismatch Script**\n\nI'm diving into ..."). The row is a single clamped line
// beside a spinner, not a document, so the markers are stripped and the newlines folded rather
// than rendered -- rendering them would put a heading element in the status bar.
export function plainStatusText(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    // A BLANK line is the break between the header and the body, and earns a separator. A
    // single newline is just the paragraph wrapping, and earns a space -- turning those into
    // separators too chopped one sentence into three.
    .replace(/[ \t]*\n[ \t]*\n[\s]*/gu, " — ")
    .replace(/\s+/gu, " ")
    .trim();
}

// How long ago the worker last said anything. Coarse on purpose: the point is "is it still
// alive", and the gaps that matter are minutes -- measured, the longest between two updates on
// a real turn was 364 seconds.
export function describeAge(atMs: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - atMs) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.round(seconds / 60)}m ago`;
}
