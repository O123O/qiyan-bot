import { AppError } from "../core/errors.ts";
import { readAgentGoal, type CursorGoal } from "./goal.ts";
import type { QuiesceReport } from "../claude-host/protocol.ts";
import type { CursorModelSelection, CursorSdk } from "./sdk.ts";
import {
  CANONICAL_EFFORTS, contextParameter, defaultSelection, effortParameter, maxModeContextValues,
  resolveSelection, resolveStoredEffort, type CursorSelectionChoice,
} from "./effort.ts";
import {
  cursorTranscriptPath, listRuns, parseCursorTranscript, readAgentHistory, readTurnTrace,
  type CursorHistoryTurn, type CursorTranscriptExchange, type LocalAgentStoreLike,
} from "./history.ts";
import { readFile } from "node:fs/promises";
import { appendPromptRecord, cursorPromptLogPath, readPromptLog, type RecordedPrompt } from "./prompt-log.ts";
import {
  CursorSession, type CursorSessionEvent, type CursorSessionStatus, type CursorSteerResult,
} from "./session.ts";

export interface OpenCursorSessionRequest {
  sessionId: string;
  cwd: string;
  model: string;
  // Present for a resume: Cursor's own agent id, which QiYan stores so a restart reopens the
  // conversation rather than starting a second one beside it.
  agentId?: string;
}

// What `sessions` reports for one agent: the SDK's own row, narrowed to the fields that survive
// a type check, so a shape change shows up as a missing field rather than as `undefined` leaking
// into a thread row.
export interface CursorAgentSummary {
  readonly agentId: string;
  readonly cwd?: string;
  readonly name?: string;
  readonly summary?: string;
  readonly lastModified?: number;
  readonly createdAt?: number;
  readonly status?: string;
  readonly archived: boolean;
}

// What a caller asks for on a turn. `model` and `effort` are the owner's words; turning them
// into the SDK's `ModelSelection` is this host's job, because the catalogue that says how lives
// here.
export interface CursorSendRequest {
  readonly images?: ReadonlyArray<Record<string, unknown>>;
  readonly model?: string;
  readonly effort?: string;
  readonly contextLen?: string;
}

export interface CursorModelView {
  readonly id: string;
  readonly displayName?: string;
  readonly supportedReasoningEfforts: ReadonlyArray<{ reasoningEffort: string }>;
  // What the model ITSELF declares, carried on the row so the option surface and the set-time
  // resolver can read it without a second catalogue fetch. `supportedReasoningEfforts` beside it
  // is QiYan's ladder, which the legacy tool validates against; two vocabularies on one row is a
  // real cost, and it buys that tool's unchanged behaviour.
  readonly effortParameter?: { readonly id: string; readonly values: readonly string[] };
  readonly contextLengths?: readonly string[];
  // The subset of `contextLengths` that switches the model into max mode -- a billing tier, not
  // only a bigger window. Reported so the owner choosing one is told what it costs.
  readonly maxModeContextLengths?: readonly string[];
  // What a turn with no owner setting actually sends: the SDK's own default variant, or -- when
  // that default is a max-mode one -- the ordinary variant nearest to it, which can differ on
  // either dial. The panel reports these as the values in effect, because they are the ones
  // QiYan sends.
  readonly defaultEffort?: string;
  readonly defaultContextLength?: string;
  // Set when the SDK's declared default for this model was a max-mode variant, so the panel can
  // say which tier the worker is on and why it is not the one Cursor's own UI would pick. The
  // effort has its own, because avoiding max mode can move that dial too.
  readonly defaultContextDowngradedFrom?: string;
  readonly defaultEffortDowngradedFrom?: string;
  // What the OTHER dial carries when the owner sets this one, keyed by the value they set. The
  // panel needs these because a whole-variant choice couples the two: reporting the no-setting
  // pair beside an owner's own setting would name a value no turn carried.
  readonly defaultContextByEffort?: Readonly<Record<string, string>>;
  readonly defaultEffortByContext?: Readonly<Record<string, string>>;
  // Set when EVERY variant this model declares is a max-mode one, so there is no ordinary tier
  // to fall back to. QiYan then sends nothing of its own and the dials read "not set" -- which
  // is true, and the panel says why rather than leaving the owner to guess.
  readonly defaultsAllMaxMode?: true;
  // Parameters OTHER than effort and context that a turn now carries, because the selection is
  // one whole declared variant rather than two dials. These are the provider's own values for
  // this model, but the owner is told they are being sent: a dial the panel does not show is
  // still a dial.
  readonly defaultOtherParams?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
}

