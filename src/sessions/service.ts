import { turnNoLongerSteerable, type AppServerPool } from "../app-server/pool.ts";
import { AppError } from "../core/errors.ts";
import type { RegistrySession, SessionRegistry } from "../registry/session-registry.ts";
import type { DeliveryStore } from "../storage/delivery-store.ts";
import type { ConversationBinding } from "../chat-apps/shared/binding.ts";
import type { PendingSessionSettings, SessionControlStore } from "../storage/session-control-store.ts";
import type { FinalMessageStore, LogicalFinalMessage } from "./final-messages.ts";
import type { ProjectWorkspacePolicy } from "./project-workspace.ts";
import type { ThreadGate } from "./thread-gate.ts";
import { WorkspaceRouter } from "../endpoints/workspace-router.ts";
import type { EndpointManager } from "../endpoints/manager.ts";
import type { EndpointWorkLease } from "../endpoints/types.ts";
import type { NativeSessionIdentity, NativeSessionView } from "./native-session-state.ts";
import { NativeSessionState } from "./native-session-state.ts";
import { repairActiveTurnIdentity } from "./native-session-probe.ts";
import { createHistoryScanBudget } from "../app-server/thread-history.ts";
import { waitForCompactionEvidence } from "./compaction.ts";
import { declaredEffortValues, isCanonicalEffort, resolveEffort, resolveStoredEffort } from "../cursor-host/effort.ts";

interface OptionContext {
  readonly available: any[];
  readonly row: any;
  readonly pending: PendingSessionSettings;
  readonly observed: { model?: string | null; effort?: string | null };
}

/** One option, as the owner sees it. `applied` is what the last turn was SENT with. */
export interface SessionOptionView {
  readonly name: string;
  readonly settable: boolean;
  readonly values: readonly string[];
  // Recorded and not yet sent.
  readonly requested: string | null;
  // What the most recent turn was sent with -- a self-echo, strengthened by provider
  // notifications where a provider has them and never strengthened for Cursor. It is called
  // `applied`, not `current`, because QiYan knows what it SENT and not what the provider did
  // with it. There is deliberately no third field claiming provider confirmation: for two of
  // three providers nothing could write it.
  readonly applied: string | null;
  // Values in `values` that change the provider's billing tier rather than only the setting.
  // Named so the panel and the tool can mark them; empty and absent mean the same thing.
  readonly maxModeValues?: readonly string[];
  readonly note?: string;
}

export class SessionService {
  constructor(
    private readonly pool: AppServerPool,
    private readonly registry: SessionRegistry,
    private readonly native: NativeSessionState,
    private readonly controls: SessionControlStore,
    private readonly finals: FinalMessageStore,
    private readonly deliveries: DeliveryStore,
    private readonly workspaces: Pick<ProjectWorkspacePolicy, "prepareExisting" | "assertDispatchable"> | WorkspaceRouter,
    private readonly gate: ThreadGate,
    private readonly endpoints?: Pick<EndpointManager, "withWorkLease" | "runWithWorkLease">,
    // Does the endpoint's backend persist model/effort itself (Codex app-server), so a turn
    // CONSUMES the pending setting? For Claude there is no server: the setting must stay sticky
    // in SessionControlStore and re-apply every turn, so this returns false and consume is skipped.
    private readonly settingsPersistNatively: (endpointId: string) => boolean = () => true,
    private readonly onTurnAccepted: (session: RegistrySession, turnId: string) => void = () => undefined,
    private readonly observedSettings: (
      endpointId: string,
      threadId: string,
      mappingId: string,
    ) => { model?: string | null; effort?: string | null } = () => ({}),
    // Whether the endpoint's provider has goals at all. A provider without them is never asked:
    // its refusal would fail the status read that every dashboard poll makes. Appended rather
    // than grouped with the other capability predicate on purpose -- this is a positional
    // signature, and inserting a parameter in the middle rebinds every caller's later arguments
    // silently.
    private readonly supportsGoals: (endpointId: string) => boolean = () => true,
    // Which options the endpoint's PROVIDER takes, before any model is consulted. Appended, for
    // the reason the comment above gives.
    private readonly settableOptions: (endpointId: string) => readonly string[] = () => ["model", "effort"],
    // Whether the provider carries out a goal command as a TURN the model runs (Claude, Cursor),
    // rather than as a call to a goal API (Codex). Such a turn needs the session's pending
    // settings like any other, and a goal API -- whose parameters are closed -- must not be sent
    // them. Appended, for the reason given above.
    private readonly goalCommandsAreTurns: (endpointId: string) => boolean = () => false,
  ) {}

  // The pending settings as a turn takes them: columns as they are, options only those the
  // provider declares. Shared by the send path and the goal commands that run as turns.
  private turnSettings(session: RegistrySession, pending = this.controls.settings(session.endpoint, session.thread_id, session.mapping_id)): Record<string, unknown> {
    const { options: pendingOptions, ...columns } = pending;
    const projected = Object.fromEntries(Object.entries(pendingOptions ?? {})
      .filter(([name]) => this.settableOptions(session.endpoint).includes(name)));
    return { ...columns, ...projected };
  }

  private goalCommandSettings(session: RegistrySession): Record<string, unknown> {
    return this.goalCommandsAreTurns(session.endpoint) ? this.turnSettings(session) : {};
  }

