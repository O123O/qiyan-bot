import { randomUUID } from "node:crypto";
import { AppError } from "../core/errors.ts";
import type {
  CursorAgent, CursorFinishedShell, CursorModelSelection, CursorRun, CursorSdk, CursorShellWatch, CursorStreamEvent,
} from "./sdk.ts";
import { runTerminal, type CursorTerminal } from "./terminal.ts";
import { CursorThinking } from "./thinking.ts";

// One Cursor session: an `Agent` plus whichever run is live on it.
//
// Mirrors ClaudeHostSession deliberately. The two providers differ in their SDKs and not in what
// a session IS, so the shapes core sees — accepted, completed, interrupted, with a uuid the
// caller chose — stay the same and the dispatcher above never learns which it has.

type CursorTask = { taskId: string; description?: string; model?: string; startedAt: number };

export type CursorSessionEvent =
  | { type: "session/init"; sessionId: string; at: number; message: Record<string, unknown> }
  // Compaction happened — automatically, or because `summarize()` asked for it. QiYan drives
  // compaction through a tool and needs the boundary to know the command actually took effect.
  | { type: "session/compacted"; sessionId: string; at: number; trigger: string }
  // The live task set after any change, so a consumer never maintains its own counters.
  | { type: "task/set"; sessionId: string; at: number; tasks: CursorTask[] }
  // Background commands, which unlike tasks outlive the turn that started them. Includes finished
  // ones about to wake the worker, so the session never reads idle in between. `held` says their
  // results will wait for the owner's next message.
  | { type: "shell/set"; sessionId: string; at: number; shells: CursorTask[]; held?: true }
  | { type: "session/error"; sessionId: string; at: number; message: string }
  // For the operator's log only (see `LocalCursorHost`): something the session did on its own,
  // such as resuming a turn whose connection dropped. Not an error, and not forwarded as one.
  | { type: "session/notice"; sessionId: string; at: number; message: string }
  | { type: "session/closed"; sessionId: string; at: number }
  // `runId` is Cursor's own id for the run that serves this turn. It is reported so the runtime
  // can tie the turn id QiYan allocated to the id the STORE files the same turn under --
  // without it the two views of one turn are two turns, and the owner's panel shows every
  // answer twice. It is on the ACCEPT as well as the completion because the store files the
  // run as soon as it starts: a history read while the turn is still running returns it, and
  // knowing the id only at completion left that read's half-written answer under the run id,
  // where nothing ever replaced it.
  // `notice` marks a turn this host started itself to report finished background commands. Its
  // `uuid` is the run's own id, and `notice` is what the owner is shown in place of a prompt.
  | { type: "turn/accepted"; sessionId: string; at: number; uuid: string; runId?: string; notice?: string }
  // `failure` is present only when the SDK's RUN RESULT says the run failed -- the same fact the
  // store records, so the live view never claims a failure the stored view would contradict. A
  // turn that ends in an exception (the host lost the stream, say) carries none: the run itself
  // may well have finished. `reason` is the result's `error.message`; `expired` mirrors the
  // stored view's wording for an expired run.
  | { type: "turn/completed"; sessionId: string; at: number; uuid?: string; runId?: string; status: "completed" | "failed" | "interrupted"; result?: Record<string, unknown>; failure?: { reason?: string; expired?: boolean } }
  | { type: "content/assistant"; sessionId: string; at: number; message: Record<string, unknown> }
  // A tool the model ran. Forwarded because it is the ONLY message boundary Cursor gives:
  // the SDK streams token-level deltas with no message id (`SDKAssistantMessage.message` is
  // `{ role, content }` and carries none), so without this the whole turn is one message.
  // Measured on a run that narrates between reads -- three text runs, each ended by a tool:
  //
  //   assistant x12  "Narrating step one, then reading `alpha.txt`."
  //   tool_call      glob     running -> completed
  //   tool_call      read     running -> completed
  //   assistant x8   "Step two: reading beta.txt now."
  //   tool_call      read     running -> completed
  //   assistant x56  "Step three: here are both files..."
  //
  // `status` is the SDK's own: "running" | "completed" | "error" (messages.d.ts:42-55).
  // What the model says it is doing, while it is doing it.
  //
  // This is the stream the Cursor CLI renders as live progress, and dropping it is why a long
  // worker turn read as dead. Measured on a real 26-minute turn: `assistant` text first
  // appeared at +1592 seconds of 1615 -- the model wrote its answer in the last 22 seconds and
  // said nothing on that channel before it -- while `thinking` arrived 89 times, a median of 4
  // seconds apart, from +4s to +1592s. It is not raw reasoning either: it is written as
  // narration with headers ("**Analyzing Mismatch Script** -- diving into ...").
  //
  // Forwarded as a STATUS, not as a message. It is the latest line that matters, not the 89,
  // so nothing downstream keeps a history of it and none of it is ever stored or delivered.
  | { type: "content/thinking"; sessionId: string; at: number; text: string }
  // A user message Cursor took into the run: the owner's steer, or the goal's "continue" note. A
  // message boundary like a tool call. Without it, a worker that answers several steers in a row
  // with no tool call between them writes ONE message -- measured on a goal run: five answers in
  // nine minutes, 25 KB, filed as one reply, so every steer sent while it was written showed
  // above or below all of it depending on which view drew it.
  | { type: "content/user"; sessionId: string; at: number }
  | {
    type: "content/tool";
    sessionId: string;
    at: number;
    callId: string;
    // Optional because the boundary does not need it. The id is what makes a call one call;
    // the name is description, and a frame that omits it is still a tool call that happened.
    name?: string;
    status: string;
  };

export interface CursorSessionStatus {
  sessionId: string;
  activity: "idle" | "working";
  inFlightTurns: string[];
  backgroundTasks: Array<{ taskId: string; kind: "subagent" | "background"; description?: string; startedAt: number }>;
  // Always false, and a fact rather than a placeholder: a Cursor run starts only from a `send`,
  // a `summarize` or a wakeup this host issued, so there is no path by which a turn executes
  // that this host did not start. Claude has one -- a task notification re-invokes the agent --
  // which is why the shared `SessionStatus` carries the field at all.
  unattributedTurn: false;
}

// What a steer did, and where the owner's text will actually run.
export interface CursorSteerResult {
  readonly outcome: "delivered" | "queued" | "resend";
  // Present only for a queued steer whose follow-up run the server named.
  readonly followUpTurnId?: string;
}

export interface CursorSendOptions {
  readonly images?: ReadonlyArray<Record<string, unknown>>;
  // The model to use for this turn: the id plus whatever parameters carry the reasoning effort on
  // THAT model. Built by the host, which holds the catalogue; still being looked up when given as
  // a promise, which is the first part of a turn's start a stop can arrive in.
  readonly model?: CursorModelSelection | Promise<CursorModelSelection | undefined>;
}

export interface CursorSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly model: string;
  readonly apiKey: string;
  readonly mcpServers?: Record<string, unknown>;
  readonly agentId?: string;
  readonly now?: () => number;
  // How long a stop or a close waits for a send that is still starting; see `startedOrGaveUp`.
  readonly startWaitMs?: number;
  // How long a steer still waits for Cursor's answer once its turn has ended; see `steer`.
  readonly steerGraceMs?: number;
  // The waits before each resume of a turn whose connection dropped; see `consume`.
  readonly resumeDelaysMs?: readonly number[];
  // How long an owner's message may wait on a run that sends nothing while no tool call or
  // subagent of it is open, before QiYan stops that run and sends the message as the turn's next
  // run; see `STEER_HANDOFF_MS`. Zero turns it off.
  readonly steerHandoffMs?: number;
  // How long a run must have been silent, with nothing of its own open, when its connection drops
  // for the turn to be continued with `LOST_WAIT_NOTE` rather than resumed; see `LOST_WAIT_MS`.
  readonly lostWaitMs?: number;
  // Told the text of each message that started a run, with the run's id, once Cursor accepts it.
  // Cursor's store keeps the run but not the prompt; see `prompt-log.ts`.
  readonly recordPrompt?: (record: { agentId: string; runId: string; text: string; atMs: number; notice?: true; continues?: true }) => void;
  // Whether the agent's saved conversation holds an active goal; see `GOAL_NOTE`.
  readonly goalActive?: (agentId: string) => Promise<boolean>;
  // How long finished background commands wait before waking the worker; see `WAKE_DELAY_MS`.
  readonly wakeDelayMs?: number;
}

