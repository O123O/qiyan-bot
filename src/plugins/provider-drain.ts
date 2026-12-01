import { AppError } from "../core/errors.ts";
import type { QuiesceReport } from "../claude-host/protocol.ts";

// The provider drain contract (design §2 and §5 rule 3).
//
// Three things make a provider unit drainable, and all three are needed:
//
//   1. The admission gate is closed FIRST. Without it the unit can always be handed more work,
//      and "idle" is a number that can still go up between the reading and the stop.
//   2. The lease drain completes. `EndpointWorkLease` is per-RPC, so this proves no REQUEST is
//      in flight — which is necessary and nowhere near sufficient.
//   3. The host reports itself empty. A Claude turn is accepted by `send` and settles later via
//      a notification, so it outlives the lease that started it: draining by lease alone would
//      report a clean drain and then kill a live turn.
//
// And one thing makes it undrainable outright: an installed goal. Claude's goal loop is driven
// by its own Stop hook, which QiYan neither installs nor controls, so a goal-driven session
// restarts itself after any gap. It is deferred at once rather than waited on.

export interface ProviderDrainPorts {
  // Closes the gate synchronously and resolves when every live lease has been released.
  beginDrain(): Promise<{ reopen(): void }>;
  // A reading of the host, taken only after the gate is closed.
  quiesce(): Promise<QuiesceReport>;
  // Whether any session on this unit has a goal installed. Core-side: the goal lives in the
  // session's own transcript, not in the host.
  goalInstalled(): Promise<boolean>;
  // Between quiesce readings. A unit that is busy now may be idle shortly; polling is what makes
  // the window opportunistic rather than a single coin flip.
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

export interface ProviderDrainOptions {
  readonly ports: ProviderDrainPorts;
  readonly pollIntervalMs?: number;
}

const DEFAULT_POLL_MS = 250;

// Returns the three swap ports that deal with admission and idleness. The remaining ports
// (start/stop/promote/retire) are the unit's own business and differ per provider.
export function providerDrainPorts(options: ProviderDrainOptions): {
  closeAdmission(): void;
  reopenAdmission(): Promise<void>;
  drain(signal: AbortSignal): Promise<string | undefined>;
} {
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  let draining: Promise<{ reopen(): void }> | undefined;

  return {
    // Not awaited here: `beginDrain` closes the gate in the same synchronous step it is called,
    // and resolves only once the leases are gone. Awaiting it here would make "close the gate"
    // and "wait for the drain" the same step, and the goal check below would then happen after
    // a wait it is supposed to pre-empt.
    closeAdmission(): void {
      draining ??= options.ports.beginDrain();
    },

    async reopenAdmission(): Promise<void> {
      const pending = draining;
      draining = undefined;
      if (!pending) return;
      // The handle only exists once the leases drain. A unit whose leases never drain cannot be
      // reopened from here, and that is reported as a failure rather than waited on forever —
      // the swap turns it into `admission_stuck`.
      const handle = await pending;
      handle.reopen();
    },

    async drain(signal: AbortSignal): Promise<string | undefined> {
      if (!draining) throw new AppError("OPERATION_CONFLICT", "provider drain was asked to drain before admission was closed");
      // First, and without waiting for anything: a goal-driven session will not become idle by
      // being waited on. It restarts itself.
      if (await options.ports.goalInstalled()) return "goal_driven";

      // The lease drain. Bounded by the caller's signal, not by a timer here, so there is one
      // place that decides how long a swap window is worth waiting for.
      const leases = await race(draining, signal);
      if (leases === "aborted") return "lease_drain_timeout";

      // Then the host itself, which is the only thing that knows about a turn that outlived its
      // lease.
      for (;;) {
        if (signal.aborted) return "quiesce_timeout";
        const report = await readQuiesce(options.ports);
        if (report === "unsupported") return "quiesce_unsupported";
        if (report.empty) return undefined;
        await options.ports.wait(pollMs, signal).catch(() => undefined);
        if (signal.aborted) return report.reason ?? "quiesce_timeout";
      }
    },
  };
}

// An installed host from an older build does not implement `quiesce`. That is a named deferral,
// not a failure and not an assumption that it is idle: a swap that cannot observe emptiness must
// not proceed as though it had.
async function readQuiesce(ports: ProviderDrainPorts): Promise<QuiesceReport | "unsupported"> {
  try {
    return await ports.quiesce();
  } catch (error) {
    if (error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY") return "unsupported";
    throw error;
  }
}

async function race<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | "aborted"> {
  if (signal.aborted) return "aborted";
  return await Promise.race([
    promise,
    new Promise<"aborted">((resolve) => {
      signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    }),
  ]);
}
