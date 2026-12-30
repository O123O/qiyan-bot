import type { RegistryDocument } from "../registry/session-registry.ts";
import type { SessionDashboardDocument } from "../assistant/dashboard-schema.ts";
import type { WorkerNativeHistoryPage } from "./worker-history-reader.ts";
import type { NativeSessionView } from "../sessions/native-session-state.ts";

export interface WebReadsDeps {
  previousWebInput?(clientId: string, text: string, target: string | undefined, echo: boolean): boolean | undefined;
  registrySnapshot(): RegistryDocument;
  dashboardSnapshot(): SessionDashboardDocument;
  assistantSession(): WebSessionSummary;
  nativeSession(endpointId: string, threadId: string, mappingId: string): NativeSessionView | undefined;
  latestWorkerReplyAt?(endpointId: string, threadId: string): number | undefined;
  onSessionsChanged?(listener: () => void): () => void;
  // Bounded durable history for the active Web UI subscription. The mapping identity is validated
  // before and after the read; inactive workers are never scanned or tracked.
  readWorkerTurns(endpointId: string, threadId: string, mappingId: string, limit: number, cursor: string | undefined, signal: AbortSignal): Promise<WorkerNativeHistoryPage>;
  // One turn's reasoning trace, fetched only when someone opens it. Separate from the history
  // page on purpose: a long turn's trace is 18 KB and a page carries twelve turns, so riding
  // along would make every panel load pay for a view most turns never have opened. Absent for a
  // provider that reports no reasoning -- the caller answers "no trace", not an error.
  readWorkerTrace?(endpointId: string, threadId: string, turnId: string, signal: AbortSignal): Promise<Array<{ atMs?: number; text: string }>>;
  // The owner↔QiYan conversation (your chat + everything the owner was sent — replies, [worker]
  // relays, notices), oldest → newest.
  listOwnerConversation(before: number | undefined, limit: number, beforeId?: string): OwnerConversationMessage[];
  // The provider id, or "unknown" for an endpoint that is no longer configured.
  provider(endpointId: string): string;
  // Whether this worker's durable history can actually be read. A session can resume — and so
  // report a perfectly healthy status — while the provider never says where its rollout is, and
  // it is then only nominally available: its history cannot be read and it does not work.
  historyReadable?(endpointId: string, threadId: string): boolean;
  // Lease-free display label: local process hostname or configured SSH alias.
  host(endpointId: string): string;
  // The endpoint's current runtime generation, for comparison against the one a cached native view
  // was recorded under. -1 when the endpoint cannot be asked at all, which is itself a mismatch.
  endpointGeneration?(endpointId: string): number;
  // Runs a read path as one database transaction. The browser polls the session snapshot, and each
  // implicit transaction on the NFS-hosted database costs a lock cycle over the wire, so a snapshot
  // built from a statement per session per fact was seconds of round trips.
  //
  // Required rather than optional: omitting it silently restores that cost, and while it was
  // optional deleting the production wiring left every test green. Callers with no database pass
  // through with (action) => action().
  readBatch<T>(action: () => T): T;
}

export interface OwnerConversationMessage {
  id: string;
  role: "you" | "assistant";
  body: string;
  at: number;
  deliveryKind?: string;
}

export interface WebConvoMessage extends Omit<OwnerConversationMessage, "deliveryKind"> {
  worker?: string; // trusted worker-delivery author, retained even after the session is removed
  origin?: string; // the worker a relayed "[worker] …" message came from (routes its file paths to that host)
}

// One page of messages plus whether an older page exists (a full page came back ⇒ maybe more).
export interface WebPage<T> {
  messages: T[];
  hasOlder: boolean;
}

export interface WebSessionSummary {
  nickname: string;
  mappingId: string;
  endpoint: string;
  provider: string;
  projectDir: string;
  lifecycleState: string;
  nativeStatus: string | null;
  activeTurnId: string | null;
  model: string | null;
  effort: string | null;
  // Every settable option this session's CURRENT model declares, or undefined when the
  // projection has not been refreshed yet -- which the panel shows as unknown rather than as
  // "this model has no options".
  options?: Array<{
    name: string; settable: boolean; requested: string | null; applied: string | null;
    // Values that cost more, not just values that differ. The panel marks them.
    maxModeValues?: string[];
  }>;
  host: string;
  goal: { objective: string; status: string } | null;
}

export interface WebMessage {
  id: string;
  turnId: string;
  body: string;
  completedAt: number;
  terminalStatus: string;
  turnOrder?: number;
  itemOrder?: number;
  role?: "you" | "event"; // you: a prompt sent to the worker; event: one its harness raised itself; absent ⇒ the worker's own reply
  clientId?: string;
  phase?: string;
}

