import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AppError } from "../core/errors.ts";
import { carriesFinalAnswer, failureItemId, failureText, type TurnTerminal } from "../endpoints/turn-terminal.ts";

// A Pi worker's history, read from Pi's own session file (docs/session-format.md).
//
// The file, not a process: a worker whose `pi` was reaped, or that QiYan has just restarted beside,
// still has a readable past, and nothing has to be started to show it. The file is the native record
// -- QiYan stores no copy of a Pi conversation.
//
// Turn boundaries are QiYan's own markers. Pi records messages, not runs, and a steer is a user
// message in the middle of a run, so "a user message starts a turn" would split one turn at every
// steer. The extension appends `custom{customType: TURN_MARKER}` as each run starts: under QiYan's
// turn id for a run QiYan prompted, and under a fresh id with `self: true` for a run mypi started by
// itself (a schedule, a task's end, a goal lap). A turn is everything from one marker to the next.
// That makes a stored turn's id the SAME id its live twin used, durably -- no run-to-turn map that
// dies with the process.

export const TURN_MARKER = "qiyan.turn";
export const SETTLED_ENTRY = "qiyan.settled";
export const STEER_ENTRY = "qiyan.steer";
// mypi's own records (the owner's Pi harness, design §0): its goal, and its scheduled prompts.
export const GOAL_ENTRY = "mypi-goal";
export const SCHEDULE_ENTRY = "mypi-schedule";

export interface PiEntry {
  readonly type: string;
  readonly id?: string;
  readonly parentId?: string | null;
  readonly timestamp?: string;
  readonly customType?: string;
  readonly data?: unknown;
  readonly message?: PiMessage;
  readonly [key: string]: unknown;
}

export interface PiMessage {
  readonly role: string;
  readonly content?: unknown;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly timestamp?: number;
  readonly [key: string]: unknown;
}

export interface PiHistoryItem {
  type: string;
  id: string;
  text: string;
  phase: string;
  content?: unknown;
  atMs?: number;
  // The id the caller sent a user message under, which recovery and the steer-failure check look
  // for (`selectRecoveredSendTurn`). The turn id for a turn's first message; the `qiyan.steer` record
  // for a steer.
  clientId?: string;
  // A visible message mypi wrote itself (a subagent's report, a finished background command, a
  // scheduled prompt): not the owner's, though Pi stores it beside them. Shown as a notice.
  selfStarted?: true;
}

export interface PiHistoryTurn {
  id: string;
  status: "inProgress" | "completed" | "interrupted";
  startedAt?: number;
  completedAt?: number;
  items: PiHistoryItem[];
}

export interface PiGoal {
  goalId: string;
  objective: string;
  status: "active" | "paused" | "blocked" | "complete";
  // mypi's `laps`: the continuation runs so far.
  continuations: number;
  reason?: string;
  updatedAt?: number;
}

// ---- Locating a session ------------------------------------------------------------------------

export function piAgentDir(env: NodeJS.ProcessEnv): string {
  const explicit = env.PI_CODING_AGENT_DIR;
  return explicit && explicit.length > 0 ? explicit : join(homedir(), ".pi", "agent");
}

// Pi's own layout: `--<cwd without its leading separator, separators and colons as dashes>--`.
// Passed to every worker as `--session-dir`, so QiYan finds the file without asking Pi, and the
// owner's `pi --resume` in that project lists the same sessions.
export function sessionDir(agentDir: string, cwd: string): string {
  const slug = cwd.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-");
  return join(agentDir, "sessions", `--${slug}--`);
}

// `<timestamp>_<id>.jsonl`. Undefined when the session has no file yet: Pi writes it at the first
// message, so a worker that has never been sent anything has none.
export async function findSessionFile(dir: string, sessionId: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const suffix = `_${sessionId}.jsonl`;
  const match = names.filter((name) => name.endsWith(suffix)).sort().at(-1);
  return match === undefined ? undefined : join(dir, match);
}

// ---- Reading -----------------------------------------------------------------------------------

// Keyed by path; reused while size and mtime are unchanged. `~/.pi` is on NFS here, and a panel walks
// several pages per load.
//
// Bounded by bytes as well as count: parsed entries hold a few times the file's size, and 64 long
// sessions held at once is not light. The budget is counted in file bytes (so the heap it allows is a
// few times larger); a file larger than the whole budget is parsed for its caller and not kept.
const cache = new Map<string, { size: number; mtimeMs: number; entries: PiEntry[] }>();
const MAX_CACHED = 64;
const MAX_CACHED_BYTES = 16 * 1024 * 1024;
let cachedBytes = 0;