// A turn that was allocated, never began, and predates this host process.
//
// `queued` with no `startedAt` is NOT on its own a reservation nobody wants. `insertFollowUpRun`
// commits a follow-up in exactly that shape -- queued, unstarted, owner stamp deliberately
// stripped, because `markRunStarting` writes both `startedAt` and the owner only once the run
// reaches `running`. So a live instance's send, a few store round trips old, is byte for byte
// the same row. The SDK's own reconciler has the same blind spot: it reaps a `missing_owner`
// orphan only for `running` (`local-run-owner.js`), which is why nothing ever cleared the
// reservation by itself.
//
// `createdAt` is what tells them apart, and it is the store's own field rather than a guess. The
// caller passes the latest moment by which the handle to this agent is known to be gone, and a
// row older than that cannot be anyone's to fill. A row another instance inserted milliseconds
// ago is newer, and is left alone -- cancelling it would make that instance's `markRunStarting`
// throw "Cannot start terminal run". That race is not hypothetical here: this home is NFS-shared
// across omniml-a1..a8 and instances have run concurrently.
//
// `createdAt` was written by whichever node ran the insert and is compared against this node's
// clock. The threshold is always this process's own start or later, so a peer's clock would have
// to run behind by more than this process's uptime to matter -- the one assumption here that is
// not a store fact, and the reason it is written down.
//
// `queued` is the store's own lowercase spelling (`LocalAgentRunStatus`); the SQLite table holds
// `QUEUED`, which its mapper lowercases, so the comparison is case-insensitive on purpose.
function isUnclaimedReservation(
  run: { status: string; startedAt?: number | null; createdAt?: number | null },
  before: number,
): boolean {
  if (run.status.toLowerCase() !== "queued") return false;
  if (run.startedAt !== null && run.startedAt !== undefined) return false;
  // An undatable row is not cancelled. Leaving a worker wedged is recoverable; cancelling
  // another instance's turn mid-insert is not.
  return typeof run.createdAt === "number" && run.createdAt < before;
}

interface CursorCatalogueEntry {
  readonly id: string;
  readonly displayName?: string;
  readonly parameters?: unknown;
  readonly variants?: unknown;
}

export interface CursorHostOptions {
  readonly apiKey: string;
  // Opens the SDK's local agent store for a workspace. Injected so this host can be driven by a
  // stand-in, and so the store is opened per read rather than held open for the process's life.
  readonly openStore?: (workspaceRef: string) => Promise<LocalAgentStoreLike>;
  readonly mcpServers?: Record<string, unknown>;
  readonly now?: () => number;
  // Where this host says something an OPERATOR needs when no caller is waiting on it: a stale
  // reservation it could not release, say. The plugin's stderr is surfaced as a
  // `cursor_plugin_stderr` operational event, which is where `bin.ts` points this.
  readonly report?: (line: string) => void;
  readonly startWaitMs?: number;
  readonly steerGraceMs?: number;
  readonly resumeDelaysMs?: readonly number[];
  readonly steerHandoffMs?: number;
  // How long a run must have been silent when its connection drops for QiYan to continue the turn
  // with a note instead of resuming it; see `LOST_WAIT_MS` in session.ts. For tests.
  readonly lostWaitMs?: number;
  // How long finished background commands wait before waking the worker; see `WAKE_DELAY_MS` in session.ts.
  readonly wakeDelayMs?: number;
  // Where the per-agent prompt logs live (`prompt-log.ts`). Unset, no log is written or read --
  // which is what keeps a test's host from writing into the real `~/.cursor/projects`.
  readonly promptLogRoot?: string;
}

// The host for Cursor sessions, mirroring LocalClaudeHost. It is the thing a plugin process
// serves, so core reaches it through the plugin protocol and never imports it.
export class LocalCursorHost {
  private readonly sessions = new Map<string, CursorSession>();
  private readonly unsubscribes = new Map<string, () => void>();
  private readonly listeners = new Set<(event: CursorSessionEvent) => void>();
  // Transcript paths already reported missing, so a worker without one is said once per process
  // rather than on every history read -- which, uncached, is every page the panel asks for.
  private readonly missingTranscripts = new Set<string>();
  private models_: CursorCatalogueEntry[] | undefined;
  // When this process began, used to date a reservation against. Set in the constructor rather
  // than as a field initialiser, which would read `options` before it is assigned.
  private readonly startedAt: number;
  // Agents whose handle THIS process dropped, and when. A reservation is unclaimable once the
  // `Agent` object holding it is gone, and the process ending is not the only way that happens:
  // `thread/unsubscribe` closes the session while this process keeps running, so create a worker,
  // never message it, unadopt, re-adopt, and the reservation would outlive a start-time gate and
  // wedge the worker again -- the same incident, one adopt cycle instead of one restart.
  //
  // The drop TIME, not a blanket exemption for the agent: this is certain knowledge that the
  // handle died at that moment, so it widens the window only to rows created while this process
  // held the agent. A row a peer instance inserts AFTERWARDS is newer than the threshold, and
  // stays safe -- which is the case a bare set of agent ids would have got wrong, cancelling a
  // peer's follow-up an hour after this process let the agent go.
  //
  // What moving the threshold later does admit is a row a peer inserted WHILE this process held
  // the agent and had not started yet when we look. That is traded, not absent: the peer has to
  // be mid-insert within milliseconds of a close this process just performed, and a peer running
  // a turn on an agent this process is holding is the contention this predicate already concedes
  // it cannot resolve from the store alone.
  private readonly handleDropped = new Map<string, number>();
  // Agents whose session is still closing, so a reopen can wait for it; see `open`.
  private readonly closing = new Map<string, Promise<void>>();

