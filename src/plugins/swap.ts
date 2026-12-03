import type { PluginManifest } from "./manifest.ts";
import { assertExpectedDigest, assertSpeakableProtocol } from "./manifest.ts";

// The swap lifecycle (design §5). One unit — ONE endpoint or ONE chat adapter, never a provider
// as a whole (§5 rule 8) — moves from one plugin build to another without a window in which
// neither serves and without interrupting work in progress.
export type SwapState =
  | "staged"
  | "started"
  | "attested"
  | "serving"
  | "draining"
  | "retired"
  | "failed"
  | "drain_deferred"
  | "lost";

export interface SwapTransition {
  readonly from: SwapState | "none";
  readonly to: SwapState;
  readonly at: number;
  // A safeToken: a stable identifier an operator can match on, never a formatted sentence.
  readonly reason?: string;
}

export type SwapResult =
  // The new build serves the unit. `retiredDigest` is what to roll back to if it is later lost.
  | { readonly outcome: "serving"; readonly unit: string; readonly digest: string; readonly retiredDigest?: string; readonly manifest: PluginManifest; readonly transitions: readonly SwapTransition[] }
  // The swap did not go through. Almost always this means nothing changed and the old build is
  // still serving and still accepting work — but `admission_stuck` is reported here too, and in
  // that one case the unit may be serving the NEW build while accepting nothing. `detail` says
  // which. It is reported as a failure because a unit that takes no work is the fact an operator
  // has to act on, whatever is running inside it.
  | { readonly outcome: "failed"; readonly unit: string; readonly reason: string; readonly detail: string; readonly transitions: readonly SwapTransition[] }
  // Nothing changed, and trying again later is the expected response.
  | { readonly outcome: "drain_deferred"; readonly unit: string; readonly reason: string; readonly transitions: readonly SwapTransition[] };

export interface SwapPorts<Handle> {
  // Refusals that are free, taken before anything is started. A reason here means the unit is
  // not swappable at all in its current shape — a chat adapter with no `reconcileUncertain`
  // (§5 rule 5) is the case this exists for — as opposed to not swappable *right now*.
  preflight?(): Promise<string | undefined> | string | undefined;
  // Bring up the new build without giving it traffic.
  start(digest: string): Promise<Handle>;
  // What the started build says it is. Checked before it is given anything to do.
  manifest(handle: Handle): PluginManifest;
  stop(handle: Handle): Promise<void>;
  // §5 rule 2: one acceptor. Closing admission is what makes the drain finite — without it the
  // unit can always be handed more work and "idle" never arrives.
  closeAdmission(): Promise<void> | void;
  // Undoes `closeAdmission` when the swap does not go through. Without this a deferred swap
  // would wedge the unit: admission closed, old build still serving, nothing able to reopen it.
  reopenAdmission(): Promise<void> | void;
  // Undefined when the unit is quiescent — for a provider, `quiesce()` all-empty AND goal-free
  // (§2), not a poll of `status()` and not a count of leases (§5 rule 3). A safeToken reason
  // when it is not, e.g. `goal_driven`, `turn_in_flight`, `background_tasks`.
  drain(signal: AbortSignal): Promise<string | undefined>;
  // Install the new build as the one serving this unit.
  promote(handle: Handle): Promise<void> | void;
  // Release the old build. Runs only after the new one is serving.
  retire(): Promise<void>;
}

export interface SwapOptions<Handle> {
  readonly unit: string;
  readonly digest: string;
  // What is serving now, for rollback if the new build is later lost (§5 rule 4).
  readonly retiredDigest?: string;
  readonly ports: SwapPorts<Handle>;
  readonly drainTimeoutMs: number;
  readonly now?: () => number;
  // Every transition is an operational event (§5 rule 6). The sha the operator reads is the
  // caller's to attach; the swap deals in digests.
  readonly onTransition?: (transition: SwapTransition) => void;
  readonly supportedProtocolVersion?: number;
}

