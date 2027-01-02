import { AppError } from "../core/errors.ts";

// What the code above the endpoint layer actually needs to know about a provider. Each flag is
// named for the QUESTION its call sites ask, not for the provider that happens to answer it yes:
// a new provider is added by answering these, and a question no provider can answer is a missing
// capability rather than a silent `=== "claude"` that a third provider would fall out of.
export interface ProviderCapabilities {
  // Where a thread's history is read from. Not a boolean: it was one while there were two
  // providers, and a third would then have had to pick whichever lie suited it — a Cursor
  // endpoint answering "not a rollout" would have been routed into Claude's reader. Decides
  // which reader runs, and whether a thread's history is readable at all.
  //
  //   "rollout"     a file whose location the provider has to tell us (Codex)
  //   "ready-work"  the runtime's own transcript, read under a ready-work lease (Claude)
  //   "plugin"      the plugin process owns it and is asked over the protocol (Cursor)
  readonly historySource: "rollout" | "ready-work" | "plugin";
  // The backend persists model/effort itself, so a turn CONSUMES the pending setting. When
  // false the setting must stay sticky in SessionControlStore and re-apply every turn.
  readonly settingsPersistNatively: boolean;
  // A brand-new thread is not durable until something names it, so it must be named before
  // anyone can observe the mapping. Independent of where history lives: a provider whose resume
  // recreates an unmaterialized thread never needs this, and refuses `thread/name/set`.
  readonly requiresThreadMaterialization: boolean;
  // `thread/resume` needs the project cwd passed with it. Governs the MANAGED resume path
  // specifically (`managedResumeParams`); the other two resume sites pass no cwd for any
  // provider today.
  readonly resumeNeedsCwd: boolean;
  // `thread/list` with no `cwd` cannot see every thread on the endpoint, so finding a thread by
  // id needs the thread's project directory. True for Cursor, whose local agent list is
  // per-workspace: with no `cwd` the SDK scopes it to the host process's own directory.
  readonly threadListNeedsCwd: boolean;
  // A start must capture the latest turn id before dispatch, so recovery can bound the suffix
  // it searches. Independent of `turnIdIsClientMessageId`, which picks a turn WITHIN whatever
  // set it is handed: both are true for Claude today, and neither implies the other.
  readonly recoveryNeedsBaselineTurn: boolean;
  // A turn's id IS the clientUserMessageId we handed the runtime, so a send can be correlated
  // exactly even when the recovered user item carries no clientId.
  readonly turnIdIsClientMessageId: boolean;
  // A model can be changed for a session that already exists. False when the runtime fixes it
  // when the session is created: the alternative to refusing is accepting a change that silently
  // never happens.
  readonly settingsSettablePerSession: boolean;
  // Whether reasoning effort is a setting of its own. False for Cursor, which encodes it inside
  // the model id (`grok-4.7[reasoning_effort=xhigh]`) and so has nowhere to put a separate one.
  //
  // Separate from `settingsSettablePerSession` because the two were conflated, and the bug that
  // came of it is the one that gate exists to prevent: Cursor accepted a reasoning effort, told
  // the owner it "will use" it on the next turn, and then failed that turn. A refusal the owner
  // reads at the moment they ask is the whole point.
  // Which options this provider takes at all, BEFORE any model is consulted. The order of the
  // three gates is: `settingsSettablePerSession` (does the session take settings?), then this
  // (does the provider have this option?), then the model's own declared values (does THIS model
  // offer it?). A provider missing from an option's list refuses it by name.
  readonly settableOptions: readonly OptionName[];
  // Whether a thread this provider created can be FOUND AGAIN by the creation source QiYan
  // stamped on it. Recovery uses this to decide whether an empty discovery result is evidence.
  //
  // False for Cursor: it has nowhere to persist caller metadata on an agent, so `threadSource`
  // lives in the runtime's memory and `thread/list` answers an empty page. An empty result
  // therefore means "this provider cannot answer", not "no such thread exists" -- and recovery
  // used to read it as the second. That false proof is not harmless: it dressed an unrelated
  // defect (an agent id read as undefined) up as "worker discovery proved the requested thread
  // was not created", and sent a whole debugging session at discovery instead of at the cause.
  readonly threadsDiscoverableBySource: boolean;
  // A goal is advanced by the runtime's own end-of-turn hook inside a live session, so a
  // restart leaves the worker idle with an active goal and nothing to advance it. A goal that
  // lives in a backend which drives its own continuations does not need this.
  readonly goalNeedsRestartResume: boolean;
  // Whether this provider has goals AT ALL. Distinct from `goalNeedsRestartResume`, which asks
  // how an existing goal behaves: a provider that answers false here has no goal surface, so
  // asking it for one is not a question it can decline politely -- it is a refusal that fails
  // whatever was asking, including the status read that every dashboard poll performs.
  //
  // A provider without goals answers a goal read with `known: false`, which for it is PERMANENT.
  // For a provider that HAS goals the same `known: false` is transient -- a scan budget ran out
  // and the next poll may resolve it. No consumer retries on unknown today; one that did would
  // loop forever here, so it must bound itself by this flag rather than by the reading.
  readonly supportsGoals: boolean;
  // Whether the stored objective is the provider's RESTATEMENT of the one requested, rather than
  // the requested text. True for Cursor, where the model writes the goal itself: "each fruit name
  // I send you" was stored as "each fruit name the user sends". For such a provider an objective
  // comparison proves nothing, so a goal operation is proven by goal identity instead -- which
  // needs the goal that was there BEFORE, recorded ahead of dispatch.
  readonly goalObjectiveRestated: boolean;
  // Whether a goal command is carried out as a TURN the model runs, rather than by a goal API.
  // Such a turn takes the session's pending settings like any other turn does; a goal API's
  // parameters are closed and must not be sent them.
  readonly goalCommandsAreTurns: boolean;
  // Whether a compaction run while the session is idle is filed under the turn before it rather
  // than in a turn of its own (Pi: it records entries, not runs). compact_session then also looks
  // for its compaction in that turn, at the cost of reading it in full.
  readonly compactionJoinsLastTurn: boolean;
  // Whether background work reported with no turn proves that no start is pending. False for a
  // provider that queues a start behind such work (Claude), where the missing turn may yet appear.
  readonly backgroundWorkHoldsNoStart: boolean;
}