  async send(nickname: string, text: string, options: {
    mode?: "auto" | "start" | "steer";
    clientUserMessageId?: string;
    input?: unknown[];
    settings?: PendingSessionSettings;
    captureBaselineTurn?: boolean;
    prepareInput?(context: { session: RegistrySession; projectRoot: string; lease?: EndpointWorkLease }): Promise<unknown[]>;
    onBeforeNativeDispatch?(context: {
      session: RegistrySession;
      mode: "start" | "steer";
      activeTurnId?: string;
      baselineTurnId?: string | null;
      lease?: EndpointWorkLease;
    }): void | Promise<void>;
    onTurnAccepted?(context: { session: RegistrySession; mode: "start" | "steer"; turnId: string }): void;
  } = {}): Promise<{ mode: "start" | "steer"; turnId: string; terminal?: boolean; appliedSettings?: { model?: string; effort?: string } }> {
    return this.runVerifiedExecution(nickname, async (session, cwd, lease) => {
      const current = await this.currentNative(session, lease);
      // "error" is the app-server's verdict on the LAST turn, not on the session. Measured against
      // codex 0.150.1: a warm thread/resume leaves it systemError, but turn/start is accepted and
      // flips the thread back to active -- the next turn is what clears it. And an error view
      // provably has no turn running: thread/status/changed nulls activeTurnId for every
      // non-active status. So refusing here protected nothing and was the whole outage: one
      // upstream "model is at capacity" left a worker unreachable until its endpoint was
      // restarted, which is itself refused while any managed thread is unprovable.
      //
      // A session that is genuinely broken still fails -- on the dispatch, with the provider's
      // own reason, which is a better answer than a blanket refusal that names nothing.
      if (current.status === "error" && current.activeTurnId !== null) {
        throw new AppError("ENDPOINT_UNAVAILABLE", `${nickname} native session is in an error state`);
      }
      const activeTurn = current.status === "active" ? current.activeTurnId ?? undefined : undefined;
      // Busy on background work is not an unresolved turn identity: there is no turn, and the
      // provider queues a new message behind the work rather than colliding with it. Refusing
      // here made a worker unreachable for as long as its subagent ran.
      if (current.status === "active" && !activeTurn && !current.backgroundWork) {
        throw new AppError("SESSION_BUSY", `${nickname} has an active turn whose identity is still being refreshed`);
      }
      const mode = options.mode ?? "auto";
      if (activeTurn) {
        if (mode === "start") throw new AppError("SESSION_BUSY", `${nickname} already has an active turn`);
      } else if (mode === "steer") throw new AppError("SESSION_IDLE", `${nickname} has no active turn`);
      const input = options.prepareInput
        ? await options.prepareInput({ session, projectRoot: cwd, ...(lease ? { lease } : {}) })
        : options.input ?? [{ type: "text", text, text_elements: [] }];
      this.assertExactManaged(nickname, session.mapping_id);
      // Steers into a running turn. `fallBack`: when that turn has moved on, the message is sent as a
      // turn of its own instead (see below); off for the one retry after a refused start, so the two
      // can never chase each other.
      const steerInto = async (activeTurn: string, fallBack: boolean): Promise<{ mode: "steer"; turnId: string } | undefined> => {
        await options.onBeforeNativeDispatch?.({ session, mode: "steer", activeTurnId: activeTurn, ...(lease ? { lease } : {}) });
        this.assertExactManaged(nickname, session.mapping_id);
        try {
          const response = await this.pool.request<{ turnId: string }>(session.endpoint, "turn/steer", {
            threadId: session.thread_id, ...(options.clientUserMessageId ? { clientUserMessageId: options.clientUserMessageId } : {}), input, expectedTurnId: activeTurn,
          }, undefined, lease);
          options.onTurnAccepted?.({ session, mode: "steer", turnId: response.turnId });
          this.onTurnAccepted(session, response.turnId);
          return { mode: "steer" as const, turnId: response.turnId };
        } catch (error) {
          if (!options.clientUserMessageId) throw error;
          // Best-effort proof that the message landed despite the failure. It scans history for
          // the turn, and on a long-lived worker that scan can run out of budget — especially
          // when the turn it is looking for was never written, which is exactly the case where
          // the steer failed because that turn had already finished.
          //
          // A proof that could not be carried out proves nothing, so the ORIGINAL failure stands.
          // Reporting the scan's own exhaustion instead replaced an actionable message ("that
          // turn is no longer running; send it as a new turn") with an internal one about a
          // budget, for a send the user simply needs to retry.
          const items = await this.pool.historyReader(session.endpoint, lease).exactTurnItems(
            session.thread_id, activeTurn, { budget: createHistoryScanBudget() },
          ).catch(() => undefined);
          const proven = items?.items.some((item) => item.type === "userMessage" && item.clientId === options.clientUserMessageId) ?? false;
          if (proven) {
            options.onTurnAccepted?.({ session, mode: "steer", turnId: activeTurn });
            this.onTurnAccepted(session, activeTurn);
            return { mode: "steer" as const, turnId: activeTurn };
          }
          // The turn this steered into has moved on: it finished between choosing it and
          // dispatching, and the provider refuses to redirect the message into work the sender
          // never saw. That refusal is right for a caller that meant one SPECIFIC turn, and
          // wrong for someone typing a message — their intent is "send this to the worker", and
          // handing them a turn-identity conflict to act on drops what they wrote for a race
          // they cannot see. Send it as its own turn instead.
          //
          // Safe to retry with the same id: the endpoint drops a duplicate message uuid rather
          // than starting a second turn, so if the steer did land after all, this reconciles
          // against it instead of doubling it.
          if (!fallBack || mode === "steer" || !turnNoLongerSteerable(error)) throw error;
          return undefined;
        }
      };
      if (activeTurn) {
        const steered = await steerInto(activeTurn, true);
        if (steered) return steered;
      }
      const pending = options.settings ?? this.controls.settings(session.endpoint, session.thread_id, session.mapping_id);
      // `options` is DELIBERATELY NOT spread into the turn parameters below. The spread reaches
      // the real Codex app-server, whose `TurnStartParams` is generated and closed, so an extra
      // key there is a protocol error on a provider that has no such option in the first place.
      // The providers that take these receive them through their own send path.
      // `options` is DELIBERATELY not spread wholesale. Each one is projected per provider, so a
      // key only ever reaches a provider that declares it.
      const settings = this.turnSettings(session, pending);
      this.assertExactManaged(nickname, session.mapping_id);
      const baselineTurnId = options.onBeforeNativeDispatch && options.captureBaselineTurn === true
        ? (await this.pool.historyReader(session.endpoint, lease).latestTurn(session.thread_id))?.id ?? null
        : undefined;
      await options.onBeforeNativeDispatch?.({
        session,
        mode: "start",
        ...(baselineTurnId === undefined ? {} : { baselineTurnId }),
        ...(lease ? { lease } : {}),
      });
      this.assertExactManaged(nickname, session.mapping_id);
      const generation = this.endpointGeneration(session.endpoint, lease);
      const startToken = this.native.captureStart(this.nativeIdentity(session), generation);
      let response: { turn: { id: string; status?: string; queued?: boolean }; runningTurnId?: string };
      try {
        response = await this.pool.startTurn<{
          turn: { id: string; status?: string; queued?: boolean };
          runningTurnId?: string;
        }>(session.endpoint, {
          threadId: session.thread_id, cwd, ...(options.clientUserMessageId ? { clientUserMessageId: options.clientUserMessageId } : {}), input, ...settings,
        }, undefined, lease);
      } catch (error) {
        // The worker began a turn of its own between the check above and this start (a Pi worker's
        // schedule, say), and the endpoint names it and says the message was not taken. What the
        // sender wanted is what an `auto` send does with a running turn: steer into it. Once, and only
        // on that definite answer; `start` callers rely on SESSION_BUSY meaning "already running".
        const running = definitelyBusyWith(error);
        if (mode !== "auto" || running === undefined) throw error;
        const steered = await steerInto(running, false);
        if (!steered) throw error;
        return steered;
      }
      options.onTurnAccepted?.({ session, mode: "start", turnId: response.turn.id });
      this.onTurnAccepted(session, response.turn.id);
      // The PENDING shape, not the projected one: `consumeSettings` clears the JSON column by
      // key, and the projection has already flattened those keys away.
      this.consumeSettingsIfNative(session.endpoint, session.thread_id, session.mapping_id, pending);
      const terminal = new Set(["completed", "failed", "interrupted"]).has(response.turn.status ?? "");
      if (terminal) {
        this.native.observe(session.endpoint, generation, "turn/completed", {
          threadId: session.thread_id,
          turn: response.turn,
        });
      } else if (response.turn.queued === true) {
        // The endpoint accepted the send but has NOT begun it: it is behind a turn that is still
        // running. Adopting it as the active turn is the same mistake the notification side used
        // to make -- every later interrupt then names a turn the endpoint refuses to interrupt,
        // which is what broke the panel's stop button.
        //
        // The session IS active though, so leaving the tracker alone strands it on a stale
        // identity nothing corrects. The endpoint said which turn is running in the same breath,
        // and that is better than any probe: a history read can only ask "is the newest turn
        // active?", and with a queue the newest turn is precisely the one that is not.
        //
        // Fenced on the revision captured before the dispatch, so a notification that arrived
        // while this was in flight -- which is fresher evidence than an answer already on the
        // wire -- wins and this becomes a no-op.
        if (response.runningTurnId !== undefined) {
          this.native.applyRefresh(startToken, { status: "active", activeTurnId: response.runningTurnId });
        }
      } else if (this.native.applyStartResponse(startToken, response.turn.id) === "refresh-required") {
        await this.repairNative(session, lease);
      }
      return { mode: "start" as const, turnId: response.turn.id, terminal, appliedSettings: settings };
    }, true);
  }

  // Returns the interrupted turn's id, or — when the session was busy with work that belongs
  // to no turn — a report of the background work stopped instead. The caller has to be able
  // to tell those apart: there is no turn id to name in the second case, and inventing one
  // would put a turn that never ran into the operation receipt.
  async interrupt(nickname: string, turnId?: string, options: {
    existingLease?: EndpointWorkLease;
    recoverExactTurn?: boolean;
    onBeforeNativeDispatch?(turnId: string): void;
    onBeforeBackgroundStop?(): void;
  } = {}): Promise<string | { stoppedBackgroundWork: number }> {
    const expected = this.registeredControl(nickname);
    return this.withMutationLease(expected.endpoint, (lease) => this.gate.run(expected.endpoint, expected.thread_id, async () => {
      const session = this.assertExactRegisteredControl(nickname, expected.mapping_id);
      const current = await this.currentNative(session, lease);
      let active = current.status === "active" ? current.activeTurnId ?? undefined : undefined;
      if (!active && current.status === "active" && options.recoverExactTurn && turnId) active = turnId;
      if (current.status === "active" && !active && current.backgroundWork) {
        // A turn-specific stop never authorizes stopping tasks left behind by that turn.
        if (turnId !== undefined) throw new AppError("OPERATION_CONFLICT", `turn ${turnId} is no longer active`);
        // The session is busy with work that belongs to no turn of OURS: a Claude background
        // command or subagent still running after the turn that started it ended, or a turn
        // Claude started for itself answering a task notification. Stopping that is the only
        // way back to idle, and therefore the only way to archive or restart the session —
        // there is no turn WE can name to interrupt, so refusing here left it busy with nothing
        // able to end it. The endpoint decides which of the two it is and acts accordingly;
        // from here they are the same request.
        //
        // Only a Claude or Pi endpoint ever reports background work, so this is not a capability
        // probe and a failure here is a real failure — reported as OPERATION_UNCERTAIN
        // rather than a "busy" code, because those are all classified as proving no effect
        // and would discard the checkpoint written a line above. Tasks may well have been
        // stopped before the response was lost.
        options.onBeforeBackgroundStop?.();
        const response = await this.pool.request<unknown>(
          session.endpoint, "thread/tasks/stop", { threadId: session.thread_id }, undefined, lease,
        ).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
        if (response instanceof Error) {
          throw new AppError("OPERATION_UNCERTAIN", `${nickname} background work may or may not have stopped`, { cause: response });
        }
        // An answer without the counts has not told us what the endpoint did.
        const stopped = backgroundStopReport(response);
        if (!stopped) throw new AppError("OPERATION_UNCERTAIN", `${nickname} reported no usable result for its background work`);
        if (stopped.remaining > 0) {
          // Some stopped and some did not: an effect was applied, so this must not be recorded
          // as a failure that proves nothing happened.
          if (stopped.stopped > 0) {
            throw new AppError("OPERATION_UNCERTAIN",
              `${nickname} stopped ${stopped.stopped} background task(s); ${stopped.remaining} did not stop`);
          }
          throw new AppError("SESSION_BUSY", `${nickname} has ${stopped.remaining} background task(s) that did not stop`);
        }
        // Nothing was running after all — the active belief was stale, and the endpoint has
        // just corrected it. There was no work to interrupt, which is SESSION_IDLE, not a
        // success reporting an interrupt that never happened.
        if (stopped.stopped === 0) throw new AppError("SESSION_IDLE", `${nickname} has no active turn`);
        return { stoppedBackgroundWork: stopped.stopped };
      }
      // Active, no turn named, and no background work to explain it: the identity really is
      // unresolved. This is the Codex case, and the refusal it has always given.
      if (current.status === "active" && !active) {
        throw new AppError("SESSION_BUSY", `${nickname} has an active turn whose identity is still being refreshed`);
      }
      if (!active && options.recoverExactTurn && turnId) {
        const target = await this.pool.historyReader(session.endpoint, lease).findTurn(
          session.thread_id, turnId, createHistoryScanBudget(),
        );
        if (target && isTerminalStatus(target.status) && options.recoverExactTurn) return turnId!;
        if (turnId && !target) throw new AppError("OPERATION_UNCERTAIN", `turn ${turnId} is not present in authoritative history`);
      }
      if (!active) throw new AppError("SESSION_IDLE", `${nickname} has no active turn`);
      if (turnId && turnId !== active) throw new AppError("OPERATION_CONFLICT", `active turn is ${active}, not ${turnId}`);
      this.assertExactRegisteredControl(nickname, expected.mapping_id);
      options.onBeforeNativeDispatch?.(String(active));
      await this.pool.interrupt(session.endpoint, session.thread_id, active, lease);
      this.native.observe(session.endpoint, this.endpointGeneration(session.endpoint, lease), "turn/completed", {
        threadId: session.thread_id,
        turn: { id: active, status: "interrupted" },
      });
      return String(active);
    }), options.existingLease);
  }