  constructor(private readonly sdk: CursorSdk, private readonly options: CursorHostOptions) {
    this.startedAt = options.now?.() ?? Date.now();
  }

  async open(request: OpenCursorSessionRequest): Promise<CursorSessionStatus> {
    const existing = this.sessions.get(request.sessionId);
    if (existing) return existing.status();
    // Reopening an agent waits for its previous session to finish closing, which cancels and
    // drains that session's run. Requests no longer wait for one another, and resuming the agent
    // while its old run is still live is refused by Cursor as busy.
    if (request.agentId !== undefined) await this.closing.get(request.agentId);
    if (this.sessions.has(request.sessionId)) return this.sessions.get(request.sessionId)!.status();
    const session = new CursorSession(this.sdk, {
      sessionId: request.sessionId,
      cwd: request.cwd,
      model: request.model,
      apiKey: this.options.apiKey,
      ...(this.options.mcpServers ? { mcpServers: this.options.mcpServers } : {}),
      ...(request.agentId === undefined ? {} : { agentId: request.agentId }),
      ...(this.options.now ? { now: this.options.now } : {}),
      ...(this.options.startWaitMs === undefined ? {} : { startWaitMs: this.options.startWaitMs }),
      ...(this.options.steerGraceMs === undefined ? {} : { steerGraceMs: this.options.steerGraceMs }),
      ...(this.options.resumeDelaysMs === undefined ? {} : { resumeDelaysMs: this.options.resumeDelaysMs }),
      ...(this.options.steerHandoffMs === undefined ? {} : { steerHandoffMs: this.options.steerHandoffMs }),
      ...(this.options.lostWaitMs === undefined ? {} : { lostWaitMs: this.options.lostWaitMs }),
      ...(this.options.wakeDelayMs === undefined ? {} : { wakeDelayMs: this.options.wakeDelayMs }),
      ...(this.options.openStore ? { goalActive: async (agentId: string) => (await this.goal(agentId, request.cwd)).goal?.status === "active" } : {}),
      recordPrompt: (record) => {
        const path = this.promptLogPath(record.agentId, request.cwd);
        if (path === undefined) return;
        // Never in the way of the turn: the message is already with Cursor. A record that cannot
        // be written costs the panel this one prompt after a restart, and says so.
        void appendPromptRecord(path, { runId: record.runId, text: record.text, atMs: record.atMs, ...(record.notice ? { notice: true as const } : {}), ...(record.continues ? { continues: true as const } : {}) }).catch((error: unknown) => {
          this.options.report?.(`could not record the prompt of ${record.runId} at ${path}: ${error instanceof Error ? error.message : String(error)}`);
        });
      },
    });
    this.sessions.set(request.sessionId, session);
    this.unsubscribes.set(request.sessionId, session.subscribe((event) => {
      // A run that ended in an exception rather than a result: the turn settles failed without
      // claiming why (the run itself may have finished), so its text is kept here, in the host's
      // diagnostics, rather than nowhere.
      if (event.type === "session/error") {
        this.options.report?.(`session ${request.sessionId}: run ended in an exception: ${event.message}`);
      }
      if (event.type === "session/notice") this.options.report?.(`session ${request.sessionId}: ${event.message}`);
      for (const listener of this.listeners) listener(event);
    }));
    // Only on a RESUME. A create makes its own reservation and holds the handle to it.
    if (request.agentId !== undefined) await this.releaseCreateReservation(request.agentId, request.cwd);
    return await session.open();
  }