export type OptionName = "model" | "effort" | "context_len";

export interface ProviderDescriptor {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
}

// Shown wherever a provider is reported rather than acted on, and the endpoint is gone.
export const UNKNOWN_PROVIDER_ID = "unknown";

export const CODEX_PROVIDER: ProviderDescriptor = {
  id: "codex",
  capabilities: {
    historySource: "rollout",
    supportsGoals: true,
    goalObjectiveRestated: false,
    goalCommandsAreTurns: false,
    compactionJoinsLastTurn: false,
    backgroundWorkHoldsNoStart: false,
    settingsPersistNatively: true,
    requiresThreadMaterialization: true,
    resumeNeedsCwd: false,
    threadListNeedsCwd: false,
    recoveryNeedsBaselineTurn: false,
    turnIdIsClientMessageId: false,
    settingsSettablePerSession: true,
    settableOptions: ["model", "effort"],
    threadsDiscoverableBySource: true,
    goalNeedsRestartResume: false,
  },
};

export const CLAUDE_PROVIDER: ProviderDescriptor = {
  id: "claude",
  capabilities: {
    historySource: "ready-work",
    supportsGoals: true,
    goalObjectiveRestated: false,
    goalCommandsAreTurns: true,
    compactionJoinsLastTurn: false,
    backgroundWorkHoldsNoStart: false,
    settingsPersistNatively: false,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    threadListNeedsCwd: false,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    settableOptions: ["model", "effort"],
    settingsSettablePerSession: true,
    threadsDiscoverableBySource: true,
    goalNeedsRestartResume: true,
  },
};