  async compact(nickname: string, options: {
    onBeforeNativeDispatch?(evidence: {
      endpointId: string;
      threadId: string;
      mappingId: string;
      baselineCompactionItemIds: string[];
      baselineTurnId: string | null;
      baselineTurnCompactionItemIds?: string[];
    }): void;
    // The endpoint files an idle compaction under the turn before it (a provider capability).
    compactionJoinsLastTurn?(endpointId: string): boolean;
  } = {}): Promise<{ compactionItemId: string; baselineCompactionItemIds: string[] }> {
    return this.runVerifiedExecution(nickname, async (session, _cwd, lease) => {
      const before = await this.readWithTurns(session.endpoint, session.thread_id, lease);
      if (before.thread.status?.type === "active" || before.thread.turns.some((turn: any) => !isTerminalStatus(turn.status))) {
        throw new AppError("SESSION_BUSY", `${nickname} has an active turn`);
      }
      const baselineTurnId = before.thread.turns.at(-1)?.id ?? null;
      const baselineCompactionItemIds: string[] = [];
      // A provider that files an idle compaction under the turn before it has the baseline turn's
      // own compactions recorded: a new one there is the evidence too.
      const baselineTurnCompactionItemIds = baselineTurnId === null || options.compactionJoinsLastTurn?.(session.endpoint) !== true
        ? undefined
        : await this.turnCompactionItemIds(session.endpoint, session.thread_id, baselineTurnId, lease);
      options.onBeforeNativeDispatch?.({
        endpointId: session.endpoint,
        threadId: session.thread_id,
        mappingId: session.mapping_id,
        baselineCompactionItemIds,
        baselineTurnId,
        ...(baselineTurnCompactionItemIds === undefined ? {} : { baselineTurnCompactionItemIds }),
      });
      await this.pool.request(session.endpoint, "thread/compact/start", { threadId: session.thread_id }, undefined, lease);
      const compactionItemId = await waitForCompactionEvidence(async () => (
        await this.compactionItemIdsAfter(session.endpoint, session.thread_id, baselineTurnId, lease, baselineTurnCompactionItemIds)
      )[0]);
      if (!compactionItemId) throw new AppError("OPERATION_UNCERTAIN", `compaction completion is not yet visible for ${nickname}`);
      return { compactionItemId, baselineCompactionItemIds };
    });
  }

  // The compactions after the baseline turn and, given the ones the baseline turn held before the
  // dispatch, any new one in it.
  async compactionItemIdsAfter(
    endpointId: string,
    threadId: string,
    baselineTurnId: string | null,
    lease?: EndpointWorkLease,
    baselineTurnCompactionItemIds?: readonly string[],
  ): Promise<string[]> {
    const reader = this.pool.historyReader(endpointId, lease);
    const budget = createHistoryScanBudget();
    const suffix = await reader.descendingSuffix(threadId, baselineTurnId ?? undefined, budget);
    if (baselineTurnId && !suffix.anchorFound) {
      throw new AppError("OPERATION_UNCERTAIN", "compaction baseline turn is absent from authoritative history");
    }
    const ids: string[] = [];
    if (baselineTurnId && baselineTurnCompactionItemIds) {
      const known = new Set(baselineTurnCompactionItemIds);
      ids.push(...(await this.turnCompactionItemIds(endpointId, threadId, baselineTurnId, lease, budget)).filter((id) => !known.has(id)));
    }
    for (const turn of [...suffix.turns].reverse()) {
      const exact = await reader.exactTurnItems(threadId, turn.id, { budget });
      ids.push(...exact.items.filter((item) => item.type === "contextCompaction").map((item) => item.id));
    }
    return ids;
  }

  private async turnCompactionItemIds(
    endpointId: string,
    threadId: string,
    turnId: string,
    lease?: EndpointWorkLease,
    budget = createHistoryScanBudget(),
  ): Promise<string[]> {
    const exact = await this.pool.historyReader(endpointId, lease).exactTurnItems(threadId, turnId, { budget });
    return exact.items.filter((item) => item.type === "contextCompaction").map((item) => item.id);
  }

  activeTurnId(nickname: string): string {
    const session = this.managed(nickname);
    const turnId = this.native.view(this.nativeIdentity(session))?.activeTurnId ?? undefined;
    if (!turnId) throw new AppError("SESSION_IDLE", `${nickname} has no active turn`);
    return turnId;
  }

  managedProjectRoot(nickname: string): string { return this.managed(nickname).project_dir; }

  collect(nickname: string, count: number): Promise<LogicalFinalMessage[]>;
  collect(nickname: string, count: number, options: { direct?: false; binding?: ConversationBinding }): Promise<LogicalFinalMessage[]>;
  collect(nickname: string, count: number, options: { direct: true; binding: ConversationBinding; deliveryKey?: string; onSelected?(messageIds: readonly string[]): void }): Promise<Array<{ deliveryId: string }>>;
  async collect(nickname: string, count: number, options: { direct?: boolean; binding?: ConversationBinding; deliveryKey?: string; onSelected?(messageIds: readonly string[]): void } = {}): Promise<LogicalFinalMessage[] | Array<{ deliveryId: string }>> {
    const session = this.required(nickname);
    const messages = this.finals.list(session.endpoint, session.thread_id, count);
    if (!options.direct) return messages;
    if (!options.binding) throw new TypeError("binding is required for direct collection");
    options.onSelected?.(messages.map((message) => message.id));
    return this.prepareCollection(nickname, session, messages, options.binding, options.deliveryKey ?? "direct-collection");
  }

  async collectSelected(nickname: string, messageIds: readonly string[], options: { binding: ConversationBinding; deliveryKey: string }): Promise<Array<{ deliveryId: string }>> {
    const session = this.required(nickname);
    const messages = messageIds.map((id) => {
      const message = this.finals.getById(id);
      if (!message || message.endpointId !== session.endpoint || message.threadId !== session.thread_id) throw new AppError("OPERATION_CONFLICT", `collection message does not belong to ${nickname}: ${id}`);
      return message;
    });
    return this.prepareCollection(nickname, session, messages, options.binding, options.deliveryKey);
  }

  private prepareCollection(nickname: string, session: { endpoint: string; thread_id: string }, messages: readonly LogicalFinalMessage[], binding: ConversationBinding, deliveryKey: string): Array<{ deliveryId: string }> {
    return messages.map((message) => ({
      deliveryId: this.deliveries.prepare({
        id: `collect:${deliveryKey}:${session.endpoint}:${session.thread_id}:${message.turnId}:${message.itemId}:${binding.adapterId}:${binding.conversationKey}`,
        kind: "collection", binding, body: `[${nickname}] ${message.body}`, mandatory: true,
      }).id,
    }));
  }