// Lease-free: reads only the registry + dashboard snapshots (never the pool / thread-read).
export function listSessions(deps: WebReadsDeps): WebSessionSummary[] {
  const registry = deps.registrySnapshot();
  const dashboard = deps.dashboardSnapshot();
  return Object.entries(registry.sessions).map(([nickname, session]) => {
    const info = dashboard.sessions[nickname]?.auto_session_info;
    const native = deps.nativeSession(session.endpoint, session.thread_id, session.mapping_id);
    const goal = info?.goal ?? null;
    const historyReadable = deps.historyReadable?.(session.endpoint, session.thread_id) !== false;
    // A native view records the generation it was observed under. When the endpoint has moved on —
    // its runtime was reclaimed and replaced — the view describes a runtime that no longer exists,
    // and `availability: "ready"` is a fact about the past. Observed on polyphe: the app-server was
    // restarted into an unreachable listener, and three workers went on reading `idle` from the
    // generation before it. `status()` has always made this comparison; this list never did.
    const current = deps.endpointGeneration?.(session.endpoint);
    const sameGeneration = current === undefined || native?.endpointGeneration === current;
    const live = native?.availability === "ready" && sameGeneration;
    return {
      nickname,
      mappingId: session.mapping_id,
      endpoint: session.endpoint,
      provider: deps.provider(session.endpoint),
      projectDir: session.project_dir,
      lifecycleState: session.lifecycle_state,
      // `idle` on a session whose history cannot be located is a comfortable lie: it is not
      // resting, it is unusable. Report what it is rather than what its status field says.
      nativeStatus: !live
        ? null
        : historyReadable
          ? native!.status
          : "unavailable",
      // Withheld with the status it belongs to. A reader that trusts an active turn id over the
      // status — the panel does, so that a turn in flight always reads as working — would
      // otherwise render a session we just called unusable as working on a turn we cannot locate.
      activeTurnId: live && historyReadable ? native!.activeTurnId : null,
      model: info?.model.current ?? null,
      effort: info?.reasoning_effort.current ?? null,
      // Worker rows are current-only, and `assistantSessionSummary()` is pending-first. This
      // field follows WORKER semantics in both; the divergence is pre-existing and not fixed
      // here.
      ...(info?.options === undefined ? {} : {
        // Rebuilt field by field rather than spread: under `exactOptionalPropertyTypes` a spread
        // carries `maxModeValues: undefined` as a present key, which is not the same claim as
        // "this option costs nothing extra".
        options: info.options.map((option) => ({
          name: option.name, settable: option.settable,
          requested: option.requested, applied: option.applied,
          ...(option.maxModeValues === undefined ? {} : { maxModeValues: [...option.maxModeValues] }),
        })),
      }),
      host: deps.host(session.endpoint),
      goal: goal ? { objective: goal.objective, status: goal.status } : null,
    };
  }).sort((a, b) => a.nickname.localeCompare(b.nickname));
}

export function sessionSnapshot(deps: WebReadsDeps): { sessions: WebSessionSummary[]; assistant: WebSessionSummary } {
  return deps.readBatch(() => ({ sessions: listSessions(deps), assistant: deps.assistantSession() }));
}

// The QiYan conversation (your chat + the assistant's replies), lease-free, oldest → newest, one
// page. `before` pages older. Survives reloads/restarts. Rows are returned raw (whitespace included)
// so `hasOlder` and the client's `before` cursor stay consistent; the client hides blank bodies.
export function assistantTranscript(deps: WebReadsDeps, limit: number, before?: number, beforeId?: string): WebPage<WebConvoMessage> {
  const clamped = Math.max(1, Math.min(50, limit));
  const raw = deps.listOwnerConversation(before, clamped, beforeId)
    .filter((message) => message.deliveryKind !== "queue_notice");
  // Delivery kind is the authority for authorship; prefix parsing alone would mislabel a QiYan reply
  // that happens to start with "[worker]". Keep presentation after unadopt, but route files only while
  // the nickname still resolves to a managed session.
  const sessions = deps.registrySnapshot().sessions;
  const messages = raw.map(({ deliveryKind, ...message }) => {
    if (message.role !== "assistant") return message;
    const worker = workerDeliveryNickname(deliveryKind, message.body);
    return worker ? { ...message, worker, ...(sessions[worker] ? { origin: worker } : {}) } : message;
  });
  return { messages, hasOlder: raw.length === clamped };
}

const WORKER_DELIVERY_KINDS = new Set(["worker_final", "collection"]);

export function workerDeliveryNickname(kind: string | undefined, body: string): string | undefined {
  if (!kind || !WORKER_DELIVERY_KINDS.has(kind)) return undefined;
  return /^\[([a-z0-9][a-z0-9_-]{0,63})(?:[^\]]*)\]/u.exec(body)?.[1];
}