const START_WAIT_MS = 30_000;
// Finished background commands wait this long before waking an idle worker, so commands that end
// together share one turn and an owner's message already on its way can carry them instead.
const WAKE_DELAY_MS = 500;
// How many wakeups in a row may carry the same result. A run that ends without taking it hands
// it back, and without a bound that would start turns forever.
const MAX_WAKES_PER_RESULT = 2;
const TURN_ENDED = Symbol("turn ended");
const STEER_GRACE_MS = 5_000;
// A turn whose connection dropped is resumed after these waits, one per attempt in a row; a
// resumed run that gets further resets the row. `MAX_RESUMES` bounds a turn whose
// connection keeps dropping however much it gets done between drops.
const RESUME_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
const MAX_RESUMES = 20;
// The failures a resume can fix: the stream to Cursor's backend broke. The SDK retries these
// itself first and gives up after a few attempts that saved no step ("Agent turn stopped after
// repeated resume attempts made no progress"), ending the run with the transport's message --
// measured on omniml-a5, about 25 resets a day, `Stream closed with error code
// NGHTTP2_INTERNAL_ERROR`. Anything else (a model error, a usage limit, a bad request) fails the
// turn as before: resuming would only repeat it.
//
// `[aborted] aborted` and "Connection failed repeatedly" are the same failure seen from the other
// end: a stream the far side closed mid-run ("Stream ended without turnEnded"), retried by the SDK
// until its transport budget ran out (`transport_cap`, 10 retries that saved no step). Measured on
// omniml-a5 (2026-12-29), a run waiting in `AwaitShell` was closed 11 times in 7 hours and failed
// in its log. What reaches the run's result is shorter: its error message is the bare innermost
// cause, `aborted` (measured 2026-12-30: the run's terminal status event and the turn's failure
// both said "aborted"), so the bare word is matched whole as well. A run the owner cancels ends
// "cancelled", not in error, so this cannot mistake a stop for a drop.
const DROPPED_CONNECTION = /NGHTTP2_|stream closed|ECONNRESET|socket hang up|repeated resume attempts|connection was interrupted|\[aborted\]|^\s*aborted\s*$|connection failed repeatedly/iu;
// The failures the SDK counts as server errors and gives up on after three retries that saved no
// step, ending the run with the last one's own message. Measured on voice-inp-grok (2027-01-01):
// an upload of the SDK's HTTP/1.1 transport timed out three times and once met HTTP 503 over 47
// minutes, and the turn failed. `unavailable` is the Connect code for HTTP 502, 503 and 504;
// Connect files HTTP 500 and Cloudflare's 52x under `unknown`, so those are matched by their whole
// message. `internal` and other timeouts stay out: they are as often a fault of this one turn. So
// do errors the backend names itself ("PROVIDER_ERROR"), whose result does not say whether they
// were temporary. A failed ALPN negotiation is a network that blocks HTTP/2, and the SDK files a
// bare HTTP 429, a rate limit, under `unavailable` as well.
const UPLOAD_TIMEOUT = /^(?:\[deadline_exceeded\] )?bidi_append_deadline_exceeded\b/u;
// The same timeout when the wrapper sits below the SDK's HTTP/1.1 transport: it ends the stream
// with the bare error before the SDK can word it as above.
const BARE_TIMEOUT = /^(?:\[deadline_exceeded\] )?the operation timed out$/u;
const SERVER_STATUS = /^(?:\[[a-z_]+\] )?HTTP (?:500|50[234]|52[0-4])$/u;
const UNAVAILABLE = /^\[unavailable\](?: |$)/u;
const RATE_LIMITED = /^(?:\[[a-z_]+\] )?HTTP 429$/u;
// Refusals of `resumeTurn` that asking again cannot change, such as a run that saved nothing.
const RESUME_REFUSED = new Set<unknown>(["resume_nothing_saved", "resume_not_interrupted", "resume_missing_last_run", "resume_options_missing"]);

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

// Whether a failed run's turn is worth resuming. `code` is the SDK's `RunError.code`.
// `wrapped`: the wrapper is in the transport. A thrown Connect error carries a numeric code.
function resumable(message: string, code: unknown, wrapped: boolean): boolean {
  if (DROPPED_CONNECTION.test(message) || UPLOAD_TIMEOUT.test(message) || SERVER_STATUS.test(message)) return true;
  const named = typeof code === "string";
  if (wrapped && BARE_TIMEOUT.test(message) && (code === "deadline_exceeded" || (!named && message.startsWith("[")))) return true;
  return (code === "unavailable" || (!named && UNAVAILABLE.test(message))) && !RATE_LIMITED.test(message)
    && !message.includes("ALPN protocol failed to negotiate");
}
// A run can wait in silence, and an owner's message waits with it. Cursor's `AwaitShell` tool
// (the model calls it to wait on a background command, or simply to wait) blocks for as long as
// the model asks -- measured on omniml-a5 (2026-12-28), `block_until_ms: 4500000`, 75 minutes --
// and @cursor/sdk 1.7.0 reports none of it: its stream and its `onDelta` both map an
// `awaitToolCall` to nothing (858.js), so the run yields no event at all, only Cursor's
// keep-alives, which the SDK does not pass on. A steer sent meanwhile is acknowledged and then
// held until the wait ends; on that worker the owner's messages sat for over an hour.
//
// A silent run is therefore not cut: the wait is the model's own decision, and cutting it and
// resuming only starts the same wait again (resumed twice live, twice silent for 20 minutes).
// What is cut is the owner's wait: once a steer has waited this long on a run that sent nothing
// meanwhile, with no tool call or subagent of it open, QiYan stops the run and sends the owner's
// message as the turn's next run -- what the owner did by hand, and what worked. An open tool
// call is a visible wait (a long command, a subagent) and is left to the steer's usual handling.
const STEER_HANDOFF_MS = 5 * 60_000;
// A run whose connection dropped after it had been this silent, with no tool call or subagent of it
// open, was in a wait Cursor does not report (see above), and resuming it starts that wait over:
// the resumed run re-executes the pending `AwaitShell` from zero. Measured on omniml-a5
// (2026-12-29): a 110-minute `AwaitShell` whose stream was closed every 14-73 minutes never
// finished; the SDK reconnected 10 times in 7 hours, each time back into the same wait, and then
// gave up, failing the turn. The silence counted is the longest stretch on one connection: the
// SDK reports "connected" on the first frame of each retry, a keep-alive included, so adding the
// stretches up would read a string of slow failures as a wait. A turn that produced nothing since
// its prompt was sent is resumed instead, since only `resumeTurn` checks that the prompt was
// saved. A lost wait is continued as a new run with `LOST_WAIT_NOTE`,
// which tells the model the wait was lost -- what the owner would otherwise have to do by hand.
const LOST_WAIT_MS = 10 * 60_000;
const LOST_WAIT_NOTE = "[QiYan] The connection to Cursor kept dropping while you waited without output "
  + "(for example in AwaitShell), and each reconnect started that wait over, so the wait was lost. "
  + "Check the state of whatever you were waiting on and continue. Keep each wait under 10 minutes "
  + "and check again as often as needed: a longer wait does not survive a dropped connection.";
// The SDK runs each lap of a goal inside one run. A lap that drops before it saved anything leaves
// the finished lap before it as the last saved state, which `resumeTurn` refuses to resume. Any
// turn starts an active goal again.
const GOAL_NOTE = "[QiYan] The connection to Cursor dropped before the next step of your goal began. "
  + "Your goal is still active. Continue working toward it now.";
const GOAL_CLEAR = /^\s*\/goal clear\b/u;
const isNote = (text: string): boolean => text === LOST_WAIT_NOTE || text === GOAL_NOTE;
// The stream events that show the model at work.
const WORK_EVENTS = new Set<unknown>(["assistant", "thinking", "tool_call", "summary", "task"]);
// How often a run with an owner's message waiting on it is checked for that silence.
const STEER_HANDOFF_POLL_MS = 15_000;

interface WaitingSteer {
  readonly run: CursorRun;
  readonly text: string;
  readonly since: number;
  // Set, synchronously, the moment QiYan decides to stop the run for this message; settles with
  // what became of the message.
  handoff?: Promise<HandoffOutcome>;
  // Handed back by a run that may be ending in a lost wait, and held until `consume` decides.
  reverted?: true;
}

// What became of messages sent another way: a steer result, or an error when Cursor may or may
// not have them.
type HandoffOutcome = CursorSteerResult | AppError;

// The decision to stop a run for the owner's waiting messages; `settle` tells their steers.
interface Handoff {
  readonly texts: readonly string[];
  readonly silentMs: number;
  // Why the run is being replaced: an owner's message waiting on it (`steer`), or a silent wait
  // the connection kept dropping under (`lost-wait`), whose text is `LOST_WAIT_NOTE`.
  // Or a goal whose next lap was lost (`goal`).
  readonly reason: "steer" | "lost-wait" | "goal";
  readonly settle: (outcome: HandoffOutcome) => void;
}