  async status(nickname: string, options: {
    observeNative?(snapshot: { nativeStatus: string; activeTurnId: string | null }): void;
  } = {}): Promise<unknown> {
    const session = this.required(nickname);
    const read = async (lease?: EndpointWorkLease): Promise<unknown> => {
      const current = this.native.view(this.nativeIdentity(session));
      const generation = lease?.endpointGeneration ?? this.safeEndpointGeneration(session.endpoint);
      const ready = current?.availability === "ready" && current.endpointGeneration === generation;
      const nativeStatus = ready ? current.status : "unknown";
      const activeTurnId = ready ? current.activeTurnId : null;
      options.observeNative?.({ nativeStatus, activeTurnId });
      const goal = await this.getGoal(nickname, lease);
      return {
        nickname,
        identity: { endpoint: session.endpoint, threadId: session.thread_id, projectDir: session.project_dir },
        managementState: session.lifecycle_state,
        nativeStatus,
        activeTurnId,
        goal: goal && typeof goal === "object" && "goal" in goal ? (goal as any).goal : goal ?? null,
        // Whether that goal reading is an answer or merely the absence of one. A provider whose
        // goal read is bounded says so, and dropping the distinction here is what let a status
        // poll -- the most frequent reader there is -- overwrite a live goal with "none".
        ...goal && typeof goal === "object" && "known" in goal ? { goalKnown: (goal as any).known === true } : {},
      };
    };
    return this.endpoints
      ? this.endpoints.withWorkLease(session.endpoint, "rpc", (_endpoint, lease) => read(lease))
      : read();
  }

  async refreshNativeState(nickname: string, expectedLifecycleRevision?: number): Promise<void> {
    const session = this.required(nickname);
    await this.withMutationLease(
      session.endpoint,
      (lease) => this.repairNative(session, lease, expectedLifecycleRevision),
    );
  }

  async models(endpointId: string): Promise<unknown> { return { data: await this.listModels(endpointId), nextCursor: null }; }

  async setModel(nickname: string, model: string): Promise<string[]> {
    const session = this.managed(nickname);
    return await this.setModelForIdentity(session.endpoint, session.thread_id, session.mapping_id, model);
  }

  async planModelChangeFor(nickname: string, model: string): Promise<string[]> {
    const session = this.managed(nickname);
    return await this.planModelChange(session.endpoint, session.thread_id, session.mapping_id, model);
  }

  commitModelChangeFor(nickname: string, model: string, dropped: readonly string[]): void {
    const session = this.managed(nickname);
    this.commitModelChange(session.endpoint, session.thread_id, session.mapping_id, model, dropped);
  }

  async setEffort(nickname: string, effort: string): Promise<string> {
    const session = this.managed(nickname);
    return await this.setEffortForIdentity(session.endpoint, session.thread_id, session.mapping_id, effort);
  }

  async resolveEffort(nickname: string, effort: string): Promise<string> {
    const session = this.managed(nickname);
    return await this.resolveEffortForIdentity(session.endpoint, session.thread_id, session.mapping_id, effort);
  }

  commitEffort(nickname: string, resolved: string): void {
    const session = this.managed(nickname);
    this.commitEffortForIdentity(session.endpoint, session.thread_id, session.mapping_id, resolved);
  }

  async setModelForIdentity(endpointId: string, threadId: string, mappingId: string, model: string): Promise<string[]> {
    const dropped = await this.planModelChange(endpointId, threadId, mappingId, model);
    this.commitModelChange(endpointId, threadId, mappingId, model, dropped);
    return dropped;
  }

  /** Validate the model and report which recorded options it invalidates. Writes nothing. */
  async planModelChange(endpointId: string, threadId: string, mappingId: string, model: string): Promise<string[]> {
    const available = await this.listModels(endpointId);
    if (!available.some((candidate) => candidate.id === model || candidate.model === model)) throw new AppError("UNSUPPORTED_CAPABILITY", `unknown model for ${endpointId}: ${model}`);
    return this.staleOptions(endpointId, threadId, mappingId, model, available);
  }

  commitModelChange(endpointId: string, threadId: string, mappingId: string, model: string, dropped: readonly string[]): void {
    this.controls.applyModelChange(endpointId, threadId, mappingId, model, dropped);
  }

  async setEffortForIdentity(endpointId: string, threadId: string, mappingId: string, effort: string): Promise<string> {
    const resolved = await this.resolveEffortForIdentity(endpointId, threadId, mappingId, effort);
    this.commitEffortForIdentity(endpointId, threadId, mappingId, resolved);
    return resolved;
  }

  /** Write an effort that has ALREADY been resolved, so a caller can checkpoint it first. */
  commitEffortForIdentity(endpointId: string, threadId: string, mappingId: string, resolved: string): void {
    this.controls.setEffort(endpointId, threadId, mappingId, resolved);
  }

  // Validate the owner's effort against the session's current model, and return THE VALUE TO
  // STORE.
  //
  // Validation is unchanged: it is the same `supportedReasoningEfforts` check, so Claude and
  // Codex -- which declare the whole ladder and carry no per-model effort parameter -- refuse
  // exactly what they refused before and store exactly the word they were given.
  //
  // What is new applies only where a model declares its OWN effort parameter (Cursor): the
  // canonical word is resolved to one of that model's declared values HERE, at set time, so
  // storage holds one vocabulary -- the provider's. An earlier design left the canonical word in
  // storage and put a second validator on the per-turn send path, which has no way to know who
  // wrote the value: `set_option('effort','extra-high')` would store exactly and then fail the
  // next turn.
  async resolveEffortForIdentity(endpointId: string, threadId: string, mappingId: string, effort: string): Promise<string> {
    const available = await this.listModels(endpointId);
    const pendingModel = this.controls.settings(endpointId, threadId, mappingId).model;
    const configuredModel = pendingModel ?? this.observedSettings(endpointId, threadId, mappingId).model;
    if (!configuredModel) {
      throw new AppError("ENDPOINT_UNAVAILABLE", `current model is unavailable for ${endpointId}/${threadId}; set a model first`);
    }
    const model = available.find((candidate) =>
      candidate.id === configuredModel || candidate.model === configuredModel);
    if (!model) {
      throw new AppError("UNSUPPORTED_CAPABILITY", `current model is unavailable on ${endpointId}: ${configuredModel}`);
    }
    const parameter = model?.effortParameter;
    // What `get_options` lists, including names outside QiYan's ladder (`extra-high`, `none`).
    if (parameter && declaredEffortValues(parameter.values).includes(effort)) return effort;
    if (model?.supportedReasoningEfforts && !model.supportedReasoningEfforts.some((candidate: any) => candidate.reasoningEffort === effort || candidate === effort)) {
      throw new AppError("UNSUPPORTED_CAPABILITY", `reasoning effort ${effort} is not supported by ${model.id ?? model.model}`);
    }
    if (!parameter || !isCanonicalEffort(effort)) return effort;
    return resolveEffort({ id: parameter.id, values: declaredEffortValues(parameter.values) }, effort);
  }

  // The panel's view of the options, held IN MEMORY.
  //
  // The panel cannot call `options()`: its snapshot is synchronous and DB-only, and knows
  // SETTINGS, never DECLARED VALUES. So the projection needs a writer, and it is this.
  //
  // Not persisted. There is no per-session catalogue store to reuse, and both providers that
  // have a catalogue already cache it in memory. It is deliberately NOT a column on
  // `session_dashboard_facts`: that is the OBSERVATION table, every write to it passes a
  // monotonic sequence guard, and catalogue data must not join that guard. Keeping it here
  // removes the question instead of answering it. A restart re-enters the "unknown" state the
  // panel already renders, and the call site that clears it runs on restart anyway.
  private readonly projection = new Map<string, readonly SessionOptionView[]>();

  /** What the panel renders. `undefined` means "not refreshed yet", which it shows as unknown. */
  sessionOptions(endpointId: string, threadId: string, mappingId: string): readonly SessionOptionView[] | undefined {
    return this.projection.get(this.projectionKey(endpointId, threadId, mappingId));
  }

  private projectionKey(endpointId: string, threadId: string, mappingId: string): string {
    return `${endpointId}\u0000${threadId}\u0000${mappingId}`;
  }

  // A refresh for this endpoint is already running, and WHICH sessions it is covering. Catalogue
  // reads are uncached round trips and the triggers below can coincide -- a resume and a first
  // turn land close together -- so this keeps one fetch rather than one per trigger.
  //
  // The session keys are the part that matters: "someone already asked" and "that session is
  // already being refreshed" are different questions, and only the second one licenses dropping
  // the request. See `deferred` below.
  private readonly refreshing = new Map<string, ReadonlySet<string>>();

