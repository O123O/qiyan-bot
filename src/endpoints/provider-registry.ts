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
  // A start must capture the latest turn id before dispatch, so recovery can bound the suffix
  // it searches. Independent of `turnIdIsClientMessageId`, which picks a turn WITHIN whatever
  // set it is handed: both are true for Claude today, and neither implies the other.
  readonly recoveryNeedsBaselineTurn: boolean;
  // A turn's id IS the clientUserMessageId we handed the runtime, so a send can be correlated
  // exactly even when the recovered user item carries no clientId.
  readonly turnIdIsClientMessageId: boolean;
  // Model and reasoning effort can be changed for a session that already exists. False when the
  // runtime fixes them when the session is created, as the Cursor SDK does: the alternative to
  // refusing is accepting a change that silently never happens.
  readonly settingsSettablePerSession: boolean;
  // A goal is advanced by the runtime's own end-of-turn hook inside a live session, so a
  // restart leaves the worker idle with an active goal and nothing to advance it. A goal that
  // lives in a backend which drives its own continuations does not need this.
  readonly goalNeedsRestartResume: boolean;
}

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
    settingsPersistNatively: true,
    requiresThreadMaterialization: true,
    resumeNeedsCwd: false,
    recoveryNeedsBaselineTurn: false,
    turnIdIsClientMessageId: false,
    settingsSettablePerSession: true,
    goalNeedsRestartResume: false,
  },
};

export const CLAUDE_PROVIDER: ProviderDescriptor = {
  id: "claude",
  capabilities: {
    historySource: "ready-work",
    settingsPersistNatively: false,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    settingsSettablePerSession: true,
    goalNeedsRestartResume: true,
  },
};

// Cursor runs in a plugin process (design §8). Its SDK steers a live run, cancels it and
// resumes an agent by id, so it answers yes to the three capabilities the dispatcher asks about
// — and its history belongs to the plugin, which is the reason `historySource` is not a boolean.
export const CURSOR_PROVIDER: ProviderDescriptor = {
  id: "cursor",
  capabilities: {
    historySource: "plugin",
    // The SDK holds the model on the agent, and QiYan passes it at create time; there is no
    // server that remembers a pending setting between turns.
    settingsPersistNatively: false,
    // An agent is durable from the moment it is created; there is no unmaterialized window to
    // close by naming it.
    requiresThreadMaterialization: false,
    // Tasks and compaction ARE wired now; goals are not, because the SDK exposes continuing a
    // goal but no way to read or set one.
    // The SDK's own resume does not need it — the agent carries its cwd — but QiYan's does: the
    // runtime holds no durable thread state across a restart, so a resumed thread has no cwd to
    // report until the caller supplies the authoritative one.
    resumeNeedsCwd: true,
    // Cursor's run ids are its own, so the runtime uses the caller's clientUserMessageId as the
    // turn id it reports — which makes correlation exact by construction rather than inferred.
    // The baseline is still captured, because this provider serves no durable history and a
    // recovery that cannot see past turns has nothing else to bound its search with.
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    // `Agent.create` takes the model and the agent keeps it. There is no way to change it for a
    // session that exists, so a change is refused rather than accepted and dropped.
    settingsSettablePerSession: false,
    // False, but NOT because Cursor has no goals — it has them. For a LOCAL run the SDK leaves
    // goal continuation to the client: "the backend continues a goal only when the client sends
    // a GoalContinuationAction. Without one the run finishes with the goal still ACTIVE and
    // nothing pursuing it" (@cursor/sdk, local-goal-continuation). So nothing restarts itself
    // after a gap, which is what this flag asks — and a Cursor goal would simply stall until
    // QiYan implements the continuation.
    goalNeedsRestartResume: false,
  },
};

export const BUILT_IN_PROVIDERS: readonly ProviderDescriptor[] = [CODEX_PROVIDER, CLAUDE_PROVIDER, CURSOR_PROVIDER];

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
