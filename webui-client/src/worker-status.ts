export interface WorkerStateSnapshot {
  lifecycleState: string;
  nativeStatus: string | null;
  activeTurnId: string | null;
  goal?: { status: string } | null;
}

export type WorkerStatus = {
  label: "working" | "waiting" | "idle" | "error" | "unavailable";
  tone: "working" | "waiting" | "idle" | "error" | "unavailable";
};

export function workerStatus(session: WorkerStateSnapshot): WorkerStatus {
  if (session.lifecycleState !== "managed" || session.nativeStatus === null) return { label: "unavailable", tone: "unavailable" };
  if (session.nativeStatus === "systemError") return { label: "error", tone: "error" };
  if (session.activeTurnId !== null || session.nativeStatus === "active") {
    return { label: "working", tone: "working" };
  }
  if (session.nativeStatus === "idle" || session.nativeStatus === "notLoaded") {
    // No turn, but a goal still driving it: the worker is between turns (a scheduled check, a
    // job it is waiting on), not done. Display only -- the native status stays idle, so the
    // busy-worker guard on restarts is unchanged.
    if (session.goal?.status === "active") return { label: "waiting", tone: "waiting" };
    return { label: "idle", tone: "idle" };
  }
  return { label: "unavailable", tone: "unavailable" };
}