  // ...but a request that arrived DURING a refresh is not always the same work. A refresh walks
  // the session list it was handed at call time, so a session created after that snapshot is not
  // in it. Dropping the second call therefore left a brand new worker unprojected -- the panel's
  // "unknown" that `create_session`'s refresh exists to prevent -- whenever two workers were
  // created on one endpoint inside a single catalogue read, which is ~14s against Cursor.
  //
  // So what is held back is the sessions the running pass is NOT covering. A request for a
  // session already in that pass is genuinely the same work and is still dropped, which is what
  // keeps a resume and a first turn to one fetch between them. One re-run serves every session
  // that was held, however many callers arrived, at the cost of one more catalogue read.
  private readonly deferred = new Map<string, Map<string, { thread_id: string; mapping_id: string }>>();

  // ONE catalogue fetch per endpoint, for every session on it.
  //
  // Two constraints that are not optional. It must not extend startup recovery -- the resume
  // loop is startup recovery and `listModels` is an uncached paginated request, so per-session
  // fetching would mean N fetches of one catalogue during a startup with a <15s budget. And it
  // must never be awaited in a setting tool's failure path: tool bodies run inside the durable
  // operation wrapper, where a throw becomes OPERATION_UNCERTAIN for a write that definitely
  // committed. A catalogue refresh is a display concern; it is best-effort.
  async refreshSessionOptions(endpointId: string, sessions: ReadonlyArray<{ thread_id: string; mapping_id: string }>): Promise<void> {
    if (sessions.length === 0) return;
    const sessionKey = (session: { thread_id: string; mapping_id: string }): string =>
      `${session.thread_id}\u0000${session.mapping_id}`;
    const inFlight = this.refreshing.get(endpointId);
    if (inFlight) {
      const unseen = sessions.filter((session) => !inFlight.has(sessionKey(session)));
      if (unseen.length === 0) return;
      const held = this.deferred.get(endpointId) ?? new Map();
      for (const session of unseen) held.set(sessionKey(session), session);
      this.deferred.set(endpointId, held);
      return;
    }
    this.refreshing.set(endpointId, new Set(sessions.map(sessionKey)));
    try {
      await this.refreshEndpointOptions(endpointId, sessions);
    } finally {
      // Both in the finally, and in this order: the drain has to run even when the pass above
      // THREW, because a catalogue read failing is exactly when refreshes cluster -- an endpoint
      // coming back is what triggers them -- and abandoning the queue there would leave the held
      // sessions unprojected, which is the bug this queue exists to fix.
      //
      // `refreshing` is cleared first and nothing awaits between the two, so a caller arriving
      // in this window lands on one side of the fence or the other: it either enqueues and is
      // seen below, or finds no pass running and becomes the next owner itself.
      this.refreshing.delete(endpointId);
      const held = this.deferred.get(endpointId);
      if (held) {
        this.deferred.delete(endpointId);
        // Caught, not propagated: a `finally` that throws REPLACES the original error, and the
        // first failure is the one the caller needs. The re-run is display work and best-effort
        // like the pass above, so its own failure ends here.
        await this.refreshSessionOptions(endpointId, [...held.values()]).catch(() => undefined);
      }
    }
    // NOTE on settlement: the original caller's promise does not resolve until the whole chain
    // does, so its `markDirty()`/render runs after the last round rather than after its own.
    // Every deferred caller returns immediately and renders BEFORE its projection exists. The
    // panel still converges -- the final render reflects every round -- but the first render is
    // later than its call site reads.
  }

  private async refreshEndpointOptions(endpointId: string, sessions: ReadonlyArray<{ thread_id: string; mapping_id: string }>): Promise<void> {
    const available = await this.listModels(endpointId);
    for (const session of sessions) {
      const { views, row } = this.projectFrom(
        this.optionContext(endpointId, session.thread_id, session.mapping_id, available), endpointId);
      // A session whose model is not known yet gets NO projection. Every option but `model`
      // would read `settable: false` there, and the panel -- which renders what is settable --
      // would then drop the effort row entirely, saying "this model has no effort" when the
      // truth is "we do not know this session's model yet". Leaving the projection unset keeps
      // it in the state both the panel and `session-status.json` already render as unknown.
      if (row !== undefined) {
        this.projection.set(this.projectionKey(endpointId, session.thread_id, session.mapping_id), views);
      }
      // Self-heal: an effort stored by an earlier binary is a canonical word the model does not
      // declare. The send path tolerates it permanently, and this rewrites it, so that tolerance
      // becomes removable on EVIDENCE -- no stale rows left -- rather than on a calendar.
      this.healStoredEffort(endpointId, session.thread_id, session.mapping_id, views, row);
    }
  }

  private healStoredEffort(endpointId: string, threadId: string, mappingId: string, views: readonly SessionOptionView[], row: any): void {
    // ONLY where the model declares its own effort parameter -- which is to say, only Cursor.
    // On Claude and Codex a stored effort the current model no longer declares must stay as the
    // owner set it: rewriting it would be a silent downgrade of an owner's setting, in the
    // background, with no notice, on providers this change is meant to leave alone.
    if (row?.effortParameter === undefined) return;
    const effort = views.find((view) => view.name === "effort");
    const stored = effort?.requested;
    if (!effort?.settable || !stored || effort.values.includes(stored)) return;
    if (!isCanonicalEffort(stored)) return;
    try {
      const resolved = resolveEffort({ id: "effort", values: [...effort.values] }, stored);
      if (resolved !== stored) this.controls.setEffort(endpointId, threadId, mappingId, resolved);
    } catch {
      // A vocabulary QiYan cannot rank. Leaving the row alone is correct: the send path still
      // refuses it by name, which is a better outcome than rewriting it to a level nobody chose.
    }
  }

  // ---- The option surface -------------------------------------------------------------------
  //
  // Options are a PROJECTION over `model/list`, not a new protocol method. Every provider already
  // answers `model/list`; Codex's protocol is generated and closed, so asking it anything new is
  // not available at any price. The projection reads the session's model row and reports, per
  // option, whether it is settable and what values it declares.

  async options(nickname: string, option?: string): Promise<SessionOptionView[]> {
    const session = this.managed(nickname);
    return await this.optionsForIdentity(session.endpoint, session.thread_id, session.mapping_id, option);
  }

  async optionsForIdentity(endpointId: string, threadId: string, mappingId: string, option?: string): Promise<SessionOptionView[]> {
    return this.projectOptions(endpointId, threadId, mappingId, await this.listModels(endpointId), option);
  }

  // The projection over an ALREADY-FETCHED catalogue. Separate so a caller with several sessions
  // on one endpoint fetches `model/list` once rather than once per session: it is uncached and
  // paginated, and the refresh runs right after startup recovery.
  private projectOptions(endpointId: string, threadId: string, mappingId: string, available: any[], option?: string): SessionOptionView[] {
    return this.projectFrom(this.optionContext(endpointId, threadId, mappingId, available), endpointId, option).views;
  }

  // Everything one session's projection needs, read ONCE. `controls.settings` is a database read
  // on NFS-latency-sensitive storage, and the refresh runs for every managed session right after
  // startup recovery, so recomputing this per caller is work the startup budget pays for twice.
  private optionContext(endpointId: string, threadId: string, mappingId: string, available: any[]): OptionContext {
    const pending = this.controls.settings(endpointId, threadId, mappingId);
    const observed = this.observedSettings(endpointId, threadId, mappingId);
    const configured = pending.model ?? observed.model ?? undefined;
    const row = configured === undefined
      ? undefined
      : available.find((candidate) => candidate.id === configured || candidate.model === configured);
    return { available, row, pending, observed };
  }

  private projectFrom(context: OptionContext, endpointId: string, option?: string): { views: SessionOptionView[]; row: any } {
    const provider = this.settableOptions(endpointId);
    if (option !== undefined && !provider.includes(option)) {
      throw new AppError("UNSUPPORTED_CAPABILITY", `${endpointId} has no option ${option}`);
    }
    const wanted = option === undefined ? provider : [option];
    return { views: wanted.map((name) => this.projectOption(name, context)), row: context.row };
  }