// What one turn has done across the runs that served it.
interface TurnProgress {
  // Tool calls running now. Carried across a resume: Cursor goes on with a call that was running
  // under the same id, usually without announcing it again.
  readonly open: Set<string>;
  // Every call id seen, and those seen ending. A resume can replay both, which is no progress.
  readonly seen: Set<string>;
  readonly ended: Set<string>;
  // Whether the model produced anything since the last prompt was sent.
  worked: boolean;
  // The owner asked in this turn for the goal to end.
  clearsGoal: boolean;
}

// Every ambient Cursor settings layer the SDK knows: project, user, team, mdm, plugins. The SDK
// fails closed when this is omitted, so a worker would run with none of the machine's Cursor
// configuration — no skills, no `AGENTS.md`, no `.cursor/rules/`, no user or plugin settings —
// while `cursor-agent` on the same machine reads all of it. QiYan owns none of that
// configuration and deliberately provides no way to override this: the settings belong in
// Cursor's own config, and this constant exists only to stop the SDK from ignoring them.
export const CURSOR_SETTING_SOURCES: readonly string[] = ["all"];

export class CursorSession {
  private agent: CursorAgent | undefined;
  private run: CursorRun | undefined;
  private activeUuid: string | undefined;
  private closed = false;
  // A send between being accepted and Cursor handing back its run. Requests no longer wait for
  // one another, so a stop or a close can arrive in exactly this window, when there is no run to
  // cancel yet; they wait for this, and the turn counts as in flight while it lasts.
  private starting: { uuid: string; done: Promise<unknown> } | undefined;
  // A stop or close that arrived while a send was starting: the run is cancelled the moment it
  // exists, even if the wait for it gave up first.
  private cancelOnStart = false;
  private readonly accepted = new Set<string>();
  // The live task set, keyed so a repeat report replaces rather than appends. The SDK's task
  // message carries no id of its own, so the key is its text — which is what distinguishes one
  // task from another in the only information the message provides.
  private readonly tasks = new Map<string, CursorTask>();
  private readonly listeners = new Set<(event: CursorSessionEvent) => void>();
  private settling: Promise<void> | undefined;
  // Set by a stop or a close, so a turn whose connection dropped is not resumed after the owner
  // asked it to end; `wakeResume` cuts short the wait before a resume.
  private stopRequested = false;
  private wakeResume: (() => void) | undefined;
  // While a dropped turn waits to be resumed: settles once the resumed run is installed as
  // `run`, or the turn is given up on. A steer waits for it rather than steering the dead run.
  private resuming: Promise<void> | undefined;
  // Set while `drain` reads a run: gives up on that run at once. A stop or a close uses it when the
  // run does not end after being cancelled -- a run that stopped answering may not answer that.
  // Tied to its run, so a stop that arrives late can never give up on the turn after it.
  private abandonRun: { run: CursorRun; abandon: () => void } | undefined;
  // Owner messages steered into a run that has not answered them yet; see `STEER_HANDOFF_MS`.
  private readonly waitingSteers = new Set<WaitingSteer>();
  // How long the run `drain` last read had been silent when it ended, with no tool call or
  // subagent of it open; zero when one was. See `LOST_WAIT_MS`.
  private lastRunQuietMs = 0;
  // When the run being drained started the reconnect it has not recovered from, if any. Silence
  // is measured up to here, not to the run's end: a run that was busy when its network went away
  // was not waiting, however long the SDK then spent retrying before it gave up.
  private reconnectingSince: number | undefined;
  // Where the current stretch of silence began, and the longest one a reconnect ended.
  private quietFrom = 0;
  private longestQuietMs = 0;
  // Whether the run being drained would be continued as a lost wait if it dropped now.
  private lostWaitNow: { run: CursorRun; check: () => boolean } | undefined;
  private progress: TurnProgress | undefined;
  // Settles when the CURRENT run's stream ends -- which, for a turn that is then resumed, is
  // well before the turn does. What a steer's "the turn ended" grace counts from.
  private runEnded: Promise<void> | undefined;
  // Present when the SDK can watch background commands. Kept apart from `tasks`: those end with
  // their run and hold off a steer handoff, and these do neither.
  private shells: CursorShellWatch | undefined;
  private shownShells = "[]";
  private wakeTimer: ReturnType<typeof setTimeout> | undefined;
  // A wakeup between being asked for and Cursor handing back its run. `starting` holds it too.
  private waking: Promise<void> | undefined;
  // What that wakeup carries, still counted as background work until its turn exists.
  private wakingFor: readonly CursorFinishedShell[] = [];
  // The turn in flight, when a wakeup started it.
  private wakeUuid: string | undefined;
  // Set by a turn that was stopped or failed, and cleared by the owner's next message. Until
  // then finished commands wait, and that message carries them.
  private wakesHeld = false;
  private wakeRefusals = 0;
  private wakeRepeats = 0;
  private lastWoken: ReadonlySet<string> = new Set();
  private compacting = 0;
  private stoppingShells = false;
  // The selection the owner's last turn ran on, which a wakeup keeps.
  private lastModel: CursorModelSelection | undefined;

  constructor(private readonly sdk: CursorSdk, private readonly options: CursorSessionOptions) {}

  private get now(): number { return (this.options.now ?? Date.now)(); }

  private get wrapped(): boolean {
    try { return this.sdk.subagents?.active === true; } catch { return false; }
  }

  private quietMs(): number {
    return Math.max(this.longestQuietMs, (this.reconnectingSince ?? this.now) - this.quietFrom);
  }

  subscribe(listener: (event: CursorSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // `resume` reopens an existing agent rather than forking one, so a worker that QiYan restarts
  // continues its own conversation instead of starting a second one beside it.
  async open(): Promise<CursorSessionStatus> {
    if (this.agent) return this.status();
    // Passed identically to create and resume. The SDK does not persist these with the agent
    // ("Not persisted. Pass it again on `Agent.resume`"), so a resume that omitted them would
    // reopen the conversation with different ambient context and different tools than the turn
    // that created it — a difference nothing downstream could observe.
    // The reconnects of whatever run is being drained; see `reconnectingSince`.
    const local = {
      cwd: this.options.cwd, settingSources: CURSOR_SETTING_SOURCES,
      onConnectionStateChange: (state: { state: string }) => {
        if (state.state === "reconnecting" && this.reconnectingSince === undefined) {
          this.longestQuietMs = this.quietMs();
          this.reconnectingSince = this.now;
        } else if (state.state === "connected" && this.reconnectingSince !== undefined) {
          this.reconnectingSince = undefined;
          this.quietFrom = this.now;
        }
      },
    };
    // Inline, per session. The alternative is writing `.cursor/mcp.json` into the user's own
    // repository, which is not QiYan's file to create.
    const mcp = this.options.mcpServers ? { mcpServers: this.options.mcpServers } : {};
    this.agent = this.options.agentId === undefined
      ? await this.sdk.Agent.create({
        apiKey: this.options.apiKey,
        // Required for a local agent, not optional: the SDK refuses to pick one.
        model: { id: this.options.model },
        local,
        ...mcp,
      })
      // `model` is passed on resume as well, and it is not optional there either. The SDK
      // refuses a local agent that has no explicit model, and a resume that omitted it left the
      // agent able to run a turn -- `send` carries its own model -- while every call that has
      // no model of its own threw "Local SDK agents require an explicit `model`". `summarize()`
      // is such a call, which is why compaction failed on every worker QiYan had restarted and
      // on no worker it had just created.
      : await this.sdk.Agent.resume(this.options.agentId, {
        apiKey: this.options.apiKey,
        model: { id: this.options.model },
        local,
        ...mcp,
      });
    if (!this.closed) {
      try { this.shells = this.sdk.backgroundShells?.watch(this.agent, () => { this.shellsChanged(); }); }
      catch { this.shells = undefined; }
      this.shellsChanged();
    }
    this.emit({ type: "session/init", sessionId: this.options.sessionId, at: this.now, message: { agentId: this.agent.agentId, cwd: this.options.cwd, model: this.options.model } });
    return this.status();
  }

  get agentId(): string | undefined { return this.agent?.agentId; }

  // The model this session was opened on. A turn that sets an effort without naming a model
  // applies it to this one, since an effort with no model to attach to cannot be resolved.
  get model(): string { return this.options.model; }

  // False when this uuid was already accepted, so a retry after an ambiguous transport failure
  // reports "already accepted" instead of queueing a second turn.
  // `options` carries what the SDK's own send takes beyond the text: images, which is how an
  // attachment reaches the agent, and a model, which `send({ model })` applies to THIS turn and
  // the agent keeps afterwards.
  async send(uuid: string, text: string, options: CursorSendOptions = {}): Promise<boolean> {
    // A wakeup still starting either becomes the turn this send is refused for, or leaves the way free.
    if (this.waking) await this.waking;
    if (this.closed) throw new AppError("SESSION_DETACHED", `cursor session is closed: ${this.options.sessionId}`);
    if (this.accepted.has(uuid)) return false;
    const agent = this.agent;
    if (!agent) throw new AppError("UNKNOWN_SESSION", `cursor session is not open: ${this.options.sessionId}`);
    if (this.run) throw new AppError("SESSION_BUSY", `cursor session has a turn in flight: ${this.options.sessionId}`);
    this.accepted.add(uuid);
    this.stopRequested = false;
    // The moment the owner's message left, not when Cursor answered: the answer can come after the
    // run's first events, and the history orders the message by this.
    const sentAt = this.now;
    const images = options.images ?? [];
    const message: string | { text: string; images?: ReadonlyArray<Record<string, unknown>> } =
      images.length > 0 ? { text, images } : text;
    const started = (async () => {
      let model: CursorModelSelection | undefined;
      // A lookup that fails sent nothing, so the same message may be tried again.
      try { model = await options.model; } catch (error) { this.accepted.delete(uuid); throw error; }
      const run = model === undefined ? await agent.send(message) : await agent.send(message, { model });
      if (model !== undefined) this.lastModel = model;
      return run;
    })();
    this.starting = { uuid, done: started };
    let run: CursorRun;
    let cancel: boolean;
    try { run = await started; } catch (error) {
      // The message that would have carried finished commands was not sent, so they wake the
      // worker after all, unless the owner asked for a stop meanwhile.
      this.starting = undefined;
      if (this.cancelOnStart && this.shells) this.wakesHeld = true;
      this.shellsChanged();
      throw error;
    } finally {
      this.starting = undefined;
      cancel = this.cancelOnStart;
      this.cancelOnStart = false;
    }
    this.run = run;
    this.wakesHeld = false;
    this.wakeRefusals = 0;
    this.wakeRepeats = 0;
    this.lastWoken = new Set();
    if (cancel) void run.cancel().catch(() => undefined);
    this.activeUuid = uuid;
    if (run.id) this.options.recordPrompt?.({ agentId: agent.agentId, runId: run.id, text, atMs: sentAt });
    this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, ...(run.id ? { runId: run.id } : {}) });
    this.settling = this.consume(run, uuid, text);
    this.shellsChanged();
    return true;
  }

