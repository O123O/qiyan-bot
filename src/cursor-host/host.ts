import { AppError } from "../core/errors.ts";
import type { QuiesceReport } from "../claude-host/protocol.ts";
import type { CursorModelSelection, CursorSdk } from "./sdk.ts";
import {
  CANONICAL_EFFORTS, contextParameter, effortParameter, maxModeContextValues, resolveStoredEffort,
} from "./effort.ts";
import {
  cursorTranscriptPath, parseCursorTranscript, readAgentHistory,
  type CursorHistoryTurn, type CursorTranscriptExchange, type LocalAgentStoreLike,
} from "./history.ts";
import { readFile } from "node:fs/promises";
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
}

// The host for Cursor sessions, mirroring LocalClaudeHost. It is the thing a plugin process
// serves, so core reaches it through the plugin protocol and never imports it.
export class LocalCursorHost {
  private readonly sessions = new Map<string, CursorSession>();
  private readonly unsubscribes = new Map<string, () => void>();
  private readonly listeners = new Set<(event: CursorSessionEvent) => void>();
  private models_: CursorCatalogueEntry[] | undefined;

  constructor(private readonly sdk: CursorSdk, private readonly options: CursorHostOptions) {}

  async open(request: OpenCursorSessionRequest): Promise<CursorSessionStatus> {
    const existing = this.sessions.get(request.sessionId);
    if (existing) return existing.status();
    const session = new CursorSession(this.sdk, {
      sessionId: request.sessionId,
      cwd: request.cwd,
      model: request.model,
      apiKey: this.options.apiKey,
      ...(this.options.mcpServers ? { mcpServers: this.options.mcpServers } : {}),
      ...(request.agentId === undefined ? {} : { agentId: request.agentId }),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    this.sessions.set(request.sessionId, session);
    this.unsubscribes.set(request.sessionId, session.subscribe((event) => {
      for (const listener of this.listeners) listener(event);
    }));
    return await session.open();
  }

  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    // Closed and drained BEFORE the subscription is dropped: closing settles the in-flight turn
    // as interrupted, and that terminal event is the only one a waiting caller will ever get.
    await session.close();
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
      return await readAgentHistory(store, agentId, { transcript });
    } finally {
      await store.dispose?.().catch(() => undefined);
    }
  }

  // Cursor's own transcript for an agent, which is where the owner's prompts actually live:
  // the SDK's run event stream records the agent's side of the turn and the run's ids, and no
  // user message at all.
  //
  // A transcript that is missing or unreadable yields NOTHING rather than throwing. It is the
  // source for one field of one item; a worker whose transcript was pruned still has a history
  // worth serving, and failing the whole read would turn a missing prompt into a missing
  // conversation.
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
    try {
      return parseCursorTranscript(await readFile(path, "utf8"));
    } catch {
      return [];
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
      };
    });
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
    if (model === undefined && effort === undefined && contextLen === undefined) return undefined;
    const id = model ?? sessionModel;
    if (effort === undefined && contextLen === undefined) return { id };
    const entry = (await this.catalogue()).find((candidate) => candidate.id === id);
    const params: Array<{ id: string; value: string }> = [];
    if (effort !== undefined) {
      const parameter = entry === undefined ? undefined : effortParameter(entry.parameters);
      if (parameter === undefined) {
        throw new AppError("UNSUPPORTED_CAPABILITY", `${id} has no reasoning effort to set`);
      }
      params.push({ id: parameter.id, value: resolveStoredEffort(parameter, effort) });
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
      params.push({ id: parameter.id, value: contextLen });
    }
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
    const model = await this.selection(options?.model, options?.effort, session.model, options?.contextLen);
    return await session.send(uuid, text, {
      ...(options?.images ? { images: options.images } : {}),
      ...(model === undefined ? {} : { model }),
    });
  }

  async steer(sessionId: string, text: string): Promise<CursorSteerResult> {
    return await this.require(sessionId).steer(text);
  }

  async interrupt(sessionId: string): Promise<void> { await this.require(sessionId).interrupt(); }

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
    // Checked as well as turns. A task is believed to live inside its parent run, so this should
    // never be the deciding reason — but a swap must not depend on that belief being right, and
    // reporting it costs nothing if it is.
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