  private projectOption(name: string, context: OptionContext): SessionOptionView {
    const { available, row, pending, observed } = context;
    if (name === "model") {
      return {
        name,
        settable: available.length > 0,
        values: available.map((candidate: any) => String(candidate.id ?? candidate.model)),
        requested: pending.model ?? null,
        applied: observed.model ?? null,
      };
    }
    // Below here the answer depends on the SESSION'S CURRENT MODEL, which may not be known yet:
    // a fresh worker has no observed model until its first turn. "Unknown" is reported as such
    // rather than as an empty list, which would read as "this model has no such option".
    if (row === undefined) {
      return { name, settable: false, values: [], requested: this.recordedOption(pending, name), applied: null,
        note: "the session's model is not known yet, so its options cannot be read" };
    }
    // Parameters beyond the two dials the panel shows, which a send now carries because the
    // selection is one whole declared variant. Disclosed rather than sent silently.
    const otherParams: ReadonlyArray<{ id: string; value: string }> = Array.isArray(row.defaultOtherParams)
      ? row.defaultOtherParams
      : [];
    if (name === "effort") {
      // Declared values ONLY. Cursor rows carry both vocabularies -- the model's own parameter
      // and QiYan's ladder in `supportedReasoningEfforts` -- and reporting the ladder here would
      // offer the owner a level `set_option` then refuses.
      const declared = row.effortParameter
        ? declaredEffortValues(row.effortParameter.values)
        : declaredEffortValues(row.supportedReasoningEfforts);
      // `applied` falls back to the model's own default, which is a real answer and not a
      // guess: the host sends that value on every turn the owner has set nothing on, and it
      // reads it from the provider's catalogue rather than from anything written into QiYan.
      // "Not set" was true of the owner's choice and told nobody what the worker was running.
      //
      // Which default, though, depends on the OTHER dial: a turn carries one whole declared
      // variant, so an owner who set only the context length moved the effort too. The row
      // carries that pairing, and reporting the no-setting default beside their context would
      // name a level no turn ran at.
      const pairedEffort = this.pairedDefault(row.defaultEffortByContext, this.recordedOption(pending, "context_len"));
      const defaultEffort = pairedEffort.unpaired
        ? null
        : pairedEffort.paired ?? (typeof row.defaultEffort === "string" ? row.defaultEffort : null);
      // `pending.effort` before the default: for Cursor nothing ever populates `observed.effort`,
      // and the owner's own stored level IS what every send carries. Reporting the model default
      // over it would print a level the worker is not running, which is worse than the "not set"
      // this change replaced.
      const appliedEffort = observed.effort ?? pending.effort ?? defaultEffort;
      const effortNotes = [
        ...(declared.length === 0 ? [`${row.id ?? row.model} has no reasoning effort to set`] : []),
        ...(observed.effort || pending.effort || defaultEffort === null || declared.length === 0
          ? []
          // The whole truth when a downgrade moved this dial: `defaultEffort` is then NOT the
          // model's own default but the level on the ordinary variant QiYan substituted, and
          // QiYan choosing the owner's reasoning level to avoid a billing tier is a trade worth
          // naming rather than one to report as the provider's own choice.
          : typeof row.defaultEffortDowngradedFrom === "string"
            ? [`this model's own default runs at ${row.defaultEffortDowngradedFrom}, which is max mode;`
              + ` QiYan sends ${defaultEffort} instead, the level on the ordinary variant beside it`]
            : [`${defaultEffort} is this model's own default, which is what QiYan sends`]),
        ...(row.defaultsAllMaxMode !== true || pending.effort || observed.effort
          ? []
          : ["every setting this model declares is max mode, so QiYan sends none of its own"
            + " and Cursor picks; choosing one here is a higher billing rate"]),
        ...(!pairedEffort.unpaired || pending.effort || observed.effort
          ? []
          : [`only a max-mode variant carries the context length you chose, so QiYan sends no`
            + ` reasoning level with it and Cursor picks`]),
        // The no-setting answer, and said as one. These come from the zero-setting selection, and
        // an owner's own choice can land on a variant carrying different values for them -- so
        // with a dial set this sentence would name parameters the turn did not carry, which is
        // the failure the pair maps exist to prevent on the dials that have them.
        ...(otherParams.length === 0 || pending.effort || observed.effort || this.recordedOption(pending, "context_len")
          ? []
          : [`with nothing set, QiYan also sends this model's own ${otherParams.map((param: { id: string; value: string }) =>
            `${param.id}=${param.value}`).join(", ")}, the provider's values for the variant it chose`]),
      ];
      return {
        name, settable: declared.length > 0, values: declared,
        requested: pending.effort ?? null, applied: appliedEffort,
        ...(effortNotes.length === 0 ? {} : { note: effortNotes.join(". ") }),
      };
    }
    if (name === "context_len") {
      const declared = row.contextLengths ?? [];
      // Which of those values is a PRICING change. Cursor's own resolver turns max mode on when
      // the chosen params match only max-mode variants, so the larger window is not the same
      // bill -- and listing the two beside each other with nothing to tell them apart is what
      // made it look like one.
      const maxMode: string[] = (row.maxModeContextLengths ?? []).filter((value: string) => declared.includes(value));
      // The model's own default, read from the provider's catalogue and sent on every turn the
      // owner has set nothing on -- so this is the value in effect, not a fabricated one.
      // Paired with the owner's effort when they set one, for the same reason the effort dial is
      // paired with their context: one whole variant goes out, so setting either moves the other.
      const pairedContext = this.pairedDefault(row.defaultContextByEffort, this.storedEffortValue(row, pending));
      const fallback = pairedContext.unpaired
        ? null
        : pairedContext.paired ?? (typeof row.defaultContextLength === "string" ? row.defaultContextLength : null);
      // Where that catalogue default is a max-mode variant, the host asks for the ordinary tier
      // the provider declares beside it. The owner is told, because the alternative is QiYan
      // quietly choosing a pricing tier on their behalf either way.
      const downgraded = typeof row.defaultContextDowngradedFrom === "string"
        ? row.defaultContextDowngradedFrom
        : undefined;
      const notes = [
        ...(maxMode.length === 0
          ? []
          : [`${maxMode.join(", ")} ${maxMode.length === 1 ? "switches" : "switch"} this model`
            + " into max mode, which is billed at a higher rate"]),
        // Only when the owner has set nothing on this dial. With a value of their own, QiYan
        // sends THAT -- and a sentence saying it sends the ordinary tier instead contradicts
        // `applied` in the same object.
        ...(downgraded === undefined || this.recordedOption(pending, name)
          ? []
          : [`this model's own default is ${downgraded}, which is max mode; QiYan sends ${fallback}`
            + " instead, the ordinary tier the provider declares beside it"]),
        ...(row.defaultsAllMaxMode !== true || this.recordedOption(pending, name)
          ? []
          : ["every context length this model declares is max mode, so QiYan sends none of its"
            + " own and leaves the choice to Cursor rather than buying the dearer tier"]),
        ...(!pairedContext.unpaired || this.recordedOption(pending, name)
          ? []
          : ["only a max-mode variant carries the reasoning level you chose, so QiYan sends no"
            + " context length with it and Cursor picks"]),
        ...(declared.length === 0 ? [`${row.id ?? row.model} has no context length to set`] : []),
      ];
      return {
        name, settable: declared.length > 0, values: [...declared],
        ...(maxMode.length === 0 ? {} : { maxModeValues: maxMode }),
        requested: this.recordedOption(pending, name),
        applied: this.recordedOption(pending, name) ?? fallback,
        ...(notes.length === 0 ? {} : { note: notes.join(". ") }),
      };
    }
    return { name, settable: false, values: [], requested: null, applied: null, note: `unknown option ${name}` };
  }

  // The value the OTHER dial takes when the owner has set this one, as the provider's catalogue
  // pairs them. Three answers, not two: no pairing to consult (the no-setting default stands),
  // a paired value, and `unpaired` -- the model pairs these dials but names nothing for the
  // value the owner chose, because only a max-mode variant carries it. In that last case QiYan
  // sends nothing on this dial and the provider picks, so reporting ANY value would be a
  // fabrication; the caller reports none and says why.
  private pairedDefault(pairs: unknown, set: string | null | undefined):
  { paired: string | null; unpaired: boolean } {
    if (set === null || set === undefined || pairs === null || typeof pairs !== "object") {
      return { paired: null, unpaired: false };
    }
    const paired = (pairs as Record<string, unknown>)[set];
    return typeof paired === "string" ? { paired, unpaired: false } : { paired: null, unpaired: true };
  }

  // The owner's stored effort in the MODEL'S own vocabulary, or null when it cannot be read in
  // it. A row can hold a level this model does not declare -- the owner set it on another model
  // and switched -- and `healStoredEffort` deliberately leaves such a row alone, so it lives for
  // the session. The send path refuses it by name when the turn comes; a projection that threw
  // on it would take down this session's whole option panel AND every session after it in
  // `refreshEndpointOptions`, which is a far larger failure than one unpaired dial.
  private storedEffortValue(row: any, pending: PendingSessionSettings): string | undefined {
    if (pending.effort === undefined || row.effortParameter === undefined) return undefined;
    try { return resolveStoredEffort(row.effortParameter, pending.effort); }
    catch { return undefined; }
  }

  private recordedOption(pending: PendingSessionSettings, name: string): string | null {
    return pending.options?.[name] ?? null;
  }

