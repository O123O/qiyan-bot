import type { EndpointLossKind } from "../endpoints/types.ts";
import type { RegistrySession } from "../registry/session-registry.ts";
import type { WorkingSessionKey, WorkingSessionStore } from "../storage/working-session-store.ts";
import type { NativeSessionSnapshot, NativeSessionStatus } from "./native-session-state.ts";

export const RUNTIME_RESTART_RESUME_MESSAGE =
  "[system] The worker runtime restarted. Resume your previous work if it is not finished; otherwise, no response is needed.";

interface ManagedWorker {
  nickname: string;
  session: RegistrySession;
}

interface InterruptedWorker extends ManagedWorker {
  endpointId: string;
  threadId: string;
  mappingId: string;
}

const keyOf = (session: Pick<RegistrySession, "endpoint" | "thread_id" | "mapping_id">): string =>
  `${session.endpoint}\0${session.thread_id}\0${session.mapping_id}`;

const sameMapping = (session: RegistrySession, target: InterruptedWorker): boolean =>
  session.lifecycle_state === "managed" && session.endpoint === target.endpointId
  && session.thread_id === target.threadId && session.mapping_id === target.mappingId;

export class RuntimeRestartRecovery {
  private readonly pending = new Map<string, InterruptedWorker>();

  constructor(private readonly deps: {
    listManaged(endpointId: string): readonly ManagedWorker[];
    resolve(endpointId: string, threadId: string): ManagedWorker | undefined;
    native(session: RegistrySession): { availability: "ready" | "unavailable"; status: NativeSessionStatus; heldBackgroundWork?: true } | undefined;
    enqueueResume(worker: ManagedWorker): void;
  }) {}

  endpointUnavailable(endpointId: string, kind: EndpointLossKind): void {
    if (kind !== "runtime-lost") return;
    for (const worker of this.deps.listManaged(endpointId)) {
      const live = this.deps.native(worker.session);
      if (live?.availability !== "ready" || live.status !== "active" || live.heldBackgroundWork) continue;
      this.pending.set(keyOf(worker.session), {
        ...worker,
        endpointId: worker.session.endpoint,
        threadId: worker.session.thread_id,
        mappingId: worker.session.mapping_id,
      });
    }
  }

  endpointReady(endpointId: string): void {
    for (const [key, target] of this.pending) {
      if (target.endpointId !== endpointId) continue;
      const current = this.deps.resolve(target.endpointId, target.threadId);
      if (!current || !sameMapping(current.session, target)) {
        this.pending.delete(key);
        continue;
      }
      const live = this.deps.native(current.session);
      if (live?.availability !== "ready" || (live.status !== "idle" && live.status !== "active")) continue;
      if (live.status === "active") {
        this.pending.delete(key);
        continue;
      }
      this.deps.enqueueResume(current);
      this.pending.delete(key);
    }
  }
}

// The same resume, across a restart of QiYan itself. `RuntimeRestartRecovery` above learns of a
// lost runtime from an event, and a QiYan restart produces none: its pending set was in memory,
// so a worker cut off mid-turn by a restart sat idle until someone noticed.
//
// Only LOCAL workers. Their runtime is QiYan's child and always dies with it, so a local worker
// that was working before the restart and is idle after it was interrupted. A remote runtime
// survives the restart: its turn kept running, or finished on its own, and either way needs no
// message — the reason a connection loss is not resumed above either.
export class RestartResumeTracker {
  // Workers this process saw start working. A row outside this set was left by an earlier process.
  private readonly tracked = new Set<string>();
  // Rows of an earlier process already decided here, whatever the outcome.
  private readonly settled = new Set<string>();
  private suspended = false;

  constructor(private readonly deps: {
    store: Pick<WorkingSessionStore, "mark" | "take">;
    isLocal(endpointId: string): boolean;
    enqueueResume(worker: ManagedWorker): void;
    now?(): number;
  }) {}

  // Writes only when a worker starts or stops working, not on every event of a turn. A session
  // that becomes unknown or unavailable keeps its row: that is the moment the row exists for.
  observe(view: NativeSessionSnapshot): void {
    if (this.suspended || !this.deps.isLocal(view.endpointId) || view.availability !== "ready") return;
    const key = identityKey(view);
    // Held background work belongs to a worker that was stopped or failed, and stays that way.
    if (view.status === "active" && !view.heldBackgroundWork) {
      if (this.tracked.has(key)) return;
      this.tracked.add(key);
      this.deps.store.mark(view, this.deps.now?.() ?? Date.now());
      return;
    }
    if ((view.status === "idle" || view.status === "error" || view.heldBackgroundWork) && this.tracked.delete(key)) this.deps.store.take(view);
  }

  // Shutdown. Closing a local runtime settles its running turns as interrupted, which would
  // otherwise clear the very marks the next process needs.
  suspend(): void { this.suspended = true; }

  // Called when a managed worker is restored; true when it was sent the resume message. Decided
  // once per process, on the first restore: an idle worker an earlier process left marked was cut
  // off by the restart and is resumed, and in any other state its row is only cleared, so the
  // message cannot arrive long after the restart it is about.
  restored(worker: ManagedWorker, live: { availability: "ready" | "unavailable"; status: NativeSessionStatus } | undefined): boolean {
    const identity = { endpointId: worker.session.endpoint, threadId: worker.session.thread_id, mappingId: worker.session.mapping_id };
    const key = identityKey(identity);
    if (this.suspended || !this.deps.isLocal(identity.endpointId) || this.tracked.has(key) || this.settled.has(key)) return false;
    this.settled.add(key);
    if (!this.deps.store.take(identity) || live?.availability !== "ready" || live.status !== "idle") return false;
    this.deps.enqueueResume(worker);
    return true;
  }
}

const identityKey = (identity: WorkingSessionKey): string =>
  `${identity.endpointId}\0${identity.threadId}\0${identity.mappingId}`;