export async function readSessionEntries(path: string): Promise<PiEntry[]> {
  const info = await stat(path);
  const hit = cache.get(path);
  if (hit && hit.size === info.size && hit.mtimeMs === info.mtimeMs) return hit.entries;
  const entries = parseSessionText(await readFile(path, "utf8"));
  const stale = cache.get(path);
  if (stale) { cache.delete(path); cachedBytes -= stale.size; }
  if (info.size > MAX_CACHED_BYTES) return entries;
  cache.set(path, { size: info.size, mtimeMs: info.mtimeMs, entries });
  cachedBytes += info.size;
  while (cache.size > MAX_CACHED || cachedBytes > MAX_CACHED_BYTES) {
    const [oldest, evicted] = cache.entries().next().value!;
    cache.delete(oldest);
    cachedBytes -= evicted.size;
  }
  return entries;
}

// Every line but the header. A line that does not parse is skipped: the last one may be mid-write
// (Pi appends while QiYan reads), and one bad line must not cost the whole transcript.
export function parseSessionText(text: string): PiEntry[] {
  const entries: PiEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (typeof parsed !== "object" || parsed === null) continue;
    const entry = parsed as PiEntry;
    if (typeof entry.type !== "string" || entry.type === "session") continue;
    entries.push(entry);
  }
  return entries;
}

// The branch the session is on: from the last entry back to its root. Pi keeps abandoned branches in
// the same file (`/tree`), and showing them would interleave two conversations. A file with no ids
// (a version-1 session Pi has not migrated on disk) is linear already.
export function activeBranch(entries: readonly PiEntry[]): PiEntry[] {
  if (entries.length === 0 || entries.some((entry) => typeof entry.id !== "string")) return [...entries];
  const byId = new Map(entries.map((entry) => [entry.id!, entry]));
  const path: PiEntry[] = [];
  const seen = new Set<string>();
  let current: PiEntry | undefined = entries.at(-1);
  while (current && !seen.has(current.id!)) {
    seen.add(current.id!);
    path.push(current);
    current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
  }
  return path.reverse();
}

// ---- The split rule, shared with the live view --------------------------------------------------

// The text a message shows: its text blocks joined. Thinking and tool calls are not said to the owner.
export function messageText(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
      && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("");
}

// THE rule both views use to turn a turn's assistant messages into items: one `agentMessage` per
// assistant message that says something, numbered among those that do. The live view (pi-runtime)
// numbers `message_end` events with this same function, and the stored view numbers entries with it,
// so a turn's items carry the same ids whichever view produced them and the panel's merge-by-id folds
// the two. `tests/pi/split-agreement.test.ts` drives one sequence through both.
export function agentItemId(turnId: string, ordinal: number): string {
  return `${turnId}:${ordinal}`;
}

// The other rule both views share: a turn's visible custom messages, numbered among themselves.
export function customItemId(turnId: string, ordinal: number): string {
  return `${turnId}:custom:${ordinal}`;
}

// The owner's messages, numbered within the turn: the prompt, then each steer. A run mypi started has
// no prompt of the owner's, so its first owner message is already a steer.
export function requestItemId(turnId: string, ordinal: number): string {
  return ordinal === 0 ? `${turnId}:request` : `${turnId}:request:${ordinal}`;
}

// What a custom message shows, or nothing: one marked not for display, or with no text, is unseen.
export function visibleCustomText(message: { display?: unknown; content?: unknown }): string {
  return message.display === true ? messageText(message) : "";
}

export function saysSomething(message: { role?: unknown; content?: unknown }): boolean {
  return message.role === "assistant" && messageText(message).length > 0;
}

// How a turn ended, from its last assistant message: Pi's `stopReason` is "stop", "length",
// "toolUse", "error" or "aborted".
export function terminalOf(lastAssistant: PiMessage | undefined, aborted: boolean): TurnTerminal {
  if (aborted || lastAssistant?.stopReason === "aborted") return "interrupted";
  if (lastAssistant?.stopReason === "error") return "failed";
  return "completed";
}