  /** Returns the option as it was validated, so the caller can say what the value implies. */
  async setOption(nickname: string, option: string, value: string): Promise<SessionOptionView> {
    const session = this.managed(nickname);
    return await this.setOptionForIdentity(session.endpoint, session.thread_id, session.mapping_id, option, value);
  }

  // Validates against the model's DECLARED values and stores exactly what it validated, so the
  // send path's check is a guard rather than a translation.
  async setOptionForIdentity(endpointId: string, threadId: string, mappingId: string, option: string, value: string): Promise<SessionOptionView> {
    const [view] = await this.optionsForIdentity(endpointId, threadId, mappingId, option);
    if (!view) throw new AppError("UNSUPPORTED_CAPABILITY", `${endpointId} has no option ${option}`);
    if (!view.settable) {
      throw new AppError("UNSUPPORTED_CAPABILITY", view.note ?? `${option} is not settable on this session`);
    }
    if (!view.values.includes(value)) {
      throw new AppError("UNSUPPORTED_CAPABILITY", `${option} must be one of ${view.values.join(", ")}; got ${value}`);
    }
    this.controls.setOption(endpointId, threadId, mappingId, option, value);
    return view;
  }

  /** Options recorded for a model that no longer declares them. Read BEFORE a model change. */
  staleOptions(endpointId: string, threadId: string, mappingId: string, nextModel: string, available: any[]): string[] {
    const row = available.find((candidate) => candidate.id === nextModel || candidate.model === nextModel);
    if (!row) return [];
    const pending = this.controls.settings(endpointId, threadId, mappingId);
    const stale: string[] = [];
    const effort = pending.effort;
    if (effort !== undefined) {
      const declared = row.effortParameter
        ? declaredEffortValues(row.effortParameter.values)
        : declaredEffortValues(row.supportedReasoningEfforts);
      // A canonical word still resolves on a model that declares a ladder, so it is not stale.
      const resolvable = declared.includes(effort)
        || (row.effortParameter !== undefined && isCanonicalEffort(effort) && declared.length > 0);
      if (!resolvable) stale.push("effort");
    }
    for (const [name, value] of Object.entries(pending.options ?? {})) {
      const declared: string[] = name === "context_len" ? [...(row.contextLengths ?? [])] : [];
      if (!declared.includes(value)) stale.push(name);
    }
    return stale;
  }

  // Consume the pending model/effort ONLY when the endpoint's backend persists them itself
  // (Codex app-server). For Claude they are sticky (no server), so this is a no-op and the
  // value re-applies every turn. Shared by the live send AND the crashed-send recovery path
  // (production-app) so the two consume sites can never diverge on the provider guard.
  consumeSettingsIfNative(endpointId: string, threadId: string, mappingId: string, settings: PendingSessionSettings): void {
    if (this.settingsPersistNatively(endpointId)) this.controls.consumeSettings(endpointId, threadId, mappingId, settings);
  }

  getGoal(nickname: string, lease?: EndpointWorkLease): Promise<unknown> {
    const session = this.required(nickname);
    // `known: false` rather than a null goal. For a provider with no goal surface QiYan does not
    // know that there is no goal, and reporting "no goal" would be inventing an answer; this says
    // there is none to be had, which the status path already understands.
    if (!this.supportsGoals(session.endpoint)) return Promise.resolve({ goal: null, known: false });
    return this.pool.request(session.endpoint, "thread/goal/get", { threadId: session.thread_id }, undefined, lease);
  }

  async setGoal(
    nickname: string,
    objective: string,
    tokenBudget?: number,
    beforeDispatch?: () => void,
    onAuthoritativeMismatch?: () => void | Promise<void>,
  ): Promise<unknown> {
    return this.runVerifiedExecution(nickname, async (session, _cwd, lease) => {
      beforeDispatch?.();
      try {
        return await this.pool.request(session.endpoint, "thread/goal/set", { threadId: session.thread_id, objective, status: "active", ...(tokenBudget === undefined ? {} : { tokenBudget }), ...this.goalCommandSettings(session) }, undefined, lease);
      } catch (error) {
        const current = await this.pool.request(session.endpoint, "thread/goal/get", { threadId: session.thread_id }, undefined, lease).catch(() => undefined) as any;
        const goal = current?.goal;
        if (goal?.objective === objective && goal?.status === "active" && (tokenBudget === undefined || goal.tokenBudget === tokenBudget || goal.token_budget === tokenBudget)) return current;
        if (isAuthoritativeGoalResponse(current)) {
          await onAuthoritativeMismatch?.();
        }
        throw error;
      }
    });
  }

  pauseGoal(nickname: string): Promise<unknown> { return this.setGoalStatusUnchecked(nickname, "paused"); }
  resumeGoal(nickname: string, beforeDispatch?: () => void, onAuthoritativeMismatch?: () => void | Promise<void>): Promise<unknown> {
    return this.runVerifiedExecution(nickname, (session, _cwd, lease) => {
      beforeDispatch?.();
      return this.setGoalStatusForSession(session, "active", lease, onAuthoritativeMismatch);
    });
  }

  async cancelGoal(nickname: string): Promise<unknown> {
    const session = this.managed(nickname);
    try { return await this.pool.request(session.endpoint, "thread/goal/clear", { threadId: session.thread_id, ...this.goalCommandSettings(session) }); }
    catch (error) {
      const current = await this.getGoal(nickname).catch(() => undefined) as any;
      // Only an ANSWER proves the clear landed. A read that merely failed to find a goal is not
      // evidence that there is none, and accepting it reported success for a clear that may not
      // have happened.
      if (current && current.goal == null && current.known !== false) return current;
      throw error;
    }
  }

  private async setGoalStatusUnchecked(nickname: string, status: "paused"): Promise<unknown> {
    const session = this.managed(nickname);
    return this.setGoalStatusForSession(session, status);
  }

  private async setGoalStatusForSession(
    session: RegistrySession,
    status: "paused" | "active",
    lease?: EndpointWorkLease,
    onAuthoritativeMismatch?: () => void | Promise<void>,
  ): Promise<unknown> {
    // What the goal read BEFORE the command, for the fallback below. A status that already matched
    // proves nothing about the command: a Cursor resume of an ACTIVE goal that nothing is running
    // starts a turn, and if that start fails the goal still reads active -- the fallback would
    // report a resume that did nothing as done. Only a resume can be in that position, and only
    // where a goal command runs as a turn; a goal API (Codex) is left as it was, and so is a read
    // that fails.
    const before = status === "active" && this.goalCommandsAreTurns(session.endpoint)
      ? await this.pool.request(session.endpoint, "thread/goal/get", { threadId: session.thread_id }, undefined, lease).catch(() => undefined) as any
      : undefined;
    try { return await this.pool.request(session.endpoint, "thread/goal/set", { threadId: session.thread_id, status, ...this.goalCommandSettings(session) }, undefined, lease); }
    catch (error) {
      const current = await this.pool.request(session.endpoint, "thread/goal/get", { threadId: session.thread_id }, undefined, lease).catch(() => undefined) as any;
      if (current?.goal?.status === status && before?.goal?.status !== status) return current;
      // The goal exactly as it was before the command is not a mismatch: the command did not land,
      // and the goal it found -- still active, still under control -- is no reason to disarm it.
      const unchanged = before?.goal != null && current?.goal?.status === before.goal.status
        && current?.goal?.goalId === before.goal.goalId;
      if (isAuthoritativeGoalResponse(current) && !unchanged) {
        await onAuthoritativeMismatch?.();
      }
      throw error;
    }
  }

  private runVerifiedExecution<T>(
    nickname: string,
    mutate: (session: RegistrySession, cwd: string, lease?: EndpointWorkLease) => Promise<T>,
    // Opt-in per operation, because only starting a turn is measured to clear the error state.
    // compact/setGoal/resumeGoal keep failing closed until they are measured the same way.
    admitErroredIdle = false,
  ): Promise<T> {
    const expected = this.managed(nickname);
    return this.withMutationLease(expected.endpoint, (lease) => this.gate.run(expected.endpoint, expected.thread_id, async () => {
      const session = this.assertExactManaged(nickname, expected.mapping_id);
      const native = await this.currentNative(session, lease);
      this.assertMutationNativeState(nickname, native.status,
        { erroredIdle: admitErroredIdle, activeTurnId: native.activeTurnId });
      const project = await this.prepareExisting(session.endpoint, session.project_dir, lease);
      await this.assertDispatchable(session.endpoint, project, lease);
      if (project.path !== session.project_dir) throw new AppError("CWD_MISMATCH", "managed thread cwd changed");
      this.assertExactManaged(nickname, expected.mapping_id);
      return mutate(session, project.path, lease);
    }));
  }