  // ---- Background commands --------------------------------------------------------------------

  private liveShells(): CursorTask[] {
    if (!this.shells || this.closed) return [];
    const { running, finished } = this.shells.state();
    const view = (shell: { id: string; title: string }, startedAt: number): CursorTask =>
      ({ taskId: `shell:${shell.id}`, startedAt, ...(shell.title ? { description: shell.title } : {}) });
    return [
      ...running.map((shell) => view(shell, shell.startedAt)),
      ...(this.wakesHeld ? [] : [...this.wakingFor.filter((shell) => !finished.some((other) => other.id === shell.id)), ...finished]
        .map((shell) => view(shell, this.now))),
    ];
  }

  private shellsChanged(): void {
    if (!this.shells) return;
    const shells = this.liveShells();
    const held = this.wakesHeld && shells.length > 0;
    const shown = JSON.stringify([...shells.map((shell) => [shell.taskId, shell.description]), ...(held ? ["held"] : [])]);
    if (shown !== this.shownShells) {
      this.shownShells = shown;
      this.emit({ type: "shell/set", sessionId: this.options.sessionId, at: this.now, shells, ...(held ? { held: true as const } : {}) });
    }
    this.armWake();
  }

  private canWake(): boolean {
    return this.shells !== undefined && !this.closed && !this.wakesHeld && !this.stoppingShells
      && !this.run && !this.starting && !this.waking && this.compacting === 0
      && this.shells.state().finished.length > 0;
  }

