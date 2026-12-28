import { AppError } from "../core/errors.ts";
import type { CursorAgent, CursorModelSelection, CursorRun, CursorSdk, CursorStreamEvent } from "./sdk.ts";
import { runTerminal, type CursorTerminal } from "./terminal.ts";

// One Cursor session: an `Agent` plus whichever run is live on it.
//
// Mirrors ClaudeHostSession deliberately. The two providers differ in their SDKs and not in what
// a session IS, so the shapes core sees — accepted, completed, interrupted, with a uuid the
// caller chose — stay the same and the dispatcher above never learns which it has.

export type CursorSessionEvent =
  | { type: "session/init"; sessionId: string; at: number; message: Record<string, unknown> }
  // Compaction happened — automatically, or because `summarize()` asked for it. QiYan drives
  // compaction through a tool and needs the boundary to know the command actually took effect.
  | { type: "session/compacted"; sessionId: string; at: number; trigger: string }
  // The live task set after any change, so a consumer never maintains its own counters.
  | { type: "task/set"; sessionId: string; at: number; tasks: Array<{ taskId: string; description?: string; startedAt: number }> }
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
  | { type: "turn/accepted"; sessionId: string; at: number; uuid: string; runId?: string }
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
  // Always false, and a fact rather than a placeholder: a Cursor run starts only from a `send`
  // or a `summarize` this host issued, so there is no path by which a turn executes that this
  // host did not start. Claude has one -- a task notification re-invokes the agent -- which is
  // why the shared `SessionStatus` carries the field at all.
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
  // How long a run may go without a single event, while no tool call or subagent of it is open,
  // before it is cut and resumed; see `drain`. Zero turns the watchdog off.
  readonly stallCutMs?: number;
  // Cursor's `terminals/` folder for this workspace, named to a turn resumed after a stall.
  readonly terminalsDir?: string;
  // Told the text of each message that started a run, with the run's id, once Cursor accepts it.
  // Cursor's store keeps the run but not the prompt; see `prompt-log.ts`.
  readonly recordPrompt?: (record: { agentId: string; runId: string; text: string; atMs: number }) => void;
}