function atMs(entry: PiEntry): number | undefined {
  if (typeof entry.message?.timestamp === "number") return entry.message.timestamp;
  if (typeof entry.timestamp !== "string") return undefined;
  const parsed = Date.parse(entry.timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// ---- Turns -------------------------------------------------------------------------------------

export interface TurnsOptions {
  // The turn the runtime knows to be running right now, if any. The file cannot say: Pi records no
  // run boundary, so a turn whose run is still going looks exactly like one that ended.
  readonly runningTurnId?: string;
}

// The conversation as turns, oldest first.
//
// A turn runs from its marker to its `qiyan.settled` entry. Inside it, a user message is a steer. A
// user message outside any open marked turn -- a session begun in a terminal, or typed there after
// QiYan's last turn ended -- opens a turn of its own, keyed by its entry.
export function turnsOf(entries: readonly PiEntry[], options: TurnsOptions = {}): PiHistoryTurn[] {
  const turns: RawTurn[] = [];
  let current: RawTurn | undefined;
  // Steer ids recorded and not yet given to a user message, FIFO. Dropped when a turn settles: a steer
  // still queued then is either rescued as a turn of its own under its id (its marker answers the
  // record) or withdrawn, and an id carried further would shift every later steer's id by one.
  let steerIds: string[] = [];
  for (const entry of activeBranch(entries)) {
    if (entry.type === "custom" && entry.customType === TURN_MARKER) {
      const turnId = (entry.data as { turnId?: unknown } | undefined)?.turnId;
      if (typeof turnId === "string" && turnId.length > 0) {
        // A steer stranded by a settling run is re-sent as a turn of its own under the steer's id; its
        // record is then answered by this turn, not by the next steer.
        const stranded = steerIds.indexOf(turnId);
        if (stranded >= 0) steerIds.splice(stranded, 1);
        // And nothing is carried into a new turn: a turn cut off by a crash writes no settled entry,
        // and a steer record from it would otherwise name this turn's first steer.
        steerIds = [];
        const marker = entry.data as { self?: unknown };
        current = {
          id: turnId, entries: [], marked: true, settled: undefined, clientIds: new Map(),
          ...(marker.self === true ? { self: true as const } : {}),
        };
        turns.push(current);
      }
      continue;
    }
    if (entry.type === "custom" && entry.customType === SETTLED_ENTRY) {
      const data = entry.data as { turnId?: unknown; aborted?: unknown } | undefined;
      if (current && current.settled === undefined && data?.turnId === current.id) {
        current.settled = { aborted: data.aborted === true };
        steerIds = [];
      }
      continue;
    }
    if (entry.type === "custom" && entry.customType === STEER_ENTRY) {
      const data = entry.data as { clientId?: unknown; cancelled?: unknown } | undefined;
      const clientId = data?.clientId;
      if (typeof clientId !== "string" || clientId.length === 0) continue;
      if (data?.cancelled === true) steerIds = steerIds.filter((id) => id !== clientId);
      else steerIds.push(clientId);
      continue;
    }
    const open = current !== undefined && current.marked && current.settled === undefined;
    if (entry.type === "message" && entry.message?.role === "user" && !open) {
      current = { id: `pi:${entry.id ?? turns.length}`, entries: [], marked: false, settled: undefined, clientIds: new Map() };
      turns.push(current);
    }
    if (!current) continue;
    // In a self turn every user message is a steer: the run began with mypi's message, not the owner's.
    if (entry.type === "message" && entry.message?.role === "user" && (current.self || current.entries.some(isUserMessage))) {
      const clientId = steerIds.shift();
      if (clientId !== undefined) current.clientIds.set(entry, clientId);
    }
    current.entries.push(entry);
  }
  // A marker whose prompt never followed -- the prompt failed, or was an extension command handled
  // without a run -- is not a turn. Read as one, it would be an empty interrupted turn under the
  // caller's id, and recovery of an uncertain send would find it and conclude the send had landed.
  // A self turn has no prompt of the owner's; it is a turn once anything of its run is written.
  // A compaction written while such a marker was current still happened: it goes to the turn kept
  // before it, where compact_session looks for it.
  const kept: RawTurn[] = [];
  for (const turn of turns) {
    if (!turn.marked || turn.id === options.runningTurnId
      || (turn.self ? turn.entries.some(isMessage) : turn.entries.some(isUserMessage))) {
      kept.push(turn);
      continue;
    }
    kept.at(-1)?.entries.push(...turn.entries.filter((entry) => entry.type === "compaction"));
  }
  return kept.map((turn) => buildTurn(turn, turn.id === options.runningTurnId));
}

interface RawTurn {
  id: string;
  entries: PiEntry[];
  marked: boolean;
  settled: { aborted: boolean } | undefined;
  clientIds: Map<PiEntry, string>;
  // A run mypi started by itself.
  self?: true;
}

function isMessage(entry: PiEntry): boolean {
  return entry.type === "message" || entry.type === "custom_message";
}

function isUserMessage(entry: PiEntry): boolean {
  return entry.type === "message" && entry.message?.role === "user";
}

function buildTurn(turn: RawTurn, running: boolean): PiHistoryTurn {
  const turnId = turn.id;
  const items: PiHistoryItem[] = [];
  let ordinal = 0;
  let compactions = 0;
  let requests = 0;
  let customs = 0;
  let lastAssistant: PiMessage | undefined;
  for (const entry of turn.entries) {
    // A message mypi wrote: the one a self run starts with (a scheduled prompt, a task's end), or one
    // delivered into a run (a subagent's report). Seen only when it is meant to be -- a goal lap's
    // prompt and Pi's own prompt updates are hidden. A notice, never the owner's message.
    if (entry.type === "custom_message") {
      const text = visibleCustomText(entry as { display?: unknown; content?: unknown });
      if (text.length === 0) continue;
      const at = atMs(entry);
      items.push({
        type: "userMessage", id: customItemId(turnId, customs), text, phase: "request", content: [{ type: "text", text }],
        selfStarted: true, ...(at === undefined ? {} : { atMs: at }),
      });
      customs += 1;
      continue;
    }
    if (entry.type === "compaction") {
      items.push({ type: "contextCompaction", id: compactionItemId(turnId, compactions), text: "", phase: "response" });
      compactions += 1;
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message;
    if (message.role === "user") {
      const text = messageText(message);
      // A self turn's owner messages are all steers, numbered after its own request. Every owner
      // message is numbered, shown or not (an image-only steer has no text): the live view counts
      // each one it sees, and skipping one here would shift every later steer's id.
      const ordinal = turn.self ? requests + 1 : requests;
      requests += 1;
      if (text.length === 0) continue;
      const id = requestItemId(turnId, ordinal);
      const clientId = ordinal === 0 ? (turn.marked ? turnId : undefined) : turn.clientIds.get(entry);
      const at = atMs(entry);
      // `content` as typed parts: the transcript reader reads a user message's `content`, and drops
      // an item in any other shape without a word.
      items.push({
        type: "userMessage", id, text, phase: "request", content: [{ type: "text", text }],
        ...(at === undefined ? {} : { atMs: at }), ...(clientId === undefined ? {} : { clientId }),
      });
      continue;
    }
    if (message.role !== "assistant") continue;
    lastAssistant = message;
    if (!saysSomething(message)) continue;
    const at = atMs(entry);
    items.push({ type: "agentMessage", id: agentItemId(turnId, ordinal), text: messageText(message), phase: "response", ...(at === undefined ? {} : { atMs: at }) });
    ordinal += 1;
  }
  const times = turn.entries.map(atMs).filter((value): value is number => value !== undefined);
  const base = {
    id: turnId,
    ...(times.length === 0 ? {} : { startedAt: Math.min(...times) }),
  };
  if (running) return { ...base, status: "inProgress", items };
  // A marked turn with no settled record did not end: it was cut off (a crash, a restart) and is
  // interrupted -- never in progress, which would make it the session's active turn forever. A turn
  // from a terminal has no record either way, and is judged by its last message alone.
  const cutOff = turn.marked && turn.settled === undefined;
  const terminal = terminalOf(lastAssistant, cutOff || turn.settled?.aborted === true);
  const phased = carriesFinalAnswer(terminal)
    ? items.map((item) => (item.type === "agentMessage" ? { ...item, phase: "final_answer" } : item))
    : items;
  if (terminal === "failed") {
    phased.push({ type: "agentMessage", id: failureItemId(turnId), text: failureText(lastAssistant?.errorMessage), phase: "final_answer" });
  }
  return {
    ...base,
    // The contract has no failed terminal: a failed turn is a completed one that ended badly, as
    // Cursor's stored view reports it. The failure sentence above is what tells the owner.
    status: terminal === "interrupted" ? "interrupted" : "completed",
    ...(times.length === 0 ? {} : { completedAt: Math.max(...times) }),
    items: phased,
  };
}

// By ordinal within the turn: the live `compaction_end` event carries no entry id to agree on.
export function compactionItemId(turnId: string, ordinal: number): string {
  return `${turnId}:compaction:${ordinal}`;
}

// ---- Trace, goal, sessions ---------------------------------------------------------------------

// One turn's reasoning: the thinking blocks of its assistant messages, in order.
export function traceOf(entries: readonly PiEntry[], turnId: string): Array<{ atMs?: number; text: string }> {
  const turn = turnEntries(entries, turnId);
  const trace: Array<{ atMs?: number; text: string }> = [];
  for (const entry of turn) {
    const content = entry.message?.role === "assistant" ? entry.message.content : undefined;
    if (!Array.isArray(content)) continue;
    const at = atMs(entry);
    for (const part of content) {
      const thinking = (part as { type?: unknown; thinking?: unknown }).type === "thinking" ? (part as { thinking?: unknown }).thinking : undefined;
      if (typeof thinking === "string" && thinking.trim().length > 0) trace.push({ ...(at === undefined ? {} : { atMs: at }), text: thinking });
    }
  }
  return trace;
}

function turnEntries(entries: readonly PiEntry[], turnId: string): PiEntry[] {
  const branch = activeBranch(entries);
  const start = branch.findIndex((entry) => (entry.type === "custom" && entry.customType === TURN_MARKER
    && (entry.data as { turnId?: unknown } | undefined)?.turnId === turnId)
    || (turnId.startsWith("pi:") && entry.id === turnId.slice(3)));
  if (start < 0) return [];
  const end = branch.findIndex((entry, index) => index > start && entry.type === "custom" && entry.customType === TURN_MARKER);
  return branch.slice(start, end < 0 ? undefined : end);
}

// The goal as mypi last recorded it on this branch (mypi reads it from the branch too), or null when
// there is none: a cleared goal is recorded as `{cleared: true}`.
export function goalOf(entries: readonly PiEntry[]): PiGoal | null {
  let goal: PiGoal | null = null;
  for (const entry of activeBranch(entries)) {
    if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY) continue;
    const parsed = parseGoal(entry.data);
    goal = parsed;
  }
  return goal;
}

export function parseGoal(data: unknown): PiGoal | null {
  if (typeof data !== "object" || data === null) return null;
  const value = data as Record<string, unknown>;
  if (value.cleared === true) return null;
  if (typeof value.goalId !== "string" || typeof value.objective !== "string") return null;
  if (value.status !== "active" && value.status !== "paused" && value.status !== "blocked" && value.status !== "complete") return null;
  return {
    goalId: value.goalId,
    objective: value.objective,
    status: value.status,
    continuations: typeof value.laps === "number" ? value.laps : 0,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    ...(typeof value.updatedAt === "number" ? { updatedAt: value.updatedAt } : {}),
  };
}

// Whether the session has a schedule mypi would still act on, so its process must run (design §5).
// Over every entry, as mypi reads them (a schedule belongs to the session, not a branch): the latest
// record per id, made by this session, not removed, and for a recurring one not expired. A one-shot
// that is past due counts: mypi has to run to report that it was missed.
export function hasLiveSchedule(entries: readonly PiEntry[], sessionId: string, now: number): boolean {
  const latest = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== SCHEDULE_ENTRY) continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (!data || data.owner !== sessionId || typeof data.id !== "string") continue;
    latest.set(data.id, data);
  }
  for (const record of latest.values()) {
    if (record.removed === true) continue;
    if (record.recurring === true && typeof record.expiresAt === "number" && record.expiresAt <= now) continue;
    return true;
  }
  return false;
}