  private armWake(): void {
    if (this.wakeTimer !== undefined || !this.canWake()) return;
    const delays = this.options.resumeDelaysMs ?? RESUME_DELAYS_MS;
    const delay = this.wakeRefusals > 0 ? delays[this.wakeRefusals - 1] ?? 0 : this.options.wakeDelayMs ?? WAKE_DELAY_MS;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      if (this.canWake()) void this.wake();
    }, delay);
    this.wakeTimer.unref?.();
  }

  private holdWakes(why: string): void {
    this.wakesHeld = true;
    this.emit({
      type: "session/notice", sessionId: this.options.sessionId, at: this.now,
      message: `${why}; finished background commands will be reported with the next message`,
    });
  }

  // Starts a turn that tells the worker which background commands finished. Never rejects.
  private async wake(): Promise<void> {
    const shells = this.shells;
    const agent = this.agent;
    if (!shells || !agent) return;
    this.wakingFor = shells.state().finished;
    const pending = this.wakingFor.map((shell) => `${shell.id}\u0000${shell.title}`);
    this.wakeRepeats = pending.every((key) => this.lastWoken.has(key)) ? this.wakeRepeats + 1 : 0;
    if (this.wakeRepeats >= MAX_WAKES_PER_RESULT) {
      this.wakingFor = [];
      this.holdWakes("Cursor did not take the results of finished background commands");
      this.shellsChanged();
      return;
    }
    const sentAt = this.now;
    let done!: () => void;
    this.waking = new Promise<void>((resolve) => { done = resolve; });
    // Named before the run exists only for `status`; the turn itself takes the run's id.
    this.starting = { uuid: randomUUID(), done: this.waking };
    let delivery: Awaited<ReturnType<CursorShellWatch["deliver"]>>;
    try {
      delivery = await (this.lastModel === undefined ? shells.deliver() : shells.deliver({ model: this.lastModel }));
      this.wakeRefusals = 0;
    } catch (error) {
      this.wakeRepeats = Math.max(0, this.wakeRepeats - 1);
      this.wakeRefusals += 1;
      if (this.wakeRefusals > (this.options.resumeDelaysMs ?? RESUME_DELAYS_MS).length) {
        this.holdWakes(`Cursor did not start a turn (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const cancel = this.cancelOnStart || this.closed;
    this.cancelOnStart = false;
    this.starting = undefined;
    this.waking = undefined;
    this.wakingFor = [];
    if (delivery) {
      const { run, finished } = delivery;
      const uuid = run.id || randomUUID();
      const notice = shellNotice(finished);
      this.lastWoken = new Set(pending);
      this.stopRequested = cancel;
      this.run = run;
      this.activeUuid = uuid;
      this.wakeUuid = uuid;
      if (cancel) void run.cancel().catch(() => undefined);
      if (run.id) this.options.recordPrompt?.({ agentId: agent.agentId, runId: run.id, text: notice, atMs: sentAt, notice: true });
      this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, ...(run.id ? { runId: run.id } : {}), notice });
      this.settling = this.consume(run, uuid);
    } else if (cancel) {
      this.wakesHeld = true;
    }
    done();
    this.shellsChanged();
  }

  // Ends the background commands and drops results not yet reported. A wakeup that began while
  // the request was on its way is ended too: the owner asked for this work to stop.
  async stopBackgroundWork(): Promise<{ stopped: number; remaining: number }> {
    const shells = this.shells;
    if (!shells) throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor SDK cannot watch or stop background commands");
    this.stoppingShells = true;
    try {
      const pending = this.wakesHeld ? 0 : shells.state().finished.length;
      const { stopped, remaining } = await shells.stop();
      let woken = 0;
      if (this.waking || (this.wakeUuid !== undefined && this.wakeUuid === this.activeUuid)) {
        await this.interrupt();
        woken = 1;
      }
      return { stopped: stopped + pending + woken, remaining };
    } finally {
      this.stoppingShells = false;
      this.shellsChanged();
    }
  }

  // Normalised to the three things the CALLER has to do, because that is what the outcome is
  // for: "delivered" (the turn has it, or the server queued it — either way ownership has
  // transferred and nothing more is sent) or "resend" (the SDK did not take it).
  // Three outcomes, kept distinct all the way out. "delivered" means the RUNNING turn has the
  // text; "queued" means the server took ownership but will run it as a SEPARATE follow-up, so
  // nothing may attribute it to the turn in flight; "resend" leaves ownership with the caller.
  //
  // A queued outcome carries the follow-up's own run when the server names it -- the SDK says
  // "`run` is the run that follow-up starts, absent when the server does not name it"
  // (`@cursor/sdk/dist/esm/run.d.ts:9-28`). Carrying it up is what lets a caller attribute the
  // owner's text to the turn that will actually contain it instead of to the one in flight.
  async steer(text: string): Promise<CursorSteerResult> {
    // A steer is not queued behind the send that starts a turn (see `bin.ts`), and QiYan counts a
    // turn as running from the moment it asks for it -- so one can arrive while Cursor is still
    // handing back the run. It waits for that rather than finding no turn. Steers that arrive
    // together wait on the same promise and resume in the order they came.
    if (!this.run && this.starting) await this.starting.done.catch(() => undefined);
    if (this.resuming) await this.resuming;
    const run = this.run;
    if (!run) throw new AppError("SESSION_IDLE", `cursor session has no turn to steer: ${this.options.sessionId}`);
    // `Run.steer` is OPTIONAL on the SDK's own interface (`run.d.ts:71`), with `supports()` to
    // ask. A run that cannot be steered is refused by name rather than by TypeError.
    if (typeof run.steer !== "function") {
      throw new AppError("UNSUPPORTED_CAPABILITY",
        `this cursor run cannot be steered: ${this.options.sessionId}`);
    }
    // Waits as long as the turn runs. Cursor answers a steer only once the turn reaches a point
    // where it can take the text -- measured: a steer sent during a six-minute `task` subagent was
    // answered when the subagent finished -- so any fixed limit here turned a message Cursor had
    // queued into a reported failure, and the owner's resend arrived as a duplicate. A turn whose
    // stream has died never answers, and never ends on its own either; a stop ends it, and with
    // it this wait. Ending the turn is the bound, not a clock.
    //
    // After the turn ends the answer gets a short grace to arrive; past that it is uncertain,
    // not failed: the server may still have taken the text.
    //
    // One exception: a run that has said nothing at all, with nothing of its own open, for
    // `STEER_HANDOFF_MS` while this waits is in a wait Cursor does not report, and is stopped so
    // this message can start the turn's next run (`drain`, `handOff`). Its answer is then theirs.
    const sentAt = this.now;
    const waiting: WaitingSteer = { run, text, since: sentAt };
    this.waitingSteers.add(waiting);
    if (this.progress && GOAL_CLEAR.test(text)) this.progress.clearsGoal = true;
    const ended = (this.runEnded ?? this.settling ?? Promise.resolve()).catch(() => undefined);
    const answer = run.steer(text).then(async (value) => {
      // The SDK hands back the steers it holds just before it reports how the run ended. If that
      // end is a lost wait, the message goes with the note, so it waits here for the decision.
      if (value === "revert_to_followup" && !waiting.handoff && this.lostWaitNow?.run === run && this.lostWaitNow.check()) {
        waiting.reverted = true;
        await within(ended, this.options.steerGraceMs ?? STEER_GRACE_MS);
      }
      return { value };
    }, (error: unknown) => ({ error }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The run's own end, not the turn's: a steer into a run whose connection then dropped was
    // never answered by that run, and the resumed one does not know about it.
    const turnEnded = ended.then(() => new Promise<typeof TURN_ENDED>((resolve) => {
      if (waiting.handoff) { resolve(TURN_ENDED); return; }
      timer = setTimeout(() => resolve(TURN_ENDED), this.options.steerGraceMs ?? STEER_GRACE_MS);
      timer.unref?.();
    }));
    const settled = await Promise.race([answer, turnEnded]).finally(() => {
      clearTimeout(timer);
      this.waitingSteers.delete(waiting);
    });
    // Decided for it: whatever the stopped run answers (the SDK reverts every pending steer when a
    // run is cancelled) is not what happened to the message.
    if (waiting.handoff) {
      const handedOff = await waiting.handoff;
      if (handedOff instanceof AppError) throw handedOff;
      return handedOff;
    }
    if (settled === TURN_ENDED) {
      throw new AppError("OPERATION_UNCERTAIN",
        "the turn ended before Cursor confirmed the message; if it does not appear, send it again");
    }
    if ("error" in settled) throw settled.error;
    const outcome = settled.value;
    if (outcome === "complete_delivered") return { outcome: "delivered" };
    if (outcome === "revert_to_followup") return { outcome: "resend" };
    // The object form. Checking it as a string would take the wrong branch silently.
    if (typeof outcome === "object" && outcome !== null && outcome.outcome === "queued") {
      const followUp = (outcome.run as { id?: unknown } | undefined)?.id;
      // Queued as a run of its own: that run starts with this text, which its stream will not
      // record, so it is written down like any prompt that starts a run.
      const agentId = this.agent?.agentId;
      if (typeof followUp === "string" && followUp.length > 0 && agentId !== undefined) {
        this.options.recordPrompt?.({ agentId, runId: followUp, text, atMs: sentAt });
      }
      return {
        outcome: "queued",
        ...(typeof followUp === "string" && followUp.length > 0 ? { followUpTurnId: followUp } : {}),
      };
    }
    throw new AppError("OPERATION_UNCERTAIN",
      `cursor returned an unrecognised steer outcome: ${JSON.stringify(outcome)}`);
  }

  // Waits, bounded, for a send that is still starting, and marks its run to be cancelled when it
  // arrives. A send Cursor never answers must not make a stop or a close wait forever.
  private async startedOrGaveUp(): Promise<void> {
    const starting = this.starting;
    if (!starting) return;
    this.cancelOnStart = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      starting.done.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, this.options.startWaitMs ?? START_WAIT_MS); }),
    ]).finally(() => clearTimeout(timer));
  }

  async interrupt(): Promise<void> {
    this.stopRequested = true;
    this.wakeResume?.();
    await this.startedOrGaveUp();
    const run = this.run;
    if (!run) return;
    await this.cancelBounded(run);
  }

  // Cancels the run and waits for its turn to settle, each for at most `startWaitMs`; a run that
  // has not ended by then is abandoned, which settles the turn as interrupted.
  private async cancelBounded(run: CursorRun): Promise<void> {
    const wait = this.options.startWaitMs ?? START_WAIT_MS;
    // Captured first: by the time the cancel answers, a new turn may have its own.
    const settling = this.settling;
    await within(run.cancel().catch(() => undefined), wait);
    if (!settling) return;
    if (await within(settling.then(() => true, () => true), wait) === undefined) {
      if (this.abandonRun?.run === run) this.abandonRun.abandon();
      await settling.catch(() => undefined);
    }
  }

  status(): CursorSessionStatus {
    return {
      sessionId: this.options.sessionId,
      activity: this.run || this.starting ? "working" : "idle",
      inFlightTurns: this.activeUuid ? [this.activeUuid] : this.starting ? [this.starting.uuid] : [],
      unattributedTurn: false,
      // Reported as "subagent" because that is what a Cursor task is — a `Task` child with its
      // own session. QiYan's two kinds exist because the Web UI reports them separately.
      backgroundTasks: [
        ...[...this.tasks.values()].map((task) => ({ kind: "subagent" as const, ...task })),
        ...this.liveShells().map((shell) => ({ kind: "background" as const, ...shell })),
      ],
    };
  }

  // The manual half of compaction, which is the CLI's `/summarize`. The automatic half arrives
  // through the same `summary` message and needs no caller.
  async compact(): Promise<void> {
    const agent = this.agent;
    if (!agent) throw new AppError("UNKNOWN_SESSION", `cursor session is not open: ${this.options.sessionId}`);
    if (this.run || this.waking) throw new AppError("SESSION_BUSY", `cursor session has a turn in flight: ${this.options.sessionId}`);
    this.compacting += 1;
    try {
      const run = await agent.summarize();
      // Drained so the summary message is seen and projected before this returns: the caller is
      // waiting for evidence that compaction actually happened, not for the request to be sent.
      const thinking = this.liveThinking();
      for await (const event of run.stream()) this.project(event, thinking);
      thinking.finish();
      await run.wait();
    } finally {
      this.compacting -= 1;
      this.armWake();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.wakeResume?.();
    await this.startedOrGaveUp();
    // Cancel before waiting: an uncancelled run settles on its own schedule, and a close that
    // waited for it would be unbounded. The turn settles as interrupted either way, which is
    // what a caller waiting on it has to be told.
    if (this.run) await this.cancelBounded(this.run);
    await this.settling?.catch(() => undefined);
    try { this.shells?.close(); } catch { /* the session is going away either way */ }
    this.emit({ type: "session/closed", sessionId: this.options.sessionId, at: this.now });
    this.listeners.clear();
  }

  // Drains the run's event stream and settles the turn exactly once, whatever the stream does.
  // A turn that ends without a terminal event is reported as failed rather than left in flight:
  // core is waiting on it, and "no answer" is not a state it can reconcile.
  //
  // A run that failed because its connection to Cursor dropped is not the end of the turn: the
  // agent resumes it from its last saved step (`resumeTurn`), as a new run under the same turn,
  // and this keeps draining until a run ends for another reason. A stop or a close ends that.
  private async consume(first: CursorRun, uuid: string, prompt = ""): Promise<void> {
    let run = first;
    const progress: TurnProgress = { open: new Set(), seen: new Set(), ended: new Set(), worked: false, clearsGoal: GOAL_CLEAR.test(prompt) };
    this.progress = progress;
    let status: "completed" | "failed" | "interrupted" = "failed";
    let result: Record<string, unknown> | undefined;
    let failure: { reason?: string; expired?: boolean } | undefined;
    let inARow = 0;
    let total = 0;
    try {
      let thrown: string | undefined;
      for (;;) {
        let dropped: string | undefined;
        let handoff: Handoff | undefined;
        let streamed = false;
        let endRun!: () => void;
        this.runEnded = new Promise<void>((resolve) => { endRun = resolve; });
        try {
          const drained = await this.drain(run, progress, total < MAX_RESUMES, () => { streamed = true; });
          if ("abandoned" in drained) {
            // Given up on after a stop or close whose cancel the run did not answer; see
            // `cancelBounded`. That is the owner's stop, not a failure.
            status = this.closed || this.stopRequested ? "interrupted" : "failed";
            result = undefined;
            failure = undefined;
          } else if ("handoff" in drained) {
            handoff = drained.handoff;
            status = "interrupted";
            result = undefined;
            failure = undefined;
          } else {
            const outcome = drained.outcome;
            result = outcome as Record<string, unknown>;
            status = terminalStatus(outcome.status);
            failure = undefined;
            if (status === "failed") {
              const message = outcome.error?.message;
              failure = {
                ...(typeof message === "string" && message.length > 0 ? { reason: message } : {}),
                ...(typeof outcome.status === "string" && outcome.status.toLowerCase() === "expired" ? { expired: true } : {}),
              };
              if (typeof message === "string" && resumable(message, outcome.error?.code, this.wrapped)) dropped = message;
            }
          }
        } catch (error) {
          status = this.closed ? "interrupted" : "failed";
          result = undefined;
          failure = undefined;
          thrown = error instanceof Error ? error.message : String(error);
          if (resumable(thrown, errorCode(error), this.wrapped)) dropped = thrown;
        }
        // Decided before `endRun`: a steer still waiting on this run looks for its handoff the
        // moment the run ends, and must find it.
        if (dropped !== undefined && this.lastRunQuietMs >= (this.options.lostWaitMs ?? LOST_WAIT_MS) && total < MAX_RESUMES
          && !this.closed && !this.stopRequested) {
          // Not resumed: that would start the lost wait over. See `LOST_WAIT_MS`. An owner's
          // message still waiting on the run goes with the note, as a steer handoff's would.
          total += 1;
          const waiting = [...this.waitingSteers].filter((steer) => steer.run === run && steer.handoff === undefined);
          let settle!: (outcome: HandoffOutcome) => void;
          const decided = new Promise<HandoffOutcome>((done) => { settle = done; });
          for (const steer of waiting) steer.handoff = decided;
          handoff = {
            texts: [LOST_WAIT_NOTE, ...waiting.map((steer) => steer.text)],
            silentMs: this.lastRunQuietMs, reason: "lost-wait", settle,
          };
        }
        endRun();
        if (streamed && run !== first) inARow = 0;
        let next: { run: CursorRun; inARow: number; total: number; sent?: true } | undefined;
        if (dropped !== undefined || handoff !== undefined) {
          let resumed!: () => void;
          this.resuming = new Promise<void>((resolve) => { resumed = resolve; });
          try {
            if (handoff !== undefined) {
              const sent = await this.handOff(run, uuid, handoff);
              if (sent) next = { run: sent, inARow: 0, total, sent: true };
            } else {
              next = await this.resumeDropped(run, uuid, dropped!, inARow, total, progress);
            }
          } finally {
            // Given up: no run is left to steer, so a waiting steer finds the turn idle.
            if (!next) this.run = undefined;
            this.resuming = undefined;
            resumed();
          }
        }
        if (!next) {
          // Ended by the owner while waiting to resume: that is a stop, not a failure.
          if ((dropped !== undefined || handoff !== undefined) && (this.closed || this.stopRequested)) {
            status = "interrupted";
            failure = undefined;
          } else if (handoff !== undefined) {
            status = "failed";
            failure = {
              reason: handoff.reason === "steer"
                ? "Cursor did not confirm a run with the owner's message after QiYan stopped a silent wait"
                : `Cursor did not start a run to continue the turn after its connection kept dropping during a silent wait (${dropped})`,
            };
          } else if (thrown !== undefined) {
            this.emit({ type: "session/error", sessionId: this.options.sessionId, at: this.now, message: thrown });
          }
          break;
        }
        // A new prompt starts over. The stopped run's calls and subagents ended with it, and their
        // "completed" frames will never come; one left open would hold off every later handoff.
        if (next.sent) {
          progress.open.clear();
          progress.worked = false;
        }
        if (next.sent && this.tasks.size > 0) {
          this.tasks.clear();
          this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [] });
        }
        thrown = undefined;
        inARow = next.inARow;
        total = next.total;
        run = next.run;
      }
    } finally {
      this.run = undefined;
      this.progress = undefined;
      this.lostWaitNow = undefined;
      this.activeUuid = undefined;
      this.wakeUuid = undefined;
      // A worker the owner stopped stays stopped, and one that failed would likely fail again.
      // Published before the terminal, so the status that follows it is already right.
      if (this.shells) {
        if (status !== "completed" || this.stopRequested) this.wakesHeld = true;
        this.shellsChanged();
      }
      // A `Task` child is spawned inside its parent's run, so it cannot outlive it. Clearing
      // here is what keeps a dropped "completed" message from leaving a task live forever —
      // which would make the session permanently unswappable.
      if (this.tasks.size > 0) {
        this.tasks.clear();
        this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [] });
      }
      this.emit({
        type: "turn/completed", sessionId: this.options.sessionId, at: this.now, uuid, status,
        ...(run.id ? { runId: run.id } : {}),
        ...(result === undefined ? {} : { result }),
        ...(failure === undefined ? {} : { failure }),
      });
    }
  }

  // Stops a run that kept an owner's message waiting in silence (`STEER_HANDOFF_MS`) and sends the
  // waiting messages as the turn's next run. Returns that run, installed as the turn's run, or
  // nothing when the turn ends here: the owner stopped it, or Cursor would not start the run.
  // Each waiting steer is told what became of its message either way.
  //
  // The stopped run is waited for first, bounded: Cursor refuses a new run as busy while the
  // stopped one is still saving. A refusal is tried again after the resume waits; a send that does not
  // answer in time is not, since Cursor may have taken the text.
  private async handOff(stoppedRun: CursorRun, uuid: string, handoff: Handoff): Promise<CursorRun | undefined> {
    const agent = this.agent;
    const text = handoff.texts.join("\n\n");
    const minutes = Math.max(1, Math.round(handoff.silentMs / 60_000));
    const startWait = this.options.startWaitMs ?? START_WAIT_MS;
    const stopping = (): boolean => this.closed || this.stopRequested;
    const stopped = new Promise<"stopped">((resolve) => { this.wakeResume = () => resolve("stopped"); });
    let outcome: HandoffOutcome = { outcome: "resend" };
    try {
      this.emit({
        type: "session/notice", sessionId: this.options.sessionId, at: this.now,
        message: handoff.reason === "goal"
          ? `turn ${uuid}: the connection to Cursor dropped between steps of an active goal; continuing the goal`
          : handoff.reason === "steer"
          ? `turn ${uuid}: Cursor sent nothing for ${minutes} min while your message waited (a wait it does not report, `
            + "such as AwaitShell); stopping that wait and sending your message"
          : `turn ${uuid}: the connection to Cursor kept dropping during a silent wait of ${minutes} min (such as AwaitShell), `
            + "and resuming would only start that wait over; continuing the turn with a note that the wait was lost",
      });
      await within(Promise.race([stoppedRun.cancel().catch(() => undefined), stopped]), startWait);
      if (!agent) return undefined;
      const delays = [0, ...(this.options.resumeDelaysMs ?? RESUME_DELAYS_MS)];
      for (const delay of delays) {
        if (stopping()) return undefined;
        if (delay > 0 && await within(stopped, delay) === "stopped") return undefined;
        const sentAt = this.now;
        const call = agent.send(text);
        const answer = await within(Promise.race([
          call.then((run) => ({ run }), (error: unknown) => ({ error })),
          stopped,
        ]), startWait);
        if (answer === undefined || answer === "stopped" || stopping()) {
          // A send that answers late still starts a run nobody follows; it is stopped. Not sent
          // again: Cursor may already have the text, and a second send would repeat it.
          void call.then((late) => late.cancel(), () => undefined).catch(() => undefined);
          if (answer === "stopped" || stopping()) return undefined;
          outcome = new AppError("OPERATION_UNCERTAIN",
            "Cursor did not answer in time when QiYan sent this message after stopping a silent wait; "
            + "if it does not appear, send it again");
          return undefined;
        }
        if ("error" in answer) continue;
        const run = answer.run;
        this.run = run;
        if (run.id) {
          this.options.recordPrompt?.({
            agentId: agent.agentId, runId: run.id, text: handoff.texts.filter((part) => !isNote(part)).join("\n\n"), atMs: sentAt, continues: true,
          });
          this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, runId: run.id });
        }
        outcome = { outcome: "delivered" };
        return run;
      }
      this.emit({
        type: "session/notice", sessionId: this.options.sessionId, at: this.now,
        message: handoff.reason === "goal"
          ? `turn ${uuid}: Cursor did not start a run to continue the goal`
          : handoff.reason === "steer"
          ? `turn ${uuid}: Cursor did not start a run with your message after its silent wait was stopped`
          : `turn ${uuid}: Cursor did not start a run to continue the turn after its silent wait was lost`,
      });
      return undefined;
    } finally {
      this.wakeResume = undefined;
      handoff.settle(outcome);
    }
  }

  // Resumes a turn whose connection dropped, after a wait that grows with each attempt in a row.
  // Returns the run that continues it, already installed as the turn's run, or nothing when the
  // turn should end as it is: the SDK cannot resume, the owner stopped it, or the attempts ran
  // out, or the SDK refused for good. Any other resume that fails, or that Cursor does not answer
  // within `startWaitMs`, counts as an attempt.
  //
  // A stop or a close cuts short both the wait and a `resumeTurn` call still in flight -- the
  // same network that dropped the turn can leave that call unanswered, and a stop must not wait
  // on it. A run that arrives after being given up on is cancelled.
  private async resumeDropped(dropped: CursorRun, uuid: string, reason: string, inARow: number, total: number, progress: TurnProgress):
    Promise<{ run: CursorRun; inARow: number; total: number; sent?: true } | undefined> {
    const what = "connection to Cursor dropped";
    const agent = this.agent;
    const delays = this.options.resumeDelaysMs ?? RESUME_DELAYS_MS;
    const stopped = new Promise<"stopped">((resolve) => { this.wakeResume = () => resolve("stopped"); });
    const stopping = (): boolean => this.closed || this.stopRequested;
    // A resume given up on for not answering, and the cancel of the run it may still start. The
    // next one waits for it, bounded: Cursor refuses a resume as busy while a stopped run is
    // still saving, so overlapping our own abandoned call would spend attempts on a refusal.
    let abandoned: Promise<unknown> | undefined;
    try {
      while (agent?.resumeTurn && inARow < delays.length && total < MAX_RESUMES) {
        if (stopping()) return undefined;
        const delay = delays[inARow]!;
        inARow += 1;
        total += 1;
        this.emit({
          type: "session/notice", sessionId: this.options.sessionId, at: this.now,
          message: `turn ${uuid}: ${what} (${reason}); resuming from the last saved step in ${delay / 1000}s (attempt ${inARow} of ${delays.length}, ${total} this turn)`,
        });
        // The live status line, so the owner sees why the worker went quiet.
        this.emit({
          type: "content/thinking", sessionId: this.options.sessionId, at: this.now,
          text: `${what[0]!.toUpperCase()}${what.slice(1)}; resuming in ${delay / 1000}s (attempt ${inARow} of ${delays.length})`,
        });
        if (await within(stopped, delay) === "stopped" || stopping()) return undefined;
        if (abandoned) {
          await within(Promise.race([abandoned, stopped]), this.options.startWaitMs ?? START_WAIT_MS);
          abandoned = undefined;
          if (stopping()) return undefined;
        }
        const call = agent.resumeTurn();
        const answer = await within(Promise.race([
          call.then((run) => ({ run }), (error: unknown) => ({ error })),
          stopped,
        ]), this.options.startWaitMs ?? START_WAIT_MS);
        if (answer === undefined || answer === "stopped" || stopping()) {
          abandoned = call.then((late) => late.cancel(), () => undefined).catch(() => undefined);
          if (answer === "stopped" || stopping()) return undefined;
          reason = "Cursor did not answer the resume";
          continue;
        }
        if ("error" in answer) {
          reason = answer.error instanceof Error ? answer.error.message : String(answer.error);
          const code = errorCode(answer.error);
          if (code === "resume_not_interrupted" && this.options.goalActive && !progress.clearsGoal) {
            const active = await within(Promise.race([this.options.goalActive(agent.agentId).catch(() => false), stopped]),
              this.options.startWaitMs ?? START_WAIT_MS);
            if (stopping()) return undefined;
            if (active === true) {
              const run = await this.handOff(dropped, uuid, { texts: [GOAL_NOTE], silentMs: 0, reason: "goal", settle: () => undefined });
              return run ? { run, inARow, total, sent: true } : undefined;
            }
          }
          if (RESUME_REFUSED.has(code)) {
            this.emit({ type: "session/notice", sessionId: this.options.sessionId, at: this.now, message: `turn ${uuid}: not resumed (${reason})` });
            return undefined;
          }
          continue;
        }
        this.run = answer.run;
        if (answer.run.id) {
          // A wrapper may continue with an ordinary run, which the store does not mark as a resume.
          this.options.recordPrompt?.({ agentId: agent.agentId, runId: answer.run.id, text: "", atMs: this.now, continues: true });
          this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, runId: answer.run.id });
        }
        return { run: answer.run, inARow, total };
      }
      return undefined;
    } finally {
      this.wakeResume = undefined;
    }
  }

  // Reads a run to its end. Gives up on it early in two cases: a stop whose cancel the run does not
  // answer (`abandonRun`), and an owner's message that has waited `steerHandoffMs` on a run that
  // sent nothing meanwhile with no tool call or subagent of it open (see `STEER_HANDOFF_MS`). The
  // silence is measured through `wait()` as well as the stream: a run whose stream ended but whose
  // result never comes holds the owner's message just the same.
  private async drain(run: CursorRun, progress: TurnProgress, mayRecover: boolean, onProgress: () => void):
    Promise<{ outcome: Awaited<ReturnType<CursorRun["wait"]>> } | { abandoned: true } | { handoff: Handoff }> {
    const limit = this.options.steerHandoffMs ?? STEER_HANDOFF_MS;
    // Reset first, so a run whose stream cannot even be opened is never judged by the last one.
    this.lastRunQuietMs = 0;
    this.reconnectingSince = undefined;
    this.longestQuietMs = 0;
    const openCalls = progress.open;
    // Calls and subagents carried over from the run before. Some never end, so those this run has
    // not mentioned are forgotten once the model moves on.
    const carried = new Set([...openCalls, ...this.tasks.keys()]);
    let lastEventAt = this.now;
    this.quietFrom = lastEventAt;
    const quiet = (): number => (progress.worked && openCalls.size === 0 && this.tasks.size === 0 ? this.quietMs() : 0);
    this.lostWaitNow = {
      run,
      check: () => mayRecover && !this.closed && !this.stopRequested && quiet() >= (this.options.lostWaitMs ?? LOST_WAIT_MS),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Unref'd: a watch on a run must never be what keeps the process alive.
    const arm = (check: () => void, ms: number): void => { timer = setTimeout(check, ms); timer.unref?.(); };
    const handedOff = new Promise<{ handoff: Handoff }>((resolve) => {
      if (!(limit > 0)) return;
      const poll = Math.min(limit, STEER_HANDOFF_POLL_MS);
      const check = (): void => {
        const waiting = [...this.waitingSteers].filter((steer) => steer.run === run && steer.handoff === undefined && !steer.reverted);
        // A tool call or a subagent is a wait Cursor reports; the steer is left to it.
        // Nor after a stop or a close: the run is already being ended.
        if (waiting.length === 0 || openCalls.size > 0 || this.tasks.size > 0 || this.closed || this.stopRequested) {
          arm(check, poll);
          return;
        }
        const since = Math.max(lastEventAt, Math.min(...waiting.map((steer) => steer.since)));
        const silentMs = this.now - since;
        if (silentMs < limit) { arm(check, Math.min(poll, limit - silentMs)); return; }
        // Marked before anything else happens: the stopped run reverts the steers it holds, and
        // each must find, when it does, that its message is being sent another way.
        let settle!: (outcome: HandoffOutcome) => void;
        const decided = new Promise<HandoffOutcome>((done) => { settle = done; });
        for (const steer of waiting) steer.handoff = decided;
        resolve({ handoff: { texts: waiting.map((steer) => steer.text), silentMs: this.now - lastEventAt, reason: "steer", settle } });
      };
      arm(check, poll);
    });
    const abandoned = new Promise<{ abandoned: true }>((resolve) => {
      this.abandonRun = { run, abandon: () => resolve({ abandoned: true }) };
    });
    const gaveUp = Promise.race([handedOff, abandoned]);
    const events = run.stream()[Symbol.asyncIterator]();
    const thinking = this.liveThinking();
    let streamDone = false;
    try {
      for (;;) {
        const next = await Promise.race([events.next(), gaveUp]);
        if ("handoff" in next || "abandoned" in next) return next;
        if (next.done) { streamDone = true; break; }
        const event = next.value;
        // The SDK opens every run with a "RUNNING" status and closes a failed one with "ERROR".
        // Counted as output, they would reset the resume count and hide every silent wait.
        if (event.type === "status") { this.project(event, thinking); continue; }
        lastEventAt = this.now;
        this.quietFrom = lastEventAt;
        this.longestQuietMs = 0;
        this.reconnectingSince = undefined;
        if (WORK_EVENTS.has(event.type)) progress.worked = true;
        let advanced = true;
        let movedOn = event.type === "assistant" || event.type === "thinking";
        if (event.type === "tool_call" && typeof event.call_id === "string") {
          const id = event.call_id;
          const status = typeof event.status === "string" ? event.status : "running";
          movedOn = !progress.seen.has(id);
          carried.delete(id);
          if (status !== "running") {
            advanced = !progress.ended.has(id);
            openCalls.delete(id);
            progress.ended.add(id);
          } else {
            advanced = movedOn;
            // A call that ended and runs again is being run again from an earlier saved step.
            // Forgotten like a carried call, so a stray repeat cannot hold off handoffs for good.
            if (progress.ended.has(id) && !openCalls.has(id) && event.name !== "task") carried.add(id);
            openCalls.add(id);
          }
          progress.seen.add(id);
        } else if (event.type === "task") {
          carried.delete((typeof event.text === "string" && event.text) || "task");
        }
        if (movedOn && carried.size > 0) {
          let dropped = false;
          for (const id of carried) {
            openCalls.delete(id);
            if (this.tasks.delete(id)) dropped = true;
          }
          carried.clear();
          if (dropped) this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [...this.tasks.values()] });
        }
        if (advanced) onProgress();
        this.project(event, thinking);
      }
      thinking.finish();
      return await Promise.race([run.wait().then((value) => ({ outcome: value })), gaveUp]);
    } finally {
      clearTimeout(timer);
      this.abandonRun = undefined;
      this.lastRunQuietMs = quiet();
      if (!streamDone) void Promise.resolve(events.return?.()).catch(() => undefined);
    }
  }

  private liveThinking(): CursorThinking {
    return new CursorThinking("live", text => {
      this.emit({ type: "content/thinking", sessionId: this.options.sessionId, at: this.now, text });
    });
  }

  private project(event: CursorStreamEvent, thinking: CursorThinking): void {
    thinking.push(event, this.now);
    // Compaction, automatic or asked for. Only the completion is published: a boundary that has
    // not happened yet is not a boundary.
    if (event.type === "summary") {
      if (event.status === "running") return;
      if (event.status === "error") {
        // Documented as leaving the conversation unchanged, so it is NOT a compaction boundary.
        this.emit({ type: "session/error", sessionId: this.options.sessionId, at: this.now, message: "cursor summarization failed" });
        return;
      }
      this.emit({ type: "session/compacted", sessionId: this.options.sessionId, at: this.now, trigger: "summary" });
      return;
    }
    if (event.type === "task") {
      this.trackTask(event);
      return;
    }
    if (event.type === "user") {
      this.emit({ type: "content/user", sessionId: this.options.sessionId, at: this.now });
      return;
    }
    if (event.type === "assistant" && event.message) {
      this.emit({ type: "content/assistant", sessionId: this.options.sessionId, at: this.now, message: event.message });
      return;
    }
    // Dropped once, which is why a turn that spent thirteen minutes in tool calls showed the
    // owner nothing after its first sentence and read as dead. Forwarded now as the boundary
    // that closes the open message, so each run of narration lands the moment the model moves
    // on rather than at the end of the turn.
    if (event.type === "tool_call") {
      // A `task` call IS a subagent, and it is the only way this worker has ever reported one.
      // Tracked as well as forwarded: it is both a live subagent and a message boundary.
      if (event.name === "task") this.trackTaskCall(event);
      const callId = typeof event.call_id === "string" ? event.call_id : undefined;
      // No id is no boundary: a call that cannot be told apart from the next one would close
      // the open message twice and split one sentence in half. Left alone rather than guessed.
      // A missing NAME is not that -- it costs a label, not the boundary -- so it is not a drop.
      if (callId === undefined) return;
      this.emit({
        type: "content/tool",
        sessionId: this.options.sessionId,
        at: this.now,
        callId,
        ...(typeof event.name === "string" ? { name: event.name } : {}),
        status: typeof event.status === "string" ? event.status : "running",
      });
      return;
    }
    if (event.type === "system" && event.subtype === "init") {
      this.emit({ type: "session/init", sessionId: this.options.sessionId, at: this.now, message: { ...event } });
    }
  }

  // A task message carries a status and text and no id. "completed"/"done"/"error" retire it;
  // anything else is a task that is still live. The whole set is republished on every change so
  // a consumer never keeps its own counters.
  // A subagent, from either shape Cursor reports one in.
  //
  // `SDKTaskMessage` is declared (messages.d.ts:76-82) and this listened for it alone -- but
  // measured over every run of a real worker, 1342 events, it NEVER arrives: 0 messages of type
  // "task", while 18 `tool_call` frames named "task" do. So the subagent count this host
  // published was always zero, and the panel's indicator was dead for Cursor from the start.
  //
  // Both are handled. The tool-call shape is keyed by `call_id` (its frames repeat -- measured,
  // each call arrives at least twice "running" before "completed") and labelled from
  // `args.description`, which the real frames carry: "Analyze Megatron parallelism and layout
  // diffs". The message shape is kept because the SDK declares it and this host pins no version.
  private trackTask(event: CursorStreamEvent): void {
    const text = typeof event.text === "string" ? event.text : "";
    this.setTask(text || "task", text, event.status, event.model);
  }

  private trackTaskCall(event: CursorStreamEvent): void {
    const callId = typeof event.call_id === "string" ? event.call_id : undefined;
    if (callId === undefined) return;
    const args = event.args as { description?: unknown; model?: unknown } | undefined;
    this.setTask(callId, args?.description, event.status, args?.model);
  }

  private setTask(key: string, label: unknown, status: unknown, selection: unknown): void {
    if (status === "completed" || status === "done" || status === "error" || status === "cancelled") {
      if (!this.tasks.delete(key)) return;
    } else {
      // Repeated running frames can fill in the arguments of an earlier task.
      const old = this.tasks.get(key);
      const description = (typeof label === "string" && label.trim()) || old?.description;
      const model = (typeof selection === "string" && selection.trim()) || old?.model;
      if (old && old.description === description && old.model === model) return;
      this.tasks.set(key, { taskId: key, startedAt: old?.startedAt ?? this.now,
        ...(description ? { description } : {}), ...(model ? { model } : {}) });
    }
    this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [...this.tasks.values()] });
  }

  private emit(event: CursorSessionEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* a subscriber must never break the session that fed it */ }
    }
  }
}

// What the owner reads where a prompt would be, in a turn finished background commands started.
function shellNotice(finished: readonly CursorFinishedShell[]): string {
  if (finished.length === 0) return "Background commands finished.";
  return finished.map((shell) => {
    const title = shell.title.replace(/\s+/gu, " ").trim();
    const name = title.length > 120 ? `${title.slice(0, 120)}…` : title;
    const what = shell.status === "success" ? "finished" : shell.status === "aborted" ? "was stopped" : "failed";
    const detail = shell.status !== "success" && shell.detail ? ` (${shell.detail})` : "";
    return `Background command${name ? ` "${name}"` : ""} ${what}${detail}.`;
  }).join("\n");
}

// The SDK's own vocabulary: `RunResultStatus = "finished" | "error" | "cancelled"`
// (`@cursor/sdk/dist/esm/run.d.ts:6-7`). "finished" was missing, so a turn that answered
// correctly settled as FAILED -- observed against a real run that streamed its answer and was
// then reported as a failure to the owner. The other spellings stay accepted because this host
// pins no SDK version.
function terminalStatus(value: unknown): CursorTerminal {
  // `failed` for anything unrecognised, which is this call site's own default and differs from
  // the stored view's on purpose: a LIVE run that answered with a word this host does not know
  // did not demonstrably succeed, and reporting it as success would be the "maybe" this project
  // forbids. The stored view reads a run that has already ended and defaults the other way.
  return runTerminal(typeof value === "string" ? value : "") ?? "failed";
}

// The promise's answer, or `undefined` once `ms` pass without one.
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return await Promise.race([
    promise,
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
  ]).finally(() => clearTimeout(timer));
}