  // `Agent.create` does not make an empty agent: it allocates turn 1 as a `queued` run, pins it
  // as the agent's `activeRunId`, and RETURNS it to the caller (`createAgent` in the installed
  // build). The first `send()` on that same object fills the reservation -- measured on a fresh
  // agent: `1:queued` -> `1:running` -> `1:finished`, `activeRunId` back to null.
  //
  // A RESUMED agent holds no such handle, so its `send()` takes the follow-up path, which calls
  // the busy check with `throwIfBusy: true` and refuses:
  //
  //   AgentBusyError: Agent agent-... already has active run run-...
  //
  // QiYan creates the agent at `create_session` and does NOT send a first turn -- it waits for
  // the owner. So a worker created and not messaged before this process ends is wedged FOREVER:
  // every later send resumes the agent and is refused, and the refusal reaches the owner through
  // `turn/start`'s uncertain-outcome path. Measured on a real worker, created 2026-12-04 21:41
  // and unusable from then on.
  //
  // What may be cancelled is narrowed by `isUnclaimedReservation`, which carries the reasoning
  // about what this predicate can and cannot tell apart. A run that is actually `running` is
  // never touched: that is a real turn, possibly another instance's, and `local: { force: true }`
  // would discard work this host cannot see.
  //
  // Best effort, and REPORTED rather than swallowed. Failing the open would turn a transient NFS
  // lock timeout into a worker that reads as dead, and `open()` is not "deliver this message" --
  // a history read reaches it too. A send that still cannot run carries the SDK's own reason, so
  // the owner is not left guessing; `report` is for the operator, because a catch that leaves no
  // trace is how the incident this fixes cost an hour of elimination.
  private async releaseCreateReservation(agentId: string, cwd: string): Promise<void> {
    const open = this.options.openStore;
    const cancel = this.sdk.Agent.cancelRun;
    if (open === undefined || cancel === undefined) return;
    // Whichever is later: this process never held a handle predating its own start, and if it
    // held one for this agent and dropped it, nothing created before that drop can be filled.
    const unclaimableBefore = Math.max(this.startedAt, this.handleDropped.get(agentId) ?? 0);
    try {
      const store = await open(cwd);
      try {
        // EVERY page, through the reader that already walks them. The SQLite backend orders
        // `turn_number ASC` with a default limit of 50, so a reservation left by a crash mid
        // send -- the highest turn number -- sits on the LAST page. One page would have found it
        // only on a worker with fewer than 50 turns, and silently missed every busier one.
        for (const run of await listRuns(store, agentId)) {
          if (!isUnclaimedReservation(run, unclaimableBefore)) continue;
          // `cwd` at the top level: that is `GetRunOptions`' local variant, and it is what scopes
          // the lookup to this workspace. See the declaration in sdk.ts.
          await cancel.call(this.sdk.Agent, run.runId, { cwd });
        }
      } finally {
        await store.dispose?.().catch(() => undefined);
      }
    } catch (error) {
      this.options.report?.(`stale-reservation release on ${agentId} did not complete: `
        + `${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    // The `Agent` object goes with the session, and any reservation it still held goes with it.
    // Recorded BEFORE the close, so a throw in teardown cannot lose the mark; a reservation
    // marked a moment early is one this process can no longer fill anyway.
    const dropped = session.agentId;
    if (dropped !== undefined) this.handleDropped.set(dropped, this.options.now?.() ?? Date.now());
    // Closed and drained BEFORE the subscription is dropped: closing settles the in-flight turn
    // as interrupted, and that terminal event is the only one a waiting caller will ever get.
    const closing = session.close();
    if (dropped !== undefined) {
      const done = closing.catch(() => undefined);
      this.closing.set(dropped, done);
      void done.then(() => { if (this.closing.get(dropped) === done) this.closing.delete(dropped); });
    }
    await closing;
    this.unsubscribes.get(sessionId)?.();
    this.unsubscribes.delete(sessionId);
  }

  // A thread's own conversation, read from the SDK's local store rather than from memory, so a
  // worker's past survives this process. `openStore` is injected because the store is the SDK's
  // and the host must stay drivable by a stand-in.
  async history(agentId: string, cwd: string): Promise<CursorHistoryTurn[]> {
    const open = this.options.openStore;
    if (!open) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
    }
    const store = await open(cwd);
    try {
      const transcript = await this.transcript(store, agentId, cwd);
      const prompts = await this.prompts(agentId, cwd);
      return await readAgentHistory(store, agentId, { transcript, prompts });
    } finally {
      await store.dispose?.().catch(() => undefined);
    }
  }

  // One turn's reasoning trace, by the id Cursor's store files that turn under.
  //
  // Separate from `history` on purpose: see `readTurnTrace`. The caller passes the RUN id,
  // which it holds because the stream reported it on `turn/completed`, AND the agent the run
  // must belong to -- the store is per workspace, so two workers sharing a cwd share it, and
  // `readTurnTrace` refuses a run that is not this agent's rather than serving a neighbour's
  // reasoning. A run id that does not resolve is reported, not answered as an empty trace.
  async trace(agentId: string, runId: string, cwd: string): Promise<Array<{ atMs?: number; text: string }>> {
    const open = this.options.openStore;
    if (!open) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
    }
    const store = await open(cwd);
    try {
      return await readTurnTrace(store, agentId, runId, await this.prompts(agentId, cwd));
    } finally {
      await store.dispose?.().catch(() => undefined);
    }
  }

  // The agent's goal, from its latest checkpoint. Cursor publishes no goal events and no goal
  // API; the conversation state it checkpoints is the one place a goal is written down.
  async goal(agentId: string, cwd: string): Promise<{ goal: CursorGoal | null; known: true }> {
    const open = this.options.openStore;
    if (!open) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
    }
    const store = await open(cwd);
    try {
      const { agents, checkpoints } = store;
      if (!agents || !checkpoints) {
        throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor store exposes no checkpoints, so a goal cannot be read");
      }
      return await readAgentGoal({ agents, checkpoints }, agentId);
    } finally {
      await store.dispose?.().catch(() => undefined);
    }
  }

  // Cursor's own transcript for an agent, which is where the owner's prompts actually live:
  // the SDK's run event stream records the agent's side of the turn and the run's ids, and no
  // user message at all.
  //
  // A transcript that does not EXIST yields nothing: a worker whose transcript was pruned, or
  // that has not written one yet, still has a history worth serving, and failing the whole read
  // would turn a missing prompt into a missing conversation.
  //
  // A transcript that exists and could not be READ is a failure, and is reported as one. It used
  // to yield nothing as well, and that answer is not "no prompts" but "every prompt gone": the
  // history comes back with none of the owner's messages in it, looks complete, and the runtime
  // caches it until the turn ends. Seen on a real worker an hour into one turn: the panel showed
  // only the worker's replies, while the same store read again returned all 53 prompts. Failing
  // leaves nothing cached, so the next read tries again.
  //
  // The cost is that an error that PERSISTS -- a permission change, a file grown past what one
  // string can hold -- now blocks the history until someone fixes the file, where it used to
  // drop only the prompts. That is the honest outcome: the alternative is a confident page that
  // is missing the owner's half of the conversation.
  private async transcript(
    store: LocalAgentStoreLike,
    agentId: string,
    cwd: string,
  ): Promise<readonly CursorTranscriptExchange[]> {
    const stateRoot = (store as { stateRoot?: unknown }).stateRoot;
    const path = cursorTranscriptPath({
      agentId,
      workspaceRef: cwd,
      ...(typeof stateRoot === "string" ? { stateRoot } : {}),
    });
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Said, with the path, because "no transcript" and "looked in the wrong place" read the
        // same from outside -- and the owner's messages are missing from the panel either way.
        if (!this.missingTranscripts.has(path)) {
          this.missingTranscripts.add(path);
          this.options.report?.(`no transcript for ${agentId} at ${path}; serving its history without the owner's messages`);
        }
        return [];
      }
      throw new AppError("OPERATION_FAILED", `cursor transcript is unreadable for ${agentId}`, {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    return parseCursorTranscript(text);
  }

  private promptLogPath(agentId: string, cwd: string): string | undefined {
    const root = this.options.promptLogRoot;
    return root === undefined ? undefined : cursorPromptLogPath({ agentId, workspaceRef: cwd, root });
  }

  // What this host recorded sending each run (`prompt-log.ts`). Unlike the transcript, a log that
  // cannot be read does not block the history: it is a second source for the owner's messages,
  // and the page falls back to the transcript alone, as it read before the log existed.
  private async prompts(agentId: string, cwd: string): Promise<ReadonlyMap<string, RecordedPrompt>> {
    const path = this.promptLogPath(agentId, cwd);
    if (path === undefined) return new Map();
    try {
      return await readPromptLog(path);
    } catch (error) {
      this.options.report?.(`prompt log for ${agentId} is unreadable at ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return new Map();
    }
  }

  // The account's model catalogue, asked of Cursor rather than assumed. Reporting only the
  // configured model as if it were the whole catalogue is what let an invented id ("composer-1")
  // sit in configuration until a real turn refused it -- and refused it at a layer that reported
  // the failure as something else entirely.
  async models(): Promise<CursorModelView[]> {
    const items = await this.catalogue();
    return items.map((item) => {
      const parameter = effortParameter(item.parameters);
      return {
        id: item.id,
        ...(item.displayName === undefined ? {} : { displayName: item.displayName }),
        // Every canonical level is offered for a model that HAS an effort dial, because every
        // one of them resolves to a real value on that model. Advertising only exact matches
        // would make `medium` unsettable on a model that jumps low -> high, which is the case
        // this mapping exists to handle. A model with no dial advertises none, so the tool layer
        // refuses by name instead of accepting a setting with nowhere to go.
        supportedReasoningEfforts: parameter === undefined
          ? []
          : CANONICAL_EFFORTS.map((reasoningEffort) => ({ reasoningEffort })),
        ...(parameter === undefined ? {} : { effortParameter: parameter }),
        ...(contextParameter(item.parameters) === undefined
          ? {}
          : { contextLengths: contextParameter(item.parameters)!.values }),
        ...(maxModeContextValues(item.parameters, item.variants).length === 0
          ? {}
          : { maxModeContextLengths: maxModeContextValues(item.parameters, item.variants) }),
        ...LocalCursorHost.defaults(item),
      };
    });
  }

  // The same selection a send would carry, split into the two dials the panel shows. Built from
  // `resolveSelection` on the same catalogue entry the send resolves against, so a report and a
  // send agree for as long as both call it with the same owner settings -- which is why the
  // per-value maps below exist: the panel has no catalogue of its own to resolve against.
  private static defaults(item: CursorCatalogueEntry): {
    defaultEffort?: string; defaultContextLength?: string; defaultContextDowngradedFrom?: string;
    defaultEffortDowngradedFrom?: string;
    defaultsAllMaxMode?: true; defaultOtherParams?: ReadonlyArray<{ id: string; value: string }>;
    defaultContextByEffort?: Record<string, string>; defaultEffortByContext?: Record<string, string>;
  } {
    const effort = effortParameter(item.parameters);
    const context = contextParameter(item.parameters);
    const selection = defaultSelection(item.parameters, item.variants);
    if (selection === undefined) return {};
    const valueOf = (
      chosen: CursorSelectionChoice | undefined, id: string | undefined,
    ): string | undefined => (id === undefined ? undefined : chosen?.params.find((param) => param.id === id)?.value);
    const chosenEffort = valueOf(selection, effort?.id);
    const chosenContext = valueOf(selection, context?.id);
    // By id, never "the first difference": the nearest ordinary variant can differ on both
    // dials, and reporting an effort level as a context length is a sentence about nothing.
    const movedOn = (id: string | undefined): string | undefined =>
      id === undefined ? undefined : selection.downgraded?.find((entry) => entry.id === id)?.from;
    const others = selection.params.filter((param) => param.id !== effort?.id && param.id !== context?.id);
    // What a turn carries when the owner sets ONE dial. The whole-variant choice means setting
    // either dial can move the other, so a panel that reported only the no-setting pair would
    // name a value the turn did not carry -- the same failure as reporting a default over an
    // owner's own setting, arriving by the other door. Few values on each dial, so this is a
    // handful of resolutions per model rather than a combinatorial one.
    const pairs = (
      set: { id: string; values: readonly string[] } | undefined, read: string | undefined,
    ): Record<string, string> | undefined => {
      if (set === undefined || read === undefined) return undefined;
      const map: Record<string, string> = {};
      for (const value of set.values) {
        const resolved = resolveSelection(item.parameters, item.variants, [{ id: set.id, value }]);
        const paired = valueOf(resolved, read);
        if (paired !== undefined) map[value] = paired;
      }
      return Object.keys(map).length === 0 ? undefined : map;
    };
    const contextByEffort = pairs(effort, context?.id);
    const effortByContext = pairs(context, effort?.id);
    return {
      ...(chosenEffort === undefined ? {} : { defaultEffort: chosenEffort }),
      ...(chosenContext === undefined ? {} : { defaultContextLength: chosenContext }),
      ...(movedOn(context?.id) === undefined ? {} : { defaultContextDowngradedFrom: movedOn(context?.id)! }),
      // The effort moves too when the nearest ordinary variant carries a different one. QiYan
      // choosing the owner's effort level is a real trade -- cost over reasoning -- and the only
      // honest thing to do with it is say so, rather than report the substitute as the default.
      ...(movedOn(effort?.id) === undefined ? {} : { defaultEffortDowngradedFrom: movedOn(effort?.id)! }),
      ...(selection.everyVariantMaxMode === undefined ? {} : { defaultsAllMaxMode: true as const }),
      ...(others.length === 0 ? {} : { defaultOtherParams: others.map((param) => ({ ...param })) }),
      ...(contextByEffort === undefined ? {} : { defaultContextByEffort: contextByEffort }),
      ...(effortByContext === undefined ? {} : { defaultEffortByContext: effortByContext }),
    };
  }

  // The catalogue, fetched once per host. It names which parameter carries effort on each model
  // and what that model's levels are, so a send can resolve the owner's level without a round
  // trip. Cached because it changes when the account's plan does, not during a turn.
  private async catalogue(): Promise<CursorCatalogueEntry[]> {
    if (this.models_) return this.models_;
    const list = this.sdk.Cursor?.models?.list;
    if (!list) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this @cursor/sdk exposes no model catalogue");
    }
    const items = await list.call(this.sdk.Cursor!.models);
    this.models_ = items.flatMap((item) => (typeof item.id === "string" && item.id.length > 0
      ? [{
        id: item.id,
        ...(typeof item.displayName === "string" ? { displayName: item.displayName } : {}),
        parameters: item.parameters,
        ...(item.variants === undefined ? {} : { variants: item.variants }),
      }]
      : []));
    return this.models_;
  }

  // The model this turn runs on, as the SDK wants it: an id plus the parameters that carry the
  // owner's reasoning effort ON THAT MODEL. A plain string is NOT accepted by the SDK -- it
  // reads `.id` off this value and throws `Cannot use this model: undefined` otherwise.
  // Resolve what STORAGE holds against what the model DECLARES.
  //
  // Storage holds one vocabulary -- the provider's own -- because resolution happens at set
  // time. So a declared value passes through untouched, and that is the ordinary path.
  //
  // The ladder fallback is PERMANENT, not transitional. A row written by an earlier binary holds
  // a canonical word (`medium`), and Cursor is `settingsPersistNatively: false`, so
  // `consumeSettingsIfNative` never clears a pending setting: a stale value lives for the life of
  // the SESSION, not of a release. Refusing it here would fail every turn of that session until
  // someone happened to set the effort again. `refreshSessionOptions` rewrites such rows in the
  // background, so this becomes removable on EVIDENCE -- no stale rows left -- rather than on a
  // calendar.
  private async selection(model: string | undefined, effort: string | undefined, sessionModel: string, contextLen?: string):
  Promise<CursorModelSelection | undefined> {
    const id = model ?? sessionModel;
    let entry: CursorCatalogueEntry | undefined;
    try {
      entry = (await this.catalogue()).find((candidate) => candidate.id === id);
    } catch (error) {
      // An SDK build that exposes NO catalogue cannot answer this, ever, and a turn on such a
      // build should still run: it carries no selection, exactly as every turn did before this
      // host asked for defaults. That is a property of the build, not a passing failure.
      //
      // Anything else -- an expired key, a refused request, a network failure -- is passing, and
      // it is deliberately NOT swallowed. Swallowing it would run the turn on a selection QiYan
      // cannot name while reporting a default it did not send, which is the silent state this
      // whole change exists to end. The turn fails with the catalogue's own reason instead.
      if (!(error instanceof AppError) || error.code !== "UNSUPPORTED_CAPABILITY") throw error;
      if (effort !== undefined || contextLen !== undefined) throw error;
      return model === undefined ? undefined : { id };
    }
    // What the owner has actually chosen, in the catalogue's own vocabulary.
    const wanted: Array<{ id: string; value: string }> = [];
    if (effort !== undefined) {
      const parameter = entry === undefined ? undefined : effortParameter(entry.parameters);
      if (parameter === undefined) {
        throw new AppError("UNSUPPORTED_CAPABILITY", `${id} has no reasoning effort to set`);
      }
      wanted.push({ id: parameter.id, value: resolveStoredEffort(parameter, effort) });
    }
    if (contextLen !== undefined) {
      const parameter = entry === undefined ? undefined : contextParameter(entry.parameters);
      if (parameter === undefined) {
        throw new AppError("UNSUPPORTED_CAPABILITY", `${id} has no context length to set`);
      }
      // No ladder here, and no rounding. Context lengths are not ranked -- `set_option` stores
      // one of the model's declared values, and a value this model does not declare is a
      // refusal rather than a guess at the nearest one.
      if (!parameter.values.includes(contextLen)) {
        throw new AppError("UNSUPPORTED_CAPABILITY",
          `unknown context length ${contextLen}; ${id} offers ${parameter.values.join(", ")}`);
      }
      wanted.push({ id: parameter.id, value: contextLen });
    }
    // One whole variant the catalogue declares, chosen to honour everything the owner set. Never
    // a parameter-by-parameter merge: max mode is a property of the COMBINATION, so a default
    // attached to an owner's ordinary-tier choice can buy the dearer tier behind their back.
    const choice = entry === undefined ? undefined : resolveSelection(entry.parameters, entry.variants, wanted);
    const params = choice?.params ?? wanted;
    if (model === undefined && params.length === 0) return undefined;
    return { id, params };
  }

  // The agents the SDK's own local store holds for a workspace. This answers "what Cursor
  // sessions exist here", which is what adoption needs; it does NOT answer "which agent did
  // operation X create", because the SDK records no creation source on an agent. The capability
  // `threadsDiscoverableBySource` stays false for exactly that reason, and recovery still
  // refuses rather than reading this list as proof.
  async listAgents(request: { cwd?: string; archived?: boolean; limit?: number; cursor?: string }):
  Promise<{ items: CursorAgentSummary[]; nextCursor?: string }> {
    const list = this.sdk.Agent.list;
    if (!list) throw new AppError("UNSUPPORTED_CAPABILITY", "this @cursor/sdk cannot list agents");
    const page = await list.call(this.sdk.Agent, {
      runtime: "local",
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.limit === undefined ? {} : { limit: request.limit }),
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    });
    const wantArchived = request.archived === true;
    const items: CursorAgentSummary[] = [];
    for (const raw of page.items ?? []) {
      const agentId = typeof raw.agentId === "string" ? raw.agentId : undefined;
      if (agentId === undefined || agentId.length === 0) continue;
      if ((raw.archived === true) !== wantArchived) continue;
      items.push({
        agentId,
        ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
        ...(typeof raw.name === "string" ? { name: raw.name } : {}),
        ...(typeof raw.summary === "string" ? { summary: raw.summary } : {}),
        ...(typeof raw.lastModified === "number" ? { lastModified: raw.lastModified } : {}),
        ...(typeof raw.createdAt === "number" ? { createdAt: raw.createdAt } : {}),
        ...(typeof raw.status === "string" ? { status: raw.status } : {}),
        archived: raw.archived === true,
      });
    }
    return { items, ...(typeof page.nextCursor === "string" ? { nextCursor: page.nextCursor } : {}) };
  }

  // Archiving is a store operation on an agent, not on a live session, so it does not require one
  // to be open. A session QiYan still holds open is closed first: leaving it open would let a
  // later send resurrect an agent the owner just archived.
  async setArchived(agentId: string, archived: boolean, cwd?: string): Promise<void> {
    const call = archived ? this.sdk.Agent.archive : this.sdk.Agent.unarchive;
    if (!call) {
      throw new AppError("UNSUPPORTED_CAPABILITY",
        `this @cursor/sdk cannot ${archived ? "archive" : "unarchive"} an agent`);
    }
    for (const [sessionId, session] of this.sessions) {
      if (session.agentId === agentId) await this.close(sessionId);
    }
    await call.call(this.sdk.Agent, agentId, ...(cwd === undefined ? [] : [{ cwd }]));
  }

  async send(sessionId: string, uuid: string, text: string, options?: CursorSendRequest): Promise<boolean> {
    const session = this.require(sessionId);
    // Handed over unresolved: the lookup can go to Cursor for its catalogue, and a stop during it
    // must find the turn already starting.
    const model = this.selection(options?.model, options?.effort, session.model, options?.contextLen);
    // Observed here too: a send refused before it reads the lookup must not leave its failure unhandled.
    model.catch(() => undefined);
    return await session.send(uuid, text, {
      ...(options?.images ? { images: options.images } : {}),
      model,
    });
  }

  async steer(sessionId: string, text: string): Promise<CursorSteerResult> {
    return await this.require(sessionId).steer(text);
  }

  async interrupt(sessionId: string): Promise<void> { await this.require(sessionId).interrupt(); }

  async stopBackgroundWork(sessionId: string): Promise<{ stopped: number; remaining: number }> {
    return await this.require(sessionId).stopBackgroundWork();
  }

  async compact(sessionId: string): Promise<void> { await this.require(sessionId).compact(); }

  async status(sessionId: string): Promise<CursorSessionStatus> { return this.require(sessionId).status(); }

  async agentId(sessionId: string): Promise<string | undefined> { return this.require(sessionId).agentId; }

  subscribe(listener: (event: CursorSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // The same reading the Claude host gives, in the same shape, so one drain contract serves both
  // providers and neither one's quirks leak into it.
  async quiesce(): Promise<QuiesceReport> {
    const sessions = [...this.sessions.values()].map((session) => session.status());
    const working = sessions.find((session) => session.inFlightTurns.length > 0);
    if (working) return { empty: false, sessions, reason: "turn_in_flight" };
    // Background commands outlive the turn that started them, and their results live only in
    // this process.
    const busy = sessions.find((session) => session.backgroundTasks.length > 0);
    if (busy) return { empty: false, sessions, reason: "background_tasks" };
    return { empty: true, sessions };
  }

  async shutdown(): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) await this.close(sessionId);
  }

  private require(sessionId: string): CursorSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new AppError("UNKNOWN_SESSION", `cursor session is not loaded: ${sessionId}`);
    return session;
  }
}