const START_WAIT_MS = 30_000;
const TURN_ENDED = Symbol("turn ended");
const STEER_GRACE_MS = 5_000;
// A turn whose connection dropped is resumed after these waits, one per attempt in a row; a
// resumed run that streams anything resets the row. `MAX_RESUMES` bounds a turn whose
// connection keeps dropping however much it gets done between drops.
const RESUME_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
const MAX_RESUMES = 20;
// The failures a resume can fix: the stream to Cursor's backend broke. The SDK retries these
// itself first and gives up after a few attempts that saved no step ("Agent turn stopped after
// repeated resume attempts made no progress"), ending the run with the transport's message --
// measured on omniml-a5, about 25 resets a day, `Stream closed with error code
// NGHTTP2_INTERNAL_ERROR`. Anything else (a model error, a usage limit, a bad request) fails the
// turn as before: resuming would only repeat it.
const DROPPED_CONNECTION = /NGHTTP2_|stream closed|ECONNRESET|socket hang up|repeated resume attempts|connection was interrupted/iu;
// A run can also stop without failing: measured on omniml-a5 (2026-12-28), a turn ran its last
// command at 18:38:55 and then received nothing but Cursor's keep-alives for 75 minutes, until the
// owner stopped it. Nothing ended it -- not a reset, which on HTTP/2 had eventually ended an
// earlier 12-hour silence of the same worker, and not the SDK's own stall detector, which cannot
// see this: it is meant to cut a stream that brings only keep-alives for 3x its 30 s limit, but
// @cursor/sdk 1.7.0 records each keep-alive with `reset("inbound_message", "heartbeat")`, whose
// third argument -- "this was meaningful activity" -- defaults to true, so every keep-alive also
// restarts the keep-alives-only clock. Every message sent to the turn meanwhile waited on it.
//
// So a run that yields no event at all for this long, while no tool call or subagent of it is
// open, is cut and resumed from its last saved step like a dropped connection. An open tool call
// is a real wait (a long command, a `sleep`, a subagent) and is never cut; nothing else Cursor does
// is silent for this long -- the model's own narration arrives every few seconds while it thinks.
const STALL_CUT_MS = 20 * 60_000;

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
  private readonly tasks = new Map<string, { taskId: string; description?: string; startedAt: number }>();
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
  // An owner steer Cursor queued as a follow-up run of this turn; see `tellResumedAfterStall`.
  private ownerFollowUpQueued = false;
  // Settles when the CURRENT run's stream ends -- which, for a turn that is then resumed, is
  // well before the turn does. What a steer's "the turn ended" grace counts from.
  private runEnded: Promise<void> | undefined;

  constructor(private readonly sdk: CursorSdk, private readonly options: CursorSessionOptions) {}

  private get now(): number { return (this.options.now ?? Date.now)(); }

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
    const local = { cwd: this.options.cwd, settingSources: CURSOR_SETTING_SOURCES };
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
      return model === undefined ? await agent.send(message) : await agent.send(message, { model });
    })();
    this.starting = { uuid, done: started };
    let run: CursorRun;
    let cancel: boolean;
    try { run = await started; } finally {
      this.starting = undefined;
      cancel = this.cancelOnStart;
      this.cancelOnStart = false;
    }
    this.run = run;
    if (cancel) void run.cancel().catch(() => undefined);
    this.activeUuid = uuid;
    if (run.id) this.options.recordPrompt?.({ agentId: agent.agentId, runId: run.id, text, atMs: sentAt });
    this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, ...(run.id ? { runId: run.id } : {}) });
    this.ownerFollowUpQueued = false;
    this.settling = this.consume(run, uuid);
    return true;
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
    const sentAt = this.now;
    const answer = run.steer(text);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The run's own end, not the turn's: a steer into a run whose connection then dropped was
    // never answered by that run, and the resumed one does not know about it.
    const turnEnded = (this.runEnded ?? this.settling ?? Promise.resolve()).catch(() => undefined).then(() => new Promise<typeof TURN_ENDED>((resolve) => {
      timer = setTimeout(() => resolve(TURN_ENDED), this.options.steerGraceMs ?? STEER_GRACE_MS);
    }));
    const outcome = await Promise.race([answer, turnEnded]).finally(() => clearTimeout(timer));
    if (outcome === TURN_ENDED) {
      throw new AppError("OPERATION_UNCERTAIN",
        "the turn ended before Cursor confirmed the message; if it does not appear, send it again");
    }
    if (outcome === "complete_delivered") return { outcome: "delivered" };
    if (outcome === "revert_to_followup") return { outcome: "resend" };
    // The object form. Checking it as a string would take the wrong branch silently.
    if (typeof outcome === "object" && outcome !== null && outcome.outcome === "queued") {
      this.ownerFollowUpQueued = true;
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
      backgroundTasks: [...this.tasks.values()].map((task) => ({ kind: "subagent" as const, ...task })),
    };
  }

  // The manual half of compaction, which is the CLI's `/summarize`. The automatic half arrives
  // through the same `summary` message and needs no caller.
  async compact(): Promise<void> {
    const agent = this.agent;
    if (!agent) throw new AppError("UNKNOWN_SESSION", `cursor session is not open: ${this.options.sessionId}`);
    if (this.run) throw new AppError("SESSION_BUSY", `cursor session has a turn in flight: ${this.options.sessionId}`);
    const run = await agent.summarize();
    // Drained so the summary message is seen and projected before this returns: the caller is
    // waiting for evidence that compaction actually happened, not for the request to be sent.
    for await (const event of run.stream()) this.project(event);
    await run.wait();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wakeResume?.();
    await this.startedOrGaveUp();
    // Cancel before waiting: an uncancelled run settles on its own schedule, and a close that
    // waited for it would be unbounded. The turn settles as interrupted either way, which is
    // what a caller waiting on it has to be told.
    if (this.run) await this.cancelBounded(this.run);
    await this.settling?.catch(() => undefined);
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
  private async consume(first: CursorRun, uuid: string): Promise<void> {
    let run = first;
    let status: "completed" | "failed" | "interrupted" = "failed";
    let result: Record<string, unknown> | undefined;
    let failure: { reason?: string; expired?: boolean } | undefined;
    let inARow = 0;
    let total = 0;
    try {
      let thrown: string | undefined;
      for (;;) {
        let dropped: string | undefined;
        let stalled: string | undefined;
        let streamed = false;
        let endRun!: () => void;
        this.runEnded = new Promise<void>((resolve) => { endRun = resolve; });
        try {
          const drained = await this.drain(run, () => { streamed = true; });
          if ("stalledMs" in drained) {
            // Not a result: the run never ended. It is cancelled without waiting -- a run that
            // stopped answering may not answer the cancel either -- and continued like a drop.
            void run.cancel().catch(() => undefined);
            status = "failed";
            result = undefined;
            stalled = `no event from Cursor for ${Math.round(drained.stalledMs / 60_000)} min`;
            // The reason the turn fails with if it cannot be resumed; a stop makes it interrupted.
            failure = { reason: `Cursor stopped responding (${stalled})` };
            dropped = stalled;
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
              if (typeof message === "string" && DROPPED_CONNECTION.test(message)) dropped = message;
            }
          }
        } catch (error) {
          status = this.closed ? "interrupted" : "failed";
          result = undefined;
          failure = undefined;
          thrown = error instanceof Error ? error.message : String(error);
          if (DROPPED_CONNECTION.test(thrown)) dropped = thrown;
        }
        endRun();
        if (streamed && run !== first) inARow = 0;
        let next: Awaited<ReturnType<CursorSession["resumeDropped"]>>;
        if (dropped !== undefined) {
          let resumed!: () => void;
          this.resuming = new Promise<void>((resolve) => { resumed = resolve; });
          try {
            next = await this.resumeDropped(uuid, dropped, inARow, total, stalled === undefined ? "dropped" : "stalled");
          } finally {
            // Given up: no run is left to steer, so a waiting steer finds the turn idle.
            if (!next) this.run = undefined;
            this.resuming = undefined;
            resumed();
          }
        }
        if (!next) {
          // Ended by the owner while waiting to resume: that is a stop, not a failure.
          if (dropped !== undefined && (this.closed || this.stopRequested)) {
            status = "interrupted";
            failure = undefined;
          } else if (thrown !== undefined) {
            this.emit({ type: "session/error", sessionId: this.options.sessionId, at: this.now, message: thrown });
          }
          break;
        }
        // The cut run's subagents ended with it, and their "completed" frames will never come; one
        // left in the set would keep the watchdog off for the rest of the turn.
        if (this.tasks.size > 0) {
          this.tasks.clear();
          this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [] });
        }
        if (stalled !== undefined) this.tellResumedAfterStall(next.run, uuid, stalled);
        thrown = undefined;
        inARow = next.inARow;
        total = next.total;
        run = next.run;
      }
    } finally {
      this.run = undefined;
      this.activeUuid = undefined;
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

  // Resumes a turn whose connection dropped, after a wait that grows with each attempt in a row.
  // Returns the run that continues it, already installed as the turn's run, or nothing when the
  // turn should end as it is: the SDK cannot resume, the owner stopped it, or the attempts ran
  // out. A resume that fails, or that Cursor does not answer within `startWaitMs`, counts as an
  // attempt.
  //
  // A stop or a close cuts short both the wait and a `resumeTurn` call still in flight -- the
  // same network that dropped the turn can leave that call unanswered, and a stop must not wait
  // on it. A run that arrives after being given up on is cancelled.
  private async resumeDropped(uuid: string, reason: string, inARow: number, total: number, cause: "dropped" | "stalled"):
    Promise<{ run: CursorRun; inARow: number; total: number } | undefined> {
    const what = cause === "stalled" ? "Cursor stopped responding" : "connection to Cursor dropped";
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
          continue;
        }
        this.run = answer.run;
        if (answer.run.id) {
          this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, runId: answer.run.id });
        }
        return { run: answer.run, inARow, total };
      }
      return undefined;
    } finally {
      this.wakeResume = undefined;
    }
  }

  // Reads a run to its end, or gives up on it once it has been silent for `stallCutMs` with
  // nothing of its own open (see `STALL_CUT_MS`). The silence is measured from the last event of
  // any kind, and through `wait()` as well as the stream: a run whose stream ended but whose result
  // never comes is just as stuck, and the owner's messages wait on it just the same.
  private async drain(run: CursorRun, onEvent: () => void):
    Promise<{ outcome: Awaited<ReturnType<CursorRun["wait"]>> } | { stalledMs: number }> {
    const limit = this.options.stallCutMs ?? STALL_CUT_MS;
    const openCalls = new Set<string>();
    let lastEventAt = this.now;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Unref'd: a watch on a run must never be what keeps the process alive.
    const arm = (check: () => void, ms: number): void => { timer = setTimeout(check, ms); timer.unref?.(); };
    const stalled = new Promise<{ stalledMs: number }>((resolve) => {
      if (!(limit > 0)) return;
      const check = (): void => {
        const quiet = this.now - lastEventAt;
        // A tool call or a subagent can legitimately run for hours without the run saying a word.
        if (openCalls.size > 0 || this.tasks.size > 0) { arm(check, limit); return; }
        if (quiet < limit) { arm(check, limit - quiet); return; }
        resolve({ stalledMs: quiet });
      };
      arm(check, limit);
    });
    const abandoned = new Promise<{ stalledMs: number }>((resolve) => {
      this.abandonRun = { run, abandon: () => resolve({ stalledMs: this.now - lastEventAt }) };
    });
    const gaveUp = Promise.race([stalled, abandoned]);
    // A call's frames repeat ("running" at least twice before "completed"), so one that already
    // ended is remembered: a late repeat must not reopen it and keep the watchdog off for good.
    const endedCalls = new Set<string>();
    const events = run.stream()[Symbol.asyncIterator]();
    let streamDone = false;
    try {
      for (;;) {
        const next = await Promise.race([events.next(), gaveUp]);
        if ("stalledMs" in next) return next;
        if (next.done) { streamDone = true; break; }
        lastEventAt = this.now;
        const event = next.value;
        if (event.type === "tool_call" && typeof event.call_id === "string") {
          const status = typeof event.status === "string" ? event.status : "running";
          if (status !== "running") { openCalls.delete(event.call_id); endedCalls.add(event.call_id); }
          else if (!endedCalls.has(event.call_id)) openCalls.add(event.call_id);
        }
        onEvent();
        this.project(event);
      }
      return await Promise.race([run.wait().then((value) => ({ outcome: value })), gaveUp]);
    } finally {
      clearTimeout(timer);
      this.abandonRun = undefined;
      if (!streamDone) void Promise.resolve(events.return?.()).catch(() => undefined);
    }
  }

  // A run resumed after a stall continues from its last SAVED step, and on the turn that prompted
  // this the saves had stopped minutes before the run did: the resumed model did not remember
  // three commands it had run, and explained the gap by inventing one that "hung until your message
  // interrupted it". It is told what happened and where its commands' outcomes are recorded.
  //
  // Best-effort and not awaited: a note that cannot be delivered costs the model this context,
  // never the turn.
  private tellResumedAfterStall(run: CursorRun, uuid: string, reason: string): void {
    if (typeof run.steer !== "function") return;
    const where = this.options.terminalsDir === undefined
      ? "Cursor's terminal records for this workspace"
      : `the terminal records in ${this.options.terminalsDir} (newest files first)`;
    const note = `[system] QiYan resumed this turn because Cursor stopped responding (${reason}). `
      + "You are continuing from your last saved step, so your most recent steps may be missing from your memory. "
      + `Before redoing or reporting on any command, check how it actually ended in ${where}.`;
    void run.steer(note).then((outcome) => {
      if (outcome === "complete_delivered") return;
      // Queued means Cursor will run the note as a turn of its own once this one ends -- a turn
      // QiYan never started and would not follow, which the owner's next message would then collide
      // with. Cancelled when Cursor names it; said either way.
      // Decided when the resumed run ends, not now: an owner message queued meanwhile may share
      // the note's follow-up run, and that message has been reported as on its way.
      if (typeof outcome === "object" && outcome.outcome === "queued") {
        const followUp = outcome.run as Partial<CursorRun> | undefined;
        const ended = this.runEnded ?? Promise.resolve();
        if (typeof followUp?.cancel === "function") {
          void ended.then(() => {
            if (!this.ownerFollowUpQueued) void followUp.cancel!().catch(() => undefined);
          });
        }
      }
      this.emit({
        type: "session/notice", sessionId: this.options.sessionId, at: this.now,
        message: `turn ${uuid}: the note on the stall was not taken into the resumed run (${typeof outcome === "object" ? outcome.outcome : String(outcome)})`,
      });
    }, () => undefined);
  }

  private project(event: CursorStreamEvent): void {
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
    if (event.type === "thinking") {
      const text = typeof event.text === "string" ? event.text.trim() : "";
      // An empty one is the model closing a thought, not starting one. Forwarding it would
      // blank the status line between updates, which reads as the worker stopping -- measured,
      // 2 of the 89 on that turn were empty, including the very last one before the answer.
      if (text.length === 0) return;
      this.emit({ type: "content/thinking", sessionId: this.options.sessionId, at: this.now, text });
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
    this.setTask(text || "task", text, typeof event.status === "string" ? event.status : "running");
  }

  private trackTaskCall(event: CursorStreamEvent): void {
    const callId = typeof event.call_id === "string" ? event.call_id : undefined;
    if (callId === undefined) return;
    const args = event.args;
    const description = typeof args === "object" && args !== null
      && typeof (args as { description?: unknown }).description === "string"
      ? (args as { description: string }).description
      : "";
    this.setTask(callId, description, typeof event.status === "string" ? event.status : "running");
  }

  private setTask(key: string, description: string, status: string): void {
    if (status === "completed" || status === "done" || status === "error" || status === "cancelled") {
      if (!this.tasks.delete(key)) return;
    } else {
      if (this.tasks.has(key)) return;
      this.tasks.set(key, { taskId: key, ...(description ? { description } : {}), startedAt: this.now });
    }
    this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [...this.tasks.values()] });
  }

  private emit(event: CursorSessionEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* a subscriber must never break the session that fed it */ }
    }
  }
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