export interface PiSessionSummary {
  sessionId: string;
  cwd?: string;
  updatedAt: number;
  preview: string;
}

const HEAD_BYTES = 64 * 1024;

// The sessions a project directory holds, newest first, for adoption. Only each file's head is read:
// the header names the session and its cwd, and the first user message is the preview.
export async function listSessions(dir: string): Promise<PiSessionSummary[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows: PiSessionSummary[] = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const info = await stat(path);
      const handle = await open(path, "r");
      let head: string;
      try {
        const buffer = Buffer.alloc(Math.min(HEAD_BYTES, info.size));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        head = buffer.toString("utf8", 0, bytesRead);
      } finally {
        await handle.close();
      }
      const lines = head.split("\n");
      const header = JSON.parse(lines[0] ?? "{}") as { type?: string; id?: string; cwd?: string };
      if (header.type !== "session" || typeof header.id !== "string") continue;
      const firstUser = parseSessionText(lines.slice(1).join("\n"))
        .find((entry) => entry.type === "message" && entry.message?.role === "user");
      rows.push({
        sessionId: header.id,
        ...(typeof header.cwd === "string" ? { cwd: header.cwd } : {}),
        updatedAt: info.mtimeMs,
        preview: firstUser?.message ? messageText(firstUser.message).slice(0, 200) : "",
      });
    } catch {
      // One unreadable file is skipped, not the listing.
      continue;
    }
  }
  return rows.sort((left, right) => right.updatedAt - left.updatedAt);
}

export function requireSessionFile(path: string | undefined, sessionId: string): string {
  if (path === undefined) throw new AppError("THREAD_NOT_FOUND", `pi session has no file yet: ${sessionId}`);
  return path;
}
