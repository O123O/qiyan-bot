import { AppError } from "../core/errors.ts";

// What the code above the endpoint layer actually needs to know about a provider. Each flag is
// named for the QUESTION its call sites ask, not for the provider that happens to answer it yes:
// a new provider is added by answering these, and a question no provider can answer is a missing
// capability rather than a silent `=== "claude"` that a third provider would fall out of.
export interface ProviderCapabilities {
  // History lives in a rollout file whose location the provider must tell us (Codex), rather
  // than in a transcript the runtime reads for itself (Claude). Decides which reader runs, and
  // whether a thread's history is readable at all.
  readonly historyFromRollout: boolean;
  // The backend persists model/effort itself, so a turn CONSUMES the pending setting. When
  // false the setting must stay sticky in SessionControlStore and re-apply every turn.
  readonly settingsPersistNatively: boolean;
  // A brand-new thread writes no rollout until its first turn, so it must be named to
  // materialize it. Providers whose resume recreates the thread do not need this, and refuse
  // `thread/name/set`.
  readonly requiresThreadMaterialization: boolean;
  // `thread/resume` needs the project cwd passed with it.
  readonly resumeNeedsCwd: boolean;
  // A start must capture the latest turn id before dispatch, so recovery can bound the suffix
  // it searches.
  readonly recoveryNeedsBaselineTurn: boolean;
  // A turn's id IS the clientUserMessageId we handed the runtime, so a send can be correlated
  // exactly even when the recovered user item carries no clientId.
  readonly turnIdIsClientMessageId: boolean;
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
    historyFromRollout: true,
    settingsPersistNatively: true,
    requiresThreadMaterialization: true,
    resumeNeedsCwd: false,
    recoveryNeedsBaselineTurn: false,
    turnIdIsClientMessageId: false,
    goalNeedsRestartResume: false,
  },
};

export const CLAUDE_PROVIDER: ProviderDescriptor = {
  id: "claude",
  capabilities: {
    historyFromRollout: false,
    settingsPersistNatively: false,
    requiresThreadMaterialization: false,
    resumeNeedsCwd: true,
    recoveryNeedsBaselineTurn: true,
    turnIdIsClientMessageId: true,
    goalNeedsRestartResume: true,
  },
};

export const BUILT_IN_PROVIDERS: readonly ProviderDescriptor[] = [CODEX_PROVIDER, CLAUDE_PROVIDER];

// Runtime-only. Config parsing stays closed: the catalog remains a central discriminated union,
// and a provider registered here that the catalog cannot name is simply never resolved.
export class ProviderRegistry {
  private readonly providers: Map<string, ProviderDescriptor>;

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
    const providerId = this.resolveProviderId(endpointId);
    if (providerId === undefined) return undefined;
    return this.providers.get(providerId);
  }

  // For display. Never a default: an endpoint that cannot be resolved reports as unknown.
  providerId(endpointId: string): string {
    return this.describe(endpointId)?.id ?? UNKNOWN_PROVIDER_ID;
  }
}