// Cursor runs on `@cursor/sdk` inside the `qiyan-cursor-host` plugin process (design §8). Its
// history is served by that plugin from the SDK's own local agent store, which is neither a
// rollout nor ready-work — the reason `historySource` is not a boolean.
export const CURSOR_PROVIDER: ProviderDescriptor = {
  id: "cursor",
  capabilities: {
    // Served by the endpoint itself, which reads the SDK's own local store (`runs` +
    // `runEvents`) rather than holding a conversation in memory -- so a worker's past survives
    // QiYan restarting.
    historySource: "plugin",
    // Goals are created and updated by tools THE MODEL calls (`CreateGoal`, `UpdateGoal`) when a
    // prompt explicitly asks for one; there is no client call to set or clear one. They ARE
    // readable: the SDK hides both tool calls from its event stream, but the goal is written into
    // the agent's checkpointed conversation state, which the cursor host decodes. So a goal read
    // answers with what is there, and set/resume/cancel are `/goal` prompts the model acts on --
    // each judged afterwards by what the checkpoint says, never by the prompt having been sent.
    supportsGoals: true,
    goalObjectiveRestated: true,
    goalCommandsAreTurns: true,
    compactionJoinsLastTurn: false,
    backgroundWorkHoldsNoStart: true,
    // Nothing on the far side remembers a setting QiYan asked for and has not yet applied; the
    // runtime applies it on the next send or reports that it could not.
    settingsPersistNatively: false,
    // An agent is durable from the moment `Agent.create` returns its id; there is no
    // unmaterialized window to close by naming it, and the SDK has no name-set method anyway.
    requiresThreadMaterialization: false,
    // The server does not need it — a loaded session knows its own cwd — but QiYan's resume
    // does: the runtime holds no durable thread state across a restart, so a resumed thread has
    // no cwd to report until the caller supplies the authoritative one.
    resumeNeedsCwd: true,
    threadListNeedsCwd: true,
    // Cursor's run ids are its own, so the runtime uses the caller's clientUserMessageId as the
    // turn id it reports — which makes correlation exact by construction rather than inferred.
    // The baseline is still captured, because this provider serves no durable history and a
    // recovery that cannot see past turns has nothing else to bound its search with.
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    // The model is settable per turn: `send({ model })` applies it and the agent keeps it
    // afterwards. An earlier reading had it fixed at agent creation, which was a limitation of
    // QiYan's first implementation rather than of the SDK.
    settingsSettablePerSession: true,
    // Effort and context length are both settable, through `ModelSelection.params`. Each model
    // declares its own parameters -- effort under a different ID per model (`effort`,
    // `reasoning`, `reasoning_effort`), with a different set of levels and a different name for
    // the top one -- so a requested level is resolved against the model rather than passed
    // through. Models with no effort parameter at all (the Gemini 3.x line, composer-2) report
    // `settable: false` for it, and the refusal comes from the option layer looking the session's
    // CURRENT model up in the catalogue -- not, as an earlier comment here claimed, from the tool
    // layer knowing the model by name.
    //
    // Context length is Cursor's alone: `300k` or `1m`, per model. Every `1m` variant the
    // catalogue declares is `isMaxMode: true`, which is a PRICING change as well as a size one.
    settableOptions: ["model", "effort", "context_len"],
    // The SDK has nowhere to persist a creation source on an agent, so `thread/list` cannot
    // answer "which thread did operation X create". It DOES list the agents this machine holds,
    // which is what adoption needs -- the two are different claims, and only the second is
    // answerable. Recovery therefore still refuses rather than reading an unfiltered list as
    // proof that its thread is or is not among them.
    threadsDiscoverableBySource: false,
    // A local run owns its own turn loop, so an ACTIVE goal is continued by the SDK inside the
    // cursor host process -- at the end of each lap it sends the backend a continuation action.
    // The hook is wired whenever the host has an API key (it always does) and acts only while the
    // account's `agent_goal_continuation` gate is on (it was, when measured). That process dies with
    // QiYan, and the run it was driving is closed as orphaned, so after a restart the goal is
    // still ACTIVE with nothing pursuing it: the same position as a Claude goal, and the same
    // remedy -- one message starts a lap, and the SDK continues from there.
    goalNeedsRestartResume: true,
  },
};