// Why the new build starts BEFORE the old stops accepting: a build that cannot start is the
// most likely failure of the three, and taking it first means the overwhelmingly common failure
// costs the unit nothing at all — no closed admission, no interrupted work, no gap.
export async function runPluginSwap<Handle>(options: SwapOptions<Handle>): Promise<SwapResult> {
  const now = options.now ?? (() => Date.now());
  const transitions: SwapTransition[] = [];
  let state: SwapState | "none" = "none";
  const move = (to: SwapState, reason?: string): void => {
    const transition: SwapTransition = { from: state, to, at: now(), ...(reason === undefined ? {} : { reason }) };
    transitions.push(transition);
    state = to;
    options.onTransition?.(transition);
  };
  const failed = (reason: string, detail: string): SwapResult => {
    move("failed", reason);
    return { outcome: "failed", unit: options.unit, reason, detail, transitions };
  };

  move("staged");
  const refusal = await options.ports.preflight?.();
  if (refusal !== undefined) return failed(refusal, `${options.unit} cannot be swapped: ${refusal}`);

  let handle: Handle;
  try {
    handle = await options.ports.start(options.digest);
  } catch (error) {
    return failed("start_failed", message(error));
  }
  move("started");

  try {
    const manifest = options.ports.manifest(handle);
    assertSpeakableProtocol(manifest, options.supportedProtocolVersion);
    assertExpectedDigest(manifest, options.digest);
    move("attested");
  } catch (error) {
    await stopQuietly(options.ports, handle);
    return failed("attest_failed", message(error));
  }

  // From here the old build takes no new work, so every exit below either promotes the new build
  // or reopens the old one. A path that did neither would leave the unit alive but unreachable.
  await options.ports.closeAdmission();
  move("draining");
  const deferral = await drainWithin(options.ports, options.drainTimeoutMs);
  if (deferral !== undefined) {
    // Reopened before the new build is stopped: restoring the unit's ability to take work is
    // the urgent half, and stopping a process that never served traffic can wait a moment.
    const reopened = await reopen(options.ports);
    await stopQuietly(options.ports, handle);
    if (!reopened) {
      // Louder than a deferral on purpose. A deferral means "try again later"; this means the
      // unit is closed to new work and nothing in this process can reopen it, which an operator
      // has to know about now rather than discover from an endpoint that answers nothing.
      return failed("admission_stuck", `${options.unit} deferred for ${deferral} and could not reopen admission`);
    }
    move("drain_deferred", deferral);
    return { outcome: "drain_deferred", unit: options.unit, reason: deferral, transitions };
  }

  try {
    await options.ports.promote(handle);
  } catch (error) {
    // The new build never took traffic, so the old one is still intact and still the truth.
    const reopened = await reopen(options.ports);
    await stopQuietly(options.ports, handle);
    if (!reopened) {
      return failed("admission_stuck", `${options.unit} could not promote (${message(error)}) and could not reopen admission`);
    }
    return failed("promote_failed", message(error));
  }
  move("serving");

  // Reopened here, not left to `promote`. Promoting installs the new build; it does not reopen
  // the gate that was closed to drain the old one, and the two are not the same act. Without
  // this a SUCCESSFUL swap left the unit serving a healthy new build that could never be given
  // any work: a chat adapter whose rows are all filtered out as paused, delivering nothing and
  // not even spinning its retry timer, or an endpoint whose gate answers ENDPOINT_UNAVAILABLE to
  // every send. Both silent.
  if (!await reopen(options.ports)) {
    // The new build IS serving, so this is not a failure to swap — it is a unit that now
    // accepts nothing, which an operator has to be told about in the loudest terms available.
    // Reported as failed rather than serving for that reason alone.
    return failed("admission_stuck",
      `${options.unit} promoted ${options.digest} and could not reopen admission; it is serving but accepts no work`);
  }

  // Retiring is the one step whose failure cannot un-happen: the new build is already serving.
  // A stuck old build is reported, never rolled back over a healthy new one.
  try {
    await options.ports.retire();
    move("retired");
  } catch (error) {
    options.onTransition?.({ from: "serving", to: "serving", at: now(), reason: "retire_failed" });
    void error;
  }

  const manifest = options.ports.manifest(handle);
  return {
    outcome: "serving",
    unit: options.unit,
    digest: options.digest,
    ...(options.retiredDigest === undefined ? {} : { retiredDigest: options.retiredDigest }),
    manifest,
    transitions,
  };
}

// A drain that exceeds its bound is a DEFERRAL, not an error (§5 rule 3): on a busy unit,
// all-idle-at-once may simply not have arrived yet. The signal is what stops the port polling a
// window that has already been given up on.
async function drainWithin<Handle>(ports: SwapPorts<Handle>, timeoutMs: number): Promise<string | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<string>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve("drain_timeout"); }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      ports.drain(controller.signal).then((reason) => reason),
      expiry,
    ]);
  } catch (error) {
    return `drain_failed:${safeToken(message(error))}`;
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

// §5 rule 7: the new build died after the old retired. There is nothing to drain and nothing to
// keep: recovery is rule 4, a START of the previous digest, not an undo of anything.
export async function recoverLostPlugin<Handle>(options: {
  readonly unit: string;
  readonly lostDigest: string;
  readonly rollbackDigest?: string;
  readonly reason: string;
  readonly ports: Pick<SwapPorts<Handle>, "start" | "manifest" | "promote">;
  readonly now?: () => number;
  readonly onTransition?: (transition: SwapTransition) => void;
}): Promise<SwapResult> {
  const now = options.now ?? (() => Date.now());
  const transitions: SwapTransition[] = [
    { from: "serving", to: "lost", at: now(), reason: options.reason },
  ];
  options.onTransition?.(transitions[0]!);
  if (options.rollbackDigest === undefined) {
    return {
      outcome: "failed",
      unit: options.unit,
      reason: "lost_without_rollback",
      detail: `${options.unit} lost plugin ${options.lostDigest} (${options.reason}) and has no previous build to start`,
      transitions,
    };
  }
  const record = (to: SwapState, reason?: string): void => {
    const transition: SwapTransition = { from: transitions.at(-1)!.to, to, at: now(), ...(reason === undefined ? {} : { reason }) };
    transitions.push(transition);
    options.onTransition?.(transition);
  };
  record("staged", "rollback");
  let handle: Handle;
  try {
    handle = await options.ports.start(options.rollbackDigest);
    record("started", "rollback");
    await options.ports.promote(handle);
  } catch (error) {
    return {
      outcome: "failed",
      unit: options.unit,
      reason: "rollback_failed",
      detail: message(error),
      transitions,
    };
  }
  record("serving", "rollback");
  return {
    outcome: "serving",
    unit: options.unit,
    digest: options.rollbackDigest,
    manifest: options.ports.manifest(handle),
    transitions,
  };
}

// Reopening is the one obligation every abandoned swap carries, so its failure is a result and
// never an exception thrown out of a function whose job was to leave things as it found them.
async function reopen<Handle>(ports: SwapPorts<Handle>): Promise<boolean> {
  try {
    await ports.reopenAdmission();
    return true;
  } catch {
    return false;
  }
}

async function stopQuietly<Handle>(ports: SwapPorts<Handle>, handle: Handle): Promise<void> {
  // The build being stopped never served traffic; a stop that fails leaks a process, which the
  // supervisor reaps, and must not mask the reason the swap is being abandoned.
  await ports.stop(handle).catch(() => undefined);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 40) || "unknown";
}