  // Rejects a session that is running something we cannot see. An errored session is not that:
  // the status is the app-server's verdict on the LAST turn, and thread/status/changed nulls
  // activeTurnId for every non-active status, so no turn is in flight. Measured against codex
  // 0.150.1: a warm thread/resume leaves the thread systemError, but turn/start is accepted and
  // clears it -- the next turn is the repair. Refusing it here is what turned one upstream
  // "model is at capacity" into a dead worker.
  //
  // The activeTurnId check is belt-and-braces today: the invariant above means an error status
  // always carries a null turn id. It is kept so that if a status ever preserves one, this fails
  // closed rather than silently dispatching into a live turn.
  private assertMutationNativeState(
    nickname: string,
    status: unknown,
    admit?: { erroredIdle: boolean; activeTurnId: string | null },
  ): void {
    const type = typeof status === "string"
      ? status
      : status && typeof status === "object" && !Array.isArray(status)
        ? (status as { type?: unknown }).type
        : undefined;
    if ((type === "error" || type === "systemError")
      && !(admit?.erroredIdle === true && admit.activeTurnId === null)) {
      throw new AppError("ENDPOINT_UNAVAILABLE", `${nickname} native session is in an error state`);
    }
  }

  private withMutationLease<T>(endpointId: string, run: (lease?: EndpointWorkLease) => Promise<T>, existingLease?: EndpointWorkLease): Promise<T> {
    if (!this.endpoints) return run(existingLease);
    return existingLease
      ? this.endpoints.runWithWorkLease(endpointId, existingLease, run)
      : this.endpoints.withWorkLease(endpointId, "session-mutation", (_endpoint, lease) => run(lease));
  }

  private prepareExisting(endpointId: string, path: string, lease?: EndpointWorkLease) {
    return this.workspaces instanceof WorkspaceRouter
      ? this.workspaces.prepareExisting(endpointId, path, lease)
      : this.workspaces.prepareExisting(path);
  }

  private assertDispatchable(endpointId: string, project: import("./project-workspace.ts").PreparedProjectWorkspace, lease?: EndpointWorkLease) {
    return this.workspaces instanceof WorkspaceRouter
      ? this.workspaces.assertDispatchable(endpointId, project, lease)
      : this.workspaces.assertDispatchable(project);
  }

  private assertExactManaged(nickname: string, mappingId: string) {
    const session = this.registry.get(nickname);
    if (!session || session.mapping_id !== mappingId || session.lifecycle_state !== "managed") {
      throw new AppError("SESSION_DETACHED", `${nickname} mapping changed or is not managed`);
    }
    return session;
  }

  private assertExactRegisteredControl(nickname: string, mappingId: string): RegistrySession {
    const session = this.registry.get(nickname);
    if (!session || session.mapping_id !== mappingId || session.lifecycle_state !== "managed") {
      throw new AppError("SESSION_DETACHED", `${nickname} mapping changed or is not managed`);
    }
    return session;
  }

  private async listModels(endpointId: string): Promise<any[]> {
    const data: any[] = [];
    let cursor: string | null = null;
    do {
      const page: { data?: any[]; nextCursor?: string | null } = await this.pool.request(endpointId, "model/list", cursor ? { cursor } : {});
      data.push(...(page.data ?? []));
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return data;
  }

  private async readWithTurns(endpointId: string, threadId: string, lease?: EndpointWorkLease): Promise<any> {
    const found = this.registry.getByIdentity(endpointId, threadId);
    if (!found) throw new AppError("UNKNOWN_SESSION", `unknown managed thread: ${endpointId}/${threadId}`);
    const current = await this.currentNative(found.session, lease);
    const latest = await this.pool.historyReader(endpointId, lease).latestTurn(threadId);
    const turns = latest ? [latest] : [];
    return {
      thread: {
        id: threadId,
        cwd: found.session.project_dir,
        status: { type: current.status },
        turns,
      },
    };
  }

  private required(nickname: string) {
    const session = this.registry.get(nickname);
    if (!session) throw new AppError("UNKNOWN_SESSION", `unknown session: ${nickname}`);
    return session;
  }

  private managed(nickname: string) {
    const session = this.required(nickname);
    if (session.lifecycle_state !== "managed") throw new AppError("SESSION_DETACHED", `${nickname} is not managed`);
    return session;
  }

  private registeredControl(nickname: string): RegistrySession {
    const session = this.required(nickname);
    return this.assertExactRegisteredControl(nickname, session.mapping_id);
  }

  private nativeIdentity(session: Pick<RegistrySession, "endpoint" | "thread_id" | "mapping_id">): NativeSessionIdentity {
    return { endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id };
  }

  private endpointGeneration(endpointId: string, lease?: EndpointWorkLease): number {
    return lease?.endpointGeneration ?? this.pool.endpointGeneration(endpointId).generation;
  }

  private async currentNative(session: RegistrySession, lease?: EndpointWorkLease): Promise<NativeSessionView> {
    const generation = this.endpointGeneration(session.endpoint, lease);
    const current = this.native.view(this.nativeIdentity(session));
    if (!current || current.availability !== "ready" || current.endpointGeneration !== generation) {
      throw new AppError("ENDPOINT_UNAVAILABLE", `native session generation is unavailable: ${session.endpoint}/${session.thread_id}`);
    }
    // Background work names no turn by design, so it is not a missing identity to repair.
    const repaired = current.status === "active" && current.activeTurnId === null && !current.backgroundWork
      ? await this.repairNative(session, lease)
      : current;
    if (repaired.status === "unknown") {
      throw new AppError("ENDPOINT_UNAVAILABLE", `native session state is unknown: ${session.endpoint}/${session.thread_id}`);
    }
    return repaired;
  }

  private async repairNative(
    session: RegistrySession,
    lease?: EndpointWorkLease,
    expectedLifecycleRevision?: number,
  ): Promise<NativeSessionView> {
    const identity = this.nativeIdentity(session);
    const generation = this.endpointGeneration(session.endpoint, lease);
    await repairActiveTurnIdentity({
      native: this.native,
      identity,
      endpointGeneration: generation,
      latestTurn: () => this.pool.historyReader(session.endpoint, lease).latestTurn(session.thread_id),
      ...(expectedLifecycleRevision === undefined ? {} : { expectedLifecycleRevision }),
    });
    const current = this.native.view(identity);
    if (!current || current.endpointGeneration !== generation || current.availability !== "ready") {
      throw new AppError("ENDPOINT_UNAVAILABLE", `native session generation changed: ${session.endpoint}/${session.thread_id}`);
    }
    return current;
  }

  private safeEndpointGeneration(endpointId: string): number {
    try { return this.pool.endpointGeneration(endpointId).generation; }
    catch { return -1; }
  }
}

export function requireCompactionItemIds(thread: { turns?: any[] }): string[] {
  const turns = thread.turns ?? [];
  if (turns.some((turn) => turn.itemsView !== "full" || !Array.isArray(turn.items))) {
    throw new AppError("OPERATION_CONFLICT", "full native history is required to reconcile compaction");
  }
  return turns.flatMap((turn) => turn.items
    .filter((item: any) => item?.type === "contextCompaction" && typeof item.id === "string")
    .map((item: any) => String(item.id)));
}

function isTerminalStatus(status: unknown): boolean {
  const type = typeof status === "string" ? status : String((status as any)?.type ?? "");
  return new Set(["completed", "failed", "interrupted"]).has(type);
}

// A background-work stop is only believable when the endpoint reports both counts: how many
// stopped, and — the one that decides whether the session may now be archived or restarted —
// how many are still running. Anything else is an endpoint that does not implement this.
export function backgroundStopReport(value: unknown): { stopped: number; remaining: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { stopped, remaining } = value as { stopped?: unknown; remaining?: unknown };
  if (!Number.isInteger(stopped) || !Number.isInteger(remaining)) return undefined;
  return { stopped: stopped as number, remaining: remaining as number };
}

// "pending" is a Claude goal that was delivered but whose `/goal` the session has not run yet:
// real, not yet in effect, and legal here so a validator never rejects the honest answer.
const goalStatuses = new Set(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete", "pending", "clearing"]);

function isAuthoritativeGoalResponse(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "goal")) return false;
  const goal = (value as { goal: unknown }).goal;
  if (goal === null) return true;
  return !!goal && typeof goal === "object" && !Array.isArray(goal)
    && typeof (goal as { status?: unknown }).status === "string"
    && goalStatuses.has((goal as { status: string }).status);
}

// The turn a start was refused for, when the endpoint says so and that nothing was taken. The pool
// reports every failed start as uncertain, carrying the endpoint's own answer as `cause`: only the
// endpoint can say it took nothing, and here it did.
function definitelyBusyWith(error: unknown): string | undefined {
  const answer = error instanceof AppError && error.code === "OPERATION_UNCERTAIN" ? (error as { cause?: unknown }).cause : error;
  if (!(answer instanceof AppError) || answer.code !== "SESSION_BUSY" || answer.details?.definite !== true) return undefined;
  const running = answer.details.runningTurnId;
  return typeof running === "string" && running.length > 0 ? running : undefined;
}