// Pi runs as one `pi --mode rpc` child per worker (docs/development/pi-provider-design.md), with
// QiYan's extension loaded into it for turn markers and the goal loop.
export const PI_PROVIDER: ProviderDescriptor = {
  id: "pi",
  capabilities: {
    // Served by the endpoint from Pi's own session file, which outlives both processes.
    historySource: "plugin",
    // Goals live in QiYan's extension inside Pi: set/clear/resume are extension commands, and the
    // extension continues an active goal at the end of each run (`agent_before_settle`).
    supportsGoals: true,
    goalObjectiveRestated: false,
    // A goal set on an idle worker starts a run; the runtime reports it as a turn.
    goalCommandsAreTurns: true,
    compactionJoinsLastTurn: true,
    backgroundWorkHoldsNoStart: false,
    // Pi records every model and thinking-level change in the session file and restores them on
    // reopen, so a setting applied once stays applied.
    settingsPersistNatively: true,
    // The session id is QiYan's (`--session-id`); there is no unnamed window to close.
    requiresThreadMaterialization: false,
    // The session file lives under a directory derived from the cwd, so resume needs it.
    resumeNeedsCwd: true,
    threadListNeedsCwd: false,
    // The turn id is the caller's clientUserMessageId, written into the session as a marker.
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    settingsSettablePerSession: true,
    settableOptions: ["model", "effort"],
    // Pi's session header has no slot for a creation source.
    threadsDiscoverableBySource: false,
    // The goal loop runs inside the worker's pi, which dies with QiYan; one message restarts it.
    goalNeedsRestartResume: true,
  },
};

export const BUILT_IN_PROVIDERS: readonly ProviderDescriptor[] = [CODEX_PROVIDER, CLAUDE_PROVIDER, CURSOR_PROVIDER, PI_PROVIDER];

// Runtime-only. Config parsing stays closed: the catalog remains a central discriminated union,
// and a provider registered here that the catalog cannot name is simply never resolved.
export class ProviderRegistry {
  private readonly providers: Map<string, ProviderDescriptor>;
  private readonly activated = new Map<string, string>();

  constructor(
    // endpoint id -> provider id, or undefined when the endpoint is not configured.
    private readonly resolveProviderId: (endpointId: string) => string | undefined,
    providers: readonly ProviderDescriptor[] = BUILT_IN_PROVIDERS,
  ) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
  }

  // The provider of an endpoint that is being ACTED on. An endpoint nobody can name has no
  // capabilities to guess at: answering "codex" for it used to turn a vanished endpoint into a
  // wrong protocol choice, instead of the unavailability it actually is.
  require(endpointId: string): ProviderDescriptor {
    const descriptor = this.describe(endpointId);
    if (!descriptor) throw new AppError("ENDPOINT_UNAVAILABLE", `unknown endpoint: ${endpointId}`);
    return descriptor;
  }

  // The provider of an endpoint that is being REPORTED on, or skipped. Undefined means the
  // endpoint is not configured, or names a provider this build does not carry.
  describe(endpointId: string): ProviderDescriptor | undefined {
    const providerId = this.activated.get(endpointId) ?? this.resolveProviderId(endpointId);
    if (providerId === undefined) return undefined;
    return this.providers.get(providerId);
  }

  // What an endpoint was ACTIVATED as. An endpoint id's provider is fixed at definition time,
  // but the configuration document it is read from is not: it is re-read on activation, and an
  // already-activated endpoint keeps serving after its entry is edited or removed. Resolving
  // from the live document alone therefore let an unrelated config edit change what a running
  // endpoint IS — silently picking the wrong protocol for it, or declaring it unavailable while
  // it answered requests perfectly well. A pin is what makes "fixed at definition time" true.
  //
  // It wins over the document on purpose, and is never cleared: the only way to change a live
  // endpoint's provider is to activate it again, and every such path pins again here. A local
  // endpoint cannot change provider without a restart at all.
  pin(endpointId: string, providerId: string): void {
    this.activated.set(endpointId, providerId);
  }

  // For display. Never a default: an endpoint that cannot be resolved reports as unknown.
  providerId(endpointId: string): string {
    return this.describe(endpointId)?.id ?? UNKNOWN_PROVIDER_ID;
  }
}
