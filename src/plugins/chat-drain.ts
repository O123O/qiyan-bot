import type { DeliveryRecord } from "../storage/delivery-store.ts";

// The chat half of the swap contract (design §5 rule 5).
//
// A chat plugin cannot be drained by going idle, because its unit of work is a durable row, not a
// live turn. `DeliveryWorker.processOne` marks a row `dispatched` BEFORE calling the adapter, and
// `listReady` selects only `prepared`/`uncertain`, so a row whose adapter goes away mid-send is
// invisible to the worker until the next `recoverAfterCrash` — which runs once, at startup, the
// very thing a hot swap exists to avoid.
//
// So the drain is two steps in a fixed order, and the order is the whole safety argument:
//
//   (a) the retiring adapter stops being given rows, and the delivery cycle already running
//       settles. Once it has, no `processOne` is executing, so any row still `dispatched` is
//       stranded rather than in flight.
//   (b) only then, those stranded rows become `uncertain`, where the new plugin's
//       `reconcileUncertain` can pick them up.
//
// Running (b) first, or concurrently, is what produces two sends: flipping a row to `uncertain`
// while the old adapter's `sendMessage` for it is still live lets the worker dispatch it again,
// and the old call's `confirm` then lands on a row the new plugin is also sending.

export interface ChatDrainPorts {
  // Whether this adapter can be retired at all. Without `reconcileUncertain`, a stranded row
  // becomes a guaranteed duplicate for a mandatory delivery or a guaranteed drop for an optional
  // one, so the swap is refused rather than attempted.
  swappable(): boolean;
  // Stops handing this adapter rows and resolves when the cycle already running has settled.
  pauseAdapter(): Promise<void>;
  resumeAdapter(): void;
  // Step (b). Returns the rows it converted, for the journal.
  recoverAfterSwap(): DeliveryRecord[];
}

export function chatDrainPorts(ports: ChatDrainPorts, onRecovered?: (rows: readonly DeliveryRecord[]) => void): {
  preflight(): string | undefined;
  closeAdmission(): void;
  reopenAdmission(): void;
  drain(signal: AbortSignal): Promise<string | undefined>;
} {
  let pausing: Promise<void> | undefined;
  return {
    preflight(): string | undefined {
      return ports.swappable() ? undefined : "no_reconcile";
    },

    // `pauseAdapter` stops handing out this adapter's rows synchronously, before its own await,
    // so the gate is shut the moment this returns even though the cycle is still settling.
    closeAdmission(): void {
      pausing ??= ports.pauseAdapter();
    },

    reopenAdmission(): void {
      pausing = undefined;
      ports.resumeAdapter();
    },

    async drain(signal: AbortSignal): Promise<string | undefined> {
      const settled = await race(pausing ?? Promise.resolve(), signal);
      // The bound aborting is what makes (b) safe to run at all: if the cycle has not settled,
      // a send may still be live, so the swap fails and the old plugin keeps serving rather than
      // converting a row out from under it.
      if (settled === "aborted") return "delivery_cycle_timeout";
      const recovered = ports.recoverAfterSwap();
      if (recovered.length > 0) onRecovered?.(recovered);
      return undefined;
    },
  };
}

async function race(promise: Promise<void>, signal: AbortSignal): Promise<void | "aborted"> {
  if (signal.aborted) return "aborted";
  return await Promise.race([
    promise,
    new Promise<"aborted">((resolve) => { signal.addEventListener("abort", () => resolve("aborted"), { once: true }); }),
  ]);
}
