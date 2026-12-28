import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// QiYan's own record of what it sent each Cursor run, so the owner's half of a conversation never
// depends on Cursor writing it down.
//
// Cursor's store keeps a run's replies but not the prompt that started it (its `request` event
// holds only ids), and the transcript file the history pairs prompts from is not reliable either:
// measured on a long-lived worker, the transcript stopped taking new messages while every turn's
// final checkpoint was being lost ("Turn ended before its stream failed; completing without its
// final checkpoint"), and after a restart the panel showed that worker's replies with none of
// the owner's messages above them. The host is the one process that knows both halves at the
// moment a run starts -- the text it passed to `send` and the run id Cursor answered with -- so it
// writes them here, one JSON line per run.
//
// One file per agent, beside Cursor's own per-project folders. Append-only and tolerant on read:
// a torn last line (the host stopped mid-write) costs that one prompt, never the file.

export interface PromptRecord {
  readonly runId: string;
  readonly text: string;
  readonly atMs?: number;
}

// `<root>/<slug>/qiyan-prompts/<agentId>.jsonl`. `<root>` is `~/.cursor/projects` in production,
// and the slug is the rule the SDK itself applies to a workspace path (see `cursorTranscriptPath`).
// Keyed by the cwd alone, so the writer, which has no store open, and the reader resolve the same
// file.
export function cursorPromptLogPath(input: {
  readonly agentId: string;
  readonly workspaceRef: string;
  readonly root: string;
}): string {
  return join(cursorProjectDir(input.root, input.workspaceRef), "qiyan-prompts", `${input.agentId}.jsonl`);
}

// `<root>/<slug>`: the folder Cursor keeps for one workspace, which also holds its `terminals/`
// records of every command an agent there ran.
export function cursorProjectDir(root: string, workspaceRef: string): string {
  const slug = workspaceRef.replace(/[^a-zA-Z0-9]/gu, "-").replace(/-+/gu, "-").replace(/^-+|-+$/gu, "");
  return join(root, slug);
}

export function defaultPromptLogRoot(): string {
  return join(homedir(), ".cursor", "projects");
}

export async function appendPromptRecord(path: string, record: PromptRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

// Last record wins for a run id: a run is only ever started once, so a second line for it can
// only be a repair written later, and a repair is the better evidence.
export async function readPromptLog(path: string): Promise<Map<string, { text: string; atMs?: number }>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  return parsePromptLog(text);
}

export function parsePromptLog(text: string): Map<string, { text: string; atMs?: number }> {
  const records = new Map<string, { text: string; atMs?: number }>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let entry: unknown;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (typeof entry !== "object" || entry === null) continue;
    const { runId, text: prompt, atMs } = entry as { runId?: unknown; text?: unknown; atMs?: unknown };
    if (typeof runId !== "string" || runId.length === 0 || typeof prompt !== "string") continue;
    records.set(runId, { text: prompt, ...(typeof atMs === "number" && Number.isFinite(atMs) ? { atMs } : {}) });
  }
  return records;
}
