import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { AttachmentStore, type FileHandleId } from "./attachments/store.ts";
import { AttachmentCleanup, type CleanupTimers } from "./attachments/cleanup.ts";
import type { ChatAdapter } from "./chat-apps/shared/contracts.ts";
import type { ConversationBinding, JsonValue } from "./chat-apps/shared/binding.ts";
import { ChatAdapterRegistry } from "./chat-apps/shared/adapter-registry.ts";
import { OwnerRouteCatalog, OwnerRouteStore } from "./chat-apps/shared/owner-route-store.ts";
import type { ChatHistoryRequest } from "./chat-apps/shared/contracts.ts";
import { DeliveryWorker } from "./chat-apps/shared/delivery-worker.ts";
import type { ChatAppDeps } from "./chat-apps/shared/plugin.ts";
import { CHAT_APPS } from "./chat-apps/registry.ts";
import {
  chatAttachmentDeliveryId,
  chatAttachmentFileHandle,
  chatMessageDeliveryId,
  createChatOutputActions,
} from "./chat-apps/shared/output-actions.ts";
import { LocalAppServerRuntime } from "./app-server/local-runtime.ts";
import { EndpointAuthenticationRequiredError, ManagedAppServerEndpoint } from "./app-server/managed-endpoint.ts";
import { AppServerPool } from "./app-server/pool.ts";
import {
  EMPTY_WINDOW_WALK,
  HistoryScanBudgetExhaustedError,
  createHistoryScanBudget,
  isHistoryScanBudgetExhausted,
  type ThreadHistoryReader,
} from "./app-server/thread-history.ts";
import { JsonRpcResponseError, RpcRequestTimeoutError } from "./app-server/rpc-client.ts";
import { MINIMUM_SUPPORTED_CODEX_VERSION } from "./app-server/protocol.ts";
import { composeApp, type AppPhase, type BotApp } from "./app.ts";
import type { BotConfig } from "./config.ts";
import { parseDirective } from "./directives/parser.ts";
import { deliverDirectTo } from "./assistant/direct-to.ts";
import { WebBus, createWebAdapter, createWebUiPhase, previousWebInput, WEB_ADAPTER_ID } from "./webui/index.ts";
import { createWebGoalControl, type WebGoalControl } from "./webui/web-goal-control.ts";
import { workerDeliveryNickname } from "./webui/web-reads.ts";
import { webUiStatePath } from "./webui/webui-state.ts";
import { ensureWebUiToken } from "./webui/web-token.ts";
import { AppError, tagObservedOutcome, describeAttemptFailure } from "./core/errors.ts";
import { createPrivateLogFile, type PrivateLogFile } from "./core/private-log-file.ts";
import { runBackground } from "./core/background.ts";
import {
  createBackgroundFailureReporter,
  type BackgroundFailureNotice,
} from "./core/background-failure-reporter.ts";
import type { OperationalEvent, OperationalEventSink } from "./core/operational-log.ts";
import type { CanonicalChatSource, ManagementState, OperationState } from "./core/types.ts";
import { SessionDashboard } from "./assistant/session-dashboard.ts";
import { activateAssistantProfileIdentity, resumeAssistantIdentity } from "./assistant/identity.ts";
import { assistantAuthenticationStartupError, recordAssistantAuthenticationFailure } from "./assistant/auth-recovery.ts";
import { buildAssistantChildEnvironment, prepareAssistantProfile, type PreparedAssistantProfile } from "./assistant/profile.ts";
import { AssistantRuntime } from "./assistant/runtime.ts";
import { AssistantPostTurnActions, type AssistantPostTurnAction } from "./assistant/post-turn-actions.ts";
import { runAssistantCompaction, runAssistantRestart, startAssistantTurnWithPendingSettings } from "./assistant/self-controls.ts";
import { recordCompletedSystemAction } from "./assistant/system-awareness.ts";
import { AssistantScheduler, type EventJob } from "./assistant/scheduler.ts";
import { checkpointAssistantStartDispatch, ConversationDispatcher, type AssistantTurnPort } from "./assistant/conversation-dispatcher.ts";
import {
  AssistantLifecycleBuffer,
  parseAssistantLifecycleNotification,
  type AssistantTurnLifecycleNotification,
} from "./assistant/lifecycle-buffer.ts";
import { AttemptScope } from "./assistant/attempt-scope.ts";
import { SessionObservationProcessor } from "./assistant/session-observer.ts";
import { createAssistantTools, type AssistantToolName, type ToolHandler } from "./assistant/tools.ts";
import { boundLargeToolResult } from "./assistant/large-tool-result.ts";
import { readWorkerMessages } from "./assistant/worker-message-history.ts";
import { TransientJsonStore } from "./assistant/transient-json-store.ts";
import { prepareAssistantWorkspace } from "./assistant/workspace.ts";
import { EventRelay } from "./events/relay.ts";
import { persistDeliveryStateEvent, reconcileDeliveryStateEvents } from "./events/delivery-status.ts";
import { buildWorkerChildEnvironment, assistantTurnConfig, LoopbackMcpServer, ToolReadinessGate } from "./mcp/server.ts";
import { SessionRegistry, type RegistrySession } from "./registry/session-registry.ts";
import { DISCOVERY_SOURCE_KINDS, SessionDiscovery } from "./sessions/discovery.ts";
import { FinalMessageStore } from "./sessions/final-messages.ts";
import {
  currentSessionSettings,
  hasCurrentSessionSettings,
  SessionLifecycle,
} from "./sessions/lifecycle.ts";
import { CodexRolloutLocations, createCodexConversationHistoryRead } from "./sessions/codex-conversation-history.ts";
import { readReadyWorkerTurns } from "./webui/worker-native-read.ts";
import { createWorkerStream, offerWorkerDiscontinuity, offerWorkerNotification } from "./webui/worker-stream.ts";
import { preparedProjectWorkspaceFromCheckpoint, ProjectWorkspacePolicy, type PreparedProjectWorkspace } from "./sessions/project-workspace.ts";
import { backgroundStopReport, SessionService } from "./sessions/service.ts";
import { NativeSessionState } from "./sessions/native-session-state.ts";
import { repairActiveTurnIdentity } from "./sessions/native-session-probe.ts";
import { RestartResumeTracker, RuntimeRestartRecovery, RUNTIME_RESTART_RESUME_MESSAGE } from "./sessions/runtime-restart-recovery.ts";
import { WorkingSessionStore } from "./storage/working-session-store.ts";
import { TransientTurnRetry, TRANSIENT_TURN_RETRY_MESSAGE, TRANSIENT_TURN_RETRY_MS, transientTurnErrorCode, turnRetryDecision } from "./sessions/transient-turn-retry.ts";
import { parseRolloutSlice, readCodexRolloutHistoryPage, readLocalRolloutSlice } from "./sessions/codex-rollout-history.ts";
import { ThreadGate } from "./sessions/thread-gate.ts";
import { inReadTransaction, markDatabaseClosedCleanly, openDatabase, type Database } from "./storage/database.ts";
import { acquireDatabaseLease, type DatabaseLease } from "./storage/database-lease.ts";
import { openStateDatabaseWithAutomaticRecovery } from "./storage/automatic-dashboard-recovery.ts";
import { DeliveryStore, type DeliveryRecord } from "./storage/delivery-store.ts";
import { BackgroundFailureStore } from "./storage/background-failure-store.ts";
import { ConversationStore, type ChatAcceptanceEffects } from "./storage/conversation-store.ts";
import { conversationCutoverNeedsAssistantHistory, finalizeConversationCutover, preflightConversationCutover, runConversationRoutingBackfill } from "./storage/conversation-cutover.ts";
import { OperationStore, type RecoverableOperation } from "./storage/operation-store.ts";
import { optionSlot, SessionControlStore } from "./storage/session-control-store.ts";
import { ManagedEpochStore } from "./storage/managed-epoch-store.ts";
import { SessionDeliveryProgressStore } from "./storage/session-delivery-progress-store.ts";
import { SessionDashboardStore } from "./storage/session-dashboard-store.ts";
import { AssistantDelegatedTurnStore } from "./storage/assistant-delegated-turn-store.ts";
import type { SlackContextService } from "./chat-apps/slack/context-service.ts";
import { SlackChatAdapter } from "./chat-apps/slack/chat-adapter.ts";
import type { WeixinCredentialHandle } from "./chat-apps/weixin/credential-store.ts";
import { WeixinApiClient, WeixinApiError } from "./chat-apps/weixin/api-client.ts";
import { WeixinAccountStore } from "./chat-apps/weixin/account-store.ts";
import { WeixinInboxStore } from "./chat-apps/weixin/inbox-store.ts";
import { WeixinIngressWorker } from "./chat-apps/weixin/ingress-worker.ts";
import { WeixinOutboundStore } from "./chat-apps/weixin/outbound-store.ts";
import { WeixinDeliveryAdapter } from "./chat-apps/weixin/delivery-adapter.ts";
import { authorizationIncident, WeixinChatAdapter } from "./chat-apps/weixin/chat-adapter.ts";
import { WeixinIncidentRouter } from "./chat-apps/weixin/incident-router.ts";
import { EndpointCatalog } from "./endpoints/catalog.ts";
import { readEndpointProjectRules, writeProjectRules } from "./sessions/project-rules.ts";
import { ProviderRegistry } from "./endpoints/provider-registry.ts";
import { CursorRuntime } from "./endpoints/cursor-runtime.ts";
import { BOT_SECRET_ENV_NAMES } from "./config-source.ts";
import { PiRuntime } from "./endpoints/pi-runtime.ts";
import { piAgentDir } from "./pi/session-file.ts";
import type { CursorSessionEvent } from "./cursor-host/session.ts";
import { cursorSdkChoice, describeCursorSdk } from "./cursor-host/sdk-location.ts";
import { PluginProcess } from "./plugins/process-host.ts";
import { EndpointBindingStore } from "./endpoints/binding-store.ts";
import { EndpointManager, type EndpointLifecycleObservation, type EndpointLifecycleOutcome, type EndpointRecoveryPause } from "./endpoints/manager.ts";
import { SshGenerationPlanner, buildSshStreamArgs, type SshConnectionPlan } from "./endpoints/ssh-config.ts";
import { runBoundedProcess } from "./endpoints/ssh-process.ts";
import { WorkerMemoryWatch, selectWatchTargets, type MemoryScope, type WorkerMemorySample } from "./sessions/worker-memory.ts";
import { createLocalWorkerMemorySampler, createRemoteWorkerMemorySampler } from "./sessions/worker-memory-probe.ts";
import { prepareSshControlMasterUnusableNotice, prepareSshFreshChannelUnavailableNotice } from "./endpoints/ssh-recovery.ts";
import { attestUserControlMaster, prepareRemoteHost, type RemoteHost, SshRemoteClient, SshRuntime } from "./endpoints/ssh-runtime.ts";
import { SshAppServerRuntime } from "./endpoints/ssh-app-server-runtime.ts";
import { SshClaudeCommandRunner } from "./endpoints/ssh-claude-command-runner.ts";
import { SshClaudeHostRuntime } from "./endpoints/ssh-claude-host.ts";
import { prepareLocalSshRuntimeRoot } from "./endpoints/local-runtime.ts";
import { WebSocketWire } from "./app-server/websocket-wire.ts";
import { SshHost } from "./endpoints/ssh-host.ts";
import { WorkspaceRouter } from "./endpoints/workspace-router.ts";
import {
  parseRuntimeIdentity,
  type EndpointLossKind,
  type EndpointLossReason,
  type EndpointWorkLease,
  type ManagedAppServerEndpoint as ManagedEndpointContract,
  type RuntimeIdentity,
} from "./endpoints/types.ts";
import { WorkerFileBridge } from "./endpoints/worker-file-bridge.ts";
import { EndpointCapacityRecovery, recoverableCapacityHint } from "./endpoints/capacity-recovery.ts";
import { ClaudeCodeRuntime } from "./endpoints/claude-runtime.ts";
import { LocalClaudeCommandRunner } from "./endpoints/claude-command-runner.ts";
import { LocalClaudeHost, type OpenSessionRequest } from "./claude-host/host.ts";
import { loadAgentSdk, resolveClaudeCli } from "./claude-host/requirements.ts";
import { sdkSessionPreparer, type QueryFn } from "./claude-host/sdk-query.ts";
import type { SessionQueryFactory } from "./claude-host/session.ts";
import { ClaudeArchiveStore } from "./sessions/claude-archives.ts";
import { SchedulingService } from "./scheduling/scheduling-service.ts";
import type { ScheduleRow } from "./scheduling/schedule-store.ts";

// Runs a monitor schedule's shell predicate on the QiYan host; true iff exit 0. Only
// wired for LOCAL Claude sessions (host == QiYan host), so this is not a cross-host
// escalation. When a REMOTE worker endpoint is added, its monitors MUST run over that
// session's ssh channel, not here — gate on endpoint locality before that ships.
// `bash -c` (not -l) so it does not source the operator's login profile.
function runMonitorCheck(command: string, timeoutMs = 20_000): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { stdio: "ignore" });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(false); }, timeoutMs);
    timer.unref?.();
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

const assistantAssetRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../assets/assistant");
const remoteAssetRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../assets/remote");
const webuiStaticRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../assets/webui");
// Local, not under assets/remote/: the Cursor plugin runs beside QiYan and is never installed
// over ssh.
const cursorHostAsset = resolve(dirname(fileURLToPath(import.meta.url)), "../assets/qiyan-cursor-host.mjs");

// What the Cursor plugin inherits. An allowlist rather than a few hard-coded keys, because the
// absences that hurt are the ones that turn a configured machine into a confusing failure:
// without the proxy and CA variables, a corporate network produces hangs and
// UNABLE_TO_VERIFY_LEAF_SIGNATURE from a process the operator never configured, while every
// other tool on the machine works — and reads as "Cursor is down".
const CURSOR_PLUGIN_ENV_PASSTHROUGH = [
  // The minted API key lives under HOME; PATH is what any spawned node process needs.
  "HOME", "PATH",
  // Set by `qiyan-bot cursor-login` callers who keep the key in the environment instead.
  "CURSOR_API_KEY",
  // Outbound HTTPS to Cursor, on networks that require a proxy to reach it at all.
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
  // TLS-inspecting proxies, where the system trust store is not enough.
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // Node falls back to /tmp when unset, which on a host with a deliberate scratch TMPDIR writes
  // somewhere the rest of the system does not expect, or somewhere full.
  "TMPDIR",
  // If the credential is stored under XDG rather than directly beneath HOME, HOME alone does not
  // find it and the failure reads as "not logged in" when the login exists.
  "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  // The wrapper's own CLI reads this, so the host has to as well.
  "CURSOR_SDK_SUBAGENTS_CONFIG",
] as const;

// QiYan's extension for Pi, loaded into every worker's pi with `-e`. Local, like the Cursor host.
const piExtensionAsset = resolve(dirname(fileURLToPath(import.meta.url)), "../assets/qiyan-pi-extension.mjs");

// What a Pi worker inherits: the bot's environment minus QiYan's own secrets. A denylist, not
// Cursor's allowlist, because Pi reaches whatever model providers the owner configured, through
// credentials it may read from any variable (`<PROVIDER>_API_KEY`, cloud SDK chains, proxies);
// an allowlist would quietly break whichever of those it did not anticipate.
export function piWorkerEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (BOT_SECRET_ENV_NAMES.has(name) || name.startsWith("QIYAN_") || name === "CURSOR_API_KEY") continue;
    passed[name] = value;
  }
  return passed;
}

export function cursorPluginEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const name of CURSOR_PLUGIN_ENV_PASSTHROUGH) {
    const value = env[name];
    if (value !== undefined) passed[name] = value;
  }
  // Always present, even when the parent has none: a node process with no HOME behaves in ways
  // that are hard to attribute to a missing variable.
  passed.HOME ??= "";
  passed.PATH ??= "";
  return passed;
}
const fullAccessWarning = "QiYan assistant is running non-interactively with full filesystem access and approvals disabled.";
const assistantMappingId = "assistant";
// How many consecutive failed recovery attempts retire an endpoint-lifecycle operation. It is a
// give-up, not a proof — the outcome stays unknown — and it exists because the alternative is an
// endpoint that no operator action can reach for as long as its host stays down.
//
// Counted in attempts rather than elapsed time on purpose. `createdAt` is the ledger insert
// time and is never refreshed, so after a restart every recovered operation is already older
// than any age budget and would be retired on its first failure, having tried nothing.
const LIFECYCLE_RECOVERY_MAX_FAILURES = 5;
// The wall clock the failure count on its own does not measure. Long enough that an endpoint host
// rebooting, or a network partition, is waited out rather than given up on; short enough that a
// genuinely wedged endpoint is released without a human. Measured from the start of the current
// failure streak, which is the interval "has been failing for long enough" actually names.
const LIFECYCLE_RECOVERY_MIN_ELAPSED_MS = 10 * 60 * 1000;
// How long startup waits for referenced endpoints to come up before continuing without the
// stragglers. They keep connecting in the background and publish when they land, so this
// bounds the WAIT, not the work — an unreachable host costs its full connect timeout, and
// startup spent 48s of ~70s holding for hosts nobody was waiting on.
const STARTUP_ENDPOINT_ACTIVATION_BUDGET_MS = 12_000;
const recoveryTurnWindowLimit = 64;

export function assistantAccessWarning(mode: BotConfig["assistantSandboxMode"]): string | undefined {
  return mode === "danger-full-access" ? fullAccessWarning : undefined;
}

// An endpoint runs on QiYan's own host (no ssh) when it is the Codex `"local"` endpoint or the
// local Claude endpoint (the endpoints.json entry with transport:"local"). Local endpoints resolve
// to the local project workspace and in-process file handling; every other id is remote (ssh).
// One predicate for the workspace router and worker file bridge so they
// cannot diverge (they did — the local Claude endpoint was mis-sent through the ssh path).
// Every endpoint that runs ON THIS MACHINE, not just the two that existed when this was written.
//
// The Cursor endpoint is local by construction -- its plugin runs beside QiYan and dies with it,
// and the catalogue refuses an ssh entry for it outright -- but it was not listed here, so the
// web layer fell through to the "is it ssh?" branch, found a local transport, and answered
// `undefined`. The file explorer renders that as "unknown session", and the host column fell
// back to printing the endpoint id.
export function isLocalEndpointId(
  endpointId: string,
  localClaudeEndpointId?: string,
  localCursorEndpointId?: string,
  localPiEndpointId?: string,
): boolean {
  return endpointId === "local"
    || (localClaudeEndpointId !== undefined && endpointId === localClaudeEndpointId)
    || (localCursorEndpointId !== undefined && endpointId === localCursorEndpointId)
    || (localPiEndpointId !== undefined && endpointId === localPiEndpointId);
}

// The in-process host that runs local Claude sessions.
//
// The Agent SDK and the Claude CLI are deployment PREREQUISITES, not bundled dependencies
// (the SDK carries a ~264 MB platform-specific binary and is `external` in the build), so
// they are resolved on the first session open rather than at composition time: a
// Codex-only deployment must still start, and startup must not pay for a `claude
// --version` probe. Only a successful load is memoized, so an operator who installs the
// SDK mid-run can simply retry the turn instead of restarting QiYan.
function localClaudeHost(claudeExecutable: string, onWarning: (message: string) => void): LocalClaudeHost {
  let loading: Promise<(request: OpenSessionRequest) => Promise<SessionQueryFactory>> | undefined;
  const load = async (): Promise<(request: OpenSessionRequest) => Promise<SessionQueryFactory>> => {
    const sdk = await loadAgentSdk();
    await resolveClaudeCli(claudeExecutable);
    return sdkSessionPreparer(sdk.query as QueryFn, { claudeExecutable, onWarning });
  };
  return new LocalClaudeHost(async (request) => {
    const pending = loading ?? load();
    loading = pending;
    let prepare: (request: OpenSessionRequest) => Promise<SessionQueryFactory>;
    try {
      prepare = await pending;
    } catch (error) {
      if (loading === pending) loading = undefined;
      throw error;
    }
    return await prepare(request);
  });
}

function isForeignAssistantThreadNotification(
  endpointId: string,
  assistant: { endpoint: string; thread_id: string },
  params: unknown,
): boolean {
  if (endpointId !== assistant.endpoint || !params || typeof params !== "object" || Array.isArray(params)) return false;
  const threadId = (params as Record<string, unknown>).threadId;
  return typeof threadId === "string" && threadId !== assistant.thread_id;
}

export async function routeLifecycleNotification(
  handlers: {
    assistant(notification: AssistantTurnLifecycleNotification): Promise<void>;
    worker(endpointId: string, method: string, params: unknown): Promise<void>;
  },
  endpointId: string,
  assistant: { endpoint: string; thread_id: string },
  method: string,
  params: unknown,
): Promise<boolean> {
  if (endpointId === assistant.endpoint) {
    if (isForeignAssistantThreadNotification(endpointId, assistant, params)) return true;
    const lifecycle = parseAssistantLifecycleNotification(method, params);
    if (lifecycle?.params.threadId === assistant.thread_id) {
      await handlers.assistant(lifecycle);
      return true;
    }
    // The assistant-only endpoint can never own a managed worker. Consume malformed terminal
    // notifications here rather than routing them through the project endpoint manager.
    return method === "turn/completed";
  }
  if (method !== "turn/completed" && method !== "thread/compacted") return false;
  await handlers.worker(endpointId, method, params);
  return true;
}

export function reportAssistantTerminalFailure(
  dispatcher: Pick<ConversationDispatcher, "requestRecovery"> | undefined,
  report: () => void,
): void {
  try { report(); }
  finally { dispatcher?.requestRecovery(); }
}

// Records an assistant message the web panel just rendered, so the owner transcript holds what was
// actually shown. Deliberately ungated: prepareAssistantWebCommentary below decides who to SEND to,
// which is a different question and the one that used to decide whether anything was kept at all.
// A turn QiYan starts itself has no chat recipient, so it sent nothing and stored nothing, and its
// output vanished from the panel as soon as the next turn replaced the live state.
//
// Rows are keyed per item, so a turn emitting several answers keeps all of them. Commentary keeps
// the delivery's own id so an identically-id'd delivery hides it; a final answer does NOT match any
// delivery id and is hidden by TURN instead, because completeAttempt joins a turn's answers into
// one delivery. Either way a turn that had a recipient is read back exactly once.
export function recordAssistantPanelMessage(
  conversations: { recordOwnerTranscriptEntry(input: { id: string; turnId: string; kind: "final" | "commentary"; body: string; at: number }): void },
  expectedThreadId: string,
  now: () => number,
  method: string,
  params: unknown,
): void {
  if (method !== "item/completed" || !params || typeof params !== "object" || Array.isArray(params)) return;
  const notification = params as Record<string, unknown>;
  if (notification.threadId !== expectedThreadId || typeof notification.turnId !== "string"
    || !notification.item || typeof notification.item !== "object" || Array.isArray(notification.item)) return;
  const item = notification.item as Record<string, unknown>;
  if (item.type !== "agentMessage" || typeof item.text !== "string" || item.text.trim().length === 0) return;
  if (typeof item.id !== "string") return;
  // The panel applies no phase filter -- it renders every agent message with a body -- and phase is
  // nullable in the wire type. So anything that is not explicitly commentary is treated as part of
  // the answer, rather than dropped for lacking a phase the owner never sees.
  const commentary = item.phase === "commentary";
  // Keyed per ITEM, not per turn. A turn can emit several final answers, and a turn-keyed id made
  // the second silently overwrite the first -- unrecoverable on internal turns, which have no
  // delivery to fall back on. The read hides final rows per turn instead.
  const id = commentary
    ? `assistant-commentary:${notification.turnId}:${item.id}`
    : `assistant-final:${notification.turnId}:${item.id}`;
  conversations.recordOwnerTranscriptEntry({
    id, turnId: notification.turnId, kind: commentary ? "commentary" : "final", body: item.text, at: now(),
  });
}

// The assistant notification path, as one testable unit. Recording what the panel showed and
// deciding who to send it to are different questions, and keeping them together here is what makes
// "the record happens even when the delivery gate declines" assertable without standing up the
// app -- that property is the whole point of this path and was previously wired but never pinned.
//
// The record runs first and is contained: it is the first write in a chain that continues into
// lifecycle routing and the relay, on a database that lives on an NFS home under
// synchronous=EXTRA, so a transient busy error must not abandon the rest of the notification or
// trip a spurious assistant recovery. A missing transcript row is worth less than the routing.
export function handleAssistantPanelNotification(
  deps: {
    conversations: Parameters<typeof recordAssistantPanelMessage>[0]
      & Parameters<typeof prepareAssistantWebCommentary>[0];
    deliveries: Parameters<typeof prepareAssistantWebCommentary>[1];
    now: () => number;
    onRecordFailed: (error: unknown) => void;
    isActiveTurn: (turnId: string) => boolean;
  },
  expectedThreadId: string,
  method: string,
  params: unknown,
): boolean {
  try { recordAssistantPanelMessage(deps.conversations, expectedThreadId, deps.now, method, params); }
  catch (error) { deps.onRecordFailed(error); }
  return prepareAssistantWebCommentary(
    deps.conversations, deps.deliveries, expectedThreadId, deps.isActiveTurn, method, params,
  );
}

export function prepareAssistantWebCommentary(
  conversations: { bindingForTurn(turnId: string): ConversationBinding | undefined },
  deliveries: { prepare(input: { id: string; kind: string; binding: ConversationBinding; body: string; mandatory: boolean }): unknown },
  expectedThreadId: string,
  isActiveTurn: (turnId: string) => boolean,
  method: string,
  params: unknown,
): boolean {
  if (method !== "item/completed" || !params || typeof params !== "object" || Array.isArray(params)) return false;
  const notification = params as Record<string, unknown>;
  if (notification.threadId !== expectedThreadId || typeof notification.turnId !== "string"
    || !notification.item || typeof notification.item !== "object" || Array.isArray(notification.item)) return false;
  const item = notification.item as Record<string, unknown>;
  if (item.type !== "agentMessage" || item.phase !== "commentary" || typeof item.id !== "string"
    || typeof item.text !== "string" || item.text.trim().length === 0) return false;
  const binding = conversations.bindingForTurn(notification.turnId);
  if (!isActiveTurn(notification.turnId) || binding?.adapterId !== WEB_ADAPTER_ID) return false;
  deliveries.prepare({
    id: `assistant-commentary:${notification.turnId}:${item.id}`,
    kind: "assistant_commentary",
    binding,
    body: item.text,
    mandatory: true,
  });
  return true;
}

type AssistantTerminalTurn = {
  id: string;
  status: string;
  itemsView: string;
  items: Array<Record<string, unknown>>;
  error?: unknown;
};

export async function resolveAssistantTerminalTurn<T extends AssistantTerminalTurn>(
  notification: T,
  readTurns: () => Promise<T[]>,
): Promise<T> {
  if (notification.itemsView === "full") return notification;
  let turns: T[];
  try { turns = await readTurns(); }
  catch { return notification; }
  const candidate = turns.find((turn) => turn.id === notification.id);
  if (!candidate || !new Set(["full", "summary"]).has(candidate.itemsView)
    || candidate.status !== notification.status) return notification;
  // A Codex legacy summary is authoritative for user/agent messages even though it omits tool
  // detail. That is sufficient for committing the terminal answer. Still require it to retain
  // every item already observed in the notification so hydration can never discard live evidence.
  const additionalObservedItems: T["items"] = [];
  const retainsNotification = notification.items.every((item) => {
    const id = item.id;
    if (typeof id !== "string") return false;
    const match = candidate.items.find((value) => value.id === id);
    if (match) return Object.entries(item).every(([key, value]) => isDeepStrictEqual(match[key], value));
    if (candidate.itemsView !== "summary" || item.type === "userMessage" || item.type === "agentMessage") return false;
    additionalObservedItems.push(item);
    return true;
  });
  if (!retainsNotification) return notification;
  return additionalObservedItems.length === 0
    ? candidate
    : { ...candidate, items: [...candidate.items, ...additionalObservedItems] };
}

export function throwAssistantNativeRecoveryFailure(failure: unknown): never {
  if (failure !== undefined) throw failure;
  throw new AppError("ENDPOINT_UNAVAILABLE", "assistant native recovery snapshot is unavailable");
}

export async function commitAssistantTerminalFinals<T extends AssistantTerminalTurn>(
  notification: T,
  readTurns: () => Promise<T[]>,
  commit: (turn: T) => void | Promise<void>,
): Promise<void> {
  const turn = await resolveAssistantTerminalTurn(notification, readTurns);
  await commit(turn);
}

export function createAttachmentCleanupOwner(
  cleanup: () => Promise<number>,
  report: OperationalEventSink,
  timers?: CleanupTimers,
): AttachmentCleanup {
  return new AttachmentCleanup(
    cleanup,
    () => reportOperationalSafely(report, {
      level: "warn", code: "background_task_failed", component: "attachment_cleanup",
    }),
    timers,
  );
}

export type OperationRecoveryAction = "wait_for_tool" | "attempt";

export function operationRecoveryAction(input: {
  kind?: string;
  state: RecoverableOperation["state"];
  activeHandler: boolean;
  recoveryOwned?: boolean;
}): OperationRecoveryAction {
  return input.activeHandler && (input.kind === "adopt_session" || !(input.state === "uncertain" && input.recoveryOwned))
    ? "wait_for_tool"
    : "attempt";
}

export async function stopOperationRecoveryBeforeTools(dependencies: {
  closeGoalAdmission(): void;
  stopOperationRecovery(): Promise<void>;
  waitForTools(): Promise<void>;
  waitForGoalControls(): Promise<void>;
}): Promise<void> {
  let admissionError: unknown;
  try { dependencies.closeGoalAdmission(); }
  catch (error) { admissionError = error; }
  let stopping: Promise<void>;
  try { stopping = dependencies.stopOperationRecovery(); }
  catch (error) { stopping = Promise.reject(error); }
  let waiting: Promise<void>;
  try { waiting = dependencies.waitForTools(); }
  catch (error) { waiting = Promise.reject(error); }
  let webGoals: Promise<void>;
  try { webGoals = dependencies.waitForGoalControls(); }
  catch (error) { webGoals = Promise.reject(error); }
  const [stopped, tools, web] = await Promise.allSettled([stopping, waiting, webGoals]);
  if (admissionError !== undefined) throw admissionError;
  if (stopped.status === "rejected") throw stopped.reason;
  if (tools.status === "rejected") throw tools.reason;
  if (web.status === "rejected") throw web.reason;
}

export type OperationRecoveryTarget =
  | { policy: "local" }
  | { policy: "ready_endpoint"; endpointId: string }
  | { policy: "endpoint_lifecycle"; endpointId: string }
  | { policy: "unknown" };

export interface EndpointReadyBuffer {
  ready(endpointId: string): Promise<void> | undefined;
  acknowledge(endpointId: string): void;
  pause(): void;
  acceptAndDrain(): Promise<void>;
  stop(): Promise<void>;
}

export function createEndpointReadyBuffer(options: {
  recover(endpointId: string): Promise<void>;
  maxPendingEndpoints?: number;
}): EndpointReadyBuffer {
  const maxPendingEndpoints = options.maxPendingEndpoints ?? 65_536;
  if (!Number.isSafeInteger(maxPendingEndpoints) || maxPendingEndpoints < 1) {
    throw new RangeError("maxPendingEndpoints must be a positive safe integer");
  }
  const pending = new Set<string>();
  const recoveries = new Map<string, { dirty: boolean; running: Promise<void> }>();
  let accepting = false;
  let stopped = false;

  const requestRecovery = (endpointId: string): Promise<void> => {
    const existing = recoveries.get(endpointId);
    if (existing) {
      existing.dirty = true;
      return existing.running;
    }
    const state = { dirty: false, running: undefined as unknown as Promise<void> };
    recoveries.set(endpointId, state);
    state.running = Promise.resolve().then(async () => {
      if (stopped) {
        recoveries.delete(endpointId);
        return;
      }
      let terminalResult: { ok: true } | { ok: false; error: unknown } = { ok: true };
      do {
        state.dirty = false;
        try {
          await options.recover(endpointId);
          terminalResult = { ok: true };
        } catch (error) {
          terminalResult = { ok: false, error };
        }
      } while (state.dirty && accepting && !stopped);
      if (state.dirty && !accepting && !stopped) pending.add(endpointId);
      if (!terminalResult.ok && !stopped) pending.add(endpointId);
      if (recoveries.get(endpointId) === state) recoveries.delete(endpointId);
      if (!terminalResult.ok) throw terminalResult.error;
    });
    return state.running;
  };

  return {
    ready: (endpointId) => {
      if (stopped) return undefined;
      if (accepting) {
        pending.delete(endpointId);
        return requestRecovery(endpointId);
      }
      if (pending.has(endpointId)) return undefined;
      if (pending.size >= maxPendingEndpoints) {
        return Promise.reject(new AppError("CAPACITY_EXCEEDED", "too many endpoint-ready events are pending"));
      }
      pending.add(endpointId);
      return undefined;
    },
    acknowledge: (endpointId) => { pending.delete(endpointId); },
    pause: () => { if (!stopped) accepting = false; },
    // Concurrently, for the same reason activateReferenced is: these are different endpoints
    // with nothing ordered between them, and draining them one at a time made this the SUM of
    // every endpoint's recovery. It is also where the cost lands once startup stops waiting for
    // slow endpoints to activate — bounding that wait moved 48s into this loop rather than
    // removing it, because the serial shape was the real problem in both places.
    acceptAndDrain: async () => {
      if (stopped) return;
      accepting = true;
      let failure: unknown;
      await Promise.all([...pending].sort().map(async (endpointId) => {
        // Re-checked per endpoint rather than once: a pause partway through must stop the ones
        // that have not begun, which is what breaking out of the loop used to do.
        if (stopped || !accepting) return;
        pending.delete(endpointId);
        try { await requestRecovery(endpointId); }
        catch (error) {
          if (!stopped) pending.add(endpointId);
          failure ??= error;
        }
      }));
      if (failure !== undefined) throw failure;
    },
    stop: async () => {
      stopped = true;
      accepting = false;
      pending.clear();
      await Promise.allSettled([...recoveries.values()].map((state) => state.running));
    },
  };
}

export type ProjectReadyRecoveryDisposition = "retry" | "publication" | "retain";

export function projectReadyRecoveryDisposition(
  error: unknown,
  failedGeneration: number,
  current: { generation: number; ready: boolean; automatic: boolean } | undefined,
): ProjectReadyRecoveryDisposition {
  const sameReadyGeneration = current?.generation === failedGeneration && current.ready && current.automatic;
  if (error instanceof RpcRequestTimeoutError) {
    return sameReadyGeneration ? "retry" : "publication";
  }
  if (error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE") {
    return sameReadyGeneration ? "retry" : "publication";
  }
  return "retain";
}

export class EndpointRecoveryIncidents {
  private sequence = 0;
  private readonly incidents = new Map<string, { sequence: number; episode: string }>();

  constructor(private readonly runId: string = randomUUID()) {}

  record(endpointId: string): { sequence: number; episode: string } {
    this.sequence += 1;
    const incident = {
      sequence: this.sequence,
      episode: this.incidents.get(endpointId)?.episode ?? `${this.runId}:${this.sequence}`,
    };
    this.incidents.set(endpointId, incident);
    return incident;
  }

  pending(endpointId: string): { sequence: number; episode: string } | undefined { return this.incidents.get(endpointId); }

  consume(endpointId: string, incident: { sequence: number; episode: string }): boolean {
    const current = this.incidents.get(endpointId);
    if (current?.sequence !== incident.sequence || current.episode !== incident.episode) return false;
    this.incidents.delete(endpointId);
    return true;
  }

  get latestSequence(): number { return this.sequence; }
}

export function completeEndpointRecoveryIncident(
  incidents: EndpointRecoveryIncidents,
  endpointId: string,
  prepare: (incident: { sequence: number; episode: string }) => void,
): boolean {
  const incident = incidents.pending(endpointId);
  if (incident === undefined) return false;
  prepare(incident);
  return incidents.consume(endpointId, incident);
}

export async function runOperationRecoveryChains<
  T extends { operation: { id: string; sequence: number } },
>(
  entries: readonly T[],
  targetOf: (entry: T) => OperationRecoveryTarget,
  attempt: (entry: T, target: OperationRecoveryTarget) => Promise<boolean | "waiting_for_endpoint">,
): Promise<ReadonlySet<string>> {
  const ordered = [...entries].sort((left, right) => left.operation.sequence - right.operation.sequence
    || left.operation.id.localeCompare(right.operation.id));
  // Two different reasons a row holds its endpoint, and they do not block the same things.
  //
  // An unsettled row blocks everything behind it on that endpoint: later work must not overtake
  // an earlier operation whose outcome is still open. But a row that is merely PARKED waiting for
  // its endpoint to come back has not started, and it blocks only work that also needs the
  // endpoint ready. Blocking a lifecycle row there was self-defeating: a restart or disconnect
  // does not need a ready endpoint -- it is what makes one -- so an unreachable endpoint with a
  // parked send in front of an uncertain restart left the restart never attempted, never counted,
  // and therefore unable to reach the give-up that would have released the fence.
  const blockedEndpoints = new Set<string>();
  const parkedEndpoints = new Set<string>();
  for (const entry of ordered) {
    const target = targetOf(entry);
    const endpointId = target.policy === "ready_endpoint" || target.policy === "endpoint_lifecycle"
      ? target.endpointId
      : undefined;
    if (endpointId && blockedEndpoints.has(endpointId)) continue;
    if (endpointId && parkedEndpoints.has(endpointId) && target.policy !== "endpoint_lifecycle") continue;
    const outcome = await attempt(entry, target);
    if (!endpointId || outcome === false) continue;
    (outcome === "waiting_for_endpoint" ? parkedEndpoints : blockedEndpoints).add(endpointId);
  }
  // Both are "this endpoint has unfinished business", which is what the caller reports.
  for (const endpointId of parkedEndpoints) blockedEndpoints.add(endpointId);
  return blockedEndpoints;
}

interface OperationRecoveryTargetResolver {
  readonly defaultProjectEndpointId: string;
  readonly assistantEndpointId?: string;
  session(nickname: string): RegistrySession | undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

// Did the pending setting this operation wrote actually commit?
//
// `set_reasoning_effort` takes QiYan's ladder and stores what the PROVIDER declares: `medium` on
// a model offering only low|high|max commits as `low`. Comparing the store against `args.effort`
// -- the word the caller used -- would then be false for a write that HAPPENED, and the branch
// would report `failRecoveredNoEffect`: a false claim of no effect about a setting the next turn
// will run at. So the proof reads what the operation recorded that it resolved to.
//
// The `args` fallback is not cosmetic. An operation WRITTEN by the previous binary and RECOVERED
// by this one has no `resolved` in its receipt and a canonical value in the store.
//
// A model is never resolved, so that branch reads its argument.
export function provenPendingSetting(
  kind: string,
  settings: { model?: string; effort?: string },
  args: { model?: unknown; effort?: unknown },
  receipt?: unknown,
): boolean {
  if (kind === "set_session_model") return settings.model === args.model;
  const resolved = (receipt as { resolved?: unknown } | undefined)?.resolved;
  const expected = typeof resolved === "string" ? resolved : args.effort;
  return settings.effort === expected;
}

// Built from the operation's RECEIPT on both paths -- live and recovered -- so the two cannot
// name different things. A shared builder over different inputs would not have been enough: the
// drop is destructive, so the post-crash store has nothing to rebuild the list from.
export function modelChangeNotice(nickname: string, model: string, dropped: readonly string[]): string {
  const base = `${nickname} will use model ${model} on its next turn`;
  return dropped.length === 0 ? base : `${base}; cleared ${dropped.join(", ")}, which ${model} does not offer`;
}

// Read through `optionSlot`, the one place that knows column-versus-JSON, so the proof can
// never look in a different slot from the one the write used.
export function provenPendingOption(
  settings: { model?: string; effort?: string; options?: Record<string, string> },
  option: string,
  value: string,
): boolean {
  if (optionSlot(option) === "column") return (option === "model" ? settings.model : settings.effort) === value;
  return settings.options?.[option] === value;
}

// `set_option` is a front door: `model` and `effort` are delegated to the tools that own them,
// so the write that happened was theirs, and recovery must settle it as theirs. Returning the
// kind AND the arguments in that kind's spelling keeps the live path and the recovery path
// reading one record in one vocabulary.
export function delegatedSettingOperation(
  kind: string,
  args: { option?: unknown; value?: unknown; model?: unknown; effort?: unknown },
): { kind: string; args: { model?: unknown; effort?: unknown } } {
  if (kind !== "set_option") return { kind, args };
  if (args.option === "model") return { kind: "set_session_model", args: { model: args.value } };
  if (args.option === "effort") return { kind: "set_reasoning_effort", args: { effort: args.value } };
  return { kind, args };
}

export function recoverableOperationTarget(
  operation: Pick<RecoverableOperation, "kind" | "args" | "receipt">
    & Partial<Pick<RecoverableOperation, "state" | "recoveryProtocol">>,
  resolver: OperationRecoveryTargetResolver,
): OperationRecoveryTarget {
  const args = operation.args && typeof operation.args === "object" ? operation.args as Record<string, unknown> : {};
  const sessionTarget = (nickname: unknown): OperationRecoveryTarget => {
    if (typeof nickname !== "string") return { policy: "unknown" };
    const endpointId = resolver.session(nickname)?.endpoint;
    return endpointId ? { policy: "ready_endpoint", endpointId } : { policy: "unknown" };
  };
  const projectTarget = (): OperationRecoveryTarget => ({
    policy: "ready_endpoint",
    endpointId: stringField(operation.receipt, "endpoint") ?? stringField(args, "endpoint") ?? resolver.defaultProjectEndpointId,
  });
  switch (operation.kind) {
    case "update_session_notes":
    case "send_chat_message":
    case "send_chat_attachment":
    case "collect_messages":
    case "set_session_model":
    case "set_reasoning_effort":
    case "set_option":
    case "rename_session":
      return { policy: "local" };
    case "compact_session": {
      if (args.nickname === "assistant") return { policy: "local" };
      const endpointId = stringField(operation.receipt, "endpointId");
      return endpointId ? { policy: "ready_endpoint", endpointId } : sessionTarget(args.nickname);
    }
    case "prepare_chat_attachment":
      return args.owner === "assistant" ? { policy: "local" } : sessionTarget(args.owner);
    case "create_session":
      return recoverableOperationHasNoDispatch(operation.receipt, 0) ? { policy: "local" } : projectTarget();
    case "adopt_session":
      return projectTarget();
    case "interrupt_session":
      // Retiring a no-dispatch interrupt is a local ledger write. Routing it through the session's
      // endpoint would park it on wait_for_endpoint exactly when the endpoint is unreachable —
      // the case where the fence it holds is doing the most damage, since a restart is then the
      // only way out and this row is what refuses it.
      //
      // A caller that supplies no state cannot prove no-dispatch, so it keeps the endpoint route.
      return operation.state !== undefined && operation.recoveryProtocol !== undefined
        && interruptRecoveryStep(
          operation.state, interruptRecoveryTurnId(args, operation.receipt),
          operation.receipt, operation.recoveryProtocol,
        ) === "retire_no_effect" ? { policy: "local" } : sessionTarget(args.nickname);
    case "send_to_session":
      // Same reasoning as interrupt_session: retiring a no-dispatch send is a local ledger write,
      // and routing it through the endpoint would park it exactly when the endpoint is unreachable.
      return operation.state !== undefined && operation.recoveryProtocol !== undefined
        && sendRecoveryHasNoDispatch(operation.state, args.mode, operation.receipt, operation.recoveryProtocol)
        ? { policy: "local" } : sessionTarget(args.nickname);
    case "set_goal":
    case "pause_goal":
    case "resume_goal":
    case "cancel_goal":
      return sessionTarget(args.nickname);
    case "unadopt_session":
    case "archive_session": {
      const saved = operation.receipt as (Partial<RegistrySession> & { step?: string; nickname?: string }) | undefined;
      const nickname = saved?.nickname ?? args.nickname;
      if (typeof nickname !== "string") return { policy: "unknown" };
      const current = resolver.session(nickname);
      const decision = removalRecoveryDecision(operation.kind, saved, current);
      if (decision === "succeeded" || decision === "no_effect") return { policy: "local" };
      if (decision !== "reconcile") return { policy: "unknown" };
      const endpointId = stringField(saved, "endpoint") ?? current?.endpoint;
      return endpointId ? { policy: "ready_endpoint", endpointId } : { policy: "unknown" };
    }
    // Retried recovery is idempotent and leaves nothing half-done externally: startup resumes
    // every managed endpoint anyway, so re-dispatching this would duplicate work the recovery
    // path already does. Without a case here it falls to "unknown" -> "sleep", and the one tool
    // whose purpose is to unwedge things would leave a row that never resolves.
    //
    // "local" rather than "ready_endpoint" is load-bearing: an unresolved ready_endpoint row is
    // "earlier" for settleEarlierEndpointOperations, and subsumedByLifecycle refuses to supersede
    // a non-lifecycle kind -- so one uncertain recovery would fence every later restart and
    // disconnect on that endpoint. That is precisely the wedge this tool exists to break.
    case "recover_endpoint":
      return { policy: "local" };
    case "disconnect_endpoint":
      return {
        policy: "endpoint_lifecycle",
        endpointId: stringField(operation.receipt, "endpoint") ?? stringField(args, "endpoint") ?? resolver.defaultProjectEndpointId,
      };
    case "restart_endpoint": {
      const endpointId = stringField(operation.receipt, "endpoint") ?? stringField(args, "endpoint") ?? resolver.defaultProjectEndpointId;
      return endpointId === resolver.assistantEndpointId ? { policy: "local" } : { policy: "endpoint_lifecycle", endpointId };
    }
    default:
      return { policy: "unknown" };
  }
}

export type SessionRecoveryOutcome = { ok: true } | { ok: false; reason: string };

// Re-attaching a restarted endpoint's managed sessions, separated from the restart's own verdict.
//
// A thrown resume used to escape as the restart's result. The runtime was replaced and running, and
// the call reported uncertainty -- which leaves a row fencing the next restart on an endpoint that
// is, in fact, already fine. The restart is done; whether its sessions came back is a second fact,
// and the caller is told both rather than having the first one overwritten by the second.
//
// This is for the TOOL path only. The operation-recovery branch deliberately lets a resume throw,
// because a thrown one leaves the row recoverable and the next pass retries it -- succeeding the
// row with `sessions_restored: false` would end those retries and leave the sessions down until a
// human intervened.
export async function settleSessionRecovery(
  resume: () => Promise<unknown>,
  // Both forms of the cause. The outcome carries the readable message for the tool result; the
  // journal takes a token, and handing it the message means it prints `reason=unknown`.
  onFailed: (reason: string, error: unknown) => void,
): Promise<SessionRecoveryOutcome> {
  try {
    await resume();
    return { ok: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    onFailed(reason, error);
    return { ok: false, reason };
  }
}

export function assistantPostTurnActionMatches(
  action: AssistantPostTurnAction | undefined,
  expected:
    | { kind: "compact"; endpointId: string; threadId: string }
    | { kind: "restart"; endpointId: string },
): boolean {
  if (!action || action.kind !== expected.kind || action.payload.endpointId !== expected.endpointId) return false;
  if (expected.kind === "compact") return action.payload.threadId === expected.threadId;
  try { parseRuntimeIdentity(action.payload.runtimeIdentity); return true; }
  catch { return false; }
}

export function assistantStartupCanDrainPostTurnActions(
  nativeStatus: string,
  turns: ReadonlyArray<{ status: unknown }>,
): boolean {
  const terminal = new Set(["completed", "failed", "interrupted"]);
  return nativeStatus === "idle" && turns.every((turn) => terminal.has(String(turn.status)));
}

export async function finalizeAssistantStartup(
  nativeStatus: string,
  turns: ReadonlyArray<{ status: unknown }>,
  finalize: () => void | Promise<void>,
  drain: () => void | Promise<void>,
): Promise<void> {
  await finalize();
  if (assistantStartupCanDrainPostTurnActions(nativeStatus, turns)) await drain();
}

interface RecoveredSendHistory {
  thread: {
    status?: { type?: string };
    historyWindow?: { exhausted: boolean };
    turns: ReadonlyArray<{
      itemsView: "full" | "summary" | "notLoaded";
      items: ReadonlyArray<{ type?: string; clientId?: string }>;
    }>;
  };
}

export function reconcileAbsentRecoveredSendStart(
  operations: Pick<OperationStore, "failAndUnbindWithReconciliation">,
  operation: Pick<RecoverableOperation, "id" | "contextId" | "callId" | "kind" | "args">,
  history: RecoveredSendHistory,
  releaseHolds: () => void,
  // `noTurnPending`: the thread is active only for background work that cannot be holding a start.
  options: { noTurnPending?: boolean } = {},
): boolean {
  const args = operation.args as { mode?: unknown };
  const quiet = history.thread.status?.type === "idle" || (history.thread.status?.type === "active" && options.noTurnPending === true);
  if (operation.kind !== "send_to_session" || args.mode !== "start" || !quiet) return false;
  if (history.thread.historyWindow?.exhausted !== true) return false;
  if (history.thread.turns.some((turn) => turn.itemsView === "notLoaded")) return false;
  const clientId = `${operation.contextId}:${operation.callId}`;
  const created = history.thread.turns.some((turn) => turn.items.some((item) => item.type === "userMessage" && item.clientId === clientId));
  if (created) return false;
  releaseHolds();
  operations.failAndUnbindWithReconciliation(operation.id, { message: "thread history proves the requested start did not create a turn" });
  return true;
}

export async function reconcileRecoveredAdoptionFromRegistry(
  operation: Pick<RecoverableOperation, "kind" | "args" | "receipt">,
  sessions: Readonly<Record<string, RegistrySession>>,
  actions: {
    succeed(receipt: { nickname: string; mapping_id: string }): void | Promise<void>;
    fail(error: { message: string }): void | Promise<void>;
  },
): Promise<boolean> {
  if (operation.kind !== "adopt_session") return false;
  const args = operation.args && typeof operation.args === "object" ? operation.args as Record<string, unknown> : {};
  const nickname = stringField(args, "nickname");
  const mappingId = stringField(operation.receipt, "mappingId");
  const endpointId = stringField(operation.receipt, "endpoint");
  const threadId = stringField(operation.receipt, "threadId");
  if (!nickname || !mappingId || !endpointId || !threadId) return false;
  const matched = Object.entries(sessions).find(([, session]) => session.mapping_id === mappingId);
  if (!matched) {
    await actions.fail({ message: "checkpointed adoption mapping is no longer registered" });
    return true;
  }
  const [, session] = matched;
  if (session.endpoint !== endpointId || session.thread_id !== threadId || session.lifecycle_state === "adopting") return false;
  await actions.succeed({ nickname, mapping_id: mappingId });
  return true;
}

export function recoveryTurnSuffix<T extends { id: string }>(turns: readonly T[], baselineTurnId: string | null): T[] {
  if (baselineTurnId === null) return [...turns];
  const index = turns.findIndex((turn) => turn.id === baselineTurnId);
  if (index < 0) throw new AppError("OPERATION_UNCERTAIN", "recovery history baseline turn is absent");
  return turns.slice(index + 1);
}

export function selectRecoveredSendTurn<T extends {
  id: string;
  status: string;
  items: ReadonlyArray<{ type?: unknown; clientId?: unknown }>;
}>(
  turns: readonly T[],
  clientId: string,
  options: { turnIdIsClientMessageId: boolean },
): T | undefined {
  const correlated = turns.find((candidate) => candidate.items.some(
    (item) => item.type === "userMessage" && item.clientId === clientId,
  ));
  if (correlated) return correlated;
  // A Claude turn's id IS the clientUserMessageId QiYan handed the SDK, which the SDK
  // writes as the transcript user row's uuid — so the send is correlated exactly, not
  // inferred from "the baseline was durable and exactly one turn was appended".
  return options.turnIdIsClientMessageId ? turns.find((candidate) => candidate.id === clientId) : undefined;
}

export function recoverableOperationEndpointReferences(
  operations: readonly Pick<RecoverableOperation, "kind" | "args" | "receipt">[],
  resolver: OperationRecoveryTargetResolver,
): string[] {
  const references = new Set<string>();
  for (const operation of operations) {
    const target = recoverableOperationTarget(operation, resolver);
    if ((target.policy === "ready_endpoint" || target.policy === "endpoint_lifecycle")
      && target.endpointId !== resolver.defaultProjectEndpointId) references.add(target.endpointId);
  }
  return [...references].sort();
}

type SequencedRecoverableOperation = Pick<RecoverableOperation, "sequence" | "kind" | "args" | "receipt">;

export function hasEarlierEndpointOperation(
  operations: readonly SequencedRecoverableOperation[],
  currentSequence: number,
  endpointId: string,
  resolver: OperationRecoveryTargetResolver,
): boolean {
  return operations.some((operation) => {
    if (operation.sequence >= currentSequence) return false;
    const target = recoverableOperationTarget(operation, resolver);
    return (target.policy === "ready_endpoint" || target.policy === "endpoint_lifecycle")
      && target.endpointId === endpointId;
  });
}

type EndpointLifecycleOperationKind = "disconnect_endpoint" | "restart_endpoint";

export async function settleEarlierEndpointOperations(options: {
  operations: Pick<OperationStore, "listRecoverable" | "get" | "fail">;
  currentSequence: number;
  endpointId: string;
  currentKind: EndpointLifecycleOperationKind;
  resolver: OperationRecoveryTargetResolver;
  reconcile(): Promise<void>;
  isEndpointReady(endpointId: string): boolean;
  // Parked waiting for a human to re-authenticate. Retrying into that only manufactures
  // more unresolved operations, so the fence still refuses there.
  isAwaitingAuthentication(endpointId: string): boolean;
  waitForTerminal(operationId: string, signal?: AbortSignal): Promise<void>;
  waitTimeoutMs?: number;
  signal?: AbortSignal;
  // The operator's instruction about this endpoint, not a proof about these rows. Under it the
  // fence never refuses and never waits: see the forced branch below.
  force?: boolean;
}): Promise<"proceed" | "satisfied"> {
  const earlier = (): RecoverableOperation[] => options.operations.listRecoverable()
    .filter((operation) => operation.sequence < options.currentSequence)
    .filter((operation) => {
      const target = recoverableOperationTarget(operation, options.resolver);
      return (target.policy === "ready_endpoint" || target.policy === "endpoint_lifecycle")
        && target.endpointId === options.endpointId;
    })
    .sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
  const captured = earlier();
  if (captured.length === 0) return "proceed";
  const conflict = (): AppError =>
    new AppError("OPERATION_CONFLICT", `endpoint ${options.endpointId} has an earlier unresolved operation`);

  if (options.force) {
    // Proceed past every earlier row without waiting, whatever its state and whoever owns it. Not
    // reconciling first is deliberate: a reconciliation pass talks to the endpoint, and a forced
    // action is asked for precisely when the endpoint does not answer -- waiting for the fence to
    // clear itself is the hang this path exists to remove.
    //
    // "Proceed past" is not "retire". Only an `uncertain` lifecycle row this action subsumes is
    // retired, exactly as the unreachable branch does. A peer's `dispatched` row is left alone: the
    // peer is still going to settle it, retiring it would race that and record a completed
    // operation as superseded, and leaving it costs nothing because the next forced action
    // proceeds past it too.
    //
    // The justification is the operator's decision, not subsumption. Subsumption holds when a peer
    // is mid-destroy or stalled; it does not hold when the peer has not reached its destroy yet,
    // and it will then destroy our fresh runtime seconds after we report success. Proceeding is
    // still right -- refusing is how the endpoint got wedged -- but it is right because force is an
    // instruction about this endpoint, not because the earlier rows are provably moot.
    for (const operation of captured) {
      if (operation.state !== "uncertain") continue;
      if (!subsumedByLifecycle(operation, options.currentKind, options.resolver)) continue;
      // Isolated per row, and deliberately. `fail` throws OPERATION_UNCERTAIN when its UPDATE
      // matches nothing -- which is exactly what a peer instance settling the row first produces,
      // and two instances share one ledger here. Letting that escape would kill the forced restart
      // inside the fence: nothing destroyed, nothing started, and the one word the contract
      // forbids reported back. Retiring is pure bookkeeping; a row left behind costs nothing,
      // because the next forced action proceeds past it too.
      try {
        options.operations.fail(operation.id, {
          message: `superseded by a forced ${options.currentKind} on endpoint ${options.endpointId}`,
        });
      } catch { /* the row is someone else's to settle now */ }
    }
    // The `satisfied` short-circuit is deliberately NOT taken here. A forced restart that returns
    // without restarting anything is a lie, and this operation is asked for exactly when the
    // system's own bookkeeping is the thing the owner does not trust.
    return "proceed";
  }

  try {
    await options.reconcile();
    let unresolved = earlier();
    while (unresolved.length > 0) {
      const oldest = unresolved[0]!;
      // A `dispatched` operation is genuinely in flight; a second lifecycle action would
      // race it. Refuse regardless of endpoint health.
      if (oldest.state !== "uncertain") throw conflict();
      if (!options.isEndpointReady(options.endpointId)) {
        // Waiting cannot settle anything here: an endpoint that does not answer has nothing
        // left to report an earlier attempt's outcome, so the join below would only time out.
        //
        // Refusing outright is what wedged endpoints permanently — the restart was denied
        // because the endpoint was unhealthy, which was the reason for the restart. But
        // proceeding is only sound when this action's postcondition subsumes every earlier
        // one: a restart ends with the endpoint stopped and replaced, which is also where a
        // stalled restart or disconnect was heading. It is NOT sound for a `ready_endpoint`
        // operation such as an in-flight send, whose effect a restart does not subsume.
        if (options.isAwaitingAuthentication(options.endpointId)) throw conflict();
        // Every one of them must be `uncertain`: the settle below retires a whole list, so a
        // `dispatched` straggler among them must still refuse. Two bot instances share one
        // ledger in the deployed setup, so a newer dispatched operation really can sit behind
        // an older uncertain one.
        if (!unresolved.every((operation) => operation.state === "uncertain")) throw conflict();
        // Retire only what this action's postcondition actually subsumes. A NON-lifecycle row --
        // an uncertain send, interrupt or compact -- is neither retired nor a reason to refuse.
        //
        // Refusing on it is what this branch already concedes buys nothing: an endpoint that does
        // not answer has nothing left to report the send's outcome, so the row is not being
        // protected here, only blocking. And it blocked the one action that could repair the
        // endpoint, which is the ptyche02 wedge reached by a different row kind -- a stuck send
        // in front of a restart made the restart permanently impossible.
        //
        // Retiring it instead would be worse than refusing. Recovery itself never re-dispatches a
        // send -- it proves the turn from the native rollout -- so the only way a delivered
        // message is sent twice is an assistant reacting to `definiteOperationFailure`, and a row
        // failed on a timeout invites exactly that. Left uncertain, the row loses nothing: the
        // rollout outlives the runtime, and the endpoint's return still settles it.
        //
        // What stops a runtime being pulled from under a live turn is not this fence. It is
        // `requireManagedThreadsIdle`, which reads live state rather than the ledger.
        // A LIFECYCLE row that this action does not subsume still refuses: a stalled restart owes
        // a replacement that a disconnect will not provide, so proceeding would drop the
        // obligation. Only rows whose policy is not endpoint_lifecycle are released.
        const subsumed: typeof unresolved = [];
        for (const operation of unresolved) {
          if (subsumedByLifecycle(operation, options.currentKind, options.resolver)) subsumed.push(operation);
          else if (recoverableOperationTarget(operation, options.resolver).policy === "endpoint_lifecycle") {
            throw conflict();
          }
        }
        // Settle those as superseded so they stop fencing every future attempt. This is the
        // ONLY place an unresolvable lifecycle operation is retired, and it is a proof about
        // postconditions, never a timeout.
        for (const operation of subsumed) {
          options.operations.fail(operation.id, {
            message: `superseded by a later ${options.currentKind} on endpoint ${options.endpointId}`,
          });
        }
        return "proceed";
      }
      const controller = new AbortController();
      const abort = (): void => controller.abort(options.signal?.reason);
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(
        () => controller.abort(new Error("endpoint operation join timed out")),
        options.waitTimeoutMs ?? 10_000,
      );
      timeout.unref?.();
      try { await options.waitForTerminal(oldest.id, controller.signal); }
      finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abort);
      }
      unresolved = earlier();
    }
  } catch (error) {
    if (error instanceof AppError && error.code === "OPERATION_CONFLICT") throw error;
    throw conflict();
  }

  const lastEarlier = captured.at(-1);
  return lastEarlier?.kind === options.currentKind
    && options.operations.get(lastEarlier.id)?.state === "succeeded"
    ? "satisfied"
    : "proceed";
}

// Whether an endpoint-lifecycle operation has been unreconcilable long enough to retire. Only
// `uncertain` qualifies: a `dispatched` operation is genuinely in flight and no amount of elapsed
// time makes it safe to retire one.
// A row still in these states has NOT settled: it is what `listRecoverable` selects, so it will
// be picked up again next pass. Naming it keeps the two places that must agree -- the failure
// streak and the pass's own return -- from drifting apart.
export function operationUnsettled(state: string | undefined): boolean {
  return state === "dispatched" || state === "uncertain";
}

// The budget half of the streak; the count itself lives in the ledger, on the row
// (`operations.recovery_attempts`), because the row it is meant to retire outlives the process.
//
// A count alone is not a budget. Failing lifecycle recoveries retry on a 1s/2s/4s/8s backoff, and
// unrelated events request a pass too, so five failed attempts can complete about fifteen seconds
// after the first -- less time than an SSH host takes to reboot. A bot that restarted into that
// window would retire a row whose restart was going to succeed a minute later, and nothing else
// owes the replacement. So the row must ALSO have been failing for long enough that waiting is
// not the answer; `elapsedMs` is measured from the row's own creation, which survives restarts
// exactly as the count does.
export function lifecycleRecoveryExhausted(options: {
  policy: string;
  state: string | undefined;
  failures: number;
  elapsedMs?: number;
  maxFailures?: number;
  minElapsedMs?: number;
}): boolean {
  if (options.policy !== "endpoint_lifecycle" || options.state !== "uncertain") return false;
  if (options.failures < (options.maxFailures ?? LIFECYCLE_RECOVERY_MAX_FAILURES)) return false;
  // Absent elapsed time is not a licence to retire: a caller that cannot say how long the row has
  // been failing has not established the second half of the condition.
  return (options.elapsedMs ?? -1) >= (options.minElapsedMs ?? LIFECYCLE_RECOVERY_MIN_ELAPSED_MS);
}

// The one verdict a reconciliation pass reaches for the row it just attempted, wherever the
// attempt ended -- returned, returned early, or threw.
//
// Progress is the row leaving the recoverable set, NOT the pass declining to throw. Several
// recovery paths return cleanly without settling: an unparseable lifecycle receipt returns at the
// parseEndpointLifecycleCheckpoint guard on every pass, forever. Counting only thrown failures
// left exactly those rows with no verdict and no count at all, so the rows least able to settle
// themselves were the ones guaranteed never to reach a budget, and one such row fenced its
// endpoint for 97 hours across several bot lifetimes.
//
// Returns whether the row is still unsettled, which is the pass's own "keep going" answer.
export function settleRecoveryPassVerdict(options: {
  operations: Pick<OperationStore, "get" | "recordRecoveryAttempt" | "clearRecoveryAttempts" | "fail">;
  operation: { id: string; kind: string };
  target: OperationRecoveryTarget;
  maxFailures?: number;
  minElapsedMs?: number;
  onVerdictWriteFailed?(operationId: string, error: unknown): void;
}): boolean {
  const { operations, operation, target } = options;
  const current = operations.get(operation.id);
  if (!operationUnsettled(current?.state)) {
    operations.clearRecoveryAttempts(operation.id);
    return false;
  }
  // Counted only where it is READ. `lifecycleRecoveryExhausted` looks at endpoint-lifecycle rows
  // in the `uncertain` state and nothing else, so writing the count for every unsettled row of
  // every kind bought nothing and cost one durable UPDATE per row per pass on a ledger that lives
  // on NFS. Restricting it also settles what a `dispatched` row's count would have meant: it
  // accumulated one it could never spend, and would then have been retired on the FIRST pass
  // after it turned uncertain, with the budget already gone.
  if (target.policy !== "endpoint_lifecycle" || current?.state !== "uncertain") return true;
  // Still unsettled after an attempted pass: a failed attempt, however that pass ended. The count
  // is on the row rather than in this process because the row outlives the process.
  //
  // Guarded for the same reason the `fail` below is: this is two statements against a ledger two
  // bot instances share, and letting a BUSY here escape would abort the whole pass and throw away
  // every other row's attempt -- exactly the outcome the comment below calls worse.
  let attempt: { failures: number; startedAt: number };
  try { attempt = operations.recordRecoveryAttempt(operation.id); }
  catch (error) { options.onVerdictWriteFailed?.(operation.id, error); return true; }
  const failures = attempt.failures;
  if (lifecycleRecoveryExhausted({
    policy: target.policy,
    state: current.state,
    failures,
    // Since this streak began, NOT since the row was created. `created_at` is already hours old
    // for every row that outlived a restart, so measuring from it would satisfy the floor
    // immediately for exactly the rows the durable count exists for, and the conjunction would
    // collapse back to five passes -- about fifteen seconds.
    elapsedMs: Date.now() - attempt.startedAt,
    ...(options.maxFailures === undefined ? {} : { maxFailures: options.maxFailures }),
    ...(options.minElapsedMs === undefined ? {} : { minElapsedMs: options.minElapsedMs }),
  })) {
    // Giving up is safe because the ledger is not what prevents a second runtime: the runtime
    // attests its identity on the remote host, and a start refuses over a live supervised runtime
    // whatever the ledger says. What is lost is bookkeeping, and it is recorded as exactly that.
    //
    // `fail` reports OPERATION_UNCERTAIN if the state moved under us -- the other bot instance
    // settled it -- and losing the whole pass to that is worse than leaving this one row. Only
    // that: a storage failure here is the one path that produces the terminal verdict, so
    // swallowing it silently would be its own unexplained "maybe".
    try {
      operations.fail(operation.id, {
        message: `gave up reconciling ${operation.kind} on endpoint ${target.endpointId} after `
          + `${failures} failed recovery attempts; its outcome is unknown and it no longer `
          + "blocks later lifecycle actions",
      });
    } catch (error) {
      // The other instance settling it first is ordinary; anything else is a storage failure on
      // the one path that produces a terminal verdict, and has to be visible. Reported rather
      // than rethrown either way: aborting the pass would discard every later row's attempt,
      // which is the outcome the comment above calls worse, and the report is what visibility
      // actually required.
      if (!(error instanceof AppError && error.code === "OPERATION_UNCERTAIN")) {
        options.onVerdictWriteFailed?.(operation.id, error);
      }
    }
  }
  return operationUnsettled(operations.get(operation.id)?.state);
}

// A restart ends with the endpoint stopped and replaced; a disconnect ends with it stopped.
// So a restart subsumes an unfinished restart or disconnect, and a disconnect subsumes only
// an unfinished disconnect — a stalled restart still owes a replacement that a disconnect
// will not provide. Anything that is not an endpoint-lifecycle operation is never subsumed.
function subsumedByLifecycle(
  operation: RecoverableOperation,
  currentKind: EndpointLifecycleOperationKind,
  resolver: OperationRecoveryTargetResolver,
): boolean {
  if (recoverableOperationTarget(operation, resolver).policy !== "endpoint_lifecycle") return false;
  if (operation.kind === "disconnect_endpoint") return true;
  return operation.kind === "restart_endpoint" && currentKind === "restart_endpoint";
}

export function hasEarlierSessionCreation(
  operations: readonly SequencedRecoverableOperation[],
  currentSequence: number,
  current: { nickname: string; endpointId: string; threadId?: string },
  resolver: OperationRecoveryTargetResolver,
): boolean {
  return operations.some((operation) => {
    if (operation.sequence >= currentSequence || (operation.kind !== "create_session" && operation.kind !== "adopt_session")) return false;
    const args = operation.args && typeof operation.args === "object" ? operation.args as Record<string, unknown> : {};
    if (args.nickname === current.nickname) return true;
    if (!current.threadId) return false;
    const target = recoverableOperationTarget(operation, resolver);
    if (target.policy !== "ready_endpoint" || target.endpointId !== current.endpointId) return false;
    const priorThreadId = stringField(operation.receipt, "threadId") ?? stringField(args, "thread_id");
    return priorThreadId === current.threadId;
  });
}

export function recoverableOperationActivationReferences(
  operations: readonly Pick<RecoverableOperation, "kind" | "args" | "receipt">[],
  resolver: OperationRecoveryTargetResolver,
): string[] {
  const references = new Set<string>();
  for (const operation of operations) {
    const target = recoverableOperationTarget(operation, resolver);
    if (target.policy === "ready_endpoint") references.add(target.endpointId);
  }
  return [...references].sort();
}

export function startupProjectEndpointReferences(options: {
  sessionEndpoints: readonly string[];
  recoveredEndpointIds: readonly string[];
  operationEndpointIds: readonly string[];
  lifecycleOwnedEndpointIds: ReadonlySet<string>;
  assistantEndpointId: string;
}): string[] {
  return [...new Set([
    ...options.sessionEndpoints,
    ...options.recoveredEndpointIds,
    ...options.operationEndpointIds,
  ])].filter((endpointId) => endpointId !== options.assistantEndpointId
    && !options.lifecycleOwnedEndpointIds.has(endpointId));
}

export function recoverableLifecycleEndpointReferences(
  operations: readonly Pick<RecoverableOperation, "kind" | "args" | "receipt">[],
  resolver: OperationRecoveryTargetResolver,
): string[] {
  const references = new Set<string>();
  for (const operation of operations) {
    const target = recoverableOperationTarget(operation, resolver);
    if (target.policy === "endpoint_lifecycle") references.add(target.endpointId);
  }
  return [...references].sort();
}

export type OperationRecoveryPreflight = "attempt" | "wait_for_endpoint" | "sleep";

export function operationRecoveryPreflight(
  target: OperationRecoveryTarget,
  isEndpointReady: (endpointId: string) => boolean,
): OperationRecoveryPreflight {
  if (target.policy === "unknown") return "sleep";
  if (target.policy === "ready_endpoint" && !isEndpointReady(target.endpointId)) return "wait_for_endpoint";
  return "attempt";
}

export type InterruptRecoveryStep = "prove_turn" | "stop_background_work" | "retire_no_effect" | "wait";

// What recovery can do with an interrupt, given only what the ledger recorded.
//
// Both native dispatch paths checkpoint before they touch the endpoint — the turn id before
// pool.interrupt, backgroundStop before thread/tasks/stop — so a receipt with neither proves the
// interrupt never reached the endpoint and had no effect. That case has no turn to prove terminal
// and no stop to re-issue, so without "retire_no_effect" it stays uncertain forever, and an
// unresolved operation fences every later restart of its endpoint — including the restart that is
// often the only way to clear whatever the interrupt died on.
//
// The proof rests on every interrupt operation carrying a tool fence, which production guarantees,
// and on OperationStore.checkpoint being fail-closed: under a tool fence it throws
// rather than returning when its UPDATE matches no row, so a checkpoint that loses its fence
// aborts the call before dispatching. If that ever becomes best-effort, this reads an absent
// receipt as no-dispatch while the interrupt did in fact fire — and so would routing this tool
// through a fence-less ToolCallContext, since the unfenced checkpoint accepts an uncertain row.
// The discipline is older than the
// recovery protocol for this kind — every version of the handler since the protocol landed
// checkpoints before dispatching — so protocol 1 is a sound gate here and not a create-only one.
// One derivation, used by both the routing decision and the recovery branch. They must agree: a
// row routed to local policy runs no endpoint work, so a branch that disagreed would probe an
// endpoint without a lease.
export function interruptRecoveryTurnId(args: unknown, receipt: unknown): string | undefined {
  return stringField(args, "turn_id") ?? stringField(receipt, "turnId");
}

export function interruptRecoveryStep(
  state: OperationState, turnId: string | undefined, receipt: unknown, recoveryProtocol: number,
): InterruptRecoveryStep {
  if (turnId) return "prove_turn";
  if ((receipt as { backgroundStop?: boolean } | undefined)?.backgroundStop === true) return "stop_background_work";
  // A dispatched row is genuinely in flight, and in a deployment where two instances share one
  // ledger the live call may belong to the other one, where this process's active-tool check
  // cannot see it. Retiring it there would race that call and make "never dispatched" true only
  // by having made it so — the interrupt the owner asked for would silently never happen.
  if (state !== "uncertain") return "wait";
  return recoverableOperationHasNoDispatch(receipt, recoveryProtocol) ? "retire_no_effect" : "wait";
}

// The same no-dispatch proof for sends, which need it for the same reason: an unresolved send is
// a ready_endpoint operation, so nothing ever retires it and it fences every later restart of its
// endpoint forever.
//
// Both modes qualify, for the same reason from opposite ends. A steer's only dispatch is turn/steer
// and its checkpoint immediately precedes it. A start checkpoints at the top of its handler, ahead
// of everything. So in either case an absent receipt proves nothing was sent.
//
// An absent receipt IS reachable for a start, despite that top checkpoint: the row is already
// dispatched when the handler begins, so if the attempt terminalizes while it is still resolving
// the worker and its pending settings, the checkpoint throws on the moved fence and the row lands
// uncertain with no receipt. A start that got as far as checkpointing carries at least an empty
// object, which is not this proof, and falls through to the capacityHint one below.
//
// An allowlist, not a denylist: a mode added later must fail safe into the endpoint proof rather
// than inherit a no-dispatch claim its own dispatch path may not honour. Retiring a message that
// is actually queued would tell the assistant the send failed while the worker runs it anyway.
//
// The claim is about the turn, not the host: prepareInput can copy attachments to the worker
// before the dispatch point, and retiring does not undo that. This is the same trade the start
// proof already accepts, and the attachment holds are released either way.
export function sendRecoveryHasNoDispatch(
  state: OperationState, mode: unknown, receipt: unknown, recoveryProtocol: number,
): boolean {
  if (state !== "uncertain") return false;
  if (mode === "steer") return recoverableOperationHasNoDispatch(receipt, recoveryProtocol);
  if (mode !== "start") return false;
  // A start has a second, stronger proof that needs no protocol gate, because it reads positive
  // evidence out of the receipt rather than inferring from its absence: the dispatch-point
  // checkpoint writes capacityHint unconditionally and the top-of-handler one runs before it, so a
  // start receipt can only ever gain that key. No capacityHint and no baseline therefore means the
  // dispatch point was never reached.
  //
  // No protocol gate because there is no version window for one to protect: capacityHint predates
  // the recovery_protocol column (2026-07-05 vs 2026-07-09) and was written unconditionally from
  // its first version, so every row the ledger can hold, protocol 0 or 1, came from a build whose
  // start dispatch wrote it. That is what separates this from the steer proof, which infers from
  // an absent receipt and so genuinely depends on the discipline protocol 1 marks.
  if (Object.hasOwn(receipt ?? {}, "baselineTurnId")) return false;
  return (receipt as { capacityHint?: unknown } | undefined)?.capacityHint === undefined;
}

export function recoverableOperationHasNoDispatch(receipt: unknown, recoveryProtocol: number): boolean {
  if (receipt === undefined) return recoveryProtocol >= 1;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  return Object.hasOwn(receipt, "dispatchStarted")
    && (receipt as Record<string, unknown>).dispatchStarted === false;
}

export function isMissingUnmaterializedThread(error: unknown, threadId: string): boolean {
  return error instanceof AppError
    && error.code === "THREAD_NOT_FOUND"
    && error.details?.recovery === "thread_not_durable"
    && error.details.threadId === threadId;
}

// A create-recovery-only native restorable check drops the phantom mapping and throws
function isRecoveredThreadNotDurable(error: unknown): boolean {
  return error instanceof AppError
    && error.code === "THREAD_NOT_FOUND"
    && error.details?.recovery === "thread_not_durable";
}

export function runOperationRecoveryTarget<T>(
  target: OperationRecoveryTarget,
  endpoints: Pick<EndpointManager, "withReadyWorkLease">,
  recover: (lease?: EndpointWorkLease) => Promise<T>,
): Promise<T> {
  return target.policy === "ready_endpoint" ? endpoints.withReadyWorkLease(target.endpointId, recover) : recover();
}

export type OperationRecoveryFailureDisposition = "retry" | "wait_for_endpoint" | "sleep";

export class OperationRecoveryPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationRecoveryPendingError";
  }
}

export function operationRecoveryFailureDisposition(
  error: unknown,
  target?: OperationRecoveryTarget,
  exactGenerationReady = false,
): OperationRecoveryFailureDisposition {
  if (error instanceof OperationRecoveryPendingError) return "retry";
  if (error instanceof RpcRequestTimeoutError) {
    return target?.policy === "ready_endpoint" && !exactGenerationReady ? "wait_for_endpoint" : "retry";
  }
  if (error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE"
    && (error.details?.recovery === "ssh_fresh_channel_unavailable"
      || error.details?.recovery === "ssh_control_master_unusable")) {
    return target?.policy === "endpoint_lifecycle" || target?.policy === "ready_endpoint"
      ? "wait_for_endpoint"
      : "sleep";
  }
  if (error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE") {
    return target?.policy === "endpoint_lifecycle" || (target?.policy === "ready_endpoint" && exactGenerationReady)
      ? "retry"
      : "wait_for_endpoint";
  }
  return "sleep";
}

export interface OperationReconciliationOutcome {
  attempted: boolean;
  transientRetry: boolean;
  waitingForEndpoint: boolean;
}

export interface OperationReconciliationPass {
  outcome: OperationReconciliationOutcome;
  transientTargets: ReadonlyMap<string, OperationRecoveryTarget>;
}

interface OperationTimerApi {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: any): void;
}

export interface OperationReconciliationLoop {
  request(): Promise<void>;
  waitForTerminal(operationId: string, signal?: AbortSignal): Promise<void>;
  recoveryOwns(operationId: string): boolean;
  endpointReady(endpointId: string): Promise<void>;
  endpointUnavailable(endpointId: string): void;
  stop(): Promise<void>;
}

export function createOperationReconciliationLoop(options: {
  reconcileOnce(): Promise<OperationReconciliationPass>;
  isEndpointReady(endpointId: string): boolean;
  operationState?(operationId: string): OperationState | undefined;
  timers?: OperationTimerApi;
}): OperationReconciliationLoop {
  let operationReconciliationTail: Promise<void> = Promise.resolve();
  let running: Promise<void> | undefined;
  let followupRequested = false;
  let retryTimer: unknown;
  let retryTimerActive = false;
  let retryAttempt = 0;
  let timerGeneration = 0;
  let stopped = false;
  let ownedPassFailureRetryActive = false;
  let transientTargets = new Map<string, OperationRecoveryTarget>();
  const recoveryOwnedOperations = new Set<string>();
  type TerminalWaiter = { resolve(): void; reject(error: Error): void; detach(): void };
  const terminalWaiters = new Map<string, Set<TerminalWaiter>>();

  const removeTerminalWaiter = (operationId: string, waiter: TerminalWaiter): void => {
    waiter.detach();
    const waiters = terminalWaiters.get(operationId);
    waiters?.delete(waiter);
    if (waiters?.size === 0) terminalWaiters.delete(operationId);
  };

  const settleTerminalWaiters = (): void => {
    if (!options.operationState) return;
    for (const operationId of recoveryOwnedOperations) {
      const state = options.operationState(operationId);
      if (state !== "succeeded" && state !== "failed") continue;
      recoveryOwnedOperations.delete(operationId);
      const waiters = terminalWaiters.get(operationId) ?? new Set<TerminalWaiter>();
      terminalWaiters.delete(operationId);
      for (const waiter of waiters) {
        waiter.detach();
        waiter.resolve();
      }
    }
  };

  const isActionable = (target: OperationRecoveryTarget): boolean => target.policy === "local" || target.policy === "endpoint_lifecycle"
    || (target.policy === "ready_endpoint" && options.isEndpointReady(target.endpointId));

  const clearRetryTimer = (resetAttempt: boolean): void => {
    timerGeneration += 1;
    if (retryTimerActive) (options.timers ?? defaultOperationTimers).clearTimeout(retryTimer);
    retryTimer = undefined;
    retryTimerActive = false;
    if (resetAttempt) retryAttempt = 0;
  };

  let request!: () => Promise<void>;
  const armRetryTimer = (): void => {
    if (stopped || retryTimerActive) return;
    const timers = options.timers ?? defaultOperationTimers;
    const generation = ++timerGeneration;
    const delay = Math.min(1_000 * 2 ** retryAttempt, 30_000);
    retryAttempt += 1;
    retryTimer = timers.setTimeout(() => {
      if (stopped || generation !== timerGeneration) return;
      retryTimer = undefined;
      retryTimerActive = false;
      void request().catch(() => undefined);
    }, delay);
    retryTimerActive = true;
    (retryTimer as { unref?: () => void } | undefined)?.unref?.();
  };

  const runCoalesced = async (): Promise<void> => {
    let finalPass: OperationReconciliationPass;
    let queuedBeforeFirstPass = followupRequested;
    do {
      followupRequested = false;
      try {
        finalPass = await options.reconcileOnce();
      } catch (error) {
        if (!stopped && recoveryOwnedOperations.size > 0) {
          ownedPassFailureRetryActive = true;
          armRetryTimer();
        }
        throw error;
      }
      ownedPassFailureRetryActive = false;
      settleTerminalWaiters();
      if (queuedBeforeFirstPass) {
        queuedBeforeFirstPass = false;
        followupRequested = true;
      }
    } while (followupRequested && !stopped);
    if (stopped) return;
    transientTargets = new Map(finalPass.transientTargets);
    if (finalPass.outcome.transientRetry && [...transientTargets.values()].some(isActionable)) armRetryTimer();
    else clearRetryTimer(true);
  };

  request = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) {
      followupRequested = true;
      const current = running;
      return current.then(() => {
        if (!stopped && followupRequested) return request();
      });
    }
    clearRetryTimer(false);
    followupRequested = false;
    const scheduled = operationReconciliationTail.then(runCoalesced, runCoalesced);
    operationReconciliationTail = scheduled.catch(() => undefined);
    const current = scheduled.finally(() => { if (running === current) running = undefined; });
    running = current;
    return current;
  };

  return {
    request,
    waitForTerminal: (operationId, signal) => {
      if (!options.operationState) return Promise.reject(new Error("operation terminal state reader is unavailable"));
      if (stopped) return Promise.reject(new Error("operation reconciliation stopped"));
      const state = options.operationState(operationId);
      if (state === "succeeded" || state === "failed") return Promise.resolve();
      if (state !== "uncertain") return Promise.reject(new Error("only an uncertain operation can be handed to reconciliation"));
      const newlyOwned = !recoveryOwnedOperations.has(operationId);
      recoveryOwnedOperations.add(operationId);
      const pending = new Promise<void>((resolve, reject) => {
        let abort: (() => void) | undefined;
        const waiter: TerminalWaiter = {
          resolve,
          reject,
          detach: () => { if (abort) signal?.removeEventListener("abort", abort); },
        };
        abort = () => {
          removeTerminalWaiter(operationId, waiter);
          reject(signal?.reason instanceof Error ? signal.reason : new Error("operation terminal wait was canceled"));
        };
        const waiters = terminalWaiters.get(operationId) ?? new Set<TerminalWaiter>();
        waiters.add(waiter);
        terminalWaiters.set(operationId, waiters);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
      settleTerminalWaiters();
      if (newlyOwned && recoveryOwnedOperations.has(operationId)) void request().catch(() => undefined);
      return pending;
    },
    recoveryOwns: (operationId) => recoveryOwnedOperations.has(operationId),
    endpointReady: () => request(),
    endpointUnavailable: () => {
      if (!ownedPassFailureRetryActive && ![...transientTargets.values()].some(isActionable)) clearRetryTimer(false);
    },
    stop: async () => {
      if (!stopped) {
        stopped = true;
        const error = new Error("operation reconciliation stopped");
        for (const waiters of terminalWaiters.values()) for (const waiter of waiters) {
          waiter.detach();
          waiter.reject(error);
        }
        terminalWaiters.clear();
        recoveryOwnedOperations.clear();
        ownedPassFailureRetryActive = false;
        followupRequested = false;
        transientTargets.clear();
        clearRetryTimer(true);
      }
      await running;
      await operationReconciliationTail;
    },
  };
}

const defaultOperationTimers: OperationTimerApi = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

export async function processWorkerTerminalNotification(
  dependencies: {
    endpoints: Pick<EndpointManager, "withReadyWorkLease">;
    relay: Pick<EventRelay, "handleNotification">;
    reconcileOperations(): Promise<void>;
  },
  endpointId: string,
  method: string,
  params: unknown,
): Promise<void> {
  try {
    await dependencies.endpoints.withReadyWorkLease(endpointId, async (lease) => {
      await dependencies.relay.handleNotification(endpointId, method, params, lease);
    });
  } finally {
    await dependencies.reconcileOperations();
  }
}

export function requestOperationRecoveryForAttempt(
  operations: Pick<OperationStore, "listRecoverable">,
  attemptId: string,
  request: () => Promise<void>,
): boolean {
  if (!operations.listRecoverable().some((operation) => operation.attemptId === attemptId)) return false;
  void request().catch(() => undefined);
  return true;
}

export async function settleAssistantTerminalTools(dependencies: {
  fenceTools(): Promise<"settled" | "timed_out">;
  reconcileOperations(): Promise<void>;
  requestRestartOnce(): void;
}): Promise<boolean> {
  if (await dependencies.fenceTools() === "timed_out") {
    dependencies.requestRestartOnce();
    return false;
  }
  await dependencies.reconcileOperations();
  return true;
}

export function markEndpointOwnersUnavailable(dependencies: {
  relay: Pick<EventRelay, "endpointUnavailable">;
  observations: Pick<SessionObservationProcessor, "endpointUnavailable">;
  managed: Pick<ManagedSessionRecoveryOwner, "endpointUnavailable">;
  operations: { endpointUnavailable(endpointId: string): void };
}, endpointId: string): void {
  dependencies.relay.endpointUnavailable(endpointId);
  dependencies.observations.endpointUnavailable(endpointId);
  dependencies.managed.endpointUnavailable(endpointId);
  dependencies.operations.endpointUnavailable(endpointId);
}

export interface DurableEventWakeBoundary {
  wakeAfterDurableCommit(inserted: boolean): Promise<void>;
  requestRestartOnce(): void;
}

export function assistantEventIsActionable(kind: string): boolean {
  return kind !== "delivery_status";
}

export function routePendingAssistantEvents(db: Database, enqueue: (event: EventJob) => void): void {
  const rows = db.prepare(`SELECT id, endpoint_id, thread_id, turn_id, kind, payload_json, created_at,
      EXISTS(SELECT 1 FROM assistant_delegated_turns delegated
        WHERE delegated.endpoint_id = events.endpoint_id
          AND delegated.thread_id = events.thread_id
          AND delegated.turn_id = events.turn_id) AS assistant_delegated
    FROM events WHERE state = 'pending' ORDER BY created_at, id`)
    .all() as Array<Record<string, unknown>>;
  const latestTransient = new Map<string, string>();
  for (const row of rows) {
    if (!assistantEventIsActionable(String(row.kind))) continue;
    if (row.kind === "turn_terminal" && Number(row.assistant_delegated) !== 1) continue;
    const payload = JSON.parse(String(row.payload_json));
    if (payload && typeof payload === "object" && "status" in payload && !("final" in payload)) {
      latestTransient.set(`${row.endpoint_id}:${row.thread_id}`, String(row.id));
    }
  }
  for (const row of rows) {
    const id = String(row.id);
    if (row.kind === "turn_terminal" && Number(row.assistant_delegated) !== 1) {
      db.prepare("UPDATE events SET state = 'coalesced' WHERE id = ? AND state = 'pending'").run(id);
      continue;
    }
    if (!assistantEventIsActionable(String(row.kind))) {
      db.prepare("UPDATE events SET state = 'coalesced' WHERE id = ? AND state = 'pending'").run(id);
      continue;
    }
    const sessionKey = `${row.endpoint_id}:${row.thread_id}`;
    const payload = JSON.parse(String(row.payload_json));
    if (payload && typeof payload === "object" && "status" in payload && !("final" in payload)
      && latestTransient.get(sessionKey) !== id) {
      db.prepare("UPDATE events SET state = 'coalesced' WHERE id = ? AND state = 'pending'").run(id);
      continue;
    }
    enqueue({ id, sessionKey, payload, queuedAt: Number(row.created_at) });
  }
}

export async function hydrateSelectedThreadTurns(
  threadId: string,
  thread: any,
  turnIds: Iterable<string | undefined>,
  reader: Pick<ThreadHistoryReader, "exactTurnItems">,
  options: { retainPartialOnBudgetExhaustion?: boolean } = {},
): Promise<any> {
  const targets = new Set([...turnIds].filter((id): id is string => typeof id === "string" && id.length > 0));
  if (targets.size === 0) return thread;
  const budget = createHistoryScanBudget();
  const replacements = new Map<string, any>();
  for (const turn of thread.turns ?? []) {
    if (!targets.has(String(turn.id))) continue;
    try {
      const exact = await reader.exactTurnItems(threadId, String(turn.id), { budget });
      replacements.set(String(turn.id), {
        ...turn,
        ...exact.turn,
        id: String(turn.id),
        itemsView: exact.complete ? "full" : "summary",
        items: exact.items,
      });
    } catch (error) {
      if (options.retainPartialOnBudgetExhaustion && isHistoryScanBudgetExhausted(error)) break;
      throw error;
    }
  }
  return {
    ...thread,
    turns: (thread.turns ?? []).map((turn: any) => replacements.get(String(turn.id)) ?? turn),
  };
}

export function createDurableEventWakeBoundary(options: {
  schedulerAccepting(): boolean;
  stopping(): boolean;
  enqueuePendingEvents(): Promise<void>;
  requestRestart(): void;
}): DurableEventWakeBoundary {
  let restartRequested = false;
  const requestRestartOnce = (): void => {
    if (restartRequested) return;
    restartRequested = true;
    options.requestRestart();
  };
  return {
    requestRestartOnce,
    wakeAfterDurableCommit: async (inserted) => {
      if (!inserted || !options.schedulerAccepting() || options.stopping()) return;
      try { await options.enqueuePendingEvents(); }
      catch { requestRestartOnce(); }
    },
  };
}

export interface EndpointUnavailableEvent {
  id: string;
  endpointId: string;
  threadId: string;
  incident: number;
  createdAt: number;
}

export interface DurableEventSourceCallbacks {
  relayCommitted(): Promise<void>;
  deliveryState(delivery: DeliveryRecord): Promise<boolean>;
  reconcileDeliveryStates(): Promise<number>;
  endpointUnavailable(event: EndpointUnavailableEvent): Promise<boolean>;
  backgroundFailure(notice: BackgroundFailureNotice): void;
  reconcileLifecycle(filter: { endpointId?: string; nickname?: string }): Promise<number>;
}

export function createDurableEventSourceCallbacks(options: {
  wakeAfterDurableCommit(inserted: boolean): Promise<void>;
  persistDeliveryState(delivery: DeliveryRecord): boolean;
  reconcileDeliveryStates(): number;
  persistEndpointUnavailable(event: EndpointUnavailableEvent): boolean;
  recordBackgroundFailure(notice: BackgroundFailureNotice): void;
  reconcileLifecycle(filter: { endpointId?: string; nickname?: string }): Promise<number>;
}): DurableEventSourceCallbacks {
  return {
    relayCommitted: () => options.wakeAfterDurableCommit(true),
    deliveryState: async (delivery) => {
      const inserted = options.persistDeliveryState(delivery);
      await options.wakeAfterDurableCommit(inserted);
      return inserted;
    },
    reconcileDeliveryStates: async () => {
      const inserted = options.reconcileDeliveryStates();
      await options.wakeAfterDurableCommit(inserted > 0);
      return inserted;
    },
    endpointUnavailable: async (event) => {
      const inserted = options.persistEndpointUnavailable(event);
      await options.wakeAfterDurableCommit(inserted);
      return inserted;
    },
    backgroundFailure: (notice) => {
      options.recordBackgroundFailure(notice);
      void options.wakeAfterDurableCommit(true);
    },
    reconcileLifecycle: async (filter) => {
      const inserted = await options.reconcileLifecycle(filter);
      await options.wakeAfterDurableCommit(inserted > 0);
      return inserted;
    },
  };
}

export type RemovalRecoveryDecision = "pending" | "no_effect" | "reconcile" | "succeeded";

export function removalRecoveryDecision(
  operationKind: "unadopt_session" | "archive_session",
  saved: (Partial<RegistrySession> & { step?: string }) | undefined,
  current: RegistrySession | undefined,
): RemovalRecoveryDecision {
  if (!saved?.endpoint || !saved.thread_id || !saved.project_dir || !saved.mapping_id) return "no_effect";
  const targetState = operationKind === "unadopt_session" ? "unadopting" : "archiving";
  const sameGeneration = current?.mapping_id === saved.mapping_id
    && current.endpoint === saved.endpoint && current.thread_id === saved.thread_id;
  const enteredTransition = saved.lifecycle_state === targetState && saved.step !== undefined && saved.step !== "prepared";
  if (!enteredTransition) {
    if (sameGeneration && current?.lifecycle_state === targetState) return "reconcile";
    return "no_effect";
  }
  if (!sameGeneration) return "succeeded";
  if (current?.lifecycle_state === targetState) return "reconcile";
  if (current?.lifecycle_state === "managed") return "no_effect";
  return "pending";
}

export async function recoverRemovalOperation(options: {
  operation: Pick<RecoverableOperation, "id" | "kind" | "args" | "receipt">;
  registry: Pick<SessionRegistry, "get">;
  lifecycle: Pick<SessionLifecycle, "reconcileRemoval">;
  lease?: EndpointWorkLease;
  succeed(receipt: unknown): void | Promise<void>;
  failNoEffect(): void;
}): Promise<RemovalRecoveryDecision> {
  if (options.operation.kind !== "unadopt_session" && options.operation.kind !== "archive_session") return "pending";
  const saved = options.operation.receipt as (Partial<RegistrySession> & { nickname?: string; step?: string }) | undefined;
  const args = options.operation.args && typeof options.operation.args === "object" ? options.operation.args as Record<string, unknown> : {};
  const nickname = saved?.nickname ?? args.nickname;
  if (typeof nickname !== "string") return "pending";
  let current = options.registry.get(nickname);
  let decision = removalRecoveryDecision(options.operation.kind, saved, current);
  if (decision === "reconcile") {
    if (!options.lease) throw new AppError("ENDPOINT_UNAVAILABLE", "removal recovery requires a ready endpoint lease");
    await options.lifecycle.reconcileRemoval(nickname, current!, options.lease);
    current = options.registry.get(nickname);
    decision = removalRecoveryDecision(options.operation.kind, saved, current);
  }
  if (decision === "succeeded") await options.succeed({ nickname, mapping_id: saved!.mapping_id });
  else if (decision === "no_effect") options.failNoEffect();
  return decision;
}

export function managedSessionNeedsRecovery(
  state: { managementState: ManagementState } | undefined,
  unavailableOnly: boolean,
): boolean {
  return unavailableOnly ? state?.managementState === "unavailable" : true;
}

export type ManagedRecoveryDisposition = "retry" | "endpoint" | "permanent";

export function managedRecoveryDisposition(error: unknown, currentReadyLease = false): ManagedRecoveryDisposition {
  if (error instanceof RpcRequestTimeoutError) return "retry";
  if (error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE") return currentReadyLease ? "retry" : "endpoint";
  return "permanent";
}

// managedRecoveryDisposition answers "retry or not" and deliberately says nothing about why.
// This says why, in the only alphabet the operational log accepts -- validated here rather than
// assumed, because `name` is a writable string and safeToken silently renders "unknown".
export function parkReasonToken(error: unknown): string {
  const token = classifyParkReason(error);
  return /^[a-z][a-z0-9_-]{0,63}$/u.test(token) ? token : "unknown_error";
}

function classifyParkReason(error: unknown): string {
  if (error instanceof AppError) return error.code.toLowerCase();
  // Everything the remote app-server rejects arrives as one class, so the class name alone would
  // make every remote park read identically -- which is the state this is meant to end. The code
  // varies, which is what makes it a useful fallback; the message is what identifies the cause.
  // These messages are also matched, with behavioural consequences, in app-server/thread-errors.ts;
  // if codex rewords them both places need updating, and only that one will fail loudly.
  if (error instanceof JsonRpcResponseError) {
    if (/already has an active writer/u.test(error.rpcMessage)) return "thread_writer_locked";
    if (/no rollout found for thread id/u.test(error.rpcMessage)) return "thread_no_rollout";
    if (/is not materialized yet/u.test(error.rpcMessage)) return "thread_not_materialized";
    if (/thread not loaded/u.test(error.rpcMessage)) return "thread_not_loaded";
    return `rpc_error_${Math.abs(Math.trunc(error.code))}`;
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code; // ECONNRESET and friends carry name "Error"
    if (typeof code === "string" && code.length > 0) return code.toLowerCase();
    if (error.name !== "Error") return error.name.toLowerCase();
  }
  return "unknown_error";
}

export type ManagedRetryKey = `${string}\0${string}\0${string}`;

export function managedRetryKey(endpointId: string, threadId: string, mappingId: string): ManagedRetryKey {
  return `${endpointId}\0${threadId}\0${mappingId}`;
}

type WorkerNativeRefreshMapping = { nickname: string; session: RegistrySession };
interface WorkerNativeRefreshRequest {
  nickname: string;
  expectedLifecycleRevision: number;
}

export function routeWorkerNativeRefresh(
  pending: Map<ManagedRetryKey, WorkerNativeRefreshRequest>,
  mapping: WorkerNativeRefreshMapping | undefined,
  refreshRequired: boolean,
  expectedLifecycleRevision: number | undefined,
  refresh: (nickname: string, expectedLifecycleRevision: number) => void,
): void {
  if (!refreshRequired || !mapping || expectedLifecycleRevision === undefined) return;
  const key = managedRetryKey(mapping.session.endpoint, mapping.session.thread_id, mapping.session.mapping_id);
  if (mapping.session.lifecycle_state === "adopting") {
    pending.set(key, { nickname: mapping.nickname, expectedLifecycleRevision });
    return;
  }
  pending.delete(key);
  if (mapping.session.lifecycle_state === "managed") {
    refresh(mapping.nickname, expectedLifecycleRevision);
  }
}

export function settleDeferredWorkerNativeRefreshes(
  pending: Map<ManagedRetryKey, WorkerNativeRefreshRequest>,
  resolveSession: (nickname: string) => RegistrySession | undefined,
  refresh: (nickname: string, expectedLifecycleRevision: number) => void,
  onlyNickname?: string,
): void {
  for (const [key, request] of pending) {
    if (onlyNickname !== undefined && request.nickname !== onlyNickname) continue;
    const current = resolveSession(request.nickname);
    const matches = current !== undefined
      && key === managedRetryKey(current.endpoint, current.thread_id, current.mapping_id);
    if (matches && current.lifecycle_state === "adopting") continue;
    pending.delete(key);
    if (matches && current.lifecycle_state === "managed") {
      refresh(request.nickname, request.expectedLifecycleRevision);
    }
  }
}

function managedRetryEndpoint(key: ManagedRetryKey): string {
  return key.slice(0, key.indexOf("\0"));
}

interface ManagedRecoveryTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: any): void;
}

const nodeManagedRecoveryTimers: ManagedRecoveryTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface ManagedSessionRecoveryBatchResult {
  restored: boolean;
  restoredKeys: readonly ManagedRetryKey[];
  settledKeys: readonly ManagedRetryKey[];
  // The owner never sees the error behind a disposition, so a park it reports could only be
  // described as "permanent". reason is what lets that report name something.
  failures: readonly { key: ManagedRetryKey; disposition: ManagedRecoveryDisposition; reason?: string }[];
}

export interface ManagedEndpointReadyOutcome {
  recovery: "none" | "pending" | "completed";
  sharedWake: "needed" | "completed" | "stale";
}

export async function recoverReadyEndpointOwners(options: {
  recoverManaged(wakeShared: () => Promise<void>): Promise<ManagedEndpointReadyOutcome>;
  relay(): Promise<void>;
  observations(): Promise<void>;
  operations(): Promise<void>;
  onError(owner: "relay" | "observations" | "operations", error: unknown): void;
}): Promise<void> {
  const report = (owner: "relay" | "observations" | "operations", error: unknown): void => {
    try { options.onError(owner, error); }
    catch { /* Operational reporting must not suppress later owner wakes. */ }
  };
  const runOwner = async (
    owner: "relay" | "observations" | "operations",
    action: () => Promise<void>,
  ): Promise<void> => {
    try { await action(); }
    catch (error) { report(owner, error); }
  };
  let sharedWake: Promise<void> | undefined;
  const wakeShared = (): Promise<void> => {
    sharedWake ??= (async () => {
      await runOwner("relay", options.relay);
      await runOwner("observations", options.observations);
    })();
    return sharedWake;
  };

  const outcome = await options.recoverManaged(wakeShared);
  if (sharedWake) await sharedWake;
  else if (outcome.sharedWake !== "completed" && outcome.sharedWake !== "stale") await wakeShared();
  await runOwner("operations", options.operations);
}

export interface ManagedSessionRecoveryOwner {
  recordFailure(key: ManagedRetryKey, disposition: ManagedRecoveryDisposition): void;
  endpointReady(
    endpointId: string,
    lease: EndpointWorkLease,
    wakeShared?: () => Promise<void>,
  ): Promise<ManagedEndpointReadyOutcome>;
  endpointUnavailable(endpointId: string): void;
  stop(): Promise<void>;
}

export async function recoverManagedEndpointReady(
  owner: Pick<ManagedSessionRecoveryOwner, "endpointReady">,
  endpointId: string,
  lease: EndpointWorkLease,
  wakeShared: () => Promise<void>,
  // Resumes the endpoint's managed sessions that have no established native state. The owner
  // retries what has already FAILED, so it has nothing to do for sessions that never got a
  // first attempt — and that is every session on an endpoint whose first ready arrives after
  // startup. A remote host is always in that group: its ssh, tmux, and handshake outlast the
  // startup window. Its sessions were registered as `unknown` and then left there, which reads
  // to the manager as a session whose state cannot be established, so it is reported down and
  // refuses work — while the worker it names is running and perfectly reachable.
  resumeUnattempted?: () => Promise<void>,
): Promise<ManagedEndpointReadyOutcome> {
  const result = await owner.endpointReady(endpointId, lease, wakeShared);
  // Unconditional: the owner recovering something does not mean it recovered EVERYTHING.
  // resumeManagedSessions breaks out when the generation changes mid-walk, so a previous
  // attempt can leave one session pending and a tail of sessions never attempted at all —
  // and a later ready that reports "pending" would then skip that tail for good. The walk
  // costs nothing when every session is already established.
  if (resumeUnattempted) await resumeUnattempted();
  if (result.sharedWake !== "needed") return result;
  await wakeShared();
  return { ...result, sharedWake: "completed" };
}

export async function recoverStartupManagedEndpoint(options: {
  endpointId: string;
  withReadyLease<T>(run: (lease: EndpointWorkLease) => Promise<T>): Promise<T>;
  isLeaseCurrent(lease: EndpointWorkLease): boolean;
  recover(
    lease: EndpointWorkLease,
    isCurrent: () => boolean,
  ): Promise<ManagedSessionRecoveryBatchResult>;
  reconcile(lease: EndpointWorkLease, isCurrent: () => boolean): Promise<void>;
  acknowledge(): void;
}): Promise<"acknowledged" | "publication"> {
  try {
    await options.withReadyLease(async (lease) => {
      const isCurrent = (): boolean => options.isLeaseCurrent(lease);
      const result = await options.recover(lease, isCurrent);
      if (!isCurrent()) {
        throw new AppError("ENDPOINT_UNAVAILABLE", `managed startup recovery generation changed: ${options.endpointId}`);
      }
      if (result.restored) {
        await options.reconcile(lease, isCurrent);
        if (!isCurrent()) {
          throw new AppError("ENDPOINT_UNAVAILABLE", `managed startup reconciliation generation changed: ${options.endpointId}`);
        }
      }
      options.acknowledge();
    });
    return "acknowledged";
  } catch (error) {
    if (error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE") return "publication";
    throw error;
  }
}

export function requireManagedRecoveryAcknowledged(
  outcome: "acknowledged" | "publication",
  endpointId: string,
): void {
  if (outcome !== "acknowledged") {
    throw new AppError("ENDPOINT_UNAVAILABLE", `managed sessions were not restored on endpoint ${endpointId}`);
  }
}

export async function settleStartupCapacityBootstrap(
  endpointIds: readonly string[],
  recover: (endpointId: string) => Promise<void>,
  onError: (endpointId: string, error: unknown) => void,
): Promise<Set<string>> {
  const endpoints = new Set(endpointIds);
  await Promise.all([...endpoints].map(async (endpointId) => {
    try { await recover(endpointId); }
    catch (error) { onError(endpointId, error); }
  }));
  return endpoints;
}

// "pending" is a Claude goal that was delivered but whose `/goal` the session has not run yet:
// real, not yet in effect, and legal here so a validator never rejects the honest answer.
const threadGoalStatuses = new Set(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete", "pending", "clearing"]);

export function restoredGoalControlIsActive(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "goal")) {
    throw new AppError("OPERATION_UNCERTAIN", "managed goal state is invalid");
  }
  const goal = (value as { goal: unknown }).goal;
  if (goal === null) return false;
  if (!goal || typeof goal !== "object" || Array.isArray(goal)) {
    throw new AppError("OPERATION_UNCERTAIN", "managed goal state is invalid");
  }
  const status = (goal as { status?: unknown }).status;
  if (typeof status !== "string" || !threadGoalStatuses.has(status)) {
    throw new AppError("OPERATION_UNCERTAIN", "managed goal status is invalid");
  }
  return status === "active";
}

// The goal that was there before a goal command, recorded ahead of dispatch for a provider whose
// stored objective is a restatement (`goalObjectiveRestated`). It is what lets recovery tell the
// goal a set CREATED from the goal it replaced.
export interface PriorGoalReceipt {
  priorGoal: { goalId: string; continuationCount: number } | null;
}

export function priorGoalReceipt(reading: unknown): PriorGoalReceipt {
  const answer = reading as { goal?: { goalId?: unknown; continuationCount?: unknown } | null; known?: unknown } | undefined;
  const goal = answer?.known === false ? undefined : answer?.goal;
  if (goal === undefined) throw new AppError("OPERATION_FAILED", "the worker's current goal could not be read before changing it");
  if (goal === null) return { priorGoal: null };
  if (typeof goal.goalId !== "string") throw new AppError("OPERATION_FAILED", "the worker's current goal carries no id to prove a change against");
  return { priorGoal: { goalId: goal.goalId, continuationCount: typeof goal.continuationCount === "number" ? goal.continuationCount : 0 } };
}

// Recovery's verdict on a goal command for a provider that restates objectives, by goal IDENTITY:
//
//   set     a goal exists whose id is not the one recorded before dispatch
//   resume  the same goal, active again or continued since (the backend re-pauses an idle goal
//           within a few continuations, so `active` alone misses a resume that worked)
//   cancel  no goal, or the goal ended -- Cursor's cancel leaves it `complete`
//
// `not_dispatched` when the receipt is absent: it is written immediately before dispatch and the
// write fails closed, so its absence proves the command was never sent.
export function restatedGoalOperationVerdict(
  kind: "set_goal" | "resume_goal" | "cancel_goal" | "pause_goal",
  receipt: unknown,
  goal: { goalId?: unknown; status?: unknown; continuationCount?: unknown } | null | undefined,
): "proven" | "unproven" | "not_dispatched" {
  // Refused by the runtime before anything is sent: such a provider has no pause to send.
  if (kind === "pause_goal") return "not_dispatched";
  const prior = receipt && typeof receipt === "object" && Object.hasOwn(receipt, "priorGoal")
    ? (receipt as PriorGoalReceipt).priorGoal
    : undefined;
  if (prior === undefined) return "not_dispatched";
  // With no goal to end, the runtime sends nothing -- so a goal that appears later is not this
  // cancel's to answer for.
  if (kind === "cancel_goal" && prior === null) return "not_dispatched";
  if (kind === "cancel_goal") return goal === null || goal?.status === "complete" ? "proven" : "unproven";
  if (!goal || typeof goal.goalId !== "string") return "unproven";
  if (kind === "set_goal") return goal.goalId !== prior?.goalId ? "proven" : "unproven";
  if (prior === null || goal.goalId !== prior.goalId) return "unproven";
  const count = typeof goal.continuationCount === "number" ? goal.continuationCount : 0;
  return goal.status === "active" || count > prior.continuationCount ? "proven" : "unproven";
}

// A cancel the owner asked for that is not yet resolved. Its `/goal clear` may have died with the
// host before the model acted on it -- which is exactly why the goal can still read active after a
// restart -- so the restart resume must not start the loop again: that would revive a goal the
// owner stopped.
//
// Matched by GOAL ID, from the goal the cancel recorded before dispatch: a cancel row can stay
// unresolved for as long as its goal reads active, and matching by nickname alone would also hold
// back a later goal the owner set, or a new session that reused the nickname. A cancel with no
// recorded goal (a provider whose goals have no id) holds nothing back.
export function hasUnresolvedGoalCancel(
  recoverable: ReadonlyArray<{ kind: string; args?: unknown; receipt?: unknown }>,
  nickname: string,
  goalId: unknown,
): boolean {
  if (typeof goalId !== "string") return false;
  return recoverable.some((operation) => operation.kind === "cancel_goal"
    && (operation.args as { nickname?: unknown } | undefined)?.nickname === nickname
    && (operation.receipt as Partial<PriorGoalReceipt> | undefined)?.priorGoal?.goalId === goalId);
}

export async function recoverCancelGoalInterrupt(options: {
  requested: boolean;
  checkpoint?: { turnId?: string | null };
  goal: unknown;
  nativeStatus: string;
  turns: ReadonlyArray<{ id: string; status?: unknown }>;
  checkpointTurn(turnId: string | null): void;
  interrupt(turnId: string): Promise<void>;
}): Promise<boolean> {
  if (!options.requested) return true;
  if (options.goal !== null) return false;
  const activeTurn = options.nativeStatus === "active"
    ? [...options.turns].reverse().find((candidate) => !isRecoveryTerminalStatus(candidate.status))
    : undefined;
  let turnId = typeof options.checkpoint?.turnId === "string" ? options.checkpoint.turnId : undefined;
  if (activeTurn && activeTurn.id !== turnId) {
    turnId = activeTurn.id;
    options.checkpointTurn(turnId);
  }
  if (!turnId) {
    if (options.nativeStatus !== "idle") return false;
    options.checkpointTurn(null);
    return true;
  }
  const turn = options.turns.find((candidate) => candidate.id === turnId);
  if (turn && isRecoveryTerminalStatus(turn.status)) return true;
  if (!turn) return false;
  await options.interrupt(turnId);
  return true;
}

function isRecoveryTerminalStatus(status: unknown): boolean {
  const type = typeof status === "string" ? status : String((status as { type?: unknown } | null)?.type ?? "");
  return type === "completed" || type === "failed" || type === "interrupted";
}

export async function interruptCancelledGoalTurn(
  requested: boolean,
  turnId: string | null,
  interrupt: (turnId: string) => Promise<void>,
): Promise<boolean> {
  if (!requested || !turnId) return false;
  await interrupt(turnId);
  return true;
}

export function createManagedSessionRecoveryOwner(options: {
  endpoints: Pick<EndpointManager, "withReadyWorkLease">;
  isLeaseCurrent(endpointId: string, lease: EndpointWorkLease): boolean;
  recover(
    endpointId: string,
    keys: readonly ManagedRetryKey[],
    lease: EndpointWorkLease,
    isCurrent: () => boolean,
  ): Promise<ManagedSessionRecoveryBatchResult>;
  wakeShared(endpointId: string, lease: EndpointWorkLease, isCurrent: () => boolean): Promise<void>;
  onRecovered?(endpointId: string): void;
  // A parked session stays parked until its endpoint republishes or the process restarts. It
  // carries the endpoint, every affected key, and a reason, because a report that cannot name
  // what stopped working is indistinguishable from noise.
  onSafetyFailure(park: {
    endpointId: string;
    keys: readonly ManagedRetryKey[];
    reason: string;
  }): void;
  onError(error: unknown): void;
  timers?: ManagedRecoveryTimers;
  retryMs?: number;
}): ManagedSessionRecoveryOwner {
  type PendingTarget = {
    disposition: "retry" | "endpoint" | "safety";
    stage: "managed" | "shared";
  };
  const pending = new Map<ManagedRetryKey, PendingTarget>();
  const unavailableEndpoints = new Set<string>();
  const safetyReported = new Set<string>();
  const timers = new Map<string, { handle: unknown; generation: number; epoch: number }>();
  const timerGenerations = new Map<string, number>();
  const endpointEpochs = new Map<string, number>();
  const tails = new Map<string, Promise<void>>();
  const fallbackWakes = new Map<string, { epoch: number; barrier: Promise<void> }>();
  let stopped = false;

  const report = (error: unknown): void => {
    try { options.onError(error); }
    catch { /* Operational reporting must not change recovery. */ }
  };
  const endpointEpoch = (endpointId: string): number => endpointEpochs.get(endpointId) ?? 0;
  const advanceEndpointEpoch = (endpointId: string): number => {
    const next = endpointEpoch(endpointId) + 1;
    endpointEpochs.set(endpointId, next);
    return next;
  };
  const clearTimer = (endpointId: string): void => {
    timerGenerations.set(endpointId, (timerGenerations.get(endpointId) ?? 0) + 1);
    const timer = timers.get(endpointId);
    if (timer) (options.timers ?? nodeManagedRecoveryTimers).clearTimeout(timer.handle);
    timers.delete(endpointId);
  };
  const targetsFor = (endpointId: string, selection: "retry" | "all"): Array<[ManagedRetryKey, PendingTarget]> => [...pending]
    .filter(([key, target]) => managedRetryEndpoint(key) === endpointId && (selection === "all" || target.disposition === "retry"));
  const markEndpointWaiting = (endpointId: string): void => {
    unavailableEndpoints.add(endpointId);
    for (const [key, target] of pending) {
      if (managedRetryEndpoint(key) === endpointId) pending.set(key, { ...target, disposition: "endpoint" });
    }
    clearTimer(endpointId);
  };
  const applyFailure = (
    keys: readonly ManagedRetryKey[],
    error: unknown,
    stage: PendingTarget["stage"],
    currentReadyLease = false,
    // One failure can be split across stages by the caller, but it parks every key it covers. The
    // report is deduplicated per endpoint, so counting only the first stage's share understates
    // exactly the case the count exists to describe.
    reportedKeys: readonly ManagedRetryKey[] = keys,
  ): void => {
    const disposition = managedRecoveryDisposition(error, currentReadyLease);
    for (const key of keys) {
      if (disposition === "retry" || disposition === "endpoint") pending.set(key, {
        disposition, stage,
      });
      else pending.set(key, { disposition: "safety", stage });
    }
    if (disposition === "endpoint" && keys.length > 0) markEndpointWaiting(managedRetryEndpoint(keys[0]!));
    if (disposition === "permanent" && keys.length > 0) {
      const endpointId = managedRetryEndpoint(keys[0]!);
      if (!safetyReported.has(endpointId)) {
        safetyReported.add(endpointId);
        try { options.onSafetyFailure({ endpointId, keys: reportedKeys, reason: parkReasonToken(error) }); }
        catch { /* A safety callback must not change recovery. */ }
      }
    }
    report(error);
  };
  const generationIsCurrent = (endpointId: string, epoch: number, lease: EndpointWorkLease): boolean => !stopped
    && endpointEpoch(endpointId) === epoch
    && options.isLeaseCurrent(endpointId, lease);
  const runIsCurrent = (endpointId: string, epoch: number, lease: EndpointWorkLease): boolean => generationIsCurrent(endpointId, epoch, lease)
    && !unavailableEndpoints.has(endpointId);
  let schedule!: (endpointId: string) => void;
  const run = async (
    endpointId: string,
    selection: "retry" | "all",
    epoch: number,
    existingLease?: EndpointWorkLease,
    deferSettledPublication = false,
  ): Promise<ManagedEndpointReadyOutcome> => {
    if (stopped) return { recovery: "pending", sharedWake: "stale" };
    const fallbackWake = fallbackWakes.get(endpointId);
    if (fallbackWake) await fallbackWake.barrier;
    if (stopped || endpointEpoch(endpointId) !== epoch) return { recovery: "pending", sharedWake: "stale" };
    const targets = targetsFor(endpointId, selection);
    if (targets.length === 0) {
      safetyReported.delete(endpointId);
      return { recovery: "none", sharedWake: "needed" };
    }
    const targetKeys = targets.map(([key]) => key);
    const recover = async (lease: EndpointWorkLease): Promise<ManagedEndpointReadyOutcome> => {
      const isCurrent = (): boolean => runIsCurrent(endpointId, epoch, lease);
      const isGenerationCurrent = (): boolean => generationIsCurrent(endpointId, epoch, lease);
      const recovery = (completed = false): ManagedEndpointReadyOutcome["recovery"] => targetsFor(endpointId, "all").length > 0
        ? "pending"
        : completed ? "completed" : "none";
      const pendingWake = (): ManagedEndpointReadyOutcome => ({
        recovery: recovery(),
        sharedWake: isGenerationCurrent() ? "needed" : "stale",
      });
      if (!isCurrent()) return { recovery: "pending", sharedWake: "stale" };
      const managedKeys = targets.filter(([, target]) => target.stage === "managed").map(([key]) => key);
      let batch: ManagedSessionRecoveryBatchResult = { restored: false, restoredKeys: [], settledKeys: [], failures: [] };
      try {
        if (managedKeys.length > 0) batch = await options.recover(endpointId, managedKeys, lease, isCurrent);
      } catch (error) {
        if (isCurrent()) applyFailure(managedKeys, error, "managed", true);
        return pendingWake();
      }
      if (!isCurrent()) return pendingWake();
      const managedSet = new Set(managedKeys);
      const returnedKeys = [...batch.restoredKeys, ...batch.settledKeys, ...batch.failures.map(({ key }) => key)];
      if (returnedKeys.some((key) => !managedSet.has(key))) {
        applyFailure(managedKeys, new Error("managed recovery returned an unexpected mapping"), "managed", true);
        return pendingWake();
      }
      for (const key of batch.restoredKeys) {
        const current = pending.get(key);
        if (current) pending.set(key, { ...current, stage: "shared" });
      }
      for (const key of batch.settledKeys) pending.delete(key);
      const parked: ManagedSessionRecoveryBatchResult["failures"][number][] = [];
      for (const failure of batch.failures) {
        if (failure.disposition === "retry" || failure.disposition === "endpoint") {
          pending.set(failure.key, { disposition: failure.disposition, stage: "managed" });
        } else if (failure.disposition === "permanent") {
          pending.set(failure.key, { disposition: "safety", stage: "managed" });
          parked.push(failure);
        }
      }
      if (parked.length > 0 && !safetyReported.has(endpointId)) {
        safetyReported.add(endpointId);
        const keys = parked.map(({ key }) => key);
        const reasons = new Set(parked.map(({ reason: value }) => value ?? "unknown_error"));
        const reason = reasons.size === 1 ? [...reasons][0]! : "mixed";
        try { options.onSafetyFailure({ endpointId, keys, reason }); }
        catch { /* An isolation callback must not change recovery. */ }
      }
      if (batch.failures.some(({ disposition }) => disposition === "endpoint")) markEndpointWaiting(endpointId);
      if (!isCurrent()) return pendingWake();

      const sharedKeys = targetKeys.filter((key) => pending.get(key)?.stage === "shared");
      if (sharedKeys.length > 0) {
        try { await options.wakeShared(endpointId, lease, isCurrent); }
        catch (error) {
          if (isCurrent()) applyFailure(sharedKeys, error, "shared", true);
          return {
            recovery: recovery(),
            sharedWake: isGenerationCurrent() ? "needed" : "stale",
          };
        }
        if (!isCurrent()) return { recovery: "pending", sharedWake: "stale" };
        for (const key of sharedKeys) pending.delete(key);
        safetyReported.delete(endpointId);
        options.onRecovered?.(endpointId);
        return { recovery: recovery(true), sharedWake: "completed" };
      }
      if (batch.settledKeys.length > 0 && !deferSettledPublication) options.onRecovered?.(endpointId);
      return { recovery: recovery(), sharedWake: "needed" };
    };
    let result: ManagedEndpointReadyOutcome;
    if (existingLease) result = await recover(existingLease);
    else {
      try { result = await options.endpoints.withReadyWorkLease(endpointId, recover); }
      catch (error) {
        if (!stopped && endpointEpoch(endpointId) === epoch) {
          const parked = targets.map(([key]) => key);
          for (const stage of ["managed", "shared"] as const) {
            const keys = targets.filter(([, target]) => target.stage === stage).map(([key]) => key);
            if (keys.length > 0) applyFailure(keys, error, stage, false, parked);
          }
        }
        result = {
          recovery: targetsFor(endpointId, "all").length > 0 ? "pending" : "none",
          sharedWake: !stopped && endpointEpoch(endpointId) === epoch ? "needed" : "stale",
        };
      }
    }
    if (!stopped && !unavailableEndpoints.has(endpointId) && targetsFor(endpointId, "retry").length > 0) schedule(endpointId);
    return result;
  };
  const enqueue = (
    endpointId: string,
    selection: "retry" | "all",
    epoch: number,
    lease?: EndpointWorkLease,
    deferSettledPublication = false,
  ): Promise<ManagedEndpointReadyOutcome> => {
    if (stopped) return Promise.resolve({ recovery: "pending", sharedWake: "stale" });
    const previous = tails.get(endpointId) ?? Promise.resolve();
    let result: ManagedEndpointReadyOutcome = { recovery: "pending", sharedWake: "stale" };
    const scheduled = previous.then(
      async () => { result = await run(endpointId, selection, epoch, lease, deferSettledPublication); },
      async () => { result = await run(endpointId, selection, epoch, lease, deferSettledPublication); },
    );
    const contained = scheduled.catch(report);
    tails.set(endpointId, contained);
    void contained.finally(() => { if (tails.get(endpointId) === contained) tails.delete(endpointId); });
    return contained.then(() => result);
  };
  schedule = (endpointId: string): void => {
    if (stopped || unavailableEndpoints.has(endpointId) || timers.has(endpointId) || targetsFor(endpointId, "retry").length === 0) return;
    const generation = (timerGenerations.get(endpointId) ?? 0) + 1;
    const epoch = endpointEpoch(endpointId);
    timerGenerations.set(endpointId, generation);
    const timerApi = options.timers ?? nodeManagedRecoveryTimers;
    const handle = timerApi.setTimeout(() => {
      const timer = timers.get(endpointId);
      if (stopped || unavailableEndpoints.has(endpointId) || timer?.generation !== generation || timer.epoch !== epoch
        || endpointEpoch(endpointId) !== epoch) return;
      timers.delete(endpointId);
      void enqueue(endpointId, "retry", epoch);
    }, options.retryMs ?? 1_000);
    timers.set(endpointId, { handle, generation, epoch });
    (handle as { unref?: () => void } | undefined)?.unref?.();
  };
  const completeIndependentSharedWake = async (
    endpointId: string,
    lease: EndpointWorkLease,
    epoch: number,
    wakeShared: () => Promise<void>,
    result: ManagedEndpointReadyOutcome,
  ): Promise<ManagedEndpointReadyOutcome> => {
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const record = { epoch, barrier };
    fallbackWakes.set(endpointId, record);
    try {
      await wakeShared();
      if (!generationIsCurrent(endpointId, epoch, lease)) return { ...result, sharedWake: "stale" };
      options.onRecovered?.(endpointId);
      return { ...result, sharedWake: "completed" };
    } finally {
      releaseBarrier();
      if (fallbackWakes.get(endpointId) === record) fallbackWakes.delete(endpointId);
    }
  };

  return {
    recordFailure: (key, disposition) => {
      if (stopped) return;
      const current = pending.get(key);
      if (disposition === "retry" || disposition === "endpoint") pending.set(key, current && current.stage !== "managed"
        ? { ...current, disposition }
        : { disposition, stage: "managed" });
      else pending.set(key, { disposition: "safety", stage: "managed" });
      const endpointId = managedRetryEndpoint(key);
      if (disposition === "endpoint") markEndpointWaiting(endpointId);
      else if (disposition === "retry") schedule(endpointId);
      else if (targetsFor(endpointId, "retry").length === 0) clearTimer(endpointId);
    },
    endpointReady: async (endpointId, lease, wakeShared) => {
      const epoch = advanceEndpointEpoch(endpointId);
      unavailableEndpoints.delete(endpointId);
      clearTimer(endpointId);
      const result = await enqueue(endpointId, "all", epoch, lease, wakeShared !== undefined);
      if (!wakeShared || result.sharedWake !== "needed") return result;
      return completeIndependentSharedWake(endpointId, lease, epoch, wakeShared, result);
    },
    endpointUnavailable: (endpointId) => {
      if (stopped) return;
      advanceEndpointEpoch(endpointId);
      markEndpointWaiting(endpointId);
    },
    stop: async () => {
      if (!stopped) {
        stopped = true;
        pending.clear();
        for (const endpointId of [...timers.keys()]) clearTimer(endpointId);
      }
      while (tails.size > 0 || fallbackWakes.size > 0) {
        await Promise.all([...tails.values(), ...[...fallbackWakes.values()].map(({ barrier }) => barrier)]);
      }
    },
  };
}

export async function wakeRestoredSessionOwners(dependencies: {
  relay: Pick<EventRelay, "endpointReady">;
  observations: Pick<SessionObservationProcessor, "endpointReady">;
  onError(owner: "relay" | "observations", error: unknown): void;
}, endpointId: string, isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent()) return;
  // Relay recovery is detached from this call, so it must acquire its own lease instead of
  // retaining the enclosing managed-recovery lease past that lease's lifetime.
  void dependencies.relay.endpointReady(endpointId).catch((error) => {
    if (isCurrent()) dependencies.onError("relay", error);
  });
  if (!isCurrent()) return;
  try { await dependencies.observations.endpointReady(endpointId); }
  catch (error) { if (isCurrent()) dependencies.onError("observations", error); }
  if (!isCurrent()) return;
}

export function reportOperationalSafely(sink: OperationalEventSink, event: OperationalEvent): void {
  try { sink(event); }
  catch { /* operational logging must not change runtime behavior */ }
}

// Phases a lifecycle receipt may carry. `destroyed` is written by a forced restart, which tears the
// runtime down by location rather than by identity; it is accepted here BEFORE anything writes it,
// because two instances share this ledger and a row written by a newer build must never be
// unparseable to an older one. See docs/development/forced-restart-design.md.
const LIFECYCLE_CHECKPOINT_PHASES = new Set(["draining", "idle_proven", "runtime_stopped", "runtime_started", "destroyed"]);
export type EndpointLifecyclePhase = "draining" | "idle_proven" | "runtime_stopped" | "runtime_started" | "destroyed";

// What a build that does not itself write `destroyed` should do when it reads one: the phase means
// the runtime was torn down by location and is provably gone, which is exactly what
// `runtime_stopped` means to the recovery paths. Mapping it keeps such a row RESOLVABLE by an older
// instance sharing this ledger, instead of stranding it.
export function recoverablePhase(phase: EndpointLifecyclePhase): "draining" | "idle_proven" | "runtime_stopped" | "runtime_started" {
  return phase === "destroyed" ? "runtime_stopped" : phase;
}

// The phases whose checkpointed identity names the runtime being STOPPED. `runtime_started` is
// deliberately absent: it carries the REPLACEMENT's identity, and a restart that reaches the
// `desiredState === "disconnected"` branch writes that one and nothing else -- so a watch that
// took any identity it was handed would compare the live replacement against itself and report
// "the runtime was not stopped" about a runtime it had just started. Selecting by phase rather
// than by arrival order is what keeps that true no matter which branch ran.
const LIFECYCLE_STOP_TARGET_PHASES = new Set(["draining", "idle_proven", "runtime_stopped", "destroyed"]);

// Holds on to the runtime identity a lifecycle action set out to stop, and whether the stop
// actually landed, so that a failure has something to compare the endpoint against and some
// basis for attributing what it finds.
export function lifecycleIdentityWatch(): {
  observe(checkpoint: unknown): void;
  identity(): RuntimeIdentity | undefined;
  stopped(): boolean;
  checkpointed(): boolean;
} {
  let identity: RuntimeIdentity | undefined;
  let stopped = false;
  let checkpointed = false;
  return {
    observe(checkpoint) {
      checkpointed = true;
      const phase = String((checkpoint as { phase?: unknown } | undefined)?.phase);
      if (!LIFECYCLE_STOP_TARGET_PHASES.has(phase)) return;
      // `destroyed` is a forced teardown by location, which recoverablePhase already treats as
      // runtime_stopped; both mean the old runtime is gone.
      if (phase === "runtime_stopped" || phase === "destroyed") stopped = true;
      if (identity) return;
      const value = (checkpoint as { identity?: unknown } | undefined)?.identity;
      if (value === undefined) return;
      // A daemonless endpoint checkpoints without one and an unparseable value is not a
      // comparison anyone can make; both leave this empty, and an empty watch is never observed
      // against at all -- the caller rethrows instead, leaving the older proofs to decide.
      try { identity = parseRuntimeIdentity(value); } catch { /* not a comparison we can make */ }
    },
    identity: () => identity,
    stopped: () => stopped,
    checkpointed: () => checkpointed,
  };
}

// Applies `lifecycleFailureDisposition` against the live endpoint. Returns the error to raise
// when the outcome was observed, "completed" when the verb's effect is on the host, and
// `undefined` to rethrow the original -- which leaves the row to the ledger's own proofs and to
// the reconciliation pass.
export async function decideLifecycleFailure(
  endpointManager: Pick<EndpointManager, "observeLifecycleOutcome">,
  kind: "restart" | "disconnect",
  endpointId: string,
  stopping: ReturnType<typeof lifecycleIdentityWatch>,
  error: unknown,
): Promise<AppError | "completed" | undefined> {
  // The one thing observation must never overrule: an action that wrote NO checkpoint proves, by
  // that absence alone, that it stopped nothing (see isProvenNoEffect). That proof is stronger
  // than anything a look at the host could add, so leave it to it.
  //
  // Deliberately not keyed on a missing identity. A forced action destroys by location and may
  // hold no identity at all, which is the normal state on an unreachable host -- the exact case
  // this change exists for. Gating there sent it back to the fence.
  if (!stopping.checkpointed()) return undefined;
  const decided = lifecycleFailureDisposition(
    kind, await endpointManager.observeLifecycleOutcome(endpointId, stopping.identity()), stopping.stopped());
  if (decided.disposition === "completed") return "completed";
  if (decided.disposition === "recoverable") return undefined;
  return settledLifecycleFailure(kind, endpointId, decided.observation, error);
}

export type LifecycleFailureDisposition =
  // The effect the verb exists to produce is on the host; report success.
  | { disposition: "completed" }
  // Leave it to the ledger and the reconciliation pass: the action is half-done and there is a
  // path that finishes it, or what happened cannot be attributed to this call.
  | { disposition: "recoverable" }
  // Nothing is owed and nothing will come: settle it with what was seen.
  | { disposition: "settled"; observation: Exclude<EndpointLifecycleObservation, { outcome: "replaced" | "stopped" }> };

// What to do with a lifecycle action that threw, given what the endpoint turned out to be
// carrying. The whole point of the change this belongs to is that "uncertain" must not be the
// answer where something could be observed -- but it remains the right answer where observing
// shows work still owed, because an unsettled row is exactly what keeps the reconciliation pass
// coming back to finish it.
export function lifecycleFailureDisposition(
  kind: "restart" | "disconnect",
  observation: EndpointLifecycleObservation,
  stoppedRuntime: boolean,
): LifecycleFailureDisposition {
  // The host was reached and reported no runtime. For a restart that is a stop that landed with
  // its start still owed; for a disconnect it is a stop that landed with the gate still open.
  // Both are completed by recovery, and both would lose that if settled here.
  if (observation.outcome === "stopped") return { disposition: "recoverable" };
  if (observation.outcome === "replaced") {
    // A different live runtime is only THIS call's doing if this call got as far as stopping the
    // old one. Several bot instances share these endpoints and this ledger, so without that
    // check a restart refused at its own idle proof -- provably zero effect -- would report
    // success on the strength of a peer's restart finishing alongside it.
    if (kind === "restart" && stoppedRuntime) return { disposition: "completed" };
    // For a disconnect a live runtime is the opposite of the postcondition, whoever started it.
    return { disposition: "recoverable" };
  }
  return { disposition: "settled", observation };
}

// The answer a failed lifecycle action owes its caller, once the endpoint has been looked at.
//
// Never OPERATION_UNCERTAIN. "It may have taken effect" is what the ledger says when nothing went
// and asked, and for these two verbs something can: `observeLifecycleOutcome` compares the runtime
// the action checkpointed against the one the endpoint reports now. Both answers below are
// terminal, and both name what is known -- the first that the runtime is provably still up, the
// second that it could not be reached and why.
//
// `replaced` and `stopped` are not handled here because neither is a settled failure: see
// `lifecycleFailureDisposition`, which routes the first to success or to recovery by attribution,
// and the second to recovery because the host still owes the rest of the action.
export function settledLifecycleFailure(
  kind: "restart" | "disconnect",
  endpointId: string,
  observation: Exclude<EndpointLifecycleObservation, { outcome: "replaced" | "stopped" }>,
  error: unknown,
): AppError {
  const reason = error instanceof Error ? error.message : String(error);
  const settled = observation.outcome === "intact"
    ? tagObservedOutcome(new AppError("ENDPOINT_UNAVAILABLE",
      `${kind} of endpoint ${endpointId} failed and its runtime was not stopped `
      // A daemonless endpoint has no pid to name; it is still up, which is the part that matters.
      + `(${observation.identity ? `pid ${observation.identity.pid} is` : "it is"} still serving): ${reason}`,
      { endpoint: endpointId }), "no_effect")
    // Terminal despite naming what it does not know. An unresolved row fences every later
    // lifecycle action on its endpoint, and on an endpoint nobody can reach a later lifecycle
    // action is the only move left -- so holding the row back protects nothing and removes the
    // only repair. What stops a second runtime is the host, not this row: the runtime attests its
    // identity there and a start refuses over a live supervised one whatever the ledger believes.
    : tagObservedOutcome(new AppError("ENDPOINT_UNAVAILABLE",
      `${kind} of endpoint ${endpointId} failed: ${reason}; its effect on the runtime could not be `
      + `observed (${observation.reason}), so retry it or check the host`, { endpoint: endpointId }), "unknown_on_host");
  // The original throw site is otherwise lost: this error's stack points here.
  return Object.assign(settled, { cause: error });
}

export function parseEndpointLifecycleCheckpoint(value: unknown): { endpoint: string; phase: EndpointLifecyclePhase; identity?: RuntimeIdentity } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  // Unknown keys are IGNORED, not rejected. The previous allowlist meant any field a later build
  // added made the whole receipt parse as undefined, and the recovery branch silently skips a row
  // it cannot parse — leaving it unresolved forever and fencing every later lifecycle action on
  // that endpoint. That is the exact wedge this area keeps producing, and a strict allowlist on
  // state shared between versions is how it gets produced again.
  if (typeof item.endpoint !== "string" || !LIFECYCLE_CHECKPOINT_PHASES.has(String(item.phase))) return undefined;
  try {
    // A daemonless endpoint (local Claude) checkpoints with no runtime identity, so `identity` is
    // absent from the persisted receipt — accept that instead of failing the parse (which
    // would strand the recovery and permanently lock out the endpoint's lifecycle ops).
    return {
      endpoint: item.endpoint,
      phase: item.phase as EndpointLifecyclePhase,
      ...(item.identity === undefined ? {} : { identity: parseRuntimeIdentity(item.identity) }),
    };
  } catch { return undefined; }
}

type LifecycleRecoveryFailure = (nickname: string, session: RegistrySession, error: unknown) => void | Promise<void>;

export async function reconcileLifecycleTransitions(
  lifecycle: Pick<SessionLifecycle, "reconcileAdopting" | "reconcileRemovals">,
  onError: LifecycleRecoveryFailure,
  filter: { endpointId?: string; nickname?: string } = {},
): Promise<void> {
  await lifecycle.reconcileAdopting({ ...filter, onError });
  await lifecycle.reconcileRemovals({ ...filter, onError });
}

export function withRelayEndpointWorkLease<T>(
  endpoints: Pick<EndpointManager, "runWithWorkLease" | "withReadyWorkLease">,
  endpointId: string,
  existingLease: EndpointWorkLease | undefined,
  run: (lease: EndpointWorkLease) => Promise<T>,
): Promise<T> {
  if (!existingLease) return endpoints.withReadyWorkLease(endpointId, run);
  return endpoints.runWithWorkLease(endpointId, existingLease, (lease) => {
    if (!lease) throw new AppError("ENDPOINT_UNAVAILABLE", "endpoint work lease is unavailable");
    return run(lease);
  });
}

export async function stopRelayRecovery(
  relay: Pick<EventRelay, "stop">,
  observations: Pick<SessionObservationProcessor, "stop">,
  finishDashboard: () => Promise<void>,
): Promise<void> {
  await observations.stop();
  await relay.stop();
  await finishDashboard();
}

export async function stopRecoveryOwnerSet(dependencies: {
  ready?: Pick<EndpointReadyBuffer, "stop">;
  managed?: Pick<ManagedSessionRecoveryOwner, "stop">;
  operations?: Pick<OperationReconciliationLoop, "stop">;
  dispatcher?: Pick<ConversationDispatcher, "stop">;
  relay?: Pick<EventRelay, "stop">;
  observations?: Pick<SessionObservationProcessor, "stop">;
  finishDashboard?(): Promise<void>;
}): Promise<void> {
  let firstError: unknown;
  for (const stop of [
    () => dependencies.ready?.stop(),
    () => dependencies.managed?.stop(),
    () => dependencies.observations?.stop(),
    () => dependencies.relay?.stop(),
    () => dependencies.operations?.stop(),
    () => dependencies.dispatcher?.stop(),
    () => dependencies.finishDashboard?.(),
  ]) {
    try { await stop(); }
    catch (error) { firstError ??= error; }
  }
  if (firstError) throw firstError;
}

export async function buildProductionApp(
  config: BotConfig,
  options: {
    chdir?: (path: string) => void;
    chatAdapters?: readonly ChatAdapter[];
    weixinCredential?: WeixinCredentialHandle;
    onOperationalEvent?: OperationalEventSink;
    requestRestart?: () => void;
    testing?: {
      holdAssistantScheduler?: boolean;
      onManagerToolsBuilt?(
        tools: Readonly<Record<AssistantToolName, ToolHandler>>,
        activity: {
          registerTool(attemptId: string): number;
          finishTool(attemptId: string): void;
          // Which attempt this PROCESS considers current. An acceptance harness writes its
          // attempt rows directly, and the runtime keeps that choice in memory rather than
          // reading it back from the database on every call — so without this a harness-made
          // attempt is rejected as "not active in this process", which is the fence working
          // correctly rather than a bug to route around.
          activateAttempt(attemptId: string): void;
        },
      ): void;
      onWebUiStarted?(url: string): void;
      onOperationRecoveryReady?(hooks: {
        reconcileOnce(): Promise<OperationReconciliationPass>;
        operations: OperationStore;
      }): Promise<void> | void;
    };
    storage?: {
      acquireDatabaseLease?: (path: string) => Promise<DatabaseLease>;
      openDatabase?: (path: string) => Database;
      closeDatabase?: (database: Database) => void;
      recoverDatabase?: (path: string) => Promise<unknown>;
    };
  } = {},
): Promise<BotApp> {
  const telegramConfig = config.chat.telegram;
  const token = randomBytes(32).toString("base64url");
  const localHostName = hostname();
  const telegramBinding: ConversationBinding | undefined = telegramConfig ? {
    adapterId: "telegram",
    conversationKey: `telegram:${telegramConfig.destinationChatId}`,
    destination: { chatId: String(telegramConfig.destinationChatId) },
  } : undefined;
  let administrativeBinding!: ConversationBinding;

  let assistantDir = config.assistantWorkdir;
  let dataDir = config.dataDir;
  let registryPath = config.sessionRegistryPath;
  let dashboardPath = join(assistantDir, "session-status.json");
  let assistantWarnings: string[] = [];
  const assistantToolResults = new TransientJsonStore();
  let assistantProfile!: PreparedAssistantProfile;
  let db!: Database;
  let databaseLease: DatabaseLease | undefined;
  let blockedStorageCleanup: { database?: Database; lease: DatabaseLease } | undefined;
  let registry!: SessionRegistry;
  let dashboardStore!: SessionDashboardStore;
  let dashboard!: SessionDashboard;
  let localClaudeEndpointId: string | undefined; // the local Claude endpoint id, if configured (for web file-browse locality)
  let localCursorEndpointId: string | undefined; // the cursor endpoint id, if configured
  let localPiEndpointId: string | undefined; // the pi endpoint id, if configured
  let webSshRuntimeRoot: string | undefined; // the ssh ControlMaster runtime root (for the web UI's remote file reads)
  let observations!: SessionObservationProcessor;
  let attachments!: AttachmentStore;
  let attachmentCleanup!: AttachmentCleanup;
  let operations!: OperationStore;
  let deliveries!: DeliveryStore;
  let backgroundFailures!: BackgroundFailureStore;
  const nativeSessions = new NativeSessionState();
  let sessionControls!: SessionControlStore;
  let managedEpochs!: ManagedEpochStore;
  let sessionDeliveryProgress!: SessionDeliveryProgressStore;
  let assistantDelegatedTurns!: AssistantDelegatedTurnStore;
  let finals!: FinalMessageStore;
  let endpoint!: ManagedAppServerEndpoint;
  let assistantEndpoint!: ManagedAppServerEndpoint;
  let claudeEndpoint: ClaudeCodeRuntime | undefined;
  let cursorEndpoint: CursorRuntime | undefined;
  // The Cursor host's stderr in full; see where it is opened. Flushed when the endpoints stop.
  let cursorHostLog: PrivateLogFile | undefined;
  let piEndpoint: PiRuntime | undefined;
  // Every worker pi's stderr, in full, for the same reason as the Cursor host's.
  let piLog: PrivateLogFile | undefined;
  let scheduling: SchedulingService | undefined;
  let workerMemoryWatch: WorkerMemoryWatch | undefined;
  let claudeArchives: ClaudeArchiveStore | undefined;
  let endpointCatalog!: EndpointCatalog;
  // The provider (runtime kind) of an endpoint, asked as capability questions rather than as
  // `=== "claude"`. Fixed at definition time: the built-in `local`/`assistant-local` endpoints are
  // Codex; every other endpoint (local Claude and all remotes) is a catalog entry whose
  // `provider` field is authoritative. Before the catalog is open nothing resolves — an endpoint
  // that cannot be named is unavailable, not a guessed default, so a vanished or not-yet-loaded
  // endpoint can never be acted on with another provider's protocol.
  const providerRegistry = new ProviderRegistry((endpointId) => {
    const assistantEndpointId = (assistantEndpoint as ManagedAppServerEndpoint | undefined)?.id;
    if (endpointId === "local" || (assistantEndpointId !== undefined && endpointId === assistantEndpointId)) return "codex";
    const catalog = endpointCatalog as EndpointCatalog | undefined;
    return catalog?.snapshot().endpoints[endpointId]?.provider;
  });
  let endpointBindings!: EndpointBindingStore;
  let endpointManager!: EndpointManager;
  let pool!: AppServerPool;
  let discovery!: SessionDiscovery;
  let lifecycle!: SessionLifecycle;
  let threadGate!: ThreadGate;
  let projectWorkspaces!: ProjectWorkspacePolicy;
  let localWorkspacePolicyOptions!: ConstructorParameters<typeof ProjectWorkspacePolicy>[0];
  let workspaceRouter!: WorkspaceRouter;
  let workerFiles!: WorkerFileBridge;
  let recoveredEndpointIds: string[] = [];
  let sessions!: SessionService;
  let relay!: EventRelay;
  let assistant!: AssistantRuntime;
  let assistantPostTurnActions!: AssistantPostTurnActions;
  let assistantCurrentSettings: { model?: string; effort?: string | null } = {};
  let conversations!: ConversationStore;
  let ownerRoutes!: OwnerRouteStore;
  let ownerRouteCatalog: OwnerRouteCatalog | undefined;
  let weixinIncidents: WeixinIncidentRouter | undefined;
  let attemptScope!: AttemptScope;
  let dispatcher!: ConversationDispatcher;
  let dispatcherAvailable = false;
  let scheduler!: AssistantScheduler;
  let mcp!: LoopbackMcpServer;
  let webGoalControl: WebGoalControl | undefined;
  let chats: ChatAdapter[] = [];
  let chatRegistry!: ChatAdapterRegistry;
  let slackContextService: SlackContextService | undefined;
  let deliveryWorker!: DeliveryWorker;
  let endpointReadyBuffer: EndpointReadyBuffer | undefined;
  let schedulerAccepting = false;
  const unsubscribers: Array<() => void> = [];
  const projectEndpointSubscriptions = new Map<string, Array<() => void>>();
  const projectEndpointRecoveries = new Map<string, Promise<void>>();
  const projectReadyRetryTimers = new Map<string, { generation: number; timer: ReturnType<typeof setTimeout> }>();
  type RemoteContext = { host: RemoteHost; remote: SshRemoteClient; projectsRoot: string };
  const remoteContexts = new Map<string, RemoteContext>();
  const remoteCandidateContexts = new WeakMap<ManagedEndpointContract, RemoteContext>();
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const reconnectAttempts = new Map<string, number>();
  const terminalProcessing = new Map<string, Promise<void>>();
  const deferredWorkerNativeRefreshes = new Map<ManagedRetryKey, WorkerNativeRefreshRequest>();
  const assistantLifecycleBuffer = new AssistantLifecycleBuffer();
  const assistantToolReadiness = new ToolReadinessGate();
  const endpointRecoveryIncidents = new EndpointRecoveryIncidents();
  let stopping = false;
  let endpointsCommitted = false;
  let operationReconciler: OperationReconciliationLoop | undefined;
  let managedRecoveryOwner: ManagedSessionRecoveryOwner | undefined;
  let runtimeRestartRecovery!: RuntimeRestartRecovery;
  let restartResume!: RestartResumeTracker;
  let transientTurnRetry!: TransientTurnRetry;
  let recoveryOwnersStop: Promise<void> | undefined;
  const report = options.onOperationalEvent ?? (() => undefined);
  const eventWakeBoundary = createDurableEventWakeBoundary({
    schedulerAccepting: () => schedulerAccepting,
    stopping: () => stopping,
    enqueuePendingEvents,
    requestRestart: options.requestRestart ?? (() => undefined),
  });
  const { requestRestartOnce, wakeAfterDurableCommit } = eventWakeBoundary;
  const durableEventSources = createDurableEventSourceCallbacks({
    wakeAfterDurableCommit,
    persistDeliveryState: (delivery) => persistDeliveryStateEvent(db, delivery),
    reconcileDeliveryStates: () => reconcileDeliveryStateEvents(db, deliveries),
    persistEndpointUnavailable: (event) => db.prepare(`INSERT OR IGNORE INTO events
      (id, endpoint_id, thread_id, kind, payload_json, state, created_at)
      VALUES (?, ?, ?, 'endpoint_unavailable', ?, 'pending', ?)`)
      .run(event.id, event.endpointId, event.threadId, JSON.stringify({
        endpointId: event.endpointId,
        status: "unavailable",
        incident: event.incident,
      }), event.createdAt).changes === 1,
    recordBackgroundFailure: (notice) => {
      const identity = registry.snapshot().assistant;
      backgroundFailures.record({
        ...notice,
        endpointId: identity.endpoint,
        threadId: identity.thread_id,
        binding: currentOwnerBinding(),
      });
    },
    reconcileLifecycle: async (filter) => {
      await reconcileLifecycleTransitions(lifecycle, isolateLifecycleRecoveryFailure, filter);
      flushDeferredWorkerNativeRefreshes(filter.nickname);
      return 0;
    },
  });
  const backgroundFailureReporter = createBackgroundFailureReporter({
    runId: randomUUID(),
    onOperational: (label) => {
      report({ level: "warn", code: "background_task_failed", component: label.replaceAll(" ", "_") });
    },
    onDurable: durableEventSources.backgroundFailure,
  });
  const acquireStateLease = options.storage?.acquireDatabaseLease ?? acquireDatabaseLease;
  const openStateDatabase = options.storage?.openDatabase ?? openDatabase;
  const closeStateDatabase = options.storage?.closeDatabase ?? ((database: Database) => { database.close(); });

  const acceptChat = async (
    source: CanonicalChatSource,
    effects: ChatAcceptanceEffects,
    presentation?: { ownerDisplayText?: string },
  ): Promise<void> => {
    const directive = parseDirective(source.rawText, source.attachmentIds, config.maxCollectCount);
    if (directive.kind === "to") {
      // `/to <worker> <text>` uses the shared worker send transport but never wakes QiYan.
      const result = await deliverDirectTo({
        alreadyDelivered: (sourceId) => conversations.hasInternalSource("direct_to", sourceId),
        send: (nickname, text, sendOptions) => sessions.send(nickname, text, sendOptions),
        recordAudit: (input, ownerEcho) => { conversations.recordInternalLog(input, ownerEcho); },
        commitCheckpoint: () => effects.commitNativeCheckpoint?.(),
        report,
      }, source, directive.target, directive.payload, presentation?.ownerDisplayText);
      // The Web worker panel needs an HTTP failure so it does not present an unadmitted optimistic
      // message as accepted native history.
      if (!result.delivered && source.binding.adapterId === WEB_ADAPTER_ID) {
        throw new AppError("ENDPOINT_UNAVAILABLE", result.error ?? `direct message to ${directive.target} failed`);
      }
      return;
    }
    await dispatcher.accept(source, effects);
    report({ level: "info", code: "chat_input_accepted", adapter: source.binding.adapterId });
  };

  // Web UI (opt-in). The bus + token are dependency-free, so create them here and share between
  // the `web` ChatAdapter (chat-adapters phase) and the web server (web-ui phase). The machinery is
  // always built; the web server listens only when the persisted state says enabled (off by default,
  // toggled by `qiyan-bot web-ui start|stop`).
  const webBus = new WebBus();
  const codexRolloutLocations = new CodexRolloutLocations();
  const webWorkerStream = createWorkerStream({
    bus: webBus,
    resolveSession: (nickname) => {
      const snapshot = registry.snapshot();
      if (nickname === "assistant") {
        return { endpointId: snapshot.assistant.endpoint, threadId: snapshot.assistant.thread_id, mappingId: assistantMappingId };
      }
      const session = snapshot.sessions[nickname];
      return session ? { endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id } : undefined;
    },
  });
  // The access token is persisted so browser cookies survive backend restarts. Resolve it only during
  // Web UI reconciliation, allowing `web-ui rotate-token` + SIGUSR2 to rebind the listener live.
  const webToken = (): string => ensureWebUiToken(dataDir);
  // The web file store: inbound sends and outbound files QiYan sends both land here, and the paths
  // are surfaced to the browser (clickable preview). Read lazily so `dataDir` is the finalized root.
  const webUploads = () => ({ dir: join(dataDir, "web-uploads"), maxBytes: config.attachmentMaxBytes, ttlMs: 30 * 24 * 60 * 60 * 1000 });
  // Sessions whose rollout location is being relearned, so a panel that retries does not
  // stack reconciles for the same thread.
  const relearningLocations = new Set<string>();
  const readCodexWorkerTurns = createCodexConversationHistoryRead({
    locations: codexRolloutLocations,
    nativeSession: (endpointId, threadId, mappingId) =>
      nativeSessions.view({ endpointId, threadId, mappingId }),
    // A rollout location is just the thread's path on disk, and `thread/list` reports it. Ask
    // for exactly that.
    //
    // It was previously learned by RECONCILING the session, which is a mutation dressed as a
    // read: it takes a lease, re-issues `thread/resume` against a thread the app-server already
    // has loaded and may be running a turn on, bumps the session's lifecycle revision (so a
    // concurrent send loses its turn id), and on an unrestorable thread ends the epoch and
    // unregisters the session outright. None of that belongs behind opening a panel.
    //
    // Debounced per session: each failed history read asks again, and a panel retries.
    relearnLocation: (endpointId, threadId, mappingId) => {
      const key = managedRetryKey(endpointId, threadId, mappingId);
      if (relearningLocations.has(key)) return;
      relearningLocations.add(key);
      runBackground(
        async () => {
          try {
            const session = Object.values(registry.snapshot().sessions).find((item) =>
              item.endpoint === endpointId && item.thread_id === threadId && item.mapping_id === mappingId);
            // Same request shape the lifecycle's own "find this thread in thread/list" uses,
            // except for `useStateDbOnly`: the state-DB path does not carry the on-disk path,
            // which is the only thing being asked for here.
            //
            // Paged, not one page: a worker that is not among the most recently updated threads
            // for its cwd would otherwise never be found, and the panel would sit on "being
            // re-read and will load shortly" forever -- the never-resolving promise this call
            // replaced in the first place.
            let cursor: string | undefined;
            for (let page = 0; page < 16; page += 1) {
              const listed = await pool.request<{
                data: Array<{ id?: unknown; path?: unknown; preview?: unknown }>;
                nextCursor?: string | null;
              }>(endpointId, "thread/list", {
                ...cursor === undefined ? {} : { cursor },
                limit: 100,
                sortKey: "updated_at",
                sortDirection: "desc",
                sourceKinds: [...DISCOVERY_SOURCE_KINDS],
                archived: false,
                useStateDbOnly: false,
                ...session?.project_dir ? { cwd: session.project_dir } : {},
              });
              const row = listed.data.find((candidate) => String(candidate.id ?? "") === threadId);
              if (row) {
                codexRolloutLocations.observe(endpointId, {
                  id: threadId,
                  path: typeof row.path === "string" ? row.path : "",
                  preview: String(row.preview ?? ""),
                });
                break;
              }
              cursor = listed.nextCursor ?? undefined;
              if (cursor === undefined) break;
            }
          } finally { relearningLocations.delete(key); }
        },
        () => recordBackgroundFailure("rollout location relearn"),
      );
    },
    readPage: async ({ endpointId, allowMissing, ...input }, signal) => {
      const context = remoteContexts.get(endpointId);
      return readCodexRolloutHistoryPage({
        readSlice: async (rolloutPath, rolloutThreadId, before, maxBytes, requestSignal) => {
          if (!context) {
            const slice = await readLocalRolloutSlice(
              rolloutPath,
              rolloutThreadId,
              before,
              maxBytes,
              requestSignal,
              allowMissing,
            );
            if (slice.device !== "unmaterialized") {
              codexRolloutLocations.markMaterialized(endpointId, rolloutThreadId);
            }
            return slice;
          }
          const value = await context.remote.invokeTransfer<unknown>("read-rollout-slice", [JSON.stringify({
            path: rolloutPath,
            threadId: rolloutThreadId,
            ...(before === undefined ? {} : { before }),
            maxBytes,
            allowMissing,
          })], { maxOutputBytes: 24 * 1024 * 1024, signal: requestSignal }, context.host.remoteHelperPath);
          const slice = parseRolloutSlice(value);
          if (slice.device !== "unmaterialized") {
            codexRolloutLocations.markMaterialized(endpointId, rolloutThreadId);
          }
          return slice;
        },
      }, input, signal);
    },
  });
  const readWorkerTurns = (
    endpointId: string,
    threadId: string,
    mappingId: string,
    limit: number,
    cursor: string | undefined,
    signal: AbortSignal,
  ) => {
    const historySource = providerRegistry.require(endpointId).capabilities.historySource;
    // "plugin" and "ready-work" share this reader, which asks the ENDPOINT for `thread/turns/list`
    // rather than reaching into a transcript behind it. That is not two providers sharing a
    // convenience: a plugin-owned history is served BY the plugin over the same method, so the
    // reader is the same and only the source of the answer differs. (Cursor fills it from the
    // conversation `session/load` replays into the endpoint when a thread is resumed.)
    if (historySource === "plugin" || historySource === "ready-work") {
      return readReadyWorkerTurns({
        withReadyWorkLease: (id, run) => endpointManager.withReadyWorkLease(id, run),
        request: (id, method, params, requestSignal, lease) => pool.request(id, method, params, requestSignal, lease),
      }, endpointId, threadId, limit, cursor, signal);
    }
    return endpointManager.withReadyWorkLease(
      endpointId,
      () => readCodexWorkerTurns(endpointId, threadId, mappingId, limit, cursor, signal),
    );
  };
  const phases: AppPhase[] = [
    {
      name: "assistant-workspace",
      start: async () => {
        const prepared = await prepareAssistantWorkspace({
          workdir: config.assistantWorkdir,
          dataDir: config.dataDir,
          registryPath: config.sessionRegistryPath,
          policyTemplatePath: join(assistantAssetRoot, "AGENTS.md"),
          skillsTemplateDir: join(assistantAssetRoot, "skills"),
          userHome: config.userHome,
          qiyanHome: config.qiyanHome,
        });
        assistantDir = prepared.root;
        dataDir = prepared.dataRoot;
        registryPath = prepared.registryPath;
        dashboardPath = prepared.dashboardPath;
        assistantWarnings = prepared.warnings;
        localWorkspacePolicyOptions = {
          userHome: prepared.userHome,
          qiyanHome: prepared.qiyanHome,
          assistantWorkdir: prepared.root,
          dataDir: prepared.dataRoot,
          registryPath: prepared.registryPath,
          defaultProjectsRoot: prepared.defaultProjectsRoot,
        };
        projectWorkspaces = new ProjectWorkspacePolicy(localWorkspacePolicyOptions);
        assistantProfile = await prepareAssistantProfile(dataDir);
      },
      stop: async () => undefined,
    },
    {
      name: "assistant-working-directory",
      start: async () => { (options.chdir ?? ((path: string) => process.chdir(path)))(assistantDir); },
      stop: async () => undefined,
    },
    {
      name: "assistant-tool-results",
      start: async () => { await assistantToolResults.start(); },
      stop: async () => { await assistantToolResults.stop(); },
    },
    {
      name: "storage",
      start: async () => {
        if (blockedStorageCleanup) throw new AppError("CONFIGURATION_ERROR", "previous state database cleanup did not complete; restart QiYan");
        const databasePath = join(dataDir, "bot.sqlite3");
        const lease = await acquireStateLease(databasePath);
        let openedDb: Database | undefined;
        try {
          const opened = await openStateDatabaseWithAutomaticRecovery(databasePath, {
            beforeOpen: () => { preflightConversationCutover(databasePath, telegramBinding !== undefined); },
            dashboardStoreOptions: {
              onMetadataRecoveryRequired: () => {
                try { report({ level: "warn", code: "database_metadata_recovery_required" }); }
                finally { requestRestartOnce(); }
              },
            },
            openDatabase: (path) => {
              const database = openStateDatabase(path);
              openedDb = database;
              return database;
            },
            closeDatabase: (database) => {
              closeStateDatabase(database);
              if (openedDb === database) openedDb = undefined;
            },
            ...(options.storage?.recoverDatabase === undefined ? {} : { recoverDatabase: options.storage.recoverDatabase }),
          });
          openedDb = opened.database;
          const openedOperations = new OperationStore(openedDb);
          const openedDeliveries = new DeliveryStore(openedDb);
          const openedBackgroundFailures = new BackgroundFailureStore(openedDb, openedDeliveries);
          const openedSessionControls = new SessionControlStore(openedDb);
          const openedManagedEpochs = new ManagedEpochStore(openedDb);
          const openedSessionDeliveryProgress = new SessionDeliveryProgressStore(openedDb);
          const openedAssistantDelegatedTurns = new AssistantDelegatedTurnStore(openedDb);
          const openedFinals = new FinalMessageStore(openedDb);
          const openedDashboardStore = opened.dashboardStore;
          const openedEndpointBindings = new EndpointBindingStore(openedDb);
          const openedEndpointCatalog = await EndpointCatalog.open(config.endpointCatalogPath);
          runConversationRoutingBackfill(openedDb, telegramBinding);

          db = openedDb;
          operations = openedOperations;
          deliveries = openedDeliveries;
          backgroundFailures = openedBackgroundFailures;
          sessionControls = openedSessionControls;
          managedEpochs = openedManagedEpochs;
          sessionDeliveryProgress = openedSessionDeliveryProgress;
          assistantDelegatedTurns = openedAssistantDelegatedTurns;
          finals = openedFinals;
          dashboardStore = openedDashboardStore;
          endpointBindings = openedEndpointBindings;
          endpointCatalog = openedEndpointCatalog;
          databaseLease = lease;
          if (opened.recovered) report({ level: "warn", code: "database_metadata_recovered" });
        } catch (error) {
          let databaseClosed = openedDb === undefined;
          if (openedDb) {
            try { closeStateDatabase(openedDb); databaseClosed = true; }
            catch { /* Retain the lease when SQLite did not close cleanly. */ }
          }
          if (!databaseClosed) blockedStorageCleanup = { ...(openedDb ? { database: openedDb } : {}), lease };
          else {
            try { await lease.release(); }
            catch { blockedStorageCleanup = { lease }; }
          }
          throw error;
        }
      },
      stop: async () => {
        const lease = databaseLease;
        if (!lease) return;
        try { closeStateDatabase(db); }
        catch (error) {
          blockedStorageCleanup = { database: db, lease };
          throw error;
        }
        // Only after SQLite closed without complaint, and only describing the file as it is
        // now: this is the whole basis on which the next open skips verifying it.
        markDatabaseClosedCleanly(join(dataDir, "bot.sqlite3"));
        try { await lease.release(); }
        catch (error) {
          blockedStorageCleanup = { lease };
          throw error;
        }
        databaseLease = undefined;
      },
    },
    {
      name: "registry",
      start: async () => {
        registry = await SessionRegistry.open(registryPath, {
          version: 3,
          assistant: { endpoint: "assistant-local", thread_id: "pending", project_dir: assistantDir },
          sessions: {},
        });
        assistantDelegatedTurns.backfillLastSentStarts(Object.values(registry.managedSnapshot().sessions));
      }, stop: async () => undefined,
    },
    {
      name: "dashboard",
      start: async () => {
        dashboard = new SessionDashboard(dashboardStore, registry, sessionControls, {
          root: assistantDir, path: dashboardPath,
          sessionOptions: (endpointId, threadId, mappingId) => sessions?.sessionOptions(endpointId, threadId, mappingId),
        });
        try { await dashboard.initializeAndRender(); }
        catch (error) { queueDashboardWarning(); throw error; }
      },
      stop: async () => { await dashboard.idle(); },
    },
    {
      name: "attachments",
      start: async () => {
        attachments = new AttachmentStore(db, join(dataDir, "attachments"), { maxFileBytes: config.attachmentMaxBytes, maxStoreBytes: config.attachmentStoreMaxBytes });
        await attachments.initialize();
        attachmentCleanup = createAttachmentCleanupOwner(() => attachments.cleanupExpired(), report);
        await attachmentCleanup.start();
      }, stop: async () => { await attachmentCleanup.stop(); },
    },
    {
      name: "chat-adapters",
      start: async () => {
        conversations = new ConversationStore(db, deliveries, attachments, { ownerBinding: currentOwnerBinding });
        const configured: ChatAdapter[] = options.chatAdapters ? [...options.chatAdapters] : [];
        const readyHooks: Array<() => Promise<void> | void> = [];
        if (!options.chatAdapters) {
          const appDeps: ChatAppDeps = {
            db, attachments, conversations, deliveries,
            onMessage: acceptChat,
            onOperationalEvent: report,
            maxMessageBytes: config.attachmentMaxBytes,
          };
          for (const app of CHAT_APPS) {
            const appConfig = (config.chat as unknown as Record<string, unknown>)[app.id];
            if (appConfig === undefined) continue;
            const instance = app.create(appDeps, appConfig);
            configured.push(instance.adapter);
            if (instance.onAllReady) readyHooks.push(() => instance.onAllReady!());
          }
        }
        let slack: SlackChatAdapter | undefined;
        if (!options.chatAdapters && config.chat.slack) {
          slack = new SlackChatAdapter(db, attachments, conversations, deliveries, {
            config: config.chat.slack,
            maxMessageBytes: config.attachmentMaxBytes,
            onMessage: acceptChat,
            onOperationalEvent: report,
          });
          configured.push(slack);
        } else if (options.chatAdapters) {
          slack = configured.find((adapter) => adapter.delivery.id === "slack") as SlackChatAdapter | undefined;
        }
        let weixin: WeixinChatAdapter | undefined;
        if (!options.chatAdapters && config.chat.weixin) {
          const credential = options.weixinCredential;
          if (!credential) throw new AppError("CONFIGURATION_ERROR", "configured WeChat credentials are unavailable");
          const accounts = new WeixinAccountStore(db, deliveries);
          const inbox = new WeixinInboxStore(db, {
            botId: credential.public.botId,
            ownerUserId: credential.public.ownerUserId,
          }, { attachments });
          const outbound = new WeixinOutboundStore(db);
          const api = new WeixinApiClient(credential);
          const generationId = credential.public.accountGenerationId;
          weixinIncidents = new WeixinIncidentRouter(db, accounts, deliveries, {
            warningRoute: () => ownerRouteCatalog?.warningRoute({
              failedAdapterId: "weixin",
              ...(ownerRoutes ? { current: ownerRoutes.current() } : {}),
            }),
          });
          const ingress = new WeixinIngressWorker(inbox, attachments, conversations, {
            generationId,
            botId: credential.public.botId,
            ownerUserId: credential.public.ownerUserId,
            download: async (url) => {
              try {
                try { accounts.requireActive(generationId); }
                catch { throw new WeixinApiError("authorization", "WeChat account authorization is inactive"); }
                return await api.download(url) as AsyncIterable<Uint8Array | string>;
              }
              catch (error) {
                const incident = authorizationIncident(error);
                if (incident) await weixinIncidents!.transition({ generationId, ...incident });
                throw error;
              }
            },
            isTransient: isRetryableWeixinIngressFailure,
            onMessage: acceptChat,
            maxMediaBytes: config.attachmentMaxBytes,
          });
          const delivery = new WeixinDeliveryAdapter({
            api,
            outbound,
            deliveries,
            accounts,
            incidentSink: weixinIncidents,
          });
          weixin = new WeixinChatAdapter({
            credential: credential.public,
            api,
            accounts,
            inbox,
            outbound,
            ingress,
            delivery,
            incidentSink: weixinIncidents,
          });
          configured.push(weixin);
        } else if (options.chatAdapters) {
          weixin = configured.find((adapter) => adapter.delivery.id === "weixin") as WeixinChatAdapter | undefined;
        }
        // The web UI participates as a `web` ChatAdapter (browser ⇄ assistant), so it must be in
        // `chats` for outbound routing AND admitted into the boot guard's expected set. Always
        // registered (the machinery is always built); it only carries traffic when the server listens.
        configured.push(createWebAdapter(
          webBus,
          webUploads(),
          (id, appended) => deliveries.appendToBody(id, appended),
          (id) => {
            const delivery = deliveries.get(id);
            const worker = delivery ? workerDeliveryNickname(delivery.kind, delivery.body) : undefined;
            return delivery ? {
              kind: delivery.kind,
              ...(worker ? { worker, ...(registry.get(worker) ? { origin: worker } : {}) } : {}),
            } : {};
          },
        ));
        const expectedAdapters = [
          telegramConfig ? "telegram" : undefined,
          config.chat.slack ? "slack" : undefined,
          config.chat.weixin ? "weixin" : undefined,
          "web", // always registered — the web machinery is always built
        ].filter((id): id is string => Boolean(id)).sort();
        const actualAdapters = configured.map((adapter) => adapter.delivery.id).sort();
        if (!isDeepStrictEqual(actualAdapters, expectedAdapters)) throw new AppError("CONFIGURATION_ERROR", "configured chat adapters do not match chat credentials");
        chats = configured;
        try { await Promise.all(chats.map((adapter) => adapter.initialize())); }
        catch (error) {
          await Promise.allSettled(chats.map(shutdownAdapter));
          throw error;
        }
        const slackBinding = adapterPrimaryBinding(slack, "slack");
        const weixinBinding = adapterPrimaryBinding(weixin, "weixin");
        administrativeBinding = config.chat.primary === "telegram" ? telegramBinding!
          : config.chat.primary === "slack" ? slackBinding ?? unavailablePrimary("Slack")
            : weixinBinding ?? unavailablePrimary("WeChat");
        ownerRoutes = new OwnerRouteStore(db, administrativeBinding);
        ownerRouteCatalog = new OwnerRouteCatalog(
          [telegramBinding, slackBinding, weixinBinding].filter((binding): binding is ConversationBinding => binding !== undefined),
          config.chat.primary,
        );
        await weixinIncidents?.reconcileUnwarned();
        for (const hook of readyHooks) await hook();
        chatRegistry = new ChatAdapterRegistry(chats);
        slackContextService = slack?.context;
        queueStartupWarnings();
      },
      stop: async () => { await settleAll(chats.map(shutdownAdapter)); },
    },
    {
      name: "mcp",
      start: async () => {
        attemptScope = new AttemptScope(db, operations, { maxCollectCount: config.maxCollectCount, attachments });
        assistant = new AssistantRuntime(db, operations, deliveries, { binding: currentOwnerBinding, report });
        const actions = buildActions();
        const tools = createAssistantTools(operations, actions, {
          maxCollectCount: config.maxCollectCount,
          attemptScope,
          waitForTerminal: (operationId, signal) => {
            if (!operationReconciler) throw new AppError("ENDPOINT_UNAVAILABLE", "operation reconciliation is not ready");
            return operationReconciler.waitForTerminal(operationId, signal);
          },
        });
        webGoalControl = createWebGoalControl({
          operations,
          tools,
          wake: () => { void dispatcher.enqueueInternal("web_goal"); },
          requestReconciliation: () => { void reconcileOperations().catch(() => undefined); },
        });
        options.testing?.onManagerToolsBuilt?.(tools, {
          registerTool: (attemptId) => assistant.registerTool(attemptId),
          finishTool: (attemptId) => assistant.finishTool(attemptId),
          activateAttempt: (attemptId) => { assistant.activateAttempt(attemptId); },
        });
        mcp = new LoopbackMcpServer(tools, assistant, {
          host: config.mcpHost,
          port: config.mcpPort,
          token,
          allowedClientProcess: () => assistantEndpoint?.mcpClientIdentity,
          beforeToolCall: () => assistantToolReadiness.wait(),
          afterToolCall: (attemptId) => { requestOperationRecoveryForAttempt(operations, attemptId, reconcileOperations); },
        });
        await mcp.start();
      }, stop: async () => { await mcp.stop(); webGoalControl = undefined; },
    },
    {
      name: "subscriptions",
      start: async () => {
        recoveryOwnersStop = undefined;
        try {
        endpoint = new ManagedAppServerEndpoint({
          id: "local",
          runtime: new LocalAppServerRuntime({ codexBinary: config.codexBinary, env: buildWorkerChildEnvironment(process.env) }),
          minimumVersion: MINIMUM_SUPPORTED_CODEX_VERSION,
        });
        assistantEndpoint = new ManagedAppServerEndpoint({
          id: "assistant-local",
          runtime: new LocalAppServerRuntime({
            codexBinary: config.codexBinary,
            env: buildAssistantChildEnvironment(process.env, assistantProfile, token),
            expectedCodexHome: assistantProfile.codexHome,
            validateEnvironment: () => assistantProfile.assertIntact(),
          }),
          minimumVersion: MINIMUM_SUPPORTED_CODEX_VERSION,
        });
        assistantPostTurnActions = new AssistantPostTurnActions(db, {
          compact: async (action, context) => {
            await runAssistantCompaction(action, {
              identity: () => {
                const identity = registry.snapshot().assistant;
                return { endpointId: identity.endpoint, threadId: identity.thread_id };
              },
              readThread: async () => {
                const identity = registry.snapshot().assistant;
                return readBoundedThread(identity.endpoint, identity.thread_id);
              },
              compactionItemIdsAfter: async (baselineTurnId) => {
                const identity = registry.snapshot().assistant;
                return sessions.compactionItemIdsAfter(identity.endpoint, identity.thread_id, baselineTurnId);
              },
              compact: async () => {
                const identity = registry.snapshot().assistant;
                await pool.request(identity.endpoint, "thread/compact/start", { threadId: identity.thread_id });
              },
            }, context.checkpoint);
            completeDeferredSystemNotices(action);
          },
          restart: async (action, context) => {
            await runAssistantRestart(action, {
              endpointId: assistantEndpoint.id,
              runtimeIdentity: () => assistantEndpoint.runtimeIdentity(),
              shutdownRuntime: async (identity) => { await assistantEndpoint.shutdownRuntime(identity); },
              startAndResume: async () => { await assistantEndpoint.start(); await startOrResumeAssistant(); },
            }, context.checkpoint);
            completeDeferredSystemNotices(action);
          },
        });
        // The local Claude endpoint (an endpoints.json entry with transport:"local") is eager +
        // always-ready like "local" (no daemon); absent such an entry it is never constructed
        // and the composition is unchanged.
        // The local Claude endpoint (if any) is an endpoints.json entry with provider:claude,
        // transport:local. At most one is allowed — the wiring below (single builtin, scalar id,
        // one monitor runner) is singular; a second such entry is a loud misconfiguration.
        const endpointDefinitions = endpointCatalog.definitions();
        const localCodexDef = endpointDefinitions.find((definition) => definition.id === "local");
        const localCodexWorkspaces = localCodexDef
          ? new ProjectWorkspacePolicy({
            ...localWorkspacePolicyOptions,
            defaultProjectsRoot: localCodexDef.projectsRoot.startsWith("~/")
              ? resolve(localWorkspacePolicyOptions.userHome, localCodexDef.projectsRoot.slice(2))
              : localCodexDef.projectsRoot,
          })
          : projectWorkspaces;
        const localClaudeDefs = endpointDefinitions.filter((definition) => definition.provider === "claude" && definition.transport === "local");
        if (localClaudeDefs.length > 1) {
          throw new AppError("CONFIGURATION_ERROR", `at most one local Claude endpoint (provider:claude, transport:local) is allowed; found: ${localClaudeDefs.map((definition) => definition.id).join(", ")}`);
        }
        const localClaudeDef = localClaudeDefs[0];
        localClaudeEndpointId = localClaudeDef?.id;
        // Cursor is local-only (the catalog refuses any other transport), and singular for the
        // same reason the local Claude endpoint is: the wiring below is scalar.
        const localCursorDefs = endpointDefinitions.filter((definition) => definition.provider === "cursor");
        if (localCursorDefs.length > 1) {
          throw new AppError("CONFIGURATION_ERROR", `at most one cursor endpoint is allowed; found: ${localCursorDefs.map((definition) => definition.id).join(", ")}`);
        }
        const localCursorDef = localCursorDefs[0];
        localCursorEndpointId = localCursorDef?.id;
        const localCursorWorkspaces = localCursorDef
          ? new ProjectWorkspacePolicy({
            ...localWorkspacePolicyOptions,
            defaultProjectsRoot: localCursorDef.projectsRoot.startsWith("~/")
              ? resolve(localWorkspacePolicyOptions.userHome, localCursorDef.projectsRoot.slice(2))
              : localCursorDef.projectsRoot,
          })
          : undefined;
        // Pi is local only and singular, for the same reasons as Cursor.
        const localPiDefs = endpointDefinitions.filter((definition) => definition.provider === "pi");
        if (localPiDefs.length > 1) {
          throw new AppError("CONFIGURATION_ERROR", `at most one pi endpoint is allowed; found: ${localPiDefs.map((definition) => definition.id).join(", ")}`);
        }
        const localPiDef = localPiDefs[0];
        localPiEndpointId = localPiDef?.id;
        const localPiWorkspaces = localPiDef
          ? new ProjectWorkspacePolicy({
            ...localWorkspacePolicyOptions,
            defaultProjectsRoot: localPiDef.projectsRoot.startsWith("~/")
              ? resolve(localWorkspacePolicyOptions.userHome, localPiDef.projectsRoot.slice(2))
              : localPiDef.projectsRoot,
          })
          : undefined;
        const localClaudeWorkspaces = localClaudeDef
          ? new ProjectWorkspacePolicy({
            ...localWorkspacePolicyOptions,
            defaultProjectsRoot: localClaudeDef.projectsRoot.startsWith("~/")
              ? resolve(localWorkspacePolicyOptions.userHome, localClaudeDef.projectsRoot.slice(2))
              : localClaudeDef.projectsRoot,
          })
          : undefined;
        // Goals + scheduling serve EVERY Claude endpoint (the local one and any remote
        // claude endpoint), keyed by (endpointId, threadId). Construct the stack
        // unconditionally: a remote Claude endpoint is added at runtime by writing
        // endpoints.json, so a startup-snapshot gate would leave it without goals/scheduling.
        // The cost when no Claude endpoint exists is one idle loopback MCP + one poll loop.
        claudeArchives = new ClaudeArchiveStore(db);
        // A `monitor` check must run on the SESSION's own host. The local Claude worker runs
        // it here (runMonitorCheck); each remote Claude endpoint registers its ssh runner
        // below so the check runs over ssh on the worker's host. `monitor` is offered only to
        // sessions whose host has a registered runner (see supportsMonitor).
        const monitorCheckRunners = new Map<string, (command: string) => Promise<boolean>>();
        // How a worker's memory is read, per endpoint. An endpoint with no sampler is simply
        // not watched — there is no fallback reading, because a wrong attribution is worse
        // than none. `scope` records what one reading covers: a Codex app-server hosts every
        // thread on its endpoint, so that reading is the endpoint's, not any one session's.
        const workerMemorySamplers = new Map<string, {
          scope: MemoryScope;
          sample(threadId: string): Promise<WorkerMemorySample | undefined>;
        }>();
        const probeStdout = async (command: string, args: readonly string[]): Promise<string | undefined> => {
          try { return (await runBoundedProcess(command, args, { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 })).stdout.toString("utf8"); }
          catch { return undefined; }
        };
        // A remote worker is measured on its own machine, over the ControlMaster the endpoint
        // already holds. The identity is what carries the runtime pid and its start time.
        const sshMemorySampler = (plan: SshConnectionPlan, runtime: { runtimeIdentity(): Promise<RuntimeIdentity | undefined> }) =>
          createRemoteWorkerMemorySampler({
            rootPid: async () => {
              // An unhealthy runtime throws rather than returning nothing; either way there is
              // no pid to measure and the watch simply stays quiet about this endpoint.
              try {
                const identity = await runtime.runtimeIdentity();
                if (!identity) return undefined;
                // Both identity kinds carry a start time; it is what makes the pid an identity
                // rather than a number the kernel may hand to something else.
                return identity.kind === "ssh"
                  ? { pid: identity.pid, startTime: identity.linuxStartTime }
                  : { pid: identity.pid, startTime: identity.startTime };
              } catch { return undefined; }
            },
            runRemote: async (remoteCommand) => {
              // Re-attest a user-owned ControlMaster before using it, exactly as every other
              // ssh operation here does: the socket could have been swapped between reads, and
              // this one hands a shell program to whatever is behind it.
              if (!plan.ownsControlMaster) {
                try { await attestUserControlMaster(plan); }
                catch { return undefined; }
              }
              return probeStdout("ssh", buildSshStreamArgs(plan, remoteCommand));
            },
          });
        scheduling = new SchedulingService({
          db,
          now: () => Date.now(),
          mcpConfigDir: join(dataDir, "claude-worker-mcp"),
          // Fire drives a turn via the durable send_to_session (singleFireKey ==
          // clientUserMessageId for idempotent delivery).
          send: (nickname, message, key, mode = "auto", expected) => sessions.send(nickname, message, {
            mode,
            clientUserMessageId: key,
            ...(expected ? { onBeforeNativeDispatch: ({ session }) => {
              if (session.endpoint !== expected.endpointId || session.thread_id !== expected.threadId
                || session.mapping_id !== expected.mappingId) {
                throw new AppError("SESSION_DETACHED", "runtime recovery mapping changed before dispatch");
              }
            } } : {}),
          }).then(() => undefined),
          // A monitor check MUST run on the session's own host. If no runner is registered for
          // the endpoint (its runner is only registered once the endpoint is active — so a
          // durable monitor whose endpoint is unavailable/unrecovered has none), treat the
          // condition as UNMET rather than running a remote worker's shell check here. Returning
          // false re-arms the poll, so the monitor self-heals once the endpoint is re-activated.
          runCheck: (row: ScheduleRow) => { const check = monitorCheckRunners.get(row.endpointId); return check ? check(row.spec) : Promise.resolve(false); },
          // `monitor` is offered to any Claude session whose host can run the check — the
          // local worker (checked here) and every remote worker (checked over ssh). Both
          // register a runner in monitorCheckRunners.
          supportsMonitor: (session) => monitorCheckRunners.has(session.endpointId),
          resolveRuntimeRecovery: (row, mappingId) => {
            const current = registry.getByIdentity(row.endpointId, row.threadId);
            if (!current || current.session.lifecycle_state !== "managed" || current.session.mapping_id !== mappingId) return undefined;
            const live = nativeSessions.view({ endpointId: row.endpointId, threadId: row.threadId, mappingId });
            if (live?.availability === "ready" && live.status === "active") return undefined;
            return current.nickname;
          },
        });
        // Warns a worker before the machine goes down under the work it started. The
        // supervisor shares a cgroup with the work, and systemd stops the whole unit when
        // anything in that cgroup is OOM-killed — so without this the first casualty is the
        // assistant that would otherwise have noticed, and the worker is never told at all.
        workerMemoryWatch = new WorkerMemoryWatch({
          targets: () => {
            const sessions = Object.entries(registry.managedSnapshot().sessions)
              .map(([nickname, session]) => ({
                nickname,
                endpointId: session.endpoint,
                threadId: session.thread_id,
                mappingId: session.mapping_id,
              }));
            const busy = new Set(sessions
              .filter((session) => nativeSessions.view({
                endpointId: session.endpointId, threadId: session.threadId, mappingId: session.mappingId,
              })?.status === "active")
              .map((session) => `${session.endpointId}\0${session.threadId}`));
            return selectWatchTargets(
              sessions,
              (endpointId) => workerMemorySamplers.get(endpointId)?.scope,
              // An endpoint's single warning goes to a session that is actually running: that is
              // where the memory is being spent, and a steer lands there without starting a turn.
              (session) => busy.has(`${session.endpointId}\0${session.threadId}`),
            );
          },
          sample: (target) => workerMemorySamplers.get(target.endpointId)?.sample(target.threadId) ?? Promise.resolve(undefined),
          // Re-read per target rather than reusing the set built in `targets()`: a tick samples
          // every worker concurrently and a slow host can hold one for the full op timeout, by
          // which time "was it running when the pass began" is the wrong question.
          isBusy: (target) => {
            const session = registry.managedSnapshot().sessions[target.nickname];
            // Identity, not just the name. A nickname can be archived and reused between the
            // pass that sampled this target and this lookup, and answering for a different
            // thread's status would gate the wrong worker's warning.
            if (session?.endpoint !== target.endpointId || session.thread_id !== target.threadId) return false;
            return nativeSessions.view({
              endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id,
            })?.status === "active";
          },
          // `auto`: steered into a running turn, or started as one when the worker is idle.
          // What that costs differs by line. A share warning normally steers, because `isBusy`
          // gates it to a working worker -- though not strictly: the status is read, then the
          // send is awaited, and a turn can end inside that window. A HOST warning is ungated
          // and so does start a turn on an idle worker, deliberately: a machine with no room
          // left is worth one turn to say so, and the idle worker holding the memory in a
          // detached subtree is the one who can free it. The send is live and never durable --
          // a memory reading is only true at the instant it was taken, so a redelivery after a
          // restart would warn about a cliff that no longer exists.
          warn: (target, message, reason) => sessions.send(target.nickname, message, {
            mode: "auto",
            clientUserMessageId: `worker-memory:${reason}:${target.endpointId}:${target.threadId}:${Date.now()}`,
          }).then(() => undefined),
          now: () => Date.now(),
          onError: (error, target) => reportOperationalSafely(report, {
            level: "warn", code: "background_task_failed", component: "worker_memory_watch",
            // A message is not a token: `safeToken` renders a sentence as "unknown", which is how
            // every one of these lines lost the only thing it was written to carry.
            endpoint: target.endpointId, reason: describeAttemptFailure(error).token,
          }),
          // Being unable to measure is this feature's whole failure mode, and it is silent by
          // construction. Say it out loud once it has persisted, so a watch that has quietly
          // stopped protecting anything is visible rather than indistinguishable from calm.
          onUnmeasured: (target, consecutive, why) => {
            if (consecutive !== 10 && consecutive % 60 !== 0) return;
            reportOperationalSafely(report, {
              level: "warn", code: "worker_memory_unmeasured", component: "worker_memory_watch",
              endpoint: target.endpointId, reason: why, consecutiveFailures: consecutive,
            });
          },
        });
        // Archive tombstones are the only QiYan-side state a Claude runtime still needs.
        // Steering is no longer one: the SDK queues input arriving mid-turn and runs it in
        // order, so a steer is an ordinary send rather than a durable row redelivered later.
        const claudeRuntimeOptions = (_endpointId: string) => ({ archives: claudeArchives! });
        // A managed Claude session is an ordinary Claude Code session: the only per-endpoint
        // launch settings are the model/effort defaults from its endpoints.json entry. The
        // host runs the turns (one long-lived SDK query per session); the runner stays only
        // as the transcript/discovery source.
        claudeEndpoint = localClaudeDef === undefined ? undefined : new ClaudeCodeRuntime({
          id: localClaudeDef.id,
          host: localClaudeHost(localClaudeDef.command ?? "claude", (message) => reportOperationalSafely(report, {
            level: "warn", code: "claude_permission_mode", component: "claude_host", reason: message,
          })),
          runner: new LocalClaudeCommandRunner(),
          launchFlags: {
            ...(localClaudeDef.model === undefined ? {} : { model: localClaudeDef.model }),
            ...(localClaudeDef.effort === undefined ? {} : { effort: localClaudeDef.effort }),
          },
          ...claudeRuntimeOptions(localClaudeDef.id),
        });
        // The Cursor endpoint, if one is configured. Its turns run in a `cursor-agent acp` child
        // of this process, so it is a builtin like the local Claude endpoint rather than
        // something `createRemote` builds.
        // The Cursor endpoint, if one is configured. Its turns run in a plugin process that is a
        // child of this one, so it is a builtin like the local Claude endpoint rather than
        // something `createRemote` builds.
        // The host's stderr in full, which the journal cannot hold: it is token-only, so every
        // line below reaches it as `reason=unknown`. That includes the SDK's own diagnostics --
        // the only record of why it abandoned a turn (see configureCursorSdkDefaults). Named per
        // machine: the data directory can be shared over NFS, and two bots appending to and
        // rotating one file would interleave lines and rename each other's logs away.
        cursorHostLog = localCursorDef === undefined
          ? undefined
          : createPrivateLogFile(join(dataDir, "logs", `cursor-host.${safeFileToken(localHostName)}.log`), {
            onError: () => reportOperationalSafely(report, {
              level: "warn", code: "private_log_write_failed", component: "cursor_host",
            }),
          });
        // One journal line per minute at most. A single SDK diagnostic is a dozen-plus stderr
        // lines (it prints whole error objects), each of which would otherwise be its own
        // `reason=unknown` event; the journal only needs to know the file has something new.
        let cursorStderrReportedAt = Number.NEGATIVE_INFINITY;
        const cursorSdk = cursorSdkChoice(process.env);
        if (localCursorDef) {
          cursorHostLog?.write(describeCursorSdk(cursorSdk));
          reportOperationalSafely(report, {
            level: cursorSdk.ignoredWrapper === undefined ? "info" : "warn", code: "cursor_sdk_selected", component: "cursor_host",
            reason: cursorSdk.ignoredWrapper === undefined ? cursorSdk.source : "wrapper_overridden",
          });
        }
        cursorEndpoint = localCursorDef === undefined ? undefined : new CursorRuntime({
          id: localCursorDef.id,
          model: localCursorDef.model!,
          createPlugin: (handlers) => new PluginProcess({
            id: "cursor",
            command: process.execPath,
            args: [cursorHostAsset, "--sdk", cursorSdk.path, "--self", cursorHostAsset],
            // The plugin inherits an explicit allowlist, not this process's whole environment.
            env: cursorPluginEnv(process.env),
            // Frames are forwarded, not vetted: `CursorRuntime.project` owns the event type and
            // narrows on it. The sessionId check is belt and braces for the cast alone.
            onEvent: (event) => {
              if (typeof event.sessionId === "string") handlers.onEvent(event as unknown as CursorSessionEvent);
            },
            onExit: (reason) => { handlers.onExit(reason); },
            onStderr: (line) => {
              cursorHostLog?.write(line);
              const now = Date.now();
              if (now - cursorStderrReportedAt < 60_000) return;
              cursorStderrReportedAt = now;
              reportOperationalSafely(report, {
                level: "warn", code: "cursor_plugin_stderr", component: "cursor_host", reason: line,
              });
            },
          }),
        });
        if (localCursorDef) providerRegistry.pin(localCursorDef.id, localCursorDef.provider);
        // The Pi endpoint, if one is configured: one `pi --mode rpc` child per worker, started on
        // the worker's first use and stopped when it has been idle a while.
        piLog = localPiDef === undefined
          ? undefined
          : createPrivateLogFile(join(dataDir, "logs", `pi.${safeFileToken(localHostName)}.log`), {
            onError: () => reportOperationalSafely(report, {
              level: "warn", code: "private_log_write_failed", component: "pi",
            }),
          });
        let piStderrReportedAt = Number.NEGATIVE_INFINITY;
        const piRulesFile = localPiDef?.rulesFile?.startsWith("~/")
          ? resolve(localWorkspacePolicyOptions.userHome, localPiDef.rulesFile.slice(2))
          : localPiDef?.rulesFile;
        piEndpoint = localPiDef === undefined ? undefined : new PiRuntime({
          id: localPiDef.id,
          command: localPiDef.command ?? "pi",
          extensionPath: piExtensionAsset,
          agentDir: piAgentDir(process.env),
          env: piWorkerEnv(process.env),
          // The same endpoint-keyed tombstones as Claude's: Pi has no archive either.
          archives: claudeArchives!,
          ...(localPiDef.model === undefined ? {} : { model: localPiDef.model }),
          ...(piRulesFile === undefined ? {} : { rulesFile: piRulesFile }),
          onStderr: (line) => {
            piLog?.write(line);
            // Expected: QiYan names each new worker's session, and Pi says so when it first opens it.
            if (/No project session found with id .*creating a new session/u.test(line)) return;
            const now = Date.now();
            if (now - piStderrReportedAt < 60_000) return;
            piStderrReportedAt = now;
            reportOperationalSafely(report, { level: "warn", code: "pi_stderr", component: "pi", reason: line });
          },
          // Something in the worker's pi asked for an answer nobody is there to give. It was
          // declined; the owner should know a tool or extension wanted one.
          onDialogDeclined: (_threadId, method) => reportOperationalSafely(report, {
            level: "warn", code: "pi_extension_ui_declined", endpoint: localPiDef.id, reason: method,
          }),
          // The worker's pi died mid-turn. Its session file is intact; one message resumes it,
          // exactly as after a QiYan restart.
          onThreadRuntimeLost: (threadId) => {
            const found = registry.getByIdentity(localPiDef.id, threadId);
            if (!found || !scheduling) return;
            scheduling.enqueueRuntimeRecovery({
              nickname: found.nickname,
              endpointId: found.session.endpoint,
              threadId: found.session.thread_id,
              mappingId: found.session.mapping_id,
            }, RUNTIME_RESTART_RESUME_MESSAGE);
          },
          // What mypi tells the user (each schedule the model creates, one missed or expired) is the
          // owner's to see, as it would be in a terminal. Only a managed worker's, as with its turns.
          onWorkerNotice: (threadId, text) => {
            const found = registry.getByIdentity(localPiDef.id, threadId);
            if (!found || found.session.lifecycle_state !== "managed") return;
            try {
              deliveries.prepare({
                id: `pi-notice:${localPiDef.id}:${threadId}:${Date.now()}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`,
                kind: "worker_warning",
                binding: currentOwnerBinding(),
                body: `[${found.nickname}] ${text}`,
                mandatory: true,
              });
            } catch {
              recordBackgroundFailure("pi worker notice");
            }
          },
        });
        if (localPiDef) providerRegistry.pin(localPiDef.id, localPiDef.provider);
        // Built once at startup from its definition and never rebuilt (a local endpoint change
        // requires a restart), so this is its activation — and the one activation path that does
        // not pass through `createRemote`, since `prepareCandidate` returns builtins early.
        if (localClaudeDef) providerRegistry.pin(localClaudeDef.id, localClaudeDef.provider);
        // The local worker's `monitor` check runs on this host.
        if (localClaudeDef) monitorCheckRunners.set(localClaudeDef.id, (command) => runMonitorCheck(command));
        if (localClaudeDef) {
          // A local session runs inside the Agent SDK, which never surfaces its pid, so the
          // process is found by the thread id QiYan resumed it with.
          const sampleLocal = createLocalWorkerMemorySampler({
            botPid: process.pid,
            runLocal: (argv) => probeStdout("sh", argv),
          });
          workerMemorySamplers.set(localClaudeDef.id, { scope: "session", sample: (threadId) => sampleLocal(threadId) });
        }
        const sshRuntimeRoot = await prepareLocalSshRuntimeRoot(dataDir);
        webSshRuntimeRoot = sshRuntimeRoot;
        const helperSource = await readFile(join(remoteAssetRoot, "qiyan-ssh-helper.mjs"));
        const planner = new SshGenerationPlanner({
          sshBinary: "ssh",
          runtimeDir: sshRuntimeRoot,
          hasReferences: (id) => hasEndpointIdentityReferences(id),
          checkExisting: (id, destination, references) => endpointBindings.checkExisting(id, destination, references),
          attestControlMaster: attestUserControlMaster,
        });
        // Outside `createRemote` on purpose: a new SshRuntime is built for every activation, so a
        // host's socket-redirect lesson has to be remembered somewhere that survives the reconnect
        // which would otherwise unlearn it. See SshRuntime's `socketRedirects`.
        const sshSocketRedirects = new Set<string>();
        endpointManager = new EndpointManager({
          localEndpoint: endpoint,
          builtinEndpoints: [
            ...(claudeEndpoint ? [claudeEndpoint] : []),
            ...(cursorEndpoint ? [cursorEndpoint] : []),
            ...(piEndpoint ? [piEndpoint] : []),
          ],
          catalog: endpointCatalog,
          createRemote: async (definition) => {
            // Activation is the one moment an endpoint's provider is authoritative: the manager
            // has just re-read the catalog for it. Pinning here is what keeps a later edit or
            // removal of the entry from changing what this live endpoint is. Deliberately before
            // the refusal below: the pin records what the catalog authoritatively said, and an
            // entry rejected here is unusable either way until a corrected one re-pins.
            providerRegistry.pin(definition.id, definition.provider);
            // Local endpoints are built at startup as builtins; only ssh endpoints reach here. A
            // transport:local entry added to endpoints.json after startup is not in the frozen
            // builtins map — reject it loudly rather than mis-run it as remote ssh (it has no host).
            if (definition.transport === "local") {
              throw new AppError("CONFIGURATION_ERROR", `local endpoint '${definition.id}' cannot be activated remotely; local endpoint changes require a restart`);
            }
            // Every provider this path can actually build, named. Without it a provider the
            // catalog has learned to PARSE but this path cannot build falls through to the
            // Codex branch below and is activated as a Codex app-server — installing the Codex
            // runtime on the host and speaking the Codex protocol to it. That is the same
            // "quietly routed into another provider's path" failure `historySource` was changed
            // to prevent, on the one path where it costs a remote install rather than a read.
            if (definition.provider !== "codex" && definition.provider !== "claude") {
              throw new AppError("UNSUPPORTED_CAPABILITY",
                `endpoint '${definition.id}' is provider '${definition.provider}', which has no remote runtime in this build`);
            }
            // host drives the ssh alias (ssh -G, ControlMaster path); id stays the identity/binding key.
            const generation = await planner.createGeneration(definition.id, definition.host!);
            const remote = new SshRemoteClient({ plan: generation.plan, helperSource });
            if (definition.provider === "claude") {
              // A Claude endpoint has no app-server to lazily prepare, so bootstrap the
              // helper eagerly here (installs it + establishes the ControlMaster) — the
              // Workspace and file operations need the installed helper immediately.
              const host = await prepareRemoteHost({ endpointId: definition.id, remote, assetRoot: remoteAssetRoot });
              // The turns run inside `qiyan-claude-host` on the worker's machine, reached
              // over an attested unix socket; the runner stays only as the transcript and
              // discovery source, and as the host for this worker's `monitor` checks.
              const claudeHostRuntime = new SshClaudeHostRuntime({
                endpointId: definition.id,
                host: { ...host, remote },
              });
              const claudeRemoteRunner = new SshClaudeCommandRunner({ plan: generation.plan });
              // The remote worker's `monitor` check runs over ssh on ITS host, not ours.
              monitorCheckRunners.set(definition.id, (command) => claudeRemoteRunner.runShellCheck(command));
              const claudeRemoteEndpoint = new ClaudeCodeRuntime({
                id: definition.id,
                host: claudeHostRuntime.host,
                runner: claudeRemoteRunner,
                persistentRuntime: claudeHostRuntime,
                launchFlags: {
                  ...(definition.model === undefined ? {} : { model: definition.model }),
                  ...(definition.effort === undefined ? {} : { effort: definition.effort }),
                },
                ...claudeRuntimeOptions(definition.id),
              });
              const sampleRemoteClaude = sshMemorySampler(generation.plan, claudeRemoteEndpoint);
              workerMemorySamplers.set(definition.id, { scope: "endpoint", sample: () => sampleRemoteClaude() });
              remoteCandidateContexts.set(claudeRemoteEndpoint, { host, remote, projectsRoot: definition.projectsRoot });
              return { endpoint: claudeRemoteEndpoint, pendingBinding: generation.pendingBinding };
            }
            const remoteRuntime = new SshRuntime({
              endpointId: definition.id,
              remote,
              assetRoot: remoteAssetRoot,
              socketRedirects: sshSocketRedirects,
              // Reclaiming a dead runtime kills processes the worker's user started. Say so:
              // otherwise whoever owned the long-running command that got killed has no way
              // to learn it happened.
              onReclaimed: ({ endpointId, survivors }) => reportOperationalSafely(report, {
                level: "warn",
                code: "endpoint_runtime_reclaimed",
                component: "ssh_runtime",
                endpoint: endpointId,
                // Tokens, not prose: `safeToken` rejects a sentence and prints `reason=unknown`,
                // which is how the survivor count -- the only part worth paging someone over --
                // was being dropped on the floor.
                reason: "dead_supervisor",
                survivors,
              }),
            });
            const remoteEndpoint = new ManagedAppServerEndpoint({
              id: definition.id,
              runtime: new SshAppServerRuntime({
                runtime: remoteRuntime,
                connectWire: (stream, token) => WebSocketWire.connectStream(stream, { timeoutMs: 10_000, ...(token === undefined ? {} : { token }) }),
              }),
              minimumVersion: MINIMUM_SUPPORTED_CODEX_VERSION,
            });
            // One app-server hosts every thread on a Codex endpoint, so this one reading is the
            // memory of all of that endpoint's work; each of its sessions is told the same figure.
            const sampleRemoteCodex = sshMemorySampler(generation.plan, remoteEndpoint);
            workerMemorySamplers.set(definition.id, { scope: "endpoint", sample: () => sampleRemoteCodex() });
            remoteCandidateContexts.set(remoteEndpoint, { host: remoteRuntime, remote, projectsRoot: definition.projectsRoot });
            return { endpoint: remoteEndpoint, pendingBinding: generation.pendingBinding };
          },
          hasIdentityReferences: (id) => hasEndpointIdentityReferences(id),
          commitBinding: (binding, references) => endpointBindings.commitAfterActivation(binding.endpointId, binding.destination, references),
          managedThreadIds: (id) => Object.values(registry.snapshot().sessions).filter((session) => session.endpoint === id).map((session) => session.thread_id),
          managedThreadState: (id, threadId, generation) => {
            const found = registry.getByIdentity(id, threadId);
            if (!found) return undefined;
            const current = nativeSessions.view({
              endpointId: id,
              threadId,
              mappingId: found.session.mapping_id,
            });
            return current?.endpointGeneration === generation ? current : undefined;
          },
          onReconnectGaveUp: (id, attempts) => reportOperationalSafely(report, {
            level: "warn", code: "endpoint_reconnect_gave_up", component: "endpoint_manager", consecutiveFailures: attempts,
            // The sentence this used to pass named the endpoint and said what had happened, and
            // the journal printed `reason=unknown` with no endpoint at all. Both facts, as fields.
            endpoint: id, reason: "reconnect_budget_exhausted",
          }),
          onRecoveryPaused: (id, recovery) => {
            reportOperationalSafely(report, {
              level: "warn",
              code: "endpoint_recovery_paused",
              component: "endpoint_manager",
              endpoint: id,
              reason: recovery.reason,
            });
            try {
              const notices: Record<EndpointRecoveryPause["reason"], typeof prepareSshFreshChannelUnavailableNotice> = {
                ssh_fresh_channel_unavailable: prepareSshFreshChannelUnavailableNotice,
                ssh_control_master_unusable: prepareSshControlMasterUnusableNotice,
              };
              notices[recovery.reason](deliveries, currentOwnerBinding(), {
                endpointId: id,
                sshHost: recovery.sshHost,
              });
              return true;
            } catch {
              reportOperationalSafely(report, {
                level: "warn",
                code: "background_task_failed",
                component: "endpoint_recovery_notice",
                endpoint: id,
              });
              return false;
            }
          },
          // A forced destroy leaves an endpoint that will never announce its own death, and the
          // pool releases turn-capacity claims from that announcement. Released here instead, so a
          // claim retained across a destroyed turn/start does not outlive the runtime it was
          // counted against. The pool exists by the time any lifecycle action can run.
          onRuntimeDestroyed: (id) => { pool?.markEndpointUnavailable(id, "runtime-lost"); },
        });
        pool = new AppServerPool([endpoint, assistantEndpoint, ...(claudeEndpoint ? [claudeEndpoint] : [])], {
          resolveEndpoint: (id) => endpointManager.ensureReady(id),
          // The Claude endpoint is a manager built-in (like "local"), so it goes
          // through the manager's ready-work-lease; only assistant-local (not
          // manager-registered) runs the callback directly.
          workLeaseProvider: (id, lease, run) => id === assistantEndpoint.id ? run(lease) : endpointManager.runWithReadyWorkLease(id, lease, run),
        });
        recoveredEndpointIds = new EndpointCapacityRecovery({
          registry,
          operations,
          quarantine: (operation, reason) => operations.failAndUnbind(operation.id, { message: reason }),
        }).restoreBeforeIngress();
        // Bind the shared locality predicate to this deployment's local Claude endpoint id,
        // then inject it into the workspace router and worker file bridge.
        // The Cursor endpoint is local too: its plugin is a child of this process, so its files
        // are THIS machine's. Without it the file bridge treated a Cursor worker as remote and
        // tried to ship attachments over ssh to a host that does not exist.
        const isLocalEndpoint = (id: string): boolean =>
          isLocalEndpointId(id, localClaudeDef?.id, localCursorDef?.id, localPiDef?.id);
        // Reuse the ProjectWorkspacePolicy (and its SshHost + resolved-constant cache) while the
        // endpoint's remote context is unchanged. A new generation installs a fresh RemoteContext
        // (bindProjectEndpoint), so the `=== context` check rebuilds — never handing back a policy
        // bound to a torn-down transport. ensureReady() still gates every lookup onto a ready generation.
        const remotePolicyCache = new Map<string, { context: RemoteContext; policy: ProjectWorkspacePolicy }>();
        workspaceRouter = new WorkspaceRouter(async (id) => {
          if (id === "local") return localCodexWorkspaces;
          if (id === localClaudeDef?.id) return localClaudeWorkspaces!;
          if (id === localCursorDef?.id) return localCursorWorkspaces!;
          if (id === localPiDef?.id) return localPiWorkspaces!;
          await endpointManager.ensureReady(id);
          const context = remoteContexts.get(id);
          if (!context) throw new AppError("ENDPOINT_UNAVAILABLE", `SSH workspace host is unavailable: ${id}`);
          const cached = remotePolicyCache.get(id);
          if (cached && cached.context === context) return cached.policy;
          const home = context.host.remoteHome;
          const projectsRoot = context.projectsRoot.startsWith("~/") ? posix.resolve(home, context.projectsRoot.slice(2)) : posix.resolve(context.projectsRoot);
          const policy = new ProjectWorkspacePolicy({
            userHome: home,
            qiyanHome: context.host.remoteRuntimeDir,
            assistantWorkdir: context.host.remoteRuntimeDir,
            dataDir: context.host.remoteRuntimeDir,
            registryPath: posix.join(context.host.remoteRuntimeDir, "sessions.json"),
            defaultProjectsRoot: projectsRoot,
            host: new SshHost(id, context.remote, context.host.remoteHelperPath),
          });
          remotePolicyCache.set(id, { context, policy });
          return policy;
        }, (id, lease) => endpointManager.validateWorkLease(lease, id));
        workerFiles = new WorkerFileBridge({
          attachments,
          registry,
          endpoints: endpointManager,
          workspaces: workspaceRouter,
          remote: (id) => {
            const context = remoteContexts.get(id);
            return context ? { remote: context.remote, helperPath: context.host.remoteHelperPath, runtimeDir: context.host.remoteRuntimeDir } : undefined;
          },
          isLocal: isLocalEndpoint,
          maxFileBytes: config.attachmentMaxBytes,
        });
        discovery = new SessionDiscovery(db, pool);
        threadGate = new ThreadGate();
        lifecycle = new SessionLifecycle(
          pool,
          registry,
          managedEpochs,
          nativeSessions,
          { now: () => Date.now() },
          workspaceRouter as never,
          threadGate,
          endpointManager,
          async (identity, lease) => {
            const control = sessionControls.goalControl(identity.endpoint, identity.thread_id, identity.mapping_id);
            if (control.known && !control.controlled) return;
            const currentGoal = await pool.request<any>(
              identity.endpoint,
              "thread/goal/get",
              { threadId: identity.thread_id },
              undefined,
              lease,
            );
            const registered = registry.getByIdentity(identity.endpoint, identity.thread_id);
            if (!registered || registered.session.mapping_id !== identity.mapping_id) {
              throw new AppError("OPERATION_CONFLICT", "managed goal mapping changed during recovery");
            }
            // A bounded read that found nothing proves nothing. Treating it as "this session has
            // no goal" un-armed goal control and erased the displayed goal for a session that
            // still had one.
            if ((currentGoal as { known?: boolean }).known === false) return;
            const active = restoredGoalControlIsActive(currentGoal);
            const hasGoal = currentGoal.goal !== null;
            if (!control.known) setGoalControlled(registered.nickname, hasGoal);
            observeGoal(registered.nickname, currentGoal);
            if ((control.controlled || hasGoal) && !active) setGoalControlled(registered.nickname, false);
          },
          (id: string) => providerRegistry.require(id).capabilities,
        );
        sessions = new SessionService(
          pool,
          registry,
          nativeSessions,
          sessionControls,
          finals,
          deliveries,
          workspaceRouter,
          threadGate,
          endpointManager,
          (id: string) => providerRegistry.require(id).capabilities.settingsPersistNatively,
          (session, turnId) => {
            managedEpochs.recordFirstTurn(session.endpoint, session.thread_id, session.mapping_id, turnId);
            // A turn is the moment the option projection can finally be built for a provider
            // whose catalogue needs a loaded thread. Claude reports concrete model ids -- the
            // `claude-opus-5-5` an alias resolves to -- only as an OVERLAY over its static
            // floor, and that overlay is built from a loaded thread. At startup recovery there
            // is none, so a session whose pending model is one of those ids resolved to nothing
            // and was left unprojected, permanently, because nothing re-ran it.
            //
            // Only when something is missing, so this is not a catalogue fetch per turn, and
            // backgrounded with a per-endpoint in-flight guard so a burst of turns is one fetch.
            if (sessions?.sessionOptions(session.endpoint, session.thread_id, session.mapping_id) === undefined) {
              refreshOptionProjection(session.endpoint);
            }
          },
          (endpointId, threadId, mappingId) => mappingId === assistantMappingId
            ? assistantCurrentSettings
            : dashboardStore.facts({ endpointId, threadId }).currentSettings,
          (id: string) => providerRegistry.require(id).capabilities.supportsGoals,
          (id: string) => providerRegistry.require(id).capabilities.settableOptions,
          (id: string) => providerRegistry.require(id).capabilities.goalCommandsAreTurns,
        );
        // An upstream failure that produced nothing is worth trying again; the worker used to be
        // finished for the day instead. Bounded, because a provider at capacity is not helped by
        // being asked faster, and an unbounded retry hides a real outage behind a busy-looking
        // worker.
        transientTurnRetry = new TransientTurnRetry({
          retry: ({ nickname, session }) => scheduling!.enqueueRuntimeRecovery({
            nickname,
            endpointId: session.endpoint,
            threadId: session.thread_id,
            mappingId: session.mapping_id,
          }, TRANSIENT_TURN_RETRY_MESSAGE),
          onScheduled: ({ session }, code, attempt) => reportOperationalSafely(report, {
            level: "warn", code: "turn_retry_scheduled", endpoint: session.endpoint,
            reason: code.toLowerCase(), consecutiveFailures: attempt,
          }),
          onExhausted: ({ nickname, session }, code, attempts, turnId) => {
            reportOperationalSafely(report, {
              level: "warn", code: "turn_retry_exhausted", endpoint: session.endpoint,
              reason: code.toLowerCase(), consecutiveFailures: attempts,
            });
            // The one thing the owner has to be told: nothing will try again.
            deliveries.prepare({
              id: `turn-retry-exhausted:${session.endpoint}:${session.thread_id}:${turnId ?? Date.now()}`,
              kind: "worker_warning",
              binding: currentOwnerBinding(),
              body: `[${nickname}] stopped retrying after ${attempts} attempts; its turns keep failing upstream`
                + ` (${code}). Send to it again when the provider recovers.`,
              mandatory: true,
            });
          },
          onRetryFailed: () => recordBackgroundFailure("transient turn retry"),
        });
        runtimeRestartRecovery = new RuntimeRestartRecovery({
          listManaged: (endpointId) => Object.entries(registry.managedSnapshot().sessions)
            .filter(([, session]) => session.endpoint === endpointId)
            .map(([nickname, session]) => ({ nickname, session })),
          resolve: (endpointId, threadId) => registry.getByIdentity(endpointId, threadId),
          native: (session) => nativeSessions.view({
            endpointId: session.endpoint,
            threadId: session.thread_id,
            mappingId: session.mapping_id,
          }),
          enqueueResume: ({ nickname, session }) => scheduling!.enqueueRuntimeRecovery({
            nickname,
            endpointId: session.endpoint,
            threadId: session.thread_id,
            mappingId: session.mapping_id,
          }, RUNTIME_RESTART_RESUME_MESSAGE),
        });
        restartResume = new RestartResumeTracker({
          store: new WorkingSessionStore(db),
          isLocal: (endpointId) => isLocalEndpointId(endpointId, localClaudeEndpointId, localCursorEndpointId, localPiEndpointId),
          enqueueResume: ({ nickname, session }) => scheduling!.enqueueRuntimeRecovery({
            nickname,
            endpointId: session.endpoint,
            threadId: session.thread_id,
            mappingId: session.mapping_id,
          }, RUNTIME_RESTART_RESUME_MESSAGE),
        });
        nativeSessions.onChange((view) => {
          try { restartResume.observe(view); }
          catch { recordBackgroundFailure("restart resume tracking"); }
        });
        observations = new SessionObservationProcessor(dashboardStore, registry, sessionControls, {
          now: () => Date.now(),
          // A provider with no goal surface is not asked; its refusal would be reported as an
          // observation failure on every poll. `known: false` says QiYan has no reading, which
          // is the truth: a goal its own model set is not visible to any client.
          readGoal: (endpointId, threadId) => providerRegistry.require(endpointId).capabilities.supportsGoals
            ? pool.request(endpointId, "thread/goal/get", { threadId })
            : Promise.resolve({ goal: null, known: false }),
          onChanged: () => runBackground(() => renderDashboardSafely(), () => recordBackgroundFailure("dashboard rendering")),
          classifyFailure: (error) => error instanceof RpcRequestTimeoutError
            ? "retry"
            : error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE" ? "endpoint" : "sleep",
          onError: () => reportOperationalSafely(report, {
            level: "warn", code: "background_task_failed", component: "session_observation",
          }),
        });
        relay = new EventRelay(db, pool, registry, managedEpochs, sessionDeliveryProgress, finals, deliveries, {
          binding: currentOwnerBinding,
          clock: { now: () => Date.now() },
          onTerminal: (event, lease) => observations.observeTerminal(event, lease),
          onEventCommitted: durableEventSources.relayCommitted,
          shouldWakeAssistantForTerminal: (endpointId, threadId, turnId) => (
            assistantDelegatedTurns.has(endpointId, threadId, turnId)
          ),
          withEndpointWorkLease: (endpointId, existingLease, run) => withRelayEndpointWorkLease(
            endpointManager,
            endpointId,
            existingLease,
            run,
          ),
        }, attachments, threadGate);
        managedRecoveryOwner = createManagedSessionRecoveryOwner({
          endpoints: endpointManager,
          isLeaseCurrent: isManagedRecoveryLeaseCurrent,
          recover: (endpointId, keys, lease, isCurrent) => resumeManagedSessions(endpointId, {
            unavailableOnly: true, keys, lease, isCurrent,
          }),
          wakeShared: wakeRestoredEndpoint,
          onRecovered: (endpointId) => runtimeRestartRecovery.endpointReady(endpointId),
          onSafetyFailure: ({ endpointId, keys, reason }) => reportOperationalSafely(report, {
            level: "warn", code: "managed_session_parked", endpoint: endpointId, reason,
            sessions: keys.length,
          }),
          onError: () => reportOperationalSafely(report, {
            level: "warn", code: "background_task_failed", component: "managed_session_recovery",
          }),
        });
        operationReconciler = createOperationReconciliationLoop({
          reconcileOnce: reconcileOperationsOnce,
          isEndpointReady: isRecoveryEndpointReady,
          operationState: (operationId) => operations.get(operationId)?.state,
        });
        // The reconciliation pass is a closure, and every claim about it -- that a silent pass
        // counts, that the give-up is reachable at all -- was only ever tested against the
        // extracted verdict, which is the half that was never broken. Reinstating the original
        // defect left the whole suite green. Handed out here so a test drives the pass production
        // runs, over the ledger it runs against.
        // Awaited: startup goes on to fail on an unreachable endpoint and closes the ledger, so a
        // test that only captured these would be holding a closed database by the time it ran.
        await options.testing?.onOperationRecoveryReady?.({ reconcileOnce: reconcileOperationsOnce, operations });
        endpointReadyBuffer = createEndpointReadyBuffer({ recover: recoverProjectEndpoint });
        scheduler = new AssistantScheduler();
        unsubscribers.push(endpointManager.onEndpoint((target, generation) => bindProjectEndpoint(target, generation)));
        unsubscribers.push(assistantEndpoint.onNotification((method, params) => {
          markRolloutMaterializedFromNotification(assistantEndpoint.id, method, params);
          const generation = pool.endpointGeneration(assistantEndpoint.id).generation;
          const refreshRequired = nativeSessions.observe(assistantEndpoint.id, generation, method, params);
          if (refreshRequired) {
            const expectedLifecycleRevision = nativeSessions.view({
              endpointId: assistantEndpoint.id,
              threadId: registry.snapshot().assistant.thread_id,
              mappingId: assistantMappingId,
            })?.lifecycleRevision;
            if (expectedLifecycleRevision !== undefined) {
              runBackground(
                () => refreshAssistantNativeState(expectedLifecycleRevision),
                () => recordBackgroundFailure("assistant native status refresh"),
              );
            }
          }
          offerWorkerNotification(webWorkerStream, assistantEndpoint.id, method, params);
          runBackground(
          () => onNotification(assistantEndpoint.id, method, params),
          // Before construction, the assistant phase's initial dispatcher.recover() is the recovery boundary.
          () => reportAssistantTerminalFailure(dispatcherAvailable ? dispatcher : undefined, () => recordBackgroundFailure("assistant notification")),
        );
        }));
        unsubscribers.push(assistantEndpoint.onReady(() => {
          offerWorkerDiscontinuity(webWorkerStream, assistantEndpoint.id);
        }));
        unsubscribers.push(assistantEndpoint.onUnavailable((kind, reason) => {
          offerWorkerDiscontinuity(webWorkerStream, assistantEndpoint.id);
          nativeSessions.invalidateEndpoint(assistantEndpoint.id, pool.endpointGeneration(assistantEndpoint.id).generation);
          assistantToolReadiness.block();
          assistant.clearActive();
          if (dispatcherAvailable) {
            runBackground(() => dispatcher.nativeUnavailable(), () => recordBackgroundFailure("assistant dispatcher invalidation"));
          }
          runBackground(() => handleEndpointUnavailable(assistantEndpoint, kind, reason), () => recordBackgroundFailure("assistant unavailable handling"));
        }));
        } catch (error) {
          await stopRecoveryOwners().catch(() => undefined);
          throw error;
        }
      }, stop: async () => {
        for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
        for (const subscriptions of projectEndpointSubscriptions.values()) for (const unsubscribe of subscriptions) unsubscribe();
        projectEndpointSubscriptions.clear();
        for (const { timer } of projectReadyRetryTimers.values()) clearTimeout(timer);
        projectReadyRetryTimers.clear();
      },
    },
    {
      name: "endpoint",
      start: async () => {
        stopping = false;
        endpointsCommitted = false;
        try {
          await assistantEndpoint.start();
          if (assistantEndpoint.state !== "ready") {
            throw new AppError("ENDPOINT_UNAVAILABLE", "the assistant app-server became unavailable during initial startup");
          }
          endpointsCommitted = true;
        } catch (error) {
          stopping = true;
          for (const timer of reconnectTimers.values()) clearTimeout(timer);
          reconnectTimers.clear();
          await stopRecoveryOwners().catch(() => undefined);
          await Promise.all([assistantEndpoint.closeConnection(), endpointManager.closeConnections()]).catch(() => undefined);
          throw assistantAuthenticationStartupError(error);
        }
      },
      stop: async () => {
        stopping = true;
        endpointsCommitted = false;
        // Closing settles each local turn as interrupted; those marks are what the next start resumes.
        restartResume?.suspend();
        for (const timer of reconnectTimers.values()) clearTimeout(timer);
        reconnectTimers.clear();
        await Promise.all([assistantEndpoint.closeConnection(), endpointManager.closeConnections()]);
        // The Cursor host's last words -- what it said as it stopped -- are the lines most worth
        // keeping. Bounded, so an unresponsive data directory cannot hold up shutdown.
        for (const log of [cursorHostLog, piLog]) {
          if (log) await Promise.race([log.flush(), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
        }
      },
    },
    {
      name: "recovery-owners",
      start: async () => { endpointReadyBuffer?.pause(); },
      stop: stopRecoveryOwners,
    },
    {
      name: "assistant",
      start: async () => {
        // The assistant phase is most of startup and, until this, a single opaque number. Same
        // rule as the phase timer: report only what is slow, so the line that appears is the
        // answer rather than a table to read.
        const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
          const began = Date.now();
          try { return await run(); }
          finally {
            const elapsedMs = Date.now() - began;
            if (elapsedMs >= 1_000) report({ level: "info", code: "startup_phase_completed", phase: `assistant_${name}`, elapsedMs });
          }
        };
        await step("dashboard", () => reconcileDashboard(true));
        await activateAssistantProfileIdentity({
          registry,
          endpointId: assistantEndpoint.id,
          assistantDir,
          activationRequired: assistantProfile.activationRequired,
          markActivated: () => assistantProfile.markActivated(),
        });
        const assistantNativeStatus = await step("assistant_session", () => startOrResumeAssistant());
        const identity = registry.snapshot().assistant;
        const assistantThread = conversationCutoverNeedsAssistantHistory(db)
          ? await readBoundedThread(identity.endpoint, identity.thread_id)
          : { turns: [] };
        await finalizeAssistantStartup(
          assistantNativeStatus,
          assistantThread.turns ?? [],
          () => finalizeConversationCutover(db, {
            threadId: identity.thread_id,
            turns: (assistantThread.turns ?? []).map((turn: any) => ({
              id: String(turn.id),
              status: String(turn.status),
              itemsView: turn.itemsView ?? "notLoaded",
              items: turn.items ?? [],
            })),
          }),
          () => drainAssistantPostTurnActions(false),
        );
        const runner: AssistantTurnPort = {
          start: async (params, claim, checkpointBaseline) => {
            const pending = sessionControls.settings(identity.endpoint, identity.thread_id, assistantMappingId);
            checkpointAssistantStartDispatch(checkpointBaseline);
            return startAssistantTurnWithPendingSettings(params, pending,
              (request) => pool.startTurn<{ turn: any }>(identity.endpoint, { ...request }, claim),
              (applied) => {
                if (applied.model !== undefined) assistantCurrentSettings.model = applied.model;
                if (applied.effort !== undefined) assistantCurrentSettings.effort = applied.effort;
                sessionControls.consumeSettings(identity.endpoint, identity.thread_id, assistantMappingId, applied);
              });
          },
          steer: (params) => pool.request(identity.endpoint, "turn/steer", params),
          readThread: () => readAssistantRecoveryThread(identity.endpoint, identity.thread_id),
        };
        dispatcher = new ConversationDispatcher(conversations, pool, runner, {
          endpointId: identity.endpoint,
          threadId: identity.thread_id,
          attachments,
          membershipObserver: attemptScope,
          runtimeObserver: assistant,
          scheduler,
          beforeStartAdmission: async () => { await drainAssistantPostTurnActions(true); },
          onOperationalEvent: (code) => { report({ level: code === "assistant_submission_uncertain" ? "warn" : "info", code }); },
          onTerminal: (turn) => runBackground(
            () => processAssistantTerminal({ threadId: identity.thread_id, turn }),
            () => reportAssistantTerminalFailure(dispatcher, () => recordBackgroundFailure("assistant terminal")),
          ),
        });
        dispatcherAvailable = true;
        await assistantLifecycleBuffer.activate(handleAssistantLifecycleNotification);
        await dispatcher.recover();
        await dispatcher.idle();
        if (!dispatcher.isNativeRecoveryReady()) {
          const failure = dispatcher.nativeRecoveryFailure();
          await dispatcher.nativeUnavailable();
          throwAssistantNativeRecoveryFailure(failure);
        }
        const lifecycleOwned = lifecycleOwnedEndpointIds();
        const referencedEndpoints = startupProjectEndpointReferences({
          sessionEndpoints: Object.values(registry.snapshot().sessions).map((session) => session.endpoint),
          recoveredEndpointIds,
          operationEndpointIds: recoverableActivationReferences(),
          lifecycleOwnedEndpointIds: lifecycleOwned,
          assistantEndpointId: assistantEndpoint.id,
        });
        const activation = await step("endpoints", () => endpointManager.activateReferenced(
          referencedEndpoints, STARTUP_ENDPOINT_ACTIVATION_BUDGET_MS,
        ));
        await step("operations", () => reconcileOperations());
        conversations.repairQueueNotices();
        await step("lifecycle_state", () => reconcileStartupLifecycleState());
        const capacityBootstrapped = await step("managed_sessions", () => resumeStartupManagedSessions());
        for (const endpointId of [...new Set(recoveredEndpointIds)]) {
          // Managed startup recovery already performed the endpoint reconcile (relay + claims)
          // behind the startup barrier. Do not race or repeat it here.
          if (endpointId === assistantEndpoint.id || activation.unavailable.includes(endpointId)
            || capacityBootstrapped.has(endpointId)
            || lifecycleOwnedEndpointIds().has(endpointId) || endpointManager.desiredState(endpointId) !== "automatic") continue;
          endpointReadyBuffer?.acknowledge(endpointId);
        }
        deliveries.recoverAfterCrash();
        await step("delivery_events", () => reconcileDeliveryEvents());
        await step("endpoint_ready", async () => { await endpointReadyBuffer?.acceptAndDrain(); });
        assistantToolReadiness.ready();
      }, stop: async () => undefined,
    },
    {
      name: "scheduler",
      start: async () => {
        // The provider-agnostic schedule engine + worker MCP surface (Phase 2) is an
        // independent subsystem from the assistant's autonomous dispatcher, so it starts
        // even when the latter is held (tests set holdAssistantScheduler to suppress the
        // proactive assistant, NOT worker goal-drive / self-scheduling). Recovery re-arms
        // durable schedules on start; fires drive send_to_session.
        if (scheduling) await scheduling.start();
        workerMemoryWatch?.start();
        if (options.testing?.holdAssistantScheduler) return;
        schedulerAccepting = true;
        await enqueuePendingEvents();
        await dispatcher.enqueueInternal("startup");
      },
      stop: async () => {
        stopping = true;
        // Before the awaited scheduler stop, not after: a timer firing during that await would
        // enqueue into a scheduler that is already shutting down.
        transientTurnRetry?.stop();
        workerMemoryWatch?.stop();
        if (scheduling) await scheduling.stop();
        assistantToolReadiness.stop();
        schedulerAccepting = false;
        const active = assistant.current();
        assistant.fenceToolAdmission();
        await stopOperationRecoveryBeforeTools({
          closeGoalAdmission: () => { webGoalControl?.closeAdmission(); },
          stopOperationRecovery: () => operationReconciler?.stop() ?? Promise.resolve(),
          waitForTools: () => assistant.waitForTools(),
          waitForGoalControls: () => webGoalControl?.waitForActive() ?? Promise.resolve(),
        });
        if (active?.turnId) {
          let interruptTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            pool.interrupt(assistantEndpoint.id, registry.snapshot().assistant.thread_id, active.turnId).catch(() => undefined),
            new Promise<void>((resolve) => { interruptTimer = setTimeout(resolve, 1_000); }),
          ]);
          if (interruptTimer) clearTimeout(interruptTimer);
        }
        await dispatcher.stop();
      },
    },
    {
      name: "delivery",
      start: async () => {
        deliveryWorker = new DeliveryWorker(
          deliveries,
          chatRegistry,
          attachments,
          undefined,
          async (delivery) => {
            try { await durableEventSources.deliveryState(delivery); }
            catch { requestRestartOnce(); }
          },
          (delivery) => { report({ level: "warn", code: "delivery_failed", adapter: delivery.binding.adapterId }); },
        );
        deliveryWorker.start();
      },
      stop: async () => { await deliveryWorker.stop(); },
    },
    {
      name: "chat-ingress",
      start: async () => {
        // A chat adapter that cannot connect is reported and left disconnected, never fatal.
        // Nothing else here depends on chat: the Web UI, the assistant and every managed worker
        // run without it, and the adapters reconnect on their own. Aborting startup instead
        // meant one flaky transport took the whole assistant down and held it down — a Slack
        // websocket that stopped answering pings crash-looped the service, and with it went the
        // Web UI, which is the one surface an operator would use to see what was wrong.
        const started = await Promise.allSettled(chats.map((adapter) => adapter.start()));
        started.forEach((outcome, index) => {
          const adapter = chats[index]!;
          if (outcome.status === "fulfilled") {
            report({ level: "info", code: "chat_ingress_started", adapter: adapter.delivery.id });
          } else {
            report({ level: "warn", code: "chat_ingress_failed", adapter: adapter.delivery.id });
          }
        });
      },
      stop: async () => { await settleAll(chats.map((adapter) => adapter.stop())); },
    },
    // The web UI server is last so it starts after every backend it reads is live, and (reverse
    // order) stops first — before the delivery/chat teardown it depends on.
    createWebUiPhase({
      defaultHost: config.webUi.host, defaultPort: config.webUi.port, token: webToken,
      staticDir: webuiStaticRoot, bus: webBus,
      reads: {
        previousWebInput: (...args) => previousWebInput(conversations, ...args),
        registrySnapshot: () => registry.snapshot(),
        dashboardSnapshot: () => dashboard.snapshot(),
        readBatch: (action) => inReadTransaction(db, action),
        assistantSession: assistantSessionSummary,
        latestWorkerReplyAt: (endpointId, threadId) => finals.latestReplyAt(endpointId, threadId),
        nativeSession: (endpointId, threadId, mappingId) => nativeSessions.view({ endpointId, threadId, mappingId }),
        onSessionsChanged: (listener) => {
          const unsubscribeNative = nativeSessions.onChange(() => listener());
          const unsubscribeDashboard = dashboardStore.onChange(listener);
          return () => {
            unsubscribeNative();
            unsubscribeDashboard();
          };
        },
        readWorkerTurns,
        // Reasoning, read on demand from whichever provider records it. Only Cursor answers
        // `thread/turn/trace` today; anything else refuses the method and the panel is told
        // there is no trace rather than shown an error, because for those providers that is
        // the truth and not a failure.
        readWorkerTrace: async (endpointId, threadId, turnId, signal) => {
          try {
            const result = await pool.request<{ entries?: Array<{ atMs?: number; text: string }> }>(
              endpointId, "thread/turn/trace", { threadId, turnId }, signal,
            );
            return Array.isArray(result?.entries) ? result.entries : [];
          } catch (error) {
            if (error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY") return [];
            throw error;
          }
        },
        listOwnerConversation: (before, limit, beforeId) => conversations.listOwnerConversation(before, limit, beforeId),
        provider: (id) => providerRegistry.providerId(id),
        // Codex history is read from a rollout whose location the provider has to tell us. A
        // thread that resumes without one is only nominally available: its history cannot be
        // read, and in practice it is not working either. Claude reads its own transcript, so
        // it has no such dependency.
        // An endpoint that no longer resolves has no history to read either: there is nothing
        // left to ask, and a cached rollout location is not evidence that there is.
        historyReadable: (endpointId, threadId) => {
          const capabilities = providerRegistry.describe(endpointId)?.capabilities;
          if (!capabilities) return false;
          return capabilities.historySource !== "rollout"
            || codexRolloutLocations.get(endpointId, threadId) !== undefined;
        },
        host: (id) => {
          if (isLocalEndpointId(id, localClaudeEndpointId, localCursorEndpointId, localPiEndpointId)) return localHostName;
          return endpointCatalog.definitions().find((definition) => definition.id === id)?.host ?? id;
        },
        // An endpoint that cannot be asked is not on some generation we failed to read: it is not
        // there. -1 matches no recorded view, which is the honest answer for the list.
        // The ENDPOINT MANAGER's counter, which is the one `bindProjectEndpoint` stamps onto every
        // native view it registers. The pool keeps a second, independent counter that is bumped by
        // its own constructor for the endpoints it is seeded with, so for a builtin it runs
        // permanently one ahead — comparing against it would make every local worker read as
        // having no status at all, which `safe-restart.sh` would take as "not working".
        endpointGeneration: (id) => {
          try { return endpointManager.endpointGeneration(id).generation; }
          catch { return -1; }
        },
      },
      // Local file browsing is confined to each session's managed project directory. Only LOCAL
      // sessions expose files here; a remote (ssh) session's project dir is on another host, so it
      // is intentionally not browsable yet (remote file browsing is a later phase).
      files: {
        userHome: homedir(),
        projectDir: (nickname) => {
          const session = registry.snapshot().sessions[nickname];
          return session && isLocalEndpointId(session.endpoint, localClaudeEndpointId, localCursorEndpointId, localPiEndpointId) ? session.project_dir : undefined;
        },
        // Transport for a session: local (fs) or remote (ssh host from the endpoint catalog).
        fileTarget: (nickname) => {
          const session = registry.snapshot().sessions[nickname];
          if (!session) return undefined;
          if (isLocalEndpointId(session.endpoint, localClaudeEndpointId, localCursorEndpointId, localPiEndpointId)) return { transport: "local", projectDir: session.project_dir };
          const definition = endpointCatalog.definitions().find((d) => d.id === session.endpoint);
          return definition?.transport === "ssh" && definition.host ? { transport: "remote", projectDir: session.project_dir, host: definition.host } : undefined;
        },
        maxFileBytes: config.attachmentMaxBytes,
      },
      // Remote-worker file access over ssh reuses the user's ControlMaster (never creates one). A
      // provider read per request: `webSshRuntimeRoot` is only assigned once endpoints start up.
      remote: () => (webSshRuntimeRoot ? { sshBinary: "ssh", sshRuntimeRoot: webSshRuntimeRoot } : undefined),
      // Send-file store: uploads land here on the bot host and auto-expire after 30 days. The path is
      // appended to the message so a LOCAL assistant/worker can read it (remote hosts can't — deferred).
      uploads: webUploads(),
      deviceFile: join(dataDir, "linked-devices.json"),
      ...(process.env.QIYAN_FCM_ANDROID_CONFIG ? { pushAndroidPath: process.env.QIYAN_FCM_ANDROID_CONFIG } : {}),
      ...(process.env.QIYAN_FCM_PROJECT_ID ? { pushProject: process.env.QIYAN_FCM_PROJECT_ID } : {}),
      ...(process.env.QIYAN_FCM_CREDENTIALS ? { pushKeyPath: process.env.QIYAN_FCM_CREDENTIALS } : {}),
      acceptChat,
      controlGoal: (input) => webGoalControl?.control(input) ?? Promise.resolve({ ok: false, error: "goal control is unavailable" }),
      // The panel's stop button. Deliberately the same path the manager's interrupt_session
      // takes, minus the operation record: this is the owner acting directly, not QiYan
      // delegating. Queued messages survive and run next -- the SDK cancels them only when
      // asked, and nothing here asks.
      interruptAssistant: async (expectedTurnId) => {
        const active = assistant.current();
        if (expectedTurnId !== undefined && expectedTurnId !== active?.turnId) return { ok: false, stale: true };
        if (!active?.turnId) return { ok: false };
        await pool.interrupt(assistantEndpoint.id, registry.snapshot().assistant.thread_id, active.turnId);
        return { ok: true };
      },
      interruptSession: async (nickname, expectedTurnId) => {
        try {
          await sessions.interrupt(nickname, expectedTurnId);
          dashboardStore.markDirty();
          await renderDashboardSafely();
          return { ok: true };
        } catch (error) {
          if (expectedTurnId !== undefined && error instanceof AppError &&
            ["OPERATION_CONFLICT", "SESSION_IDLE", "SESSION_DETACHED", "UNKNOWN_SESSION"].includes(error.code)) {
            return { ok: false, stale: true };
          }
          return { ok: false, error: error instanceof AppError ? error.message : String(error) };
        }
      },
      openGoalAdmission: () => { webGoalControl?.openAdmission(); },
      closeGoalAdmission: () => { webGoalControl?.closeAdmission(); },
      waitForGoalControls: () => webGoalControl?.waitForActive() ?? Promise.resolve(),
      report,
      onStarted: (url) => { process.stdout.write(`QiYan web UI listening — open ${url}\n`); options.testing?.onWebUiStarted?.(url); },
      statePath: webUiStatePath(config.qiyanHome),
    }),
  ];

  function stopRecoveryOwners(): Promise<void> {
    if (recoveryOwnersStop) return recoveryOwnersStop;
    recoveryOwnersStop = stopRecoveryOwnerSet({
      ...(endpointReadyBuffer ? { ready: endpointReadyBuffer } : {}),
      ...(managedRecoveryOwner ? { managed: managedRecoveryOwner } : {}),
      ...(operationReconciler ? { operations: operationReconciler } : {}),
      ...(dispatcherAvailable ? { dispatcher } : {}),
      ...(relay ? { relay } : {}),
      ...(observations ? { observations } : {}),
      ...(relay && observations ? { finishDashboard: renderDashboardSafely } : {}),
    }).finally(() => {
      dispatcherAvailable = false;
      assistantLifecycleBuffer.clear();
    });
    return recoveryOwnersStop;
  }

  function buildActions(): Partial<Record<AssistantToolName, (args: any, context: any) => Promise<any>>> {
    // Named rather than returned directly so `set_option` can delegate `model` and `effort` to
    // the tools that already own them, instead of giving one setting a second write path and a
    // second proof branch.
    const actionOf = (name: AssistantToolName) => built[name]!;
    const built: Partial<Record<AssistantToolName, (args: any, context: any) => Promise<any>>> = {
      list_managed_sessions: async () => {
        const snapshot = registry.managedSnapshot();
        // Annotate each session with its provider (codex/claude) so the assistant can
        // tell the runtime kind without knowing the endpoint-id convention.
        return {
          ...snapshot,
          sessions: Object.fromEntries(Object.entries(snapshot.sessions).map(([nickname, session]) =>
            [nickname, { ...session, provider: providerRegistry.providerId(session.endpoint) }])),
        };
      },
      discover_sessions: async (args) => discovery.list({ endpointId: projectEndpoint(args.endpoint), ...(args.search ? { search: args.search } : {}), ...(args.cwd ? { cwd: args.cwd } : {}), ...(args.limit ? { limit: args.limit } : {}), ...(args.cursor ? { cursor: args.cursor } : {}) }),
      get_session_status: async (args) => {
        if (args.nickname === "assistant") return assistantSessionStatus(true);
        const live = await sessions.status(args.nickname) as any;
        observeGoal(args.nickname, live.goalKnown === false ? { goal: null, known: false } : live.goal);
        await renderDashboardSafely();
        const facts = dashboard.status(args.nickname);
        return {
          ...facts,
          auto_session_info: {
            ...facts.auto_session_info,
            management_state: live.managementState,
            native_status: live.nativeStatus,
            active_turn_id: live.activeTurnId,
          },
        };
      },
      create_session: async (args, context) => {
        const endpointId = projectEndpoint(args.endpoint);
        assertSessionCreationOrder(context.operationSequence, args.nickname, endpointId);
        const mappingId = `mapping_${randomUUID()}`;
        context.checkpoint({ endpoint: endpointId, mappingId, dispatchStarted: false });
        return endpointManager.withWorkLease(endpointId, "session-mutation", async (_endpoint, lease) => {
          // The owner's standing rules, copied into the new project before the worker ever opens it.
          // Read FIRST, before the project directory exists: an unreadable `rules_file` then fails
          // creation with nothing to clean up, and the retry reads the same way instead of finding
          // the directory already there and skipping the copy. Only Cursor endpoints copy one.
          const endpointDefinition = endpointCatalog.definitions().find((definition) => definition.id === endpointId);
          const projectRules = await readEndpointProjectRules(endpointDefinition, config.userHome);
          const project = await workspaceRouter.prepareCreate(endpointId, args.nickname, args.project_dir, lease);
          // Into every project, the owner's own checkouts included: the copy lands in
          // `.cursor/rules/`, which is additive, so a project keeps its own `AGENTS.md` and its own
          // rules and gains one more file beside them. A rule already under that name is the
          // project's and is never replaced, and the copy is hidden from that checkout's git --
          // locally, never pushed. Before dispatch on purpose: Cursor reads its rules when the
          // session opens, so a copy made afterwards would miss the first turn.
          if (projectRules !== undefined) {
            const written = await writeProjectRules({ projectDir: project.path, rules: projectRules });
            // Say so when the worker did not get the owner's rules after all: a DIFFERENT rule was
            // already there, which is the project's own and wins, correctly and silently -- and
            // silence is the failure this feature exists to end. An identical file is a project a
            // previous worker already furnished and warns about nothing, or the operator learns to
            // skip the warning. `reason` carries no path: safeToken prints anything with a slash or
            // a capital as `unknown`.
            if (written.outcome === "project-rule-wins") {
              reportOperationalSafely(report, { level: "warn", code: "cursor_rules_not_copied", endpoint: endpointId, reason: "rule_already_present" });
            }
            // Politeness failing is not worth failing a session over, but it is worth knowing: the
            // copy will show as untracked in the owner's checkout until they ignore it themselves.
            if (written.exclude === "failed") {
              reportOperationalSafely(report, { level: "warn", code: "cursor_rules_not_ignored", endpoint: endpointId, reason: "git_exclude_unwritable" });
            }
          }
          const workspaceReceipt = projectWorkspaceReceipt(project);
          let dispatchStarted = false;
          let settingsObservationSequence: number | undefined;
          context.checkpoint({ endpoint: endpointId, mappingId, ...workspaceReceipt, dispatchStarted });
          const settings = await lifecycle.create(args.nickname, endpointId, project, context.operationId, (thread, currentSettings) => {
            settingsObservationSequence = dashboardStore.allocateObservationSequence();
            context.checkpoint({ endpoint: endpointId, mappingId, ...workspaceReceipt, dispatchStarted, threadId: thread.id, currentSettings, settingsObservationSequence });
            hydrateThreadOrder(endpointId, thread);
          }, () => {
            dispatchStarted = true;
            context.checkpoint({ endpoint: endpointId, mappingId, ...workspaceReceipt, dispatchStarted });
          }, mappingId, lease, () => {
            // The worker exists and works, but its thread has no rollout yet, so a reconcile before
            // its first turn will read it as unrestorable and remove it. Say so rather than let it
            // vanish quietly the way it did twice before.
            reportOperationalSafely(report, { level: "warn", code: "worker_thread_not_materialized", endpoint: endpointId, reason: "name_set_failed" });
          });
          dashboardStore.markDirty();
          observeCurrentSettings(args.nickname, settings, Date.now(), settingsObservationSequence);
          await renderDashboardSafely();
          const mapping = registry.get(args.nickname);
          if (!mapping || mapping.mapping_id !== mappingId) throw new AppError("OPERATION_UNCERTAIN", "created session mapping was not committed");
          // A session that has just been created has no projection: the resume loop ran before it
          // existed, no turn has happened, and nothing has been set. Without this the panel shows
          // a brand new worker as unknown -- which is the first thing anyone looks at -- until its
          // first turn. Backgrounded after the result, like every other refresh.
          refreshOptionProjectionFor(endpointId);
          return { nickname: args.nickname, mapping_id: mapping.mapping_id };
        });
      },
      adopt_session: async (args, context) => {
        const endpointId = projectEndpoint(args.endpoint);
        assertSessionCreationOrder(context.operationSequence, args.nickname, endpointId, args.thread_id);
        const mappingId = `mapping_${randomUUID()}`;
        const settingsObservationSequence = dashboardStore.allocateObservationSequence();
        context.checkpoint({
          endpoint: endpointId,
          threadId: args.thread_id,
          mappingId,
          settingsObservationSequence,
        });
        let observedSettings: ReturnType<typeof currentSessionSettings> | undefined;
        try {
          const adoptedSettings = await lifecycle.adopt(
            args.nickname,
            endpointId,
            args.thread_id,
            (thread, settings) => {
              hydrateThreadOrder(endpointId, thread);
              if (hasCurrentSessionSettings(settings)) {
                context.checkpoint({
                  endpoint: endpointId,
                  threadId: args.thread_id,
                  mappingId,
                  currentSettings: settings,
                  settingsObservationSequence,
                });
              }
            },
            mappingId,
            undefined,
            args.cwd,
          );
          // A provider that does not keep settings itself keeps them here, per mapping, so a
          // re-adopted worker would otherwise run on the endpoint default from its next turn.
          if (!providerRegistry.require(endpointId).capabilities.settingsPersistNatively) {
            const previous = managedEpochs.previousMapping(endpointId, args.thread_id, mappingId);
            if (previous !== undefined) sessionControls.inherit(endpointId, args.thread_id, previous, mappingId);
          }
          if (hasCurrentSessionSettings(adoptedSettings)) observedSettings = adoptedSettings;
        } finally {
          flushDeferredWorkerNativeRefreshes(args.nickname);
        }
        if (observedSettings) {
          observeCurrentSettings(
            args.nickname,
            observedSettings,
            Date.now(),
            settingsObservationSequence,
          );
        }
        dashboardStore.markDirty();
        await renderDashboardSafely();
        const mapping = registry.get(args.nickname);
        if (!mapping || mapping.mapping_id !== mappingId) throw new AppError("OPERATION_UNCERTAIN", "adopted session mapping was not committed");
        // Same as create: an adopted session is new to the registry, so nothing has projected it.
        refreshOptionProjectionFor(endpointId);
        return { nickname: args.nickname, mapping_id: mapping.mapping_id };
      },
      rename_session: async (args, context) => {
        const session = registry.get(args.old_nickname);
        if (!session) throw new AppError("UNKNOWN_SESSION", `unknown session: ${args.old_nickname}`);
        context.checkpoint({ nickname: args.old_nickname, ...session });
        await lifecycle.rename(args.old_nickname, args.new_nickname);
        await reconcileDashboard();
        return { nickname: args.new_nickname, mapping_id: session.mapping_id };
      },
      unadopt_session: async (args, context) => {
        const session = registry.get(args.nickname);
        if (!session) throw new AppError("UNKNOWN_SESSION", `unknown session: ${args.nickname}`);
        context.checkpoint({ nickname: args.nickname, ...session, step: "prepared" });
        const released = await lifecycle.unadopt(args.nickname, (checkpoint) => context.checkpoint(checkpoint), undefined, args.force === true);
        await reconcileDashboard();
        // Reported, not buried: released against an unreachable host means idleness was never
        // proven, the remote subscription is still there, and any turn still running will have its
        // answer discarded. The assistant can only say so if it is told. `forced` says the same
        // thing about a REACHABLE host whose session state could not be read -- the caller chose
        // to stop asking, so the answer must not read like a clean release.
        // `idleness_proven` rides BOTH, because both prove it exactly as little. Emitting it only
        // on the forced branch let its absence on an unreachable release read as "proven".
        return {
          nickname: args.nickname, mapping_id: session.mapping_id,
          ...(released.endpointUnreachable ? { endpoint_unreachable: true } : {}),
          ...(released.forced ? { forced: true } : {}),
          ...(released.endpointUnreachable || released.forced ? { idleness_proven: false } : {}),
        };
      },
      archive_session: async (args, context) => {
        const session = registry.get(args.nickname);
        if (!session) throw new AppError("UNKNOWN_SESSION", `unknown session: ${args.nickname}`);
        context.checkpoint({ nickname: args.nickname, ...session, step: "prepared" });
        await lifecycle.archive(args.nickname, (checkpoint) => context.checkpoint(checkpoint));
        await reconcileDashboard();
        return { nickname: args.nickname, mapping_id: session.mapping_id };
      },
      send_to_session: async (args, context) => {
        const worker = registry.get(args.nickname);
        if (!worker) throw new AppError("UNKNOWN_SESSION", `unknown session: ${args.nickname}`);
        const pendingSettings = args.mode === "start" ? sessionControls.settings(worker.endpoint, worker.thread_id, worker.mapping_id) : undefined;
        const settingsObservationSequence = pendingSettings && (Object.hasOwn(pendingSettings, "model") || Object.hasOwn(pendingSettings, "effort"))
          ? dashboardStore.allocateObservationSequence()
          : undefined;
        if (args.mode === "start") {
          context.checkpoint({ pendingSettings, ...(settingsObservationSequence === undefined ? {} : { settingsObservationSequence }) });
        }
        // Asked before any attachment hold is retained. This throws for an endpoint that cannot
        // be resolved, and a throw between the retain and the `try` below would leak the holds:
        // the catch that releases them only covers `sessions.send` itself, and
        // `isProvenSendNoEffect` does not count ENDPOINT_UNAVAILABLE — nor should it, since the
        // same code can come from `pool.request` losing the transport AFTER the runtime accepted
        // the turn, which proves nothing about dispatch. Releasing holds there would be a
        // use-after-release traded for a leak.
        const needsBaselineTurn = providerRegistry.require(worker.endpoint).capabilities.recoveryNeedsBaselineTurn;
        const resolvedAttachments: Array<{ contextId: string; attachmentId: FileHandleId }> = (args.attachment_ids as string[])
          .map((id) => attemptScope.resolveAttachment(context.attemptId, id));
        const holds = resolvedAttachments.map((attachment, index) => ({
          ...attachment,
          id: sendAttachmentHoldId(context.effectiveSourceContextId, context.attemptId, context.callId, index),
        }));
        for (const hold of holds) attachments.retainForOperation(hold.id, hold.contextId, [hold.attachmentId]);
        let result: Awaited<ReturnType<SessionService["send"]>>;
        try {
          result = await sessions.send(args.nickname, args.content, {
            mode: args.mode,
            clientUserMessageId: `${context.effectiveSourceContextId}:${context.callId}`,
            captureBaselineTurn: args.mode === "start" && needsBaselineTurn,
            prepareInput: async ({ session, projectRoot, lease }) => {
              if (!lease) throw new AppError("ENDPOINT_UNAVAILABLE", "worker endpoint lease is unavailable");
              const files = await Promise.all(resolvedAttachments.map((attachment) => workerFiles.toWorkerInput({
                lease,
                mapping: session,
                projectRoot,
                scopeId: attachment.contextId,
                attachmentId: attachment.attachmentId,
              })));
              return [...(args.content.length > 0 ? [{ type: "text", text: args.content, text_elements: [] }] : []), ...files];
            },
            onBeforeNativeDispatch: ({ session, mode, activeTurnId, baselineTurnId }) => {
              if (mode === "steer") {
                context.checkpoint({ turnId: activeTurnId });
                return;
              }
              context.checkpoint({
                pendingSettings,
                ...(settingsObservationSequence === undefined ? {} : { settingsObservationSequence }),
                ...(baselineTurnId === undefined ? {} : { baselineTurnId }),
                capacityHint: {
                  phase: "provisional-start", endpoint: session.endpoint, threadId: session.thread_id,
                  mappingId: session.mapping_id, clientUserMessageId: `${context.effectiveSourceContextId}:${context.callId}`,
                  ...(baselineTurnId === undefined ? {} : { baselineTurnId }),
                },
              });
            },
            // Recorded for a steer as well as a start. A steer joins a turn already running, so
            // QiYan owns only part of it -- but it is still the one supervising, and gating this
            // on `start` meant a steered turn settled with nothing to wake it: indistinguishable
            // from a message the owner sent directly, which is the one case that must stay
            // silent. QiYan then had to reason about why a completion it was waiting for never
            // arrived.
            //
            // CONSEQUENCE, because it looks like a bug otherwise: on a provider whose steer
            // FOLDS INTO the running turn (Cursor), this record is a no-op -- the turn already
            // has a supervisor, and `record` leaves the first operation owning it. So the
            // steering operation ends up with NO delegated-turn row and nothing ever wakes it.
            // That is correct and deliberate. Its tool call already returned when the steer was
            // accepted, one turn produces one answer, and the owner route is a singleton, so the
            // answer reaches the owner through the first operation's wake whichever context
            // asked. Do NOT "fix" the missing row by giving the steer one: that puts two
            // supervisors on one answer, which is the thing the table's primary key prevents.
            onTurnAccepted: ({ session, turnId }: { session: RegistrySession; turnId: string }) => {
              assistantDelegatedTurns.record({
                endpointId: session.endpoint,
                threadId: session.thread_id,
                turnId,
                mappingId: session.mapping_id,
                operationId: context.operationId,
                createdAt: Date.now(),
              });
            },
            ...(pendingSettings ? { settings: pendingSettings } : {}),
          });
        } catch (error) {
          if (isProvenSendNoEffect(error)) for (const hold of holds) attachments.releaseOperation(hold.id);
          throw error;
        }
        if (holds.length > 0) {
          for (const hold of holds) {
            if (result.terminal) attachments.releaseOperation(hold.id);
            else attachments.transferOperationToTurn(hold.id, worker.endpoint, worker.thread_id, result.turnId);
          }
        }
        observeLastSent(args.nickname, args, result, context.operationSequence);
        if (result.appliedSettings) observeCurrentSettings(args.nickname, result.appliedSettings, Date.now(), settingsObservationSequence);
        dashboardStore.markDirty();
        await renderDashboardSafely();
        return result;
      },
      read_worker_message: async (args) => {
        const session = registry.get(args.nickname);
        if (!session) throw new Error(`unknown session: ${args.nickname}`);
        const message = finals.getById(args.message_id);
        if (!message || message.endpointId !== session.endpoint || message.threadId !== session.thread_id) throw new Error("worker message does not belong to that nickname");
        return message;
      },
      inspect_worker_conversation: async (args, context) => {
        const signal = context.signal ?? new AbortController().signal;
        return readWorkerMessages({
          resolveSession: (nickname) => registry.get(nickname),
          readTurns: readWorkerTurns,
          writeResultFile: (value) => assistantToolResults.write(value),
        }, args, signal);
      },
      collect_messages: async (args, context) => args.direct
        ? sessions.collect(args.nickname, args.count, {
          direct: true,
          binding: assistantAttemptBinding(context.attemptId),
          deliveryKey: context.operationId,
          onSelected: (messageIds) => context.checkpoint({ messageIds }),
        })
        : sessions.collect(args.nickname, args.count),
      interrupt_session: async (args, context) => {
        if (args.nickname === "assistant") throw new AppError("UNSUPPORTED_CAPABILITY", "the assistant cannot interrupt its own active tool turn");
        const outcome = await sessions.interrupt(args.nickname, args.turn_id, {
          onBeforeNativeDispatch: (resolvedTurnId) => context.checkpoint({ turnId: resolvedTurnId }),
          // No turn id to checkpoint when the session is busy with work that belongs to no
          // turn. Record that this is what was dispatched, so recovery after a crash can
          // settle the operation instead of leaving it unresolved forever — an unresolved
          // operation is itself what blocks the restart this interrupt was clearing the way for.
          onBeforeBackgroundStop: () => context.checkpoint({ backgroundStop: true }),
        });
        dashboardStore.markDirty();
        await renderDashboardSafely();
        return typeof outcome === "string"
          ? { interrupted: true, turnId: outcome }
          : { interrupted: true, stoppedBackgroundWork: outcome.stoppedBackgroundWork };
      },
      compact_session: async (args, context) => {
        if (args.nickname === "assistant") {
          const identity = registry.snapshot().assistant;
          const notice = systemNoticeForAttempt(context.attemptId, "assistant session compacted");
          assistantPostTurnActions.schedule(context.operationId, "compact", {
            endpointId: identity.endpoint,
            threadId: identity.thread_id,
            ...(notice ? { notice } : {}),
          });
          return { scheduled: true, actionId: context.operationId };
        }
        const result = await sessions.compact(args.nickname, {
          onBeforeNativeDispatch: (evidence) => context.checkpoint(evidence),
          compactionJoinsLastTurn: (endpointId) => providerRegistry.require(endpointId).capabilities.compactionJoinsLastTurn,
        });
        const body = `${args.nickname} session compacted`;
        recordCompletedSystemAction(
          deliveries, context.operationId, systemNoticeForAttempt(context.attemptId, body),
        );
        return { nickname: args.nickname, ...result };
      },
      list_models: async (args) => sessions.models(args.endpoint === assistantEndpoint.id ? assistantEndpoint.id : projectEndpoint(args.endpoint)),
      disconnect_endpoint: async (args, context) => {
        const endpointId = projectEndpoint(args.endpoint);
        if (await settleEndpointLifecycleOrder(
          context.operationSequence, endpointId, "disconnect_endpoint", context.signal, args.force,
        ) === "satisfied") return { endpoint: endpointId, state: "disconnected" };
        const stopping = lifecycleIdentityWatch();
        let outcome: EndpointLifecycleOutcome;
        try {
          outcome = await endpointManager.disconnect(
            endpointId,
            (checkpoint) => { stopping.observe(checkpoint); context.checkpoint({ endpoint: endpointId, ...(checkpoint as object) }); },
            args.force,
          );
        } catch (error) {
          // A disconnect has no "completed" answer to find -- there is no replacement that would
          // mean the work is done -- so either the endpoint was looked at and settles the row, or
          // the row stays recoverable and the original error travels as it always did.
          const decided = await decideLifecycleFailure(endpointManager, "disconnect", endpointId, stopping, error);
          throw decided === undefined ? error : decided;
        }
        return { endpoint: endpointId, state: "disconnected", ...forcedLifecycleReport(outcome) };
      },
      // Re-enters recovery for an endpoint's managed sessions without stopping its runtime. This
      // is the same path an automatic reconnect takes, and it is deliberately NOT an endpoint
      // lifecycle operation: the idle proof exists to protect an in-flight turn from a runtime
      // being stopped, and nothing here stops one. Only the destructive verbs were reachable
      // before, so a session parked behind a stale remote lock could only be answered with a
      // restart -- which interrupts live work and does not clear the lock.
      recover_endpoint: async (args) => {
        const endpointId = projectEndpoint(args.endpoint);
        let state: "recovered" | "unreachable" | "superseded" = "recovered";
        try {
          await recoverProjectEndpoint(endpointId);
        } catch (error) {
          // An unreachable endpoint is the most likely reason to call this, so it has to be an
          // answer rather than OPERATION_UNCERTAIN. Nothing here is left half-done and retrying
          // is idempotent, so reporting uncertainty would strand a row describing a call that
          // provably finished -- and tell the caller to wait rather than to look at the host.
          if (!(error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE")) throw error;
          // The same code covers conditions that mean the opposite of unreachable: a generation
          // that moved because the endpoint reconnected mid-recovery, and a gate refusing while
          // something else drains or disconnects it. Reporting those as unreachable sends the
          // caller to the host when the answer is "call it again" or "you disconnected it" --
          // the same misdirection this catch exists to remove, one step further along.
          state = isRecoveryEndpointReady(endpointId) ? "superseded" : "unreachable";
        }
        // Reads the view recovery just refreshed instead of a live status per session: status()
        // goes through ensureReady and a goal read, so on an endpoint that dropped again it pays
        // a connect timeout per worker. Reports the resulting state rather than that the call
        // returned, because recovery can complete with a session still unavailable.
        const recovered: Record<string, unknown> = {};
        for (const [nickname, session] of Object.entries(registry.managedSnapshot().sessions)) {
          if (session.endpoint !== endpointId) continue;
          const view = nativeSessions.view({
            endpointId, threadId: session.thread_id, mappingId: session.mapping_id,
          });
          recovered[nickname] = {
            native_status: view?.status ?? null,
            availability: view?.availability ?? null,
          };
        }
        return { endpoint: endpointId, state, sessions: recovered };
      },
      restart_endpoint: async (args, context) => {
        if (args.endpoint === assistantEndpoint.id) {
          const runtimeIdentity = await assistantEndpoint.runtimeIdentity();
          if (!runtimeIdentity) throw new AppError("OPERATION_CONFLICT", "assistant runtime identity is unavailable");
          const notice = systemNoticeForAttempt(context.attemptId, "assistant app-server restarted");
          assistantPostTurnActions.schedule(context.operationId, "restart", {
            endpointId: assistantEndpoint.id,
            runtimeIdentity,
            ...(notice ? { notice } : {}),
          });
          return { scheduled: true, actionId: context.operationId, endpoint: assistantEndpoint.id };
        }
        const endpointId = projectEndpoint(args.endpoint);
        if (await settleEndpointLifecycleOrder(
          context.operationSequence, endpointId, "restart_endpoint", context.signal, args.force,
        ) === "satisfied") return { endpoint: endpointId, state: "ready" };
        // Daemonless (Claude) endpoints go through the same restart flow; the manager skips the
        // runtime-identity drain/shutdown for them (see EndpointManager.shutdownTarget).
        const stopping = lifecycleIdentityWatch();
        let outcome: EndpointLifecycleOutcome;
        let completedAfterError: string | undefined;
        try {
          outcome = await endpointManager.restart(
            endpointId,
            (checkpoint) => { stopping.observe(checkpoint); context.checkpoint({ endpoint: endpointId, ...(checkpoint as object) }); },
            args.force,
          );
        } catch (error) {
          const decided = await decideLifecycleFailure(endpointManager, "restart", endpointId, stopping, error);
          if (decided !== "completed") throw decided === undefined ? error : decided;
          // The stop and the start both landed, so the restart did the thing it exists to do and
          // the throw came after them -- typically from the ledger write that follows. The forced
          // account (what was destroyed, which turns were interrupted) cannot be recovered here
          // because it travelled with the error rather than with a result; it survives as the
          // prose `withDestroySpend` appended to the message, not as structured fields.
          outcome = {};
          completedAfterError = error instanceof Error ? error.message : String(error);
        }
        // The restart is done and the endpoint is running a new runtime. Session recovery is a
        // separate thing that can fail on its own, and letting its failure poison this result
        // reported a completed restart as uncertain -- which leaves the row fencing the next
        // restart on an endpoint that is, in fact, already fine.
        const restored = await resumeManagedEndpointSafely(endpointId);
        prepareToolSystemNotice(context.operationId, context.attemptId, restored.ok
          ? `endpoint ${endpointId} restarted`
          : `endpoint ${endpointId} restarted; session recovery failed: ${restored.reason}`);
        return {
          endpoint: endpointId,
          state: "ready",
          sessions_restored: restored.ok,
          ...(restored.ok ? {} : { sessions_restored_error: restored.reason }),
          ...(completedAfterError === undefined ? {} : { completed_after_error: completedAfterError }),
          ...forcedLifecycleReport(outcome),
        };
      },
      set_session_model: async (args, context) => {
        assertSettingsSettable(args.nickname, "model");
        // Plan, CHECKPOINT, then write. The drop is destructive, so after a crash the store
        // cannot say what was removed: a recovered notice built from the store would name
        // nothing while the live one named `effort`. The receipt is the durable record both are
        // built from.
        const identity = args.nickname === "assistant"
          ? (() => { const it = registry.snapshot().assistant; return { endpoint: it.endpoint, thread_id: it.thread_id, mapping_id: assistantMappingId }; })()
          : undefined;
        const dropped = identity
          ? await sessions.planModelChange(identity.endpoint, identity.thread_id, identity.mapping_id, args.model)
          : await sessions.planModelChangeFor(args.nickname, args.model);
        context.checkpoint({ dropped });
        if (identity) sessions.commitModelChange(identity.endpoint, identity.thread_id, identity.mapping_id, args.model, dropped);
        else {
          sessions.commitModelChangeFor(args.nickname, args.model, dropped);
          dashboardStore.markDirty();
          await renderDashboardSafely();
        }
        const body = modelChangeNotice(args.nickname, args.model, dropped);
        prepareToolSystemNotice(context.operationId, context.attemptId, body);
        // A display concern, backgrounded AFTER the notice. Awaiting it here would put a
        // catalogue fetch inside the durable-operation wrapper, where a throw becomes
        // OPERATION_UNCERTAIN for a write that definitely committed.
        refreshOptionProjectionFor(identity?.endpoint ?? registry.get(args.nickname)?.endpoint);
        return { pending: true, dropped };
      },
      set_reasoning_effort: async (args, context) => {
        assertReasoningEffortSupported(args.nickname);
        // Resolve, CHECKPOINT, then write. The checkpoint has to precede the write: it is what
        // the recovery proof compares the store against, and a crash between a write of `low`
        // and a receipt still saying `medium` would make a setting that committed read as
        // having had no effect.
        const identity = args.nickname === "assistant"
          ? (() => { const it = registry.snapshot().assistant; return { endpoint: it.endpoint, thread_id: it.thread_id, mapping_id: assistantMappingId }; })()
          : undefined;
        const resolved = identity
          ? await sessions.resolveEffortForIdentity(identity.endpoint, identity.thread_id, identity.mapping_id, args.effort)
          : await sessions.resolveEffort(args.nickname, args.effort);
        context.checkpoint({ resolved });
        if (identity) sessions.commitEffortForIdentity(identity.endpoint, identity.thread_id, identity.mapping_id, resolved);
        else {
          sessions.commitEffort(args.nickname, resolved);
          dashboardStore.markDirty();
          await renderDashboardSafely();
        }
        // The notice names what will actually run. Reporting `medium` while running `low` -- the
        // case on a model that offers neither -- is the kind of confident wrong answer this
        // codebase refuses elsewhere.
        const body = resolved === args.effort
          ? `${args.nickname} will use reasoning effort ${args.effort} on its next turn`
          : `${args.nickname} will use reasoning effort ${resolved} on its next turn (${args.effort} is not offered by its model)`;
        prepareToolSystemNotice(context.operationId, context.attemptId, body);
        refreshOptionProjectionFor(identity?.endpoint ?? registry.get(args.nickname)?.endpoint);
        return { pending: true, resolved };
      },
      get_options: async (args) => {
        const identity = args.nickname === "assistant"
          ? (() => { const it = registry.snapshot().assistant; return { endpoint: it.endpoint, thread_id: it.thread_id, mapping_id: assistantMappingId }; })()
          : undefined;
        const options = identity
          ? await sessions.optionsForIdentity(identity.endpoint, identity.thread_id, identity.mapping_id, args.option)
          : await sessions.options(args.nickname, args.option);
        return { options };
      },
      set_option: async (args, context) => {
        // `model` and `effort` keep their own tools and their own proofs. Routing them through
        // here would give one setting two write paths and two proof branches.
        if (args.option === "model") return await actionOf("set_session_model")({ nickname: args.nickname, model: args.value }, context);
        if (args.option === "effort") return await actionOf("set_reasoning_effort")({ nickname: args.nickname, effort: args.value }, context);
        assertSettingsSettable(args.nickname, args.option);
        const identity = args.nickname === "assistant"
          ? (() => { const it = registry.snapshot().assistant; return { endpoint: it.endpoint, thread_id: it.thread_id, mapping_id: assistantMappingId }; })()
          : undefined;
        let view;
        if (identity) view = await sessions.setOptionForIdentity(identity.endpoint, identity.thread_id, identity.mapping_id, args.option, args.value);
        else {
          view = await sessions.setOption(args.nickname, args.option, args.value);
          dashboardStore.markDirty();
          await renderDashboardSafely();
        }
        // A value that moves the provider to a higher billing tier says so in the notice. On
        // Cursor, `context_len: 1m` is max mode, and the owner reading "will use context_len 1m"
        // has no way to tell that from a free size change.
        const costs = (view.maxModeValues ?? []).includes(args.value);
        const body = `${args.nickname} will use ${args.option} ${args.value} on its next turn`
          + (costs ? ` -- ${args.value} is max mode, which is billed at a higher rate` : "");
        prepareToolSystemNotice(context.operationId, context.attemptId, body);
        refreshOptionProjectionFor(identity?.endpoint ?? registry.get(args.nickname)?.endpoint);
        return { pending: true };
      },
      get_goal: async (args) => {
        const result = await sessions.getGoal(args.nickname);
        observeGoal(args.nickname, result);
        await renderDashboardSafely();
        return result;
      },
      set_goal: async (args, context) => {
        await recordPriorGoal(args.nickname, context);
        const result = await sessions.setGoal(
          args.nickname,
          args.objective,
          args.token_budget,
          () => armGoalControl(args.nickname),
          () => setGoalControlled(args.nickname, false),
        );
        observeGoal(args.nickname, result);
        await renderDashboardSafely();
        return result;
      },
      pause_goal: async (args) => {
        const result = await sessions.pauseGoal(args.nickname);
        setGoalControlled(args.nickname, false);
        observeGoal(args.nickname, result);
        await renderDashboardSafely();
        return result;
      },
      resume_goal: async (args, context) => {
        await recordPriorGoal(args.nickname, context);
        const result = await sessions.resumeGoal(
          args.nickname,
          () => armGoalControl(args.nickname),
          () => setGoalControlled(args.nickname, false),
        );
        observeGoal(args.nickname, result);
        await renderDashboardSafely();
        return result;
      },
      cancel_goal: async (args, context) => {
        // A restated-goal provider ends a goal by PROMPT, and that prompt runs as -- or steers
        // into -- the very turn this would interrupt. Interrupting it can cut the cancel off
        // before the model acts, leaving the goal active and armed for the restart resume. The
        // two are asked for separately: cancel, then interrupt once the goal reads complete.
        if (args.interrupt_active_turn) {
          const session = registry.get(args.nickname);
          if (session && providerRegistry.describe(session.endpoint)?.capabilities.goalObjectiveRestated === true) {
            throw new AppError("UNSUPPORTED_CAPABILITY",
              "this worker's goal is cancelled by a prompt the interrupt would cut off; cancel the goal, then interrupt once get_goal reads complete");
          }
        }
        // Which goal this cancel is for, so a restart that finds it still active and the cancel
        // unresolved holds back exactly that goal's resume -- see `hasUnresolvedGoalCancel`.
        await recordPriorGoal(args.nickname, context);
        await sessions.refreshNativeState(args.nickname);
        let turnId: string | null = null;
        try { turnId = sessions.activeTurnId(args.nickname); }
        catch (error) { if (!(error instanceof AppError && error.code === "SESSION_IDLE")) throw error; }
        if (args.interrupt_active_turn) context.checkpoint({ turnId });
        const result = await sessions.cancelGoal(args.nickname);
        await sessions.refreshNativeState(args.nickname);
        let activeAfterClear: string | undefined;
        try { activeAfterClear = sessions.activeTurnId(args.nickname); }
        catch (error) { if (!(error instanceof AppError && error.code === "SESSION_IDLE")) throw error; }
        if (args.interrupt_active_turn && activeAfterClear && activeAfterClear !== turnId) {
          turnId = activeAfterClear;
          context.checkpoint({ turnId });
        }
        setGoalControlled(args.nickname, false);
        if (await interruptCancelledGoalTurn(args.interrupt_active_turn, turnId, async (currentTurnId) => {
          try { await sessions.interrupt(args.nickname, currentTurnId); }
          catch (error) { if (!(error instanceof AppError && error.code === "SESSION_IDLE")) throw error; }
        })) {
        }
        observeGoal(args.nickname, result);
        dashboardStore.markDirty();
        await renderDashboardSafely();
        return result;
      },
      update_session_notes: async (args, context) => {
        const { nickname, ...patch } = args;
        let result;
        try { result = dashboardStore.updateNotes(dashboardIdentity(nickname), context.operationId, patch, Date.now()); }
        catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError("OPERATION_CONFLICT", "manager note update was not committed");
        }
        await renderDashboardSafely();
        return result;
      },
      ...createChatOutputActions({
        deliveries,
        attachments,
        prepareAttachment: prepareChatAttachment,
        binding: assistantAttemptBinding,
      }),
      get_chat_history: createChatHistoryAction(
        () => chatRegistry,
        assistantAttemptBinding,
        (value) => assistantToolResults.write(value),
      ),
      search_slack: createSlackSearchAction(
        () => requireSlackContext(),
        (value) => assistantToolResults.write(value),
      ),
      get_slack_mentions: async (args) => requireSlackContext().mentions(args.date_from),
    };
    return built;
  }

  function queueStartupWarnings(): void {
    for (const [index, warning] of registry.warnings().entries()) {
      deliveries.prepare({ id: `registry-startup-warning:${index}`, kind: "system_warning", binding: currentOwnerBinding(), body: `[system] ${warning}`, mandatory: true });
    }
    for (const [index, warning] of assistantWarnings.entries()) {
      deliveries.prepare({ id: `assistant-workspace-warning:${index}`, kind: "system_warning", binding: currentOwnerBinding(), body: `[system] ${warning}`, mandatory: true });
    }
    const accessWarning = assistantAccessWarning(config.assistantSandboxMode);
    if (accessWarning) deliveries.prepare({
      id: "assistant-full-access-warning",
      kind: "system_warning",
      binding: currentOwnerBinding(),
      body: `[system] ${accessWarning}`,
      mandatory: true,
    });
  }

  function currentOwnerBinding(): ConversationBinding { return ownerRoutes.current(); }

  function assistantAttemptBinding(attemptId: string): ConversationBinding {
    const row = db.prepare(`SELECT adapter_id, conversation_key, destination_json, native_reply_json
      FROM assistant_attempts WHERE id = ?`).get(attemptId) as Record<string, unknown> | undefined;
    if (!row?.adapter_id || !row.conversation_key || !row.destination_json) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "destinationless internal assistant work cannot send chat output");
    }
    return {
      adapterId: String(row.adapter_id),
      conversationKey: String(row.conversation_key),
      destination: JSON.parse(String(row.destination_json)),
      ...(row.native_reply_json ? { reply: JSON.parse(String(row.native_reply_json)) } : {}),
    };
  }

  function systemNoticeForAttempt(attemptId: string, body: string): { binding: ConversationBinding; body: string } | undefined {
    try { return { binding: assistantAttemptBinding(attemptId), body: `[system] ${body}` }; }
    catch (error) {
      if (error instanceof AppError && error.code === "UNSUPPORTED_CAPABILITY") return undefined;
      throw error;
    }
  }

  // What a lifecycle action spent, flattened into the tool result. `destroyed_identity` appears for
  // an unforced SSH stop too -- that one also destroys a runtime, having first proven it, and the
  // helper reports the same fact either way. `interrupted_turns` is forced-only, because an
  // unforced action never proceeds over a turn in flight.
  function forcedLifecycleReport(outcome: EndpointLifecycleOutcome): Record<string, unknown> {
    return {
      ...(outcome.destroyed ? {
        destroyed_identity: outcome.destroyed.destroyedIdentity,
        ...(outcome.destroyed.survivors === undefined ? {} : { survivors: outcome.destroyed.survivors }),
        ...(outcome.destroyed.serverSurvived ? { server_survived: true } : {}),
      } : {}),
      ...(outcome.interruptedTurns ? { interrupted_turns: outcome.interruptedTurns } : {}),
    };
  }

  function resumeManagedEndpointSafely(endpointId: string): Promise<SessionRecoveryOutcome> {
    return settleSessionRecovery(() => resumeManagedEndpoint(endpointId, true), (_reason, error) => reportOperationalSafely(report, {
      level: "warn", code: "background_task_failed", component: "restart_session_recovery", endpoint: endpointId,
      reason: describeAttemptFailure(error).token,
    }));
  }

  function prepareToolSystemNotice(operationId: string, attemptId: string, body: string): void {
    const notice = systemNoticeForAttempt(attemptId, body);
    if (!notice) return;
    deliveries.prepare({ id: `tool-system:${operationId}`, kind: "system_notice", ...notice, mandatory: true });
  }

  function completeDeferredSystemNotices(action: { id: string; payload: Record<string, unknown> }): void {
    const notice = action.payload.notice as { binding?: ConversationBinding; body?: string } | undefined;
    if (notice?.binding && typeof notice.body === "string") {
      recordCompletedSystemAction(
        deliveries,
        action.id,
        { binding: notice.binding, body: notice.body },
      );
    }
  }

  function assistantSessionSummary() {
    const identity = registry.snapshot().assistant;
    const pending = sessionControls.settings(identity.endpoint, identity.thread_id, assistantMappingId);
    const native = nativeSessions.view({ endpointId: identity.endpoint, threadId: identity.thread_id, mappingId: assistantMappingId });
    return {
      nickname: "assistant",
      mappingId: assistantMappingId,
      endpoint: identity.endpoint,
      provider: "codex" as const,
      projectDir: identity.project_dir,
      lifecycleState: "managed",
      nativeStatus: native?.availability === "ready" ? native.status : null,
      activeTurnId: native?.availability === "ready" ? native.activeTurnId : null,
      model: pending.model ?? assistantCurrentSettings.model ?? null,
      effort: pending.effort ?? assistantCurrentSettings.effort ?? null,
      host: localHostName,
      goal: null,
    };
  }

  async function refreshAssistantNativeState(expectedLifecycleRevision?: number): Promise<void> {
    const identity = registry.snapshot().assistant;
    const generation = pool.endpointGeneration(identity.endpoint).generation;
    const nativeIdentity = { endpointId: identity.endpoint, threadId: identity.thread_id, mappingId: assistantMappingId };
    const existing = nativeSessions.view(nativeIdentity);
    if (!existing || existing.endpointGeneration !== generation || existing.availability !== "ready") {
      throw new AppError("ENDPOINT_UNAVAILABLE", "assistant native session state is unavailable");
    }
    await repairActiveTurnIdentity({
      native: nativeSessions,
      identity: nativeIdentity,
      endpointGeneration: generation,
      latestTurn: () => pool.historyReader(identity.endpoint).latestTurn(identity.thread_id),
      ...(expectedLifecycleRevision === undefined ? {} : { expectedLifecycleRevision }),
    });
  }

  async function assistantSessionStatus(observeNative: boolean): Promise<unknown> {
    const identity = registry.snapshot().assistant;
    if (observeNative) await refreshAssistantNativeState();
    const summary = assistantSessionSummary();
    return {
      nickname: "assistant",
      identity: { endpoint: summary.endpoint, threadId: identity.thread_id, projectDir: summary.projectDir },
      managementState: summary.lifecycleState,
      nativeStatus: summary.nativeStatus,
      activeTurnId: summary.activeTurnId,
      model: summary.model,
      effort: summary.effort,
      pendingSettings: sessionControls.settings(identity.endpoint, identity.thread_id, assistantMappingId),
      goal: null,
    };
  }

  function requireSlackContext(): SlackContextService {
    if (!slackContextService) throw new AppError("UNSUPPORTED_CAPABILITY", "Slack search is not configured");
    return slackContextService;
  }

  async function reconcileDashboard(required = false): Promise<void> {
    dashboardStore.markDirty();
    await renderDashboardSafely(required);
  }

  async function renderDashboardSafely(required = false): Promise<void> {
    try { await dashboard.renderIfDirty(); }
    catch (error) {
      queueDashboardWarning();
      if (required) throw error;
    }
  }

  function queueDashboardWarning(): void {
    if (!ownerRoutes) return;
    const state = dashboardStore.renderState();
    if (!state.lastError) return;
    deliveries.prepare({
      id: `dashboard-render-warning:${state.failureGeneration}`,
      kind: "system_warning",
      binding: currentOwnerBinding(),
      body: "[system] session dashboard rendering failed; durable state is safe and rendering will retry",
      mandatory: true,
    });
  }

  function dashboardIdentity(nickname: string): { endpointId: string; threadId: string; mappingId: string } {
    const session = registry.get(nickname);
    if (!session) throw new AppError("UNKNOWN_SESSION", `unknown session: ${nickname}`);
    return { endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id };
  }

  function observeCurrentSettings(nickname: string, settings: { model?: string; effort?: string | null }, observedAt = Date.now(), observationSequence = dashboardStore.allocateObservationSequence()): void {
    if (!Object.hasOwn(settings, "model") && !Object.hasOwn(settings, "effort")) return;
    dashboardStore.observeCurrentSettings(dashboardIdentity(nickname), { ...settings, observedAt }, observationSequence);
  }

  function observeGoal(nickname: string, response: any, observedAt = Date.now()): void {
    // A provider that bounds its own goal read reports whether the answer is authoritative.
    // "I did not find one" must never overwrite a goal the panel is already showing: that is
    // how a live goal vanished from the panel and stayed gone.
    if (response && typeof response === "object" && response.known === false) return;
    const goal = response && typeof response === "object" && "goal" in response ? response.goal : response;
    const sequence = dashboardStore.allocateObservationSequence();
    if (goal == null) {
      dashboardStore.observeGoal(dashboardIdentity(nickname), null, observedAt, sequence, observedAt);
      return;
    }
    const updatedAt = normalizeAppServerTime(goal.updatedAt, observedAt);
    dashboardStore.observeGoal(dashboardIdentity(nickname), {
      objective: String(goal.objective ?? ""),
      status: String(goal.status ?? "unknown"),
      token_budget: typeof goal.tokenBudget === "number" ? goal.tokenBudget : typeof goal.token_budget === "number" ? goal.token_budget : null,
    }, updatedAt, sequence, updatedAt);
  }

  // For a provider that restates objectives, the goal a command is about to replace, written into
  // the operation before anything is sent -- the only evidence recovery can prove the command by.
  async function recordPriorGoal(nickname: string, context: { checkpoint(receipt: unknown): void }): Promise<void> {
    const session = registry.get(nickname);
    if (!session || providerRegistry.describe(session.endpoint)?.capabilities.goalObjectiveRestated !== true) return;
    context.checkpoint(priorGoalReceipt(await sessions.getGoal(nickname)));
  }

  function setGoalControlled(nickname: string, controlled: boolean): void {
    const identity = dashboardIdentity(nickname);
    sessionControls.setGoalControlled(identity.endpointId, identity.threadId, identity.mappingId, controlled);
  }

  function armGoalControl(nickname: string): void {
    const identity = dashboardIdentity(nickname);
    sessionControls.setGoalControlled(
      identity.endpointId,
      identity.threadId,
      identity.mappingId,
      true,
      dashboardStore.allocateObservationSequence(),
    );
  }

  function hydrateThreadOrder(endpointId: string, thread: {
    id: string;
    path?: unknown;
    preview?: unknown;
    turns?: Array<{ id: string; startedAt?: number | null }>;
  }): void {
    codexRolloutLocations.observe(endpointId, thread);
    dashboardStore.hydrateTurnOrder({ endpointId, threadId: thread.id }, (thread.turns ?? []).map((turn) => ({
      id: turn.id,
      startedAt: typeof turn.startedAt === "number" && Number.isFinite(turn.startedAt) ? turn.startedAt : null,
    })));
  }

  function observeLastSent(nickname: string, args: any, result: { mode: "start" | "steer"; turnId: string }, operationSequence: number, observedAt = Date.now()): void {
    dashboardStore.observeLastSent(dashboardIdentity(nickname), {
      text: String(args.content),
      mode: result.mode,
      attachment_ids: [...args.attachment_ids],
      turn_id: result.turnId,
      at: new Date(observedAt).toISOString(),
    }, operationSequence);
  }

  function projectEndpoint(requested?: string): string {
    const endpointId = requested ?? endpoint.id;
    if (endpointId === assistantEndpoint.id) throw new AppError("UNSUPPORTED_CAPABILITY", "the assistant-only endpoint cannot host project sessions");
    return endpointId;
  }

  // Refused HERE, where the owner asked, rather than at the next turn. A provider that fixes
  // model and effort when the session is created cannot apply a later change, and accepting one
  // would report "will use model X on its next turn" for a turn that will use something else.
  function assertSettingsSettable(nickname: string, what: string): void {
    const session = registry.get(nickname);
    if (!session) return; // an unknown nickname is the caller's own error, reported downstream
    const capabilities = providerRegistry.describe(session.endpoint)?.capabilities;
    if (capabilities && !capabilities.settingsSettablePerSession) {
      throw new AppError("UNSUPPORTED_CAPABILITY",
        `${nickname} runs on a ${providerRegistry.providerId(session.endpoint)} endpoint, whose ${what} is fixed when the session is created`);
    }
  }

  // Refused HERE for the same reason, and separately: a provider can accept a new model for a
  // live session and still have nowhere to put a reasoning effort. Cursor encodes effort inside
  // the model id, so accepting one told the owner it "will use" an effort on its next turn — and
  // that turn then failed.
  function assertReasoningEffortSupported(nickname: string): void {
    assertSettingsSettable(nickname, "reasoning effort");
    const session = registry.get(nickname);
    if (!session) return;
    const capabilities = providerRegistry.describe(session.endpoint)?.capabilities;
    if (capabilities && !capabilities.settableOptions.includes("effort")) {
      throw new AppError("UNSUPPORTED_CAPABILITY",
        `${nickname} runs on a ${providerRegistry.providerId(session.endpoint)} endpoint, which has no separate reasoning effort: it is part of the model id`);
    }
  }

  function operationTargetResolver(): OperationRecoveryTargetResolver {
    return { defaultProjectEndpointId: "local", assistantEndpointId: assistantEndpoint.id, session: (nickname) => registry.get(nickname) };
  }

  function settleEndpointLifecycleOrder(
    operationSequence: number,
    endpointId: string,
    currentKind: EndpointLifecycleOperationKind,
    signal?: AbortSignal,
    force?: boolean,
  ): Promise<"proceed" | "satisfied"> {
    return settleEarlierEndpointOperations({
      operations,
      currentSequence: operationSequence,
      endpointId,
      currentKind,
      resolver: operationTargetResolver(),
      reconcile: reconcileOperations,
      isEndpointReady: isRecoveryEndpointReady,
      // Defaults to refusing: an absent manager means unknown, and isRecoveryEndpointReady
      // also degrades to false, so `?? false` would steer an unknown state into superseding.
      isAwaitingAuthentication: (id) => endpointManager?.awaitingAuthentication(id) ?? true,
      waitForTerminal: (operationId, operationSignal) => {
        if (!operationReconciler) throw new AppError("ENDPOINT_UNAVAILABLE", "operation reconciliation is not ready");
        return operationReconciler.waitForTerminal(operationId, operationSignal);
      },
      ...(signal ? { signal } : {}),
      ...(force ? { force: true } : {}),
    });
  }

  function assertSessionCreationOrder(
    operationSequence: number,
    nickname: string,
    endpointId: string,
    threadId?: string,
  ): void {
    if (!hasEarlierSessionCreation(
      operations.listRecoverable(), operationSequence, { nickname, endpointId, ...(threadId ? { threadId } : {}) }, operationTargetResolver(),
    )) return;
    throw new AppError("OPERATION_CONFLICT", `session ${nickname} has an earlier unresolved creation operation`);
  }

  function hasEndpointIdentityReferences(endpointId: string): boolean {
    return Object.values(registry.snapshot().sessions).some((session) => session.endpoint === endpointId)
      || Boolean(operations?.listRecoverable().some((operation) => recoverableCapacityHint(operation)?.endpoint === endpointId))
      || recoverableEndpointReferences().includes(endpointId)
      || recoverableActivationReferences().includes(endpointId);
  }

  function recoverableEndpointReferences(): string[] {
    if (!operations || !registry) return [];
    return recoverableOperationEndpointReferences(operations.listRecoverable(), {
      defaultProjectEndpointId: "local",
      assistantEndpointId: assistantEndpoint?.id,
      session: (nickname) => registry.get(nickname),
    }).filter((endpointId) => endpointId !== assistantEndpoint?.id);
  }

  function recoverableActivationReferences(): string[] {
    return recoverableOperationActivationReferences(operations.listRecoverable(), {
      defaultProjectEndpointId: "local",
      assistantEndpointId: assistantEndpoint.id,
      session: (nickname) => registry.get(nickname),
    }).filter((endpointId) => endpointId !== assistantEndpoint.id);
  }

  function lifecycleOwnedEndpointIds(): Set<string> {
    return new Set(recoverableLifecycleEndpointReferences(operations.listRecoverable(), {
      defaultProjectEndpointId: "local",
      assistantEndpointId: assistantEndpoint.id,
      session: (nickname) => registry.get(nickname),
    }));
  }

  function bindProjectEndpoint(target: ManagedEndpointContract, generation: number): void {
    if (projectEndpointSubscriptions.has(target.id)) offerWorkerDiscontinuity(webWorkerStream, target.id);
    for (const unsubscribe of projectEndpointSubscriptions.get(target.id) ?? []) unsubscribe();
    const previousRetry = projectReadyRetryTimers.get(target.id);
    if (previousRetry) clearTimeout(previousRetry.timer);
    projectReadyRetryTimers.delete(target.id);
    const current = () => {
      try {
        const value = endpointManager.endpointGeneration(target.id);
        return value.endpoint === target && value.generation === generation;
      } catch { return false; }
    };
    const remoteContext = remoteCandidateContexts.get(target);
    if (remoteContext) remoteContexts.set(target.id, remoteContext);
    pool.replaceEndpoint(target);
    for (const session of Object.values(registry.snapshot().sessions)) {
      if (session.endpoint === target.id && session.lifecycle_state === "managed") {
        nativeSessions.register({ endpointId: target.id, threadId: session.thread_id, mappingId: session.mapping_id }, generation);
      }
    }
    const requestReadyRecovery = (): void => {
      if (!current()) return;
      const recovery = endpointReadyBuffer?.ready(target.id);
      if (recovery) runBackground(() => recovery, (error) => {
        reportOperationalSafely(report, {
          level: "warn", code: "background_task_failed", component: "project_ready_safety",
        });
        let currentState: { generation: number; ready: boolean; automatic: boolean } | undefined;
        try {
          const value = endpointManager.endpointGeneration(target.id);
          currentState = {
            generation: value.generation,
            ready: value.endpoint.state === "ready",
            automatic: endpointManager.desiredState(target.id) === "automatic",
          };
        } catch { /* An absent generation waits for manager publication. */ }
        if (projectReadyRecoveryDisposition(error, generation, currentState) !== "retry"
          || projectReadyRetryTimers.has(target.id)) return;
        const timer = setTimeout(() => {
          const pending = projectReadyRetryTimers.get(target.id);
          if (pending?.generation !== generation) return;
          projectReadyRetryTimers.delete(target.id);
          requestReadyRecovery();
        }, 1_000);
        timer.unref?.();
        projectReadyRetryTimers.set(target.id, { generation, timer });
      });
    };
    const subscriptions = [
      target.onNotification((method, params) => {
        if (!current()) return;
        const threadId = typeof (params as { threadId?: unknown })?.threadId === "string"
          ? (params as { threadId: string }).threadId
          : undefined;
        const mapping = threadId ? registry.getByIdentity(target.id, threadId) : undefined;
        const nestedTurnId = typeof (params as { turn?: { id?: unknown } })?.turn?.id === "string"
          ? (params as { turn: { id: string } }).turn.id
          : undefined;
        const directTurnId = typeof (params as { turnId?: unknown })?.turnId === "string"
          ? (params as { turnId: string }).turnId
          : undefined;
        const turnId = nestedTurnId ?? directTurnId;
        markRolloutMaterializedFromNotification(target.id, method, params);
        if (mapping && turnId) {
          managedEpochs.recordFirstTurn(target.id, threadId!, mapping.session.mapping_id, turnId);
        }
        const before = mapping
          ? nativeSessions.view({ endpointId: target.id, threadId: threadId!, mappingId: mapping.session.mapping_id })
          : undefined;
        const refreshRequired = nativeSessions.observe(target.id, generation, method, params);
        const expectedLifecycleRevision = mapping
          ? nativeSessions.view({
            endpointId: target.id,
            threadId: threadId!,
            mappingId: mapping.session.mapping_id,
          })?.lifecycleRevision
          : undefined;
        routeWorkerNativeRefresh(
          deferredWorkerNativeRefreshes,
          mapping,
          refreshRequired,
          expectedLifecycleRevision,
          requestWorkerNativeRefresh,
        );
        offerWorkerNotification(webWorkerStream, target.id, method, params);
        if (mapping && method === "turn/completed") {
          const turn = (params as { turn?: { id?: unknown; error?: unknown } })?.turn;
          const decision = turnRetryDecision(turn);
          if (decision === "reset") transientTurnRetry.turnObserved(mapping.session);
          else if (decision === "retry") {
            transientTurnRetry.turnFailed(
              { nickname: mapping.nickname, session: mapping.session },
              turn?.error,
              typeof turn?.id === "string" ? turn.id : undefined,
            );
          }
        }
        // Anyone starting a turn supersedes a retry we have not delivered yet.
        if (mapping && method === "turn/started") transientTurnRetry.cancel(mapping.session);
        if (method === "thread/status/changed" && (params as any)?.status?.type === "idle"
          && threadId && before?.availability === "ready" && before.status === "active" && before.activeTurnId) {
          runBackground(() => processWorkerTerminalNotification({
            endpoints: endpointManager,
            relay,
            reconcileOperations,
          }, target.id, "turn/completed", { threadId, turn: { id: before.activeTurnId } }),
          () => recordBackgroundFailure("worker idle terminal recovery"));
        }
        if (!observations.accept(target.id, method, params)) runBackground(() => onNotification(target.id, method, params), () => recordBackgroundFailure("project notification"));
      }),
      target.onReady(() => {
        if (current()) offerWorkerDiscontinuity(webWorkerStream, target.id);
      }),
      target.onPermissionBlocked((event) => {
        if (!current()) return;
        if (event.threadId) webBus.observe(observer => observer.blocked(target.id, event.threadId!, event.turnId));
        runBackground(() => relay.handlePermissionBlocked(target.id, event), () => recordBackgroundFailure("permission notification"));
      }),
      target.onUnavailable((kind, reason) => {
        if (!current()) return;
        offerWorkerDiscontinuity(webWorkerStream, target.id);
        runtimeRestartRecovery.endpointUnavailable(target.id, kind);
        nativeSessions.invalidateEndpoint(target.id, generation);
        runBackground(() => handleEndpointUnavailable(target, kind, reason), () => recordBackgroundFailure("project unavailable handling"));
      }),
    ];
    projectEndpointSubscriptions.set(target.id, subscriptions);
    if (target.state === "ready") requestReadyRecovery();
  }

  async function onNotification(endpointId: string, method: string, params: any): Promise<void> {
    const identity = registry.snapshot().assistant;
    if (endpointId === identity.endpoint && params?.threadId === identity.thread_id && method === "thread/settings/updated") {
      const settings = params.threadSettings ?? {};
      assistantCurrentSettings = {
        ...(typeof settings.model === "string" ? { model: settings.model } : assistantCurrentSettings.model ? { model: assistantCurrentSettings.model } : {}),
        ...(typeof settings.effort === "string" || settings.effort === null ? { effort: settings.effort } : assistantCurrentSettings.effort !== undefined ? { effort: assistantCurrentSettings.effort } : {}),
      };
      return;
    }
    if (endpointId === identity.endpoint && params?.threadId === identity.thread_id && method === "thread/status/changed") return;
    if (endpointId === identity.endpoint && handleAssistantPanelNotification({
      conversations,
      deliveries,
      now: () => Date.now(),
      onRecordFailed: () => report({ level: "warn", code: "owner_transcript_record_failed", reason: "insert_failed" }),
      isActiveTurn: (turnId) => {
        const live = nativeSessions.view({ endpointId: identity.endpoint, threadId: identity.thread_id, mappingId: assistantMappingId });
        return live?.availability === "ready" && live.status === "active" && live.activeTurnId === turnId;
      },
    }, identity.thread_id, method, params)) return;
    if (await routeLifecycleNotification({
      assistant: (notification) => assistantLifecycleBuffer.accept(notification, handleAssistantLifecycleNotification),
      worker: (targetEndpointId, targetMethod, targetParams) => processWorkerTerminalNotification({
        endpoints: endpointManager,
        relay,
        reconcileOperations,
      }, targetEndpointId, targetMethod, targetParams),
    }, endpointId, identity, method, params)) return;
    await relay.handleNotification(endpointId, method, params);
  }

  async function handleAssistantLifecycleNotification(notification: AssistantTurnLifecycleNotification): Promise<void> {
    if (notification.method === "turn/started") {
      await dispatcher.started(notification.params.turn as any);
      return;
    }
    await processAssistantTerminal(notification.params);
  }

  function processAssistantTerminal(params: any): Promise<void> {
    const turnId = String(params.turn.id);
    const existing = terminalProcessing.get(turnId);
    if (existing) return existing;
    const processing = processAssistantTerminalOnce(params).finally(() => {
      if (terminalProcessing.get(turnId) === processing) terminalProcessing.delete(turnId);
    });
    terminalProcessing.set(turnId, processing);
    return processing;
  }

  async function processAssistantTerminalOnce(params: any): Promise<void> {
    const identity = registry.snapshot().assistant;
    // Before `terminal`, which on one branch starts the next attempt itself. The notification
    // carries the same classification the authoritative read confirms below, and the gate takes
    // the later of the two deadlines, so setting it twice costs nothing and setting it late
    // would let exactly one start through the wait.
    if (transientTurnErrorCode(params.turn?.error) !== undefined) {
      await dispatcher.deferStartsForProviderOutage(Date.now() + TRANSIENT_TURN_RETRY_MS);
    }
    await dispatcher.terminal(params.turn);
    const attemptBefore = assistant.contextForTurn(params.turn.id);
    if (!attemptBefore) return;
    await dispatcher.waitForAttemptSubmissions(attemptBefore.attemptId);
    if (!assistant.beginTerminalizing(params.turn.id)) return;
    const settled = await settleAssistantTerminalTools({
      fenceTools: () => assistant.fenceTools(attemptBefore.attemptId, 1_000),
      reconcileOperations,
      requestRestartOnce,
    });
    if (!settled) return;
    const memberIds = conversations.membersForAttempt(attemptBefore.attemptId).map((member) => member.contextId);
    await commitAssistantTerminalFinals(params.turn, async () => {
      const bounded = await readBoundedThreadWithReader(identity.endpoint, identity.thread_id);
      return (await hydrateThreadTurns(
        identity.endpoint, identity.thread_id, bounded.thread, [String(params.turn.id)], {
          existingReader: bounded.reader,
        },
      )).turns ?? [];
    }, (resolved) => {
      const messages = finals.persistTerminalTurn(identity.endpoint, identity.thread_id, resolved, Date.now());
      assistant.handleTerminal(
        resolved.id,
        isTerminalStatus(resolved.status) ? resolved.status : "failed",
        messages.map((message) => message.body).join("\n") || undefined,
        resolved.error,
      );
      // The same classification the workers retry on. Asking again at once spends the attempt
      // budget on an outage that has not had time to end; the wait matches theirs.
      if (transientTurnErrorCode(resolved.error) !== undefined) {
        void dispatcher.deferStartsForProviderOutage(Date.now() + TRANSIENT_TURN_RETRY_MS);
      }
    });
    for (const contextId of memberIds) attemptScope.notifyMembership(contextId);
    if (operations.listRecoverable().some((operation) => operation.attemptId === attemptBefore.attemptId)) {
      await reconcileOperations();
    }
    await drainAssistantPostTurnActions(false);
    await enqueuePendingEvents();
    await dispatcher.enqueueInternal("terminal");
  }

  async function enqueuePendingEvents(): Promise<void> {
    if (!schedulerAccepting || stopping) return;
    routePendingAssistantEvents(db, (event) => scheduler.enqueueEvent(event));
    await dispatcher?.enqueueInternal("events");
  }

  function isTerminalStatus(status: unknown): boolean {
    const value = typeof status === "string" ? status : String((status as { type?: unknown } | undefined)?.type ?? "");
    return new Set(["completed", "failed", "interrupted"]).has(value);
  }

  function markRolloutMaterializedFromNotification(endpointId: string, method: string, params: unknown): void {
    if (method !== "turn/started" && method !== "turn/completed" && !method.startsWith("item/")) return;
    const threadId = typeof (params as { threadId?: unknown })?.threadId === "string"
      ? (params as { threadId: string }).threadId
      : undefined;
    if (threadId) codexRolloutLocations.markMaterialized(endpointId, threadId);
  }

  async function readBoundedThread(
    endpointId: string,
    threadId: string,
    lease?: EndpointWorkLease,
  ): Promise<any> {
    return (await readBoundedThreadWithReader(endpointId, threadId, lease)).thread;
  }

  async function readBoundedThreadWithReader(
    endpointId: string,
    threadId: string,
    lease?: EndpointWorkLease,
  ) {
    const reader = pool.historyReader(endpointId, lease);
    // Step over windows that carry no turn, for the same reason latestTurn does: reporting an
    // empty thread here makes a start that DID dispatch look like one that never ran.
    let page = await reader.turnsPage(threadId, {
      limit: recoveryTurnWindowLimit,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    // Shares latestTurn's ceiling, and counts the same way: at most EMPTY_WINDOW_WALK requests in
    // total, so the two readers mean the same thing by the same number.
    for (let walked = 1; walked < EMPTY_WINDOW_WALK && page.data.length === 0 && page.nextCursor !== null; walked += 1) {
      page = await reader.turnsPage(threadId, {
        cursor: page.nextCursor,
        limit: recoveryTurnWindowLimit,
        sortDirection: "desc",
        itemsView: "notLoaded",
      });
    }
    if (page.data.length === 0 && page.nextCursor !== null) throw new HistoryScanBudgetExhaustedError();
    const turns = [...page.data].reverse();
    return {
      thread: {
        ...registeredThreadMetadata(endpointId, threadId),
        turns,
        historyWindow: { exhausted: page.nextCursor === null, anchorTurnIds: [] as string[] },
      },
      reader,
    };
  }

  function registeredThreadMetadata(endpointId: string, threadId: string): {
    id: string;
    cwd: string;
    status: { type: string };
    turns: [];
  } {
    const assistantIdentity = registry.snapshot().assistant;
    if (assistantIdentity.endpoint === endpointId && assistantIdentity.thread_id === threadId) {
      const current = nativeSessions.view({
        endpointId,
        threadId,
        mappingId: assistantMappingId,
      });
      return {
        id: threadId,
        cwd: assistantIdentity.project_dir,
        status: { type: current?.availability === "ready" ? current.status : "unknown" },
        turns: [],
      };
    }
    const found = registry.getByIdentity(endpointId, threadId);
    if (!found) throw new AppError("UNKNOWN_SESSION", `unknown managed thread: ${endpointId}/${threadId}`);
    const current = nativeSessions.view({
      endpointId,
      threadId,
      mappingId: found.session.mapping_id,
    });
    return {
      id: threadId,
      cwd: found.session.project_dir,
      status: { type: current?.availability === "ready" ? current.status : "unknown" },
      turns: [],
    };
  }

  async function hydrateThreadTurns(
    endpointId: string,
    threadId: string,
    thread: any,
    turnIds: Iterable<string | undefined>,
    options: {
      lease?: EndpointWorkLease;
      existingReader?: ReturnType<AppServerPool["historyReader"]>;
      retainPartialOnBudgetExhaustion?: boolean;
    } = {},
  ): Promise<any> {
    const reader = options.existingReader ?? pool.historyReader(endpointId, options.lease);
    return hydrateSelectedThreadTurns(threadId, thread, turnIds, reader, options);
  }

  async function readAssistantRecoveryThread(endpointId: string, threadId: string): Promise<any> {
    const bounded = await readBoundedThreadWithReader(endpointId, threadId);
    const thread = bounded.thread;
    const recoveryTurns = new Map<string, any>((thread.turns ?? []).map((turn: any) => [String(turn.id), turn]));
    const targetIds = new Set<string>(assistant.activeAttempts().flatMap((attempt) => attempt.turnId ? [attempt.turnId] : []));
    const anchorTurnIds = new Set<string>();
    for (const unresolved of conversations.unresolvedSubmissions()) {
      if (unresolved.submissionKind === "start" && Object.hasOwn(unresolved, "baselineTurnId")) {
        const baseline = unresolved.baselineTurnId ?? null;
        const baselineIndex = baseline === null
          ? -1
          : (thread.turns ?? []).findIndex((turn: any) => String(turn.id) === baseline);
        if (baseline !== null && baselineIndex >= 0) {
          anchorTurnIds.add(baseline);
        }
        const candidates = baseline !== null && baselineIndex >= 0
          ? (thread.turns ?? []).slice(baselineIndex + 1)
          : thread.turns ?? [];
        for (const turn of candidates) targetIds.add(String(turn.id));
      } else if (unresolved.expectedTurnId) {
        targetIds.add(unresolved.expectedTurnId);
      }
    }
    return hydrateThreadTurns(
      endpointId, threadId, {
        ...thread,
        turns: [...recoveryTurns.values()],
        historyWindow: { ...thread.historyWindow, anchorTurnIds: [...anchorTurnIds] },
      }, targetIds, {
        existingReader: bounded.reader,
        retainPartialOnBudgetExhaustion: true,
      },
    );
  }

  async function startOrResumeAssistant(): Promise<string> {
    const resumed = await resumeAssistantIdentity({
      registry,
      endpoint: assistantEndpoint,
      assistantDir,
      sandboxMode: config.assistantSandboxMode,
      config: assistantTurnConfig(mcp.url, token, {
        userHome: config.userHome,
        codexHome: assistantProfile.codexHome,
      }),
      creationNonce: assistantProfile.creationNonce,
      pendingThreadId: assistantProfile.pendingThreadId,
      recordPendingThread: (threadId) => assistantProfile.recordPendingThread(threadId),
      clearPendingThread: (threadId) => assistantProfile.clearPendingThread(threadId),
    });
    codexRolloutLocations.observe(assistantEndpoint.id, {
      id: resumed.threadId,
      path: resumed.rolloutPath,
      preview: resumed.preview,
    });
    const generation = pool.endpointGeneration(assistantEndpoint.id).generation;
    const nativeIdentity = {
      endpointId: assistantEndpoint.id,
      threadId: resumed.threadId,
      mappingId: assistantMappingId,
    };
    nativeSessions.register(nativeIdentity, generation);
    nativeSessions.applyRefresh(
      nativeSessions.captureRefresh(nativeIdentity, generation),
      { status: resumed.nativeStatus },
    );
    await refreshAssistantNativeState();
    assistantCurrentSettings = {
      ...(resumed.model ? { model: resumed.model } : {}),
      ...(resumed.effort !== undefined ? { effort: resumed.effort } : {}),
    };
    return nativeSessions.view({ endpointId: assistantEndpoint.id, threadId: resumed.threadId, mappingId: assistantMappingId })?.status ?? "unknown";
  }

  async function drainAssistantPostTurnActions(requireSettled: boolean): Promise<void> {
    const result = await assistantPostTurnActions.drain();
    if (result.failed > 0) report({ level: "warn", code: "background_task_failed", component: "assistant_post_turn_action" });
    if (requireSettled && (result.pending > 0 || assistantPostTurnActions.hasPending())) {
      throw new AppError("ENDPOINT_UNAVAILABLE", "assistant post-turn action is still awaiting native confirmation");
    }
  }

  function isRecoveryEndpointReady(endpointId: string): boolean {
    if (endpointId === assistantEndpoint.id) return assistantEndpoint.state === "ready";
    try { return endpointManager.endpointGeneration(endpointId).endpoint.state === "ready"; }
    catch { return false; }
  }

  function reconcileOperations(): Promise<void> {
    return operationReconciler?.request() ?? Promise.resolve();
  }

  async function reconcileOperationsOnce(): Promise<OperationReconciliationPass> {
    let attempted = false;
    let waitingForEndpoint = false;
    const transientTargets = new Map<string, OperationRecoveryTarget>();
    const entries = operations.listRecoverable().map((operation) => ({ operation }));
    const resolveTarget = ({ operation }: { operation: RecoverableOperation }): OperationRecoveryTarget =>
      recoverableOperationTarget(operation, {
        defaultProjectEndpointId: endpoint.id,
        assistantEndpointId: assistantEndpoint.id,
        session: (nickname) => registry.get(nickname),
      });
    await runOperationRecoveryChains(entries, resolveTarget, async ({ operation }, target) => {
      if (operationRecoveryAction({
        kind: operation.kind,
        state: operation.state,
        activeHandler: assistant.hasActiveTools(operation.attemptId) || webGoalControl?.hasActiveAttempt(operation.attemptId) === true,
        recoveryOwned: operationReconciler?.recoveryOwns(operation.id) ?? false,
      }) === "wait_for_tool") return true;
      if (await reconcileRecoveredAdoptionFromRegistry(operation, registry.snapshot().sessions, {
        succeed: (receipt) => succeedRecovered(operation, receipt, () => dashboardStore.markDirty()),
        fail: (error) => operations.failAndUnbindWithReconciliation(operation.id, error),
      })) {
        attempted = true;
        // Settled, by the same rule the end-of-pass verdict uses: a row that leaves the
        // recoverable set starts its next streak from zero.
        operations.clearRecoveryAttempts(operation.id);
        return false;
      }
      const preflight = operationRecoveryPreflight(target, isRecoveryEndpointReady);
      if (preflight === "sleep") return true;
      if (preflight === "wait_for_endpoint") {
        waitingForEndpoint = true;
        // Distinguished from an unsettled row so it does not hold back a lifecycle action that
        // needs no ready endpoint -- see runOperationRecoveryChains.
        return "waiting_for_endpoint";
      }
      attempted = true;
      // The streak is NOT cleared here. The comment that stood in this place said "a run that does
      // not throw means progress", and that is false: several recovery paths return cleanly
      // without settling the row -- an unparseable lifecycle receipt returns at the
      // parseEndpointLifecycleCheckpoint guard every pass, forever. Clearing on entry made the
      // increment below always compute 1, so lifecycleRecoveryExhausted could never fire in any
      // process of any lifetime, and an endpoint-lifecycle row could sit uncertain indefinitely,
      // fencing its endpoint. Cleared at the end of the pass instead, and only if the row settled.
      const args = operation.args as any;
      let attemptedEndpointGeneration: number | undefined;
      try {
        const recover = async (recoveryLease?: EndpointWorkLease): Promise<void> => {
        attemptedEndpointGeneration = recoveryLease?.endpointGeneration;
        if (operation.kind === "update_session_notes") {
          const result = dashboardStore.noteOperationResult(operation.id);
          if (result) await succeedRecovered(operation, result);
          else failRecoveredNoEffect(operation.id, "manager note mutation was not committed");
        } else if (operation.kind === "send_chat_message") {
          const id = chatMessageDeliveryId(operation.contextId, operation.attemptId, operation.callId);
          if (deliveries.get(id)) operations.succeed(operation.id, { deliveryId: id });
          else failRecoveredNoEffect(operation.id, "chat delivery intent was not committed");
        } else if (operation.kind === "send_chat_attachment") {
          const id = chatAttachmentDeliveryId(operation.contextId, operation.attemptId, operation.callId);
          if (deliveries.get(id)) operations.succeed(operation.id, { deliveryId: id });
          else failRecoveredNoEffect(operation.id, "attachment delivery intent was not committed");
        } else if (operation.kind === "prepare_chat_attachment") {
          const id = chatAttachmentFileHandle(operation.contextId, operation.attemptId, operation.callId);
          let prepared = attachments.get(operation.contextId, id);
          if (!prepared) {
            prepared = await prepareChatAttachment(args.owner, args.relative_path, operation.contextId, id, recoveryLease);
          }
          operations.succeed(operation.id, { file_handle: prepared.id, display_name: prepared.displayName, media_type: prepared.mediaType, size: prepared.size, sha256: prepared.sha256 });
        } else if (operation.kind === "disconnect_endpoint") {
          const endpointId = projectEndpoint(args.endpoint);
          // Off a row, not off the parsed tool schema, and two builds share this ledger. `=== true`
          // keeps a string "false" or a stray 0 from forcing silently.
          const forced = args.force === true;
          const saved = parseEndpointLifecycleCheckpoint(operation.receipt);
          if (operation.receipt !== undefined && (!saved || saved.endpoint !== endpointId)) return;
          if (saved) {
            const phase = recoverablePhase(saved.phase);
            if (phase === "runtime_started") return;
            await endpointManager.recoverDisconnect(endpointId, phase, saved.identity,
              (checkpoint) => operations.checkpoint(operation.id, { endpoint: endpointId, ...(checkpoint as object) }), forced);
          }
          // Force lives on the row's own args, so the retry of a forced action is itself forced.
          // Retrying unforced refuses again on the same unprovable idle and leaves the row
          // unresolved -- and that row is what fences the next lifecycle action on the endpoint.
          else await endpointManager.disconnect(endpointId, (checkpoint) => operations.checkpoint(operation.id, { endpoint: endpointId, ...(checkpoint as object) }), forced);
          operations.succeed(operation.id, { endpoint: endpointId, state: "disconnected" });
        } else if (operation.kind === "restart_endpoint") {
          if (args.endpoint === assistantEndpoint.id) {
            const action = assistantPostTurnActions.get(operation.id);
            if (assistantPostTurnActionMatches(action, { kind: "restart", endpointId: assistantEndpoint.id })) {
              operations.succeed(operation.id, { scheduled: true, actionId: operation.id, endpoint: assistantEndpoint.id });
            } else failRecoveredNoEffect(operation.id, "assistant restart target was not durably scheduled exactly");
          } else {
            const endpointId = projectEndpoint(args.endpoint);
            // See the disconnect branch: this comes off the ledger, not off a parsed schema.
            const forced = args.force === true;
            const saved = parseEndpointLifecycleCheckpoint(operation.receipt);
            if (operation.receipt !== undefined && (!saved || saved.endpoint !== endpointId)) return;
            if (saved) await endpointManager.recoverRestart(endpointId, recoverablePhase(saved.phase), saved.identity,
              (checkpoint) => operations.checkpoint(operation.id, { endpoint: endpointId, ...(checkpoint as object) }), forced);
            else await endpointManager.restart(endpointId, (checkpoint) => operations.checkpoint(operation.id, { endpoint: endpointId, ...(checkpoint as object) }), forced);
            // Deliberately NOT isolated the way the tool handler isolates it. Here a thrown
            // resume leaves the row recoverable, and the next reconciliation pass retries it --
            // which is how unrecovered sessions eventually come back without a human. Succeeding
            // the row with `sessions_restored: false` would end the retries and leave the sessions
            // down until someone ran recover_endpoint. That gates succeedRecovered; removing it
            // here would break recovery to fix reporting.
            await resumeManagedEndpoint(endpointId, true);
            await succeedRecovered(operation, { endpoint: endpointId, state: "ready", sessions_restored: true },
              () => prepareToolSystemNotice(operation.id, operation.attemptId, `endpoint ${endpointId} restarted`));
          }
        } else if (operation.kind === "collect_messages") {
          const checkpoint = operation.receipt as { messageIds?: string[] } | undefined;
          const binding = assistantAttemptBinding(operation.attemptId);
          const result = Array.isArray(checkpoint?.messageIds)
            ? await sessions.collectSelected(args.nickname, checkpoint.messageIds, { binding, deliveryKey: operation.id })
            : await sessions.collect(args.nickname, args.count, {
              direct: true,
              binding,
              deliveryKey: operation.id,
              onSelected: (messageIds) => operations.checkpoint(operation.id, { messageIds }),
            });
          operations.succeed(operation.id, { deliveries: result.map((item) => item.deliveryId), count: args.count, nickname: args.nickname });
        } else if (operation.kind === "send_to_session") {
          // Derived, never resolved. A hold id is a pure function of the operation's identity, so
          // recovery does not need the attachment to still be admitted to the attempt in order to
          // release or transfer its hold — and it must not, because by recovery time it usually is
          // not: an attempt that fails with an operation still in flight supersedes its own
          // sources, and resolveAttachment admits only submitted or completed ones. Resolving here
          // threw ATTACHMENT_INVALID on every pass, so a send carrying attachments could never
          // settle and fenced its endpoint forever.
          const holdIds = (args.attachment_ids as string[]).map((_id, index) =>
            sendAttachmentHoldId(operation.contextId, operation.attemptId, operation.callId, index));
          const releaseOperationHolds = (): void => {
            for (const holdId of holdIds) attachments.releaseOperation(holdId);
          };
          // Ahead of the session lookup and the bounded read on purpose: both need the endpoint,
          // and this is the case that has to settle without one.
          if (sendRecoveryHasNoDispatch(operation.state, args.mode, operation.receipt, operation.recoveryProtocol)) {
            releaseOperationHolds();
            failRecoveredNoEffect(operation.id, "worker send was not dispatched");
            return;
          }
          const session = registry.get(args.nickname);
          if (!session) return;
          const checkpoint = operation.receipt as {
            turnId?: string;
            baselineTurnId?: string | null;
            capacityHint?: unknown;
            pendingSettings?: { model?: string; effort?: string };
            settingsObservationSequence?: number;
          } | undefined;
          const hasBaseline = Object.hasOwn(checkpoint ?? {}, "baselineTurnId");
          // Still reached by dispatched rows, which the early retirement above deliberately leaves
          // alone; for uncertain ones it has already fired, without needing this endpoint lease.
          if (args.mode === "start" && !hasBaseline) {
            if (checkpoint?.capacityHint === undefined) {
              // Release here too. This proves the start never dispatched, so its holds are dead
              // weight, and every other no-effect exit from this branch already releases them.
              releaseOperationHolds();
              failRecoveredNoEffect(operation.id, "worker start was not dispatched");
              return;
            }
          }
          const onlyBackgroundWork = (): boolean => {
            if (providerRegistry.describe(session.endpoint)?.capabilities.backgroundWorkHoldsNoStart !== true) return false;
            const live = nativeSessions.view({ endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id });
            return live?.availability === "ready" && live.status === "active" && live.activeTurnId === null && live.backgroundWork;
          };
          // Asked before the read and again after it, so a turn that began in between still counts.
          const quietBefore = onlyBackgroundWork();
          const bounded = await readBoundedThreadWithReader(session.endpoint, session.thread_id, recoveryLease);
          const metadata = bounded.thread;
          let recoveryThread = metadata;
          let targetIds: Array<string | undefined>;
          if (args.mode === "steer") {
            targetIds = [checkpoint?.turnId];
          } else {
            const suffix = hasBaseline
              ? recoveryTurnSuffix(metadata.turns ?? [], checkpoint?.baselineTurnId ?? null)
              : metadata.turns ?? [];
            const suffixCovered = hasBaseline && checkpoint?.baselineTurnId !== null;
            recoveryThread = {
              ...metadata,
              turns: suffix,
              historyWindow: {
                ...metadata.historyWindow,
                exhausted: suffixCovered || metadata.historyWindow?.exhausted === true,
              },
            };
            targetIds = suffix.map((turn: any) => String(turn.id));
          }
          const history = { thread: await hydrateThreadTurns(
            session.endpoint, session.thread_id, recoveryThread, targetIds, {
              ...(recoveryLease === undefined ? {} : { lease: recoveryLease }),
              existingReader: bounded.reader,
            },
          ) };
          const clientId = `${operation.contextId}:${operation.callId}`;
          const turn = selectRecoveredSendTurn(history.thread.turns, clientId, {
            turnIdIsClientMessageId: providerRegistry.describe(session.endpoint)?.capabilities.turnIdIsClientMessageId === true,
          });
          if (turn) {
            managedEpochs.recordFirstTurn(session.endpoint, session.thread_id, session.mapping_id, turn.id);
            // Same for the receipt path. Recording a steer late is safe by construction: the
            // store reactivates an already-processed terminal back to pending, which is exactly
            // the case where the steer lands on a turn that has since finished.
            {
              const origin = assistantDelegatedTurns.record({
                endpointId: session.endpoint,
                threadId: session.thread_id,
                turnId: turn.id,
                mappingId: session.mapping_id,
                operationId: operation.id,
                createdAt: operation.createdAt,
              });
              await eventWakeBoundary.wakeAfterDurableCommit(origin.reactivatedTerminalEvent);
            }
            if (holdIds.length > 0) {
              for (const holdId of holdIds) attachments.transferOperationToTurn(holdId, session.endpoint, session.thread_id, turn.id);
              if (isTerminalStatus(turn.status)) attachments.releaseTurn(session.endpoint, session.thread_id, turn.id);
            }
            const appliedSettings = args.mode === "start" && checkpoint && Object.hasOwn(checkpoint, "pendingSettings") ? checkpoint.pendingSettings ?? {} : undefined;
            // Same guard as the live send: Claude's model/effort are sticky (no server to
            // persist them), so consuming on recovery would silently erase them. Shared method.
            if (appliedSettings) sessions.consumeSettingsIfNative(session.endpoint, session.thread_id, session.mapping_id, appliedSettings);
            const receipt = { nickname: args.nickname, mode: args.mode, turnId: turn.id, terminal: isTerminalStatus(turn.status), ...(appliedSettings ? { appliedSettings } : {}) };
            await succeedRecovered(operation, receipt, () => {
              observeLastSent(args.nickname, args, { mode: args.mode, turnId: turn.id }, operation.sequence);
              if (appliedSettings) observeCurrentSettings(args.nickname, appliedSettings, operation.createdAt, checkpoint?.settingsObservationSequence);
              dashboardStore.markDirty();
            });
          } else {
            const reconciledStart = reconcileAbsentRecoveredSendStart(operations, operation, history, () => {
              releaseOperationHolds();
            }, { noTurnPending: quietBefore && onlyBackgroundWork() });
            if (!reconciledStart && args.mode === "steer") {
              const targetTurnId = checkpoint?.turnId;
              const target = targetTurnId ? history.thread.turns.find((candidate: any) => candidate.id === targetTurnId) : undefined;
              if (target?.itemsView === "full" && isTerminalStatus(target.status)) {
                releaseOperationHolds();
                operations.failAndUnbind(operation.id, { message: "terminal target history proves the requested steer was not appended" });
              }
            }
          }
        } else if (operation.kind === "compact_session") {
          if (args.nickname === "assistant") {
            const action = assistantPostTurnActions.get(operation.id);
            const identity = registry.snapshot().assistant;
            if (assistantPostTurnActionMatches(action, {
              kind: "compact", endpointId: assistantEndpoint.id, threadId: identity.thread_id,
            })) operations.succeed(operation.id, { scheduled: true, actionId: operation.id });
            else failRecoveredNoEffect(operation.id, "assistant compaction target was not durably scheduled exactly");
          } else {
            const checkpoint = operation.receipt as {
              endpointId?: string;
              threadId?: string;
              mappingId?: string;
              baselineCompactionItemIds?: string[];
              baselineTurnId?: string | null;
              baselineTurnCompactionItemIds?: string[];
            } | undefined;
            if (!checkpoint?.endpointId || !checkpoint.threadId || !checkpoint.mappingId
              || !checkpoint.baselineCompactionItemIds) {
              failRecoveredNoEffect(operation.id, "worker compaction was not dispatched");
            } else if (!Object.hasOwn(checkpoint, "baselineTurnId")) {
              // Pre-bounded-history checkpoints cannot be reconciled without retransferring
              // the entire thread. Leave them uncertain instead of redispatching compaction.
              return;
            } else {
              const observed = await sessions.compactionItemIdsAfter(
                checkpoint.endpointId, checkpoint.threadId, checkpoint.baselineTurnId ?? null, recoveryLease,
                checkpoint.baselineTurnCompactionItemIds,
              );
              const compactionItemId = observed[0];
              if (compactionItemId) await succeedRecovered(operation, {
                nickname: args.nickname, compactionItemId, baselineCompactionItemIds: checkpoint.baselineCompactionItemIds,
              }, () => {
                const body = `${args.nickname} session compacted`;
                recordCompletedSystemAction(
                  deliveries, operation.id, systemNoticeForAttempt(operation.attemptId, body),
                );
              });
              else throw new OperationRecoveryPendingError("worker compaction completion is not yet visible");
            }
          }
        } else if (operation.kind === "set_session_model" || operation.kind === "set_reasoning_effort" || operation.kind === "set_option") {
          const session = args.nickname === "assistant"
            ? { endpoint: assistantEndpoint.id, thread_id: registry.snapshot().assistant.thread_id, mapping_id: assistantMappingId }
            : registry.get(args.nickname);
          const settings = session ? sessionControls.settings(session.endpoint, session.thread_id, session.mapping_id) : {};
          // `set_option` DELEGATES `model` and `effort` to the two tools that own them, so
          // recovery has to settle it as the kind that actually ran. Proving a delegated effort
          // against `args.value` would compare the store's RESOLVED value against the caller's
          // unresolved word and report a committed setting as having had no effect -- the same
          // false proof the receipt comparison exists to prevent, arriving by another door.
          const { kind: settingKind, args: settingArgs } = delegatedSettingOperation(operation.kind, args);
          const proven = settingKind === "set_option"
            // Only an option with its own slot reaches here. `optionSlot` is what decides which
            // slot that is, on both the write and this read.
            ? provenPendingOption(settings, String(args.option), String(args.value))
            : provenPendingSetting(settingKind, settings, settingArgs, operation.receipt);
          // The receipt carries what the live call returned (`dropped`, `resolved`), so a
          // replayed call answers with the same record. Spread only when it IS a record: these
          // three kinds only ever checkpoint an object, and a non-object would otherwise spread
          // its index keys rather than fail.
          const settingReceipt = operation.receipt;
          const replayed = settingReceipt !== null && typeof settingReceipt === "object" && !Array.isArray(settingReceipt)
            ? settingReceipt as Record<string, unknown>
            : {};
          if (proven) await succeedRecovered(operation, { pending: true, ...replayed }, () => {
            if (args.nickname !== "assistant") dashboardStore.markDirty();
            const receipt = operation.receipt as { resolved?: unknown; dropped?: unknown } | undefined;
            const recoveredDrops = Array.isArray(receipt?.dropped) ? receipt.dropped.map(String) : [];
            if (settingKind === "set_session_model") {
              prepareToolSystemNotice(operation.id, operation.attemptId,
                modelChangeNotice(args.nickname, String(settingArgs.model), recoveredDrops));
              return;
            }
            if (settingKind === "set_reasoning_effort") {
              const resolved = receipt?.resolved;
              prepareToolSystemNotice(operation.id, operation.attemptId,
                typeof resolved === "string" && resolved !== settingArgs.effort
                  ? `${args.nickname} will use reasoning effort ${resolved} on its next turn (${settingArgs.effort} is not offered by its model)`
                  : `${args.nickname} will use reasoning effort ${settingArgs.effort} on its next turn`);
              return;
            }
            prepareToolSystemNotice(operation.id, operation.attemptId,
              `${args.nickname} will use ${args.option} ${args.value} on its next turn`);
          });
          else failRecoveredNoEffect(operation.id, "pending session setting was not committed");
        } else if (["create_session", "adopt_session"].includes(operation.kind)) {
          const checkpoint = operation.receipt as ({ endpoint?: string; threadId?: string; mappingId?: string; dispatchStarted?: boolean } & Record<string, unknown>) | undefined;
          if (operation.kind === "create_session" && recoverableOperationHasNoDispatch(operation.receipt, operation.recoveryProtocol)) {
            failRecoveredNoEffect(operation.id, "worker dispatch was never started");
            return;
          }
          const recoveryEndpointId = projectEndpoint(checkpoint?.endpoint ?? args.endpoint);
          if (!recoveryLease || recoveryLease.endpointId !== recoveryEndpointId) {
            throw new AppError("ENDPOINT_UNAVAILABLE", "session recovery endpoint lease changed");
          }
          const lease = recoveryLease;
          let session = registry.get(args.nickname);
          const project = operation.kind === "create_session" && checkpoint ? preparedProjectWorkspaceFromCheckpoint(checkpoint) : undefined;
          if (project) {
            await workspaceRouter.assertDispatchable(recoveryEndpointId, project, lease);
          }
          const expectedThread = args.thread_id as string | undefined ?? (operation.kind === "create_session" ? checkpoint?.threadId : undefined);
          const expectedDir = project?.path;
          if (!session && operation.kind === "create_session" && checkpoint?.dispatchStarted === true && !checkpoint.threadId && project) {
            // A provider whose threads cannot be found again by creation source cannot answer
            // this question, and an empty list from it is not evidence of anything. Claiming it
            // proved the thread was not created is a claim QiYan is not entitled to make -- and
            // it is actively harmful: it reported a Cursor startup defect as a fact about
            // discovery and sent debugging at the wrong layer entirely.
            if (!providerRegistry.describe(recoveryEndpointId)?.capabilities.threadsDiscoverableBySource) {
              failRecoveredNoEffect(operation.id,
                `QiYan cannot determine whether the worker thread was created: a ${providerRegistry.providerId(recoveryEndpointId)} endpoint cannot find a thread by its creation source. If a thread was created it is now unmanaged.`);
              return;
            }
            const candidates = (await discovery.list({ endpointId: recoveryEndpointId, cwd: project.path, limit: 100 }, lease)).sessions
              .filter((candidate) => candidate.threadSource === operation.id && !candidate.archived);
            if (candidates.length === 0) {
              failRecoveredNoEffect(operation.id, "worker discovery proved the requested thread was not created");
              return;
            }
            if (candidates.length !== 1) return;
            checkpoint.threadId = candidates[0]!.id;
            operations.checkpoint(operation.id, checkpoint);
          }
          if (!session && operation.kind === "create_session" && checkpoint?.threadId && project) {
            if (!checkpoint.mappingId) return;
            try {
              try {
                await lifecycle.adopt(args.nickname, recoveryEndpointId, checkpoint.threadId, (thread, settings) => {
                  if (thread.threadSource !== operation.id) throw new AppError("OPERATION_UNCERTAIN", "recovered worker thread has the wrong creation source");
                  hydrateThreadOrder(recoveryEndpointId, thread);
                  if (hasCurrentSessionSettings(settings)) {
                    checkpoint.currentSettings = settings;
                    checkpoint.settingsObservationSequence ??= dashboardStore.allocateObservationSequence();
                    operations.checkpoint(operation.id, checkpoint);
                  }
                }, checkpoint.mappingId, lease, project.path);
              } finally {
                flushDeferredWorkerNativeRefreshes(args.nickname);
              }
            } catch (error) {
              if (!isMissingUnmaterializedThread(error, checkpoint.threadId)) throw error;
              failRecoveredNoEffect(operation.id, "allocated worker thread was lost before its rollout materialized");
              return;
            }
            session = registry.get(args.nickname);
          }
          if (session?.lifecycle_state === "adopting" && session.mapping_id === checkpoint?.mappingId && session.endpoint === recoveryEndpointId) {
            try {
              await lifecycle.reconcileAdopting({ nickname: args.nickname, endpointId: recoveryEndpointId, existingLease: lease });
            } finally {
              flushDeferredWorkerNativeRefreshes(args.nickname);
            }
            session = registry.get(args.nickname);
          }
          if (session?.lifecycle_state === "managed" && session.mapping_id === checkpoint?.mappingId && session.endpoint === recoveryEndpointId
            && (!expectedThread || session.thread_id === expectedThread) && (!expectedDir || session.project_dir === expectedDir)) {
            const live = nativeSessions.view({ endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id });
            const needsReconcile = !managedEpochs.current(session.endpoint, session.thread_id, session.mapping_id)
              || !live || live.availability !== "ready" || live.status === "unknown"
              || !hasCurrentSessionSettings((checkpoint as any)?.currentSettings);
            let native: any;
            if (needsReconcile) {
              try {
                native = await lifecycle.reconcileManaged(
                  args.nickname,
                  session,
                  lease,
                );
              } catch (error) {
                if (operation.kind === "create_session" && isRecoveredThreadNotDurable(error)) {
                  failRecoveredNoEffect(operation.id, "allocated worker thread was lost before its rollout materialized");
                  return;
                }
                throw error;
              }
            } else {
              native = { thread: registeredThreadMetadata(session.endpoint, session.thread_id) };
            }
            await verifySessionCwd(session.endpoint, native.thread.cwd, session.project_dir, lease);
            hydrateThreadOrder(session.endpoint, native.thread);
            const recoveredSettings = currentSessionSettings(native);
            if (!hasCurrentSessionSettings((checkpoint as any)?.currentSettings)
              && hasCurrentSessionSettings(recoveredSettings)) {
              checkpoint!.currentSettings = recoveredSettings;
              checkpoint!.settingsObservationSequence ??= dashboardStore.allocateObservationSequence();
              operations.checkpoint(operation.id, checkpoint);
            }
            await succeedRecovered(operation, { nickname: args.nickname, mapping_id: session.mapping_id }, () => {
              dashboardStore.markDirty();
              const currentSettings = (checkpoint as any)?.currentSettings;
              if (hasCurrentSessionSettings(currentSettings)) {
                observeCurrentSettings(args.nickname, currentSettings, operation.createdAt, (checkpoint as any)?.settingsObservationSequence);
              }
            });
          } else if (!session && operation.kind !== "create_session") {
            failRecoveredNoEffect(operation.id, "atomic session registry mapping was not committed");
          }
        } else if (operation.kind === "rename_session") {
          const saved = operation.receipt as Partial<RegistrySession> | undefined;
          const oldMapping = registry.get(args.old_nickname);
          const newMapping = registry.get(args.new_nickname);
          if (saved?.mapping_id && newMapping?.mapping_id === saved.mapping_id) {
            await succeedRecovered(operation, { nickname: args.new_nickname, mapping_id: saved.mapping_id }, () => dashboardStore.markDirty());
          } else if (saved?.mapping_id && oldMapping?.mapping_id === saved.mapping_id && !newMapping) {
            failRecoveredNoEffect(operation.id, "atomic nickname replacement was not committed");
          }
        } else if (operation.kind === "unadopt_session" || operation.kind === "archive_session") {
          await recoverRemovalOperation({
            operation,
            registry,
            lifecycle,
            ...(recoveryLease ? { lease: recoveryLease } : {}),
            succeed: (receipt) => succeedRecovered(operation, receipt, () => dashboardStore.markDirty()),
            failNoEffect: () => failRecoveredNoEffect(operation.id, "durable removal transition was not committed"),
          });
        } else if (["set_goal", "pause_goal", "resume_goal", "cancel_goal"].includes(operation.kind)) {
          const session = registry.get(args.nickname);
          if (!session) return;
          const current = await pool.request<any>(session.endpoint, "thread/goal/get", { threadId: session.thread_id }, undefined, recoveryLease);
          const goal = current?.goal;
          const actualBudget = goal?.tokenBudget ?? goal?.token_budget ?? null;
          let cancelInterruptProven = true;
          if (operation.kind === "cancel_goal" && args.interrupt_active_turn) {
            const checkpoint = operation.receipt as { turnId?: string | null } | undefined;
            const history = { thread: await readBoundedThread(session.endpoint, session.thread_id, recoveryLease) };
            cancelInterruptProven = await recoverCancelGoalInterrupt({
              requested: true,
              ...(checkpoint ? { checkpoint } : {}),
              goal,
              nativeStatus: String(history.thread.status?.type ?? "unknown"),
              turns: history.thread.turns,
              checkpointTurn: (turnId) => operations.checkpoint(operation.id, { turnId }),
              interrupt: (turnId) => sessions.interrupt(args.nickname, turnId, {
                ...(recoveryLease ? { existingLease: recoveryLease } : {}),
                recoverExactTurn: true,
              }).then(() => undefined),
            });
          }
          const restated = providerRegistry.describe(session.endpoint)?.capabilities.goalObjectiveRestated === true;
          const verdict = restated
            ? restatedGoalOperationVerdict(operation.kind as "set_goal" | "resume_goal" | "cancel_goal" | "pause_goal", operation.receipt, goal)
            : undefined;
          if (verdict === "not_dispatched") {
            failRecoveredNoEffect(operation.id, "goal command was never sent to the worker");
            return;
          }
          const proven = verdict !== undefined ? verdict === "proven" && cancelInterruptProven
            : operation.kind === "set_goal" ? goal?.objective === args.objective && goal?.status === "active" && actualBudget === (args.token_budget ?? null)
            : operation.kind === "pause_goal" ? goal?.status === "paused"
              : operation.kind === "resume_goal" ? goal?.status === "active"
                // `cancel_goal` is proven only by an ANSWER of "no goal", never by a read that
                // merely failed to find one.
                : goal == null && (current as { known?: boolean })?.known !== false && cancelInterruptProven;
          // Same guard the session-restore path carries: `known: false` means the transcript
          // scan could not reach far enough, never that there is no goal. Disarming on it
          // un-armed goal control for a session that still had one -- reachable whenever a goal
          // operation was in flight across a restart on a transcript larger than the scan
          // budget, which is exactly the restart path a lost goal shows up in.
          if (!proven && (operation.kind === "set_goal" || operation.kind === "resume_goal")
            && (current as { known?: boolean })?.known !== false) {
            restoredGoalControlIsActive(current);
            setGoalControlled(args.nickname, false);
          }
          if (proven) await succeedRecovered(operation, current, () => {
            if (operation.kind === "set_goal" || operation.kind === "resume_goal") armGoalControl(args.nickname);
            else setGoalControlled(args.nickname, false);
            observeGoal(args.nickname, current);
            if (operation.kind === "cancel_goal") dashboardStore.markDirty();
          });
        } else if (operation.kind === "recover_endpoint") {
          // Retrying recovery leaves nothing half-done externally, and startup resumes every
          // managed endpoint anyway -- re-dispatching would only duplicate that. Without this
          // branch the classification alone is inert: the chain would match nothing, neither
          // succeed nor fail would be called, and the row would stay uncertain forever. The one
          // verb built to unwedge an endpoint would manufacture the rows it exists to prevent.
          //
          // "did not complete" rather than "no effect": a recovery that resumed two of five
          // sessions before the process died did have effects. The cost of retiring it failed is
          // that runtime effect receipts exclude failed rows, so those resumes are reported as
          // nothing happened -- benign, because resuming is idempotent and list_managed_sessions
          // shows the truth. Reconciliation-flavoured so the dispatch error that stopped the
          // recovery survives beside it; that cause is the whole diagnostic here.
          //
          // Retires its own row only because operationRecoveryAction returns "wait_for_tool"
          // while this very call still holds an active tool. This pass runs inside the tool.
          operations.failAndUnbindWithReconciliation(operation.id, {
            message: "endpoint recovery did not complete",
          });
        } else if (operation.kind === "interrupt_session") {
          const turnId = interruptRecoveryTurnId(args, operation.receipt);
          const step = interruptRecoveryStep(operation.state, turnId, operation.receipt, operation.recoveryProtocol);
          if (step === "wait") return;
          // Ahead of the session lookup on purpose: an interrupt that never dispatched needs no
          // session, endpoint or lease to retire, and an archived worker must not strand the row.
          if (step === "retire_no_effect") {
            failRecoveredNoEffect(operation.id, "interrupt was never dispatched to the endpoint");
            return;
          }
          const session = registry.get(args.nickname);
          if (!session) return;
          if (step === "stop_background_work") {
            // An interrupt that was stopping background work has no turn to prove terminal, and
            // the session's own status is a belief this process lost across the crash. Re-issue
            // the stop: it is idempotent, it finishes the job if the crash landed mid-dispatch,
            // and the endpoint answers from the host, which outlived the restart.
            //
            // The re-issue is unscoped — the receipt records no task ids — so it stops whatever
            // is running now, which may include work started after the crash.
            const stopped = backgroundStopReport(await pool.request<unknown>(
              session.endpoint, "thread/tasks/stop", { threadId: session.thread_id }, undefined, recoveryLease,
            ));
            // No usable answer proves nothing either way; leave it for the next pass.
            if (!stopped) return;
            if (stopped.remaining === 0) {
              await succeedRecovered(operation, { interrupted: true, stoppedBackgroundWork: stopped.stopped }, () => {
                dashboardStore.markDirty();
              });
              return;
            }
            // Work survived the stop. Resolve the operation as failed rather than leaving it
            // open: an unresolved operation blocks every later restart of its endpoint, and a
            // restart is the only remaining way to kill a task that will not stop — the
            // operation would be holding the door shut on its own escape route. Refusing the
            // restart is the live idle check's job, and that clears itself when the work ends.
            // Records what the stop DID as well as what it failed to do — the ledger's only
            // account of an effect that was applied.
            operations.failAndUnbind(operation.id, {
              message: `${args.nickname} stopped ${stopped.stopped} background task(s); `
                + `${stopped.remaining} kept running`,
            });
            await renderDashboardSafely();
            return;
          }
          // Exhaustiveness: the three branches above narrow step to "prove_turn", so a fifth step
          // added later fails to compile here rather than silently falling through to the probe.
          if (step !== "prove_turn") { const unreachable: never = step; void unreachable; return; }
          if (!turnId) return;
          const turn = await pool.historyReader(session.endpoint, recoveryLease).findTurn(
            session.thread_id, turnId, createHistoryScanBudget(),
          );
          if (turn && isTerminalStatus(turn.status)) await succeedRecovered(operation, { interrupted: true, turnId }, () => {
            dashboardStore.markDirty();
          });
        }
        };
        await runOperationRecoveryTarget(target, endpointManager, recover);
      } catch (error) {
        let exactGenerationReady = false;
        if (target.policy === "ready_endpoint" && attemptedEndpointGeneration !== undefined) {
          try {
            const value = endpointManager.endpointGeneration(target.endpointId);
            exactGenerationReady = value.generation === attemptedEndpointGeneration
              && value.endpoint.state === "ready"
              && endpointManager.desiredState(target.endpointId) === "automatic";
          } catch { /* A missing generation waits for manager publication. */ }
        }
        const disposition = operationRecoveryFailureDisposition(error, target, exactGenerationReady);
        const current = operations.get(operation.id);
        if (disposition === "retry" && current && (current.state === "dispatched" || current.state === "uncertain")) {
          transientTargets.set(operation.id, target);
        }
        else if (disposition === "wait_for_endpoint") waitingForEndpoint = true;
        // Leave the operation uncertain unless authoritative state proves its exact outcome —
        // but not forever. An uncertain endpoint-lifecycle operation fences every later
        // lifecycle action on its endpoint, and the only thing that can settle it is reaching
        // that endpoint. So an endpoint that stays unreachable makes the fence permanent, and
        // the disconnect that would end the situation is refused by the wreckage of the restart
        // that could not happen. Nothing else retires it: the postcondition supersede fires only
        // when a LATER lifecycle action subsumes it, which a disconnect after a restart
        // deliberately does not.
        //
        // The give-up itself is at the end of the pass rather than here, so that a pass which
        // returns WITHOUT throwing and WITHOUT settling counts as the failed attempt it is.
      }
      return settleRecoveryPassVerdict({
        operations, operation, target,
        // A ledger write that fails is not a quiet retry: this is the path that produces the only
        // terminal verdict a wedged row will ever get, so a storage failure has to be visible
        // rather than looking like another ordinary failed attempt.
        onVerdictWriteFailed: (operationId, error) => report({
          level: "warn",
          code: "operation_recovery_write_failed",
          component: operationId,
          reason: describeAttemptFailure(error).token,
        }),
      });
    });
    webGoalControl?.repairAwareness();
    return {
      outcome: { attempted, transientRetry: transientTargets.size > 0, waitingForEndpoint },
      transientTargets,
    };
  }

  async function prepareChatAttachment(owner: string, relativePath: string, scopeId: string, requestedId: FileHandleId, recoveryLease?: EndpointWorkLease) {
    if (owner === "assistant") {
      return attachments.prepareOutbound(scopeId, assistantDir, relativePath, undefined, undefined, requestedId);
    }
    const session = registry.get(owner);
    if (!session) throw new AppError("UNKNOWN_SESSION", `unknown session: ${owner}`);
    if (session.lifecycle_state !== "managed") throw new AppError("SESSION_DETACHED", `${owner} is not managed`);
    if (recoveryLease && recoveryLease.endpointId !== session.endpoint) throw new AppError("ENDPOINT_UNAVAILABLE", "worker endpoint changed during attachment recovery");
    return workerFiles.prepareProjectFile({
      endpointId: session.endpoint,
      projectRoot: session.project_dir,
      mapping: session,
      ...(recoveryLease ? { lease: recoveryLease } : {}),
      scopeId,
      relativePath,
      requestedId,
    });
  }

  function projectWorkspaceReceipt(project: PreparedProjectWorkspace): Record<string, unknown> {
    return {
      projectDir: project.path,
      projectDirCreated: project.created,
      projectDirFallback: project.fallback,
      projectDirDevice: project.identity.device,
      projectDirInode: project.identity.inode,
    };
  }

  async function reconcileStartupLifecycleState(): Promise<void> {
    const excluded = lifecycleOwnedEndpointIds();
    const endpointIds = [...new Set(Object.values(registry.snapshot().sessions).map((session) => session.endpoint))]
      .filter((endpointId) => !excluded.has(endpointId) && endpointManager.desiredState(endpointId) === "automatic");
    if (endpointIds.length === 0) return;
    for (const endpointId of endpointIds) await reconcileLifecycleState({ endpointId });
  }

  async function resumeStartupManagedSessions(): Promise<Set<string>> {
    const excluded = lifecycleOwnedEndpointIds();
    const endpointIds = [...new Set(Object.values(registry.managedSnapshot().sessions).map((session) => session.endpoint))]
      .filter((endpointId) => !excluded.has(endpointId) && endpointManager.desiredState(endpointId) === "automatic");
    // Chat ingress remains closed until every reachable referenced endpoint has produced its
    // first current-generation native snapshots. Per-endpoint work runs concurrently; failures
    // settle as unavailable/deferred rather than letting ingress race an unknown active turn.
    return settleStartupCapacityBootstrap(endpointIds, resumeManagedEndpoint, (endpointId, error) => {
      reportOperationalSafely(report, {
        level: "warn", code: "background_task_failed", component: "managed_recovery",
        endpoint: endpointId, reason: describeAttemptFailure(error).token,
      });
      // This startup attempt owns the endpoint recovery slot. Remove it from the ready buffer so
      // acceptAndDrain() cannot immediately duplicate it. The recovery owner and a later ready event
      // re-arm retries normally. Successful resumeManagedEndpoint acknowledges idempotently itself.
      endpointReadyBuffer?.acknowledge(endpointId);
    });
  }

  async function resumeManagedEndpoint(endpointId: string, requireAcknowledged = false): Promise<void> {
    const outcome = await recoverStartupManagedEndpoint({
      endpointId,
      withReadyLease: (run) => endpointManager.withReadyWorkLease(endpointId, run),
      isLeaseCurrent: (lease) => isManagedRecoveryLeaseCurrent(endpointId, lease),
      recover: (lease, isCurrent) => resumeManagedSessions(endpointId, { lease, isCurrent }),
      reconcile: (lease) => reconcileRestoredEndpoint(endpointId, lease),
      acknowledge: () => endpointReadyBuffer?.acknowledge(endpointId),
    });
    if (requireAcknowledged) requireManagedRecoveryAcknowledged(outcome, endpointId);
  }

  // A Codex goal lives in the app-server and drives its own continuations, so a restart resumes
  // the work by itself. A Claude goal is Claude's own `/goal`, advanced by its Stop hook — which
  // fires only when a TURN ENDS, inside a live session. A local Claude host dies with QiYan, and
  // an interrupted turn never reaches the hook, so after a restart the worker sits idle with an
  // active goal and nothing to advance it. Nothing in memory survives to notice: the interrupted
  // set is rebuilt per process from a runtime-lost event that a restart never produces.
  //
  // The goal itself is the durable evidence — it is read from the session's own transcript — so
  // one message restarts the loop, and the Stop hook carries it from there.
  // `alreadyResumed`: the restart resume has sent this worker the same message; only the panel's
  // goal is refreshed, so a slow goal read cannot queue a second one after the first has fired.
  async function resumeGoalDrivenClaudeWorker(nickname: string, session: RegistrySession, alreadyResumed = false): Promise<void> {
    if (providerRegistry.describe(session.endpoint)?.capabilities.goalNeedsRestartResume !== true) return;
    const live = nativeSessions.view({
      endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id,
    });
    // Only a settled session needs starting; one already working will reach its Stop hook.
    if (live?.availability !== "ready" || live.status !== "idle") return;
    const goal = await sessions.getGoal(nickname).catch(() => undefined) as { goal?: { status?: unknown } } | undefined;
    if (goal === undefined) return;
    // Refresh what the panel shows from what was just read. The displayed goal is a durable
    // fact, and a read that could not find the marker writes null STRAIGHT INTO IT — so one
    // status check taken while the goal was out of view erased it from the panel for good,
    // even after the read itself was fixed. Every live read is a chance to correct that.
    observeGoal(nickname, goal);
    if (alreadyResumed || goal?.goal?.status !== "active") return;
    if (hasUnresolvedGoalCancel(operations.listRecoverable(), nickname, (goal.goal as { goalId?: unknown }).goalId)) return;
    scheduling?.enqueueRuntimeRecovery({
      nickname,
      endpointId: session.endpoint,
      threadId: session.thread_id,
      mappingId: session.mapping_id,
    }, RUNTIME_RESTART_RESUME_MESSAGE);
  }

  // After a set, for ONE endpoint. The resume-loop caller passes no filter deliberately; a tool
  // that cannot name its session's endpoint must refresh nothing rather than every endpoint on
  // the machine. Not reachable today -- the set would already have thrown on an unknown
  // nickname -- and an explicit guard is cheaper than that reasoning.
  function refreshOptionProjectionFor(endpointId: string | undefined): void {
    if (endpointId === undefined) return;
    refreshOptionProjection(endpointId);
  }

  function refreshOptionProjection(endpointFilter?: string): void {
    const service = sessions;
    if (!service) return;
    const byEndpoint = new Map<string, Array<{ thread_id: string; mapping_id: string }>>();
    for (const session of Object.values(registry.managedSnapshot().sessions)) {
      if (endpointFilter && session.endpoint !== endpointFilter) continue;
      const list = byEndpoint.get(session.endpoint) ?? [];
      list.push({ thread_id: session.thread_id, mapping_id: session.mapping_id });
      byEndpoint.set(session.endpoint, list);
    }
    for (const [endpointId, group] of byEndpoint) {
      runBackground(
        async () => {
          await service.refreshSessionOptions(endpointId, group);
          dashboardStore.markDirty();
          await renderDashboardSafely();
        },
        () => recordBackgroundFailure("session option projection"),
      );
    }
  }

  async function resumeManagedSessions(endpointFilter?: string, options: {
    unavailableOnly?: boolean;
    keys?: readonly ManagedRetryKey[];
    lease?: EndpointWorkLease;
    isCurrent?: () => boolean;
  } = {}): Promise<ManagedSessionRecoveryBatchResult> {
    const exactKeys = options.keys ? new Set(options.keys) : undefined;
    const restoredKeys: ManagedRetryKey[] = [];
    const settledKeys: ManagedRetryKey[] = [];
    const failures: Array<{ key: ManagedRetryKey; disposition: ManagedRecoveryDisposition; reason?: string }> = [];
    const seenKeys = new Set<ManagedRetryKey>();
    for (const [nickname, session] of Object.entries(registry.managedSnapshot().sessions)) {
      if (options.isCurrent && !options.isCurrent()) break;
      if (endpointFilter && session.endpoint !== endpointFilter) continue;
      const key = managedRetryKey(session.endpoint, session.thread_id, session.mapping_id);
      if (exactKeys && !exactKeys.has(key)) continue;
      seenKeys.add(key);
      const liveBefore = nativeSessions.view({ endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id });
      if (options.unavailableOnly && liveBefore?.availability === "ready" && liveBefore.status !== "unknown") {
        settledKeys.push(key);
        continue;
      }
      try {
        // Every replacement generation resumes each managed thread with turns excluded. This
        // re-subscribes Codex notifications and recreates an empty Claude thread when needed.
        const response = await lifecycle.reconcileManaged(
          nickname,
          session,
          options.lease,
          options.isCurrent,
        );
        if ((options.isCurrent && !options.isCurrent())
          || (options.lease && !isManagedRecoveryLeaseCurrent(session.endpoint, options.lease))) {
          throw new AppError("ENDPOINT_UNAVAILABLE", "managed recovery endpoint generation changed");
        }
        const resumeObservationSequence = dashboardStore.allocateObservationSequence();
        if (options.isCurrent && !options.isCurrent()) throw new AppError("ENDPOINT_UNAVAILABLE", "managed recovery owner stopped");
        hydrateThreadOrder(session.endpoint, response.thread);
        if (options.isCurrent && !options.isCurrent()) throw new AppError("ENDPOINT_UNAVAILABLE", "managed recovery owner stopped");
        observations.observeResume(session.endpoint, session.thread_id, response, Date.now(), {
          settings: resumeObservationSequence,
        });
        if (options.isCurrent && !options.isCurrent()) throw new AppError("ENDPOINT_UNAVAILABLE", "managed recovery owner stopped");
        restoredKeys.push(key);
        // Outside the recovery's own failure handling: a ledger error must not park the worker.
        let resumed = false;
        try {
          resumed = restartResume.restored({ nickname, session }, nativeSessions.view({
            endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id,
          }));
        } catch { recordBackgroundFailure("restart resume"); }
        runBackground(
          () => resumeGoalDrivenClaudeWorker(nickname, session, resumed),
          () => recordBackgroundFailure("claude goal resume"),
        );
      } catch (error) {
        if (options.isCurrent && !options.isCurrent()) throw error;
        const current = registry.get(nickname);
        const disposition = managedRecoveryDisposition(
          error,
          Boolean(options.lease && isManagedRecoveryLeaseCurrent(session.endpoint, options.lease)),
        );
        const reason = parkReasonToken(error);
        failures.push({ key, disposition, reason });
        if (!exactKeys) managedRecoveryOwner?.recordFailure(key, disposition);
        if (current?.mapping_id === session.mapping_id && current.endpoint === session.endpoint
          && current.thread_id === session.thread_id && current.lifecycle_state === "managed"
          && disposition === "permanent") warnSessionUnavailable(nickname, session.endpoint, session.thread_id, reason);
      }
    }
    if (exactKeys) for (const key of exactKeys) if (!seenKeys.has(key)) settledKeys.push(key);
    // The panel's option projection, refreshed ONCE PER ENDPOINT and in the background.
    //
    // This loop IS startup recovery, and `listModels` is an uncached paginated request, so a
    // per-session fetch would mean N fetches of one catalogue inside a startup with a <15s
    // budget. Backgrounded for the same reason the Claude goal resume above is: a slow or
    // unreachable catalogue must not delay or fail a resume. Nothing downstream waits on it --
    // until it lands the panel renders the session's options as unknown, which is a state it
    // displays rather than an empty list pretending the model has no options.
    refreshOptionProjection(endpointFilter);
    return { restored: restoredKeys.length > 0, restoredKeys, settledKeys, failures };
  }

  function isManagedRecoveryLeaseCurrent(endpointId: string, lease: EndpointWorkLease): boolean {
    try {
      const current = endpointManager.endpointGeneration(endpointId);
      return current.generation === lease.endpointGeneration && endpointManager.validateReadyWorkLease(lease, endpointId);
    } catch { return false; }
  }

  async function reconcileRestoredEndpoint(endpointId: string, existingLease?: EndpointWorkLease): Promise<void> {
    const reconcile = async (lease: EndpointWorkLease): Promise<void> => {
      const isCurrent = (): boolean => isManagedRecoveryLeaseCurrent(endpointId, lease);
      assertManagedRecoveryCurrent(isCurrent);
      await wakeRestoredEndpoint(endpointId, lease, isCurrent);
    };
    if (existingLease) {
      await endpointManager.runWithWorkLease(endpointId, existingLease, async (lease) => {
        if (!lease) throw new AppError("ENDPOINT_UNAVAILABLE", "managed recovery endpoint lease is unavailable");
        await reconcile(lease);
      });
      return;
    }
    await endpointManager.withReadyWorkLease(endpointId, reconcile);
  }

  function assertManagedRecoveryCurrent(isCurrent: () => boolean): void {
    if (!isCurrent()) throw new AppError("ENDPOINT_UNAVAILABLE", "managed recovery generation changed during downstream work");
  }

  async function wakeRestoredEndpoint(
    endpointId: string,
    lease: EndpointWorkLease,
    isCurrent: () => boolean,
  ): Promise<void> {
    assertManagedRecoveryCurrent(isCurrent);
    await wakeRestoredSessionOwners({
      relay,
      observations,
      onError: (owner) => reportOperationalSafely(report, {
        level: "warn", code: "background_task_failed", component: `managed_${owner}_recovery`,
      }),
    }, endpointId, isCurrent);
    assertManagedRecoveryCurrent(isCurrent);
  }

  function recoverProjectEndpoint(endpointId: string): Promise<void> {
    const existing = projectEndpointRecoveries.get(endpointId);
    if (existing) return existing;
    const recovery = (async () => {
      await reconcileLifecycleState({ endpointId });
      let recoveredGeneration: number | undefined;
      await recoverReadyEndpointOwners({
        recoverManaged: (wakeShared) => endpointManager.withReadyWorkLease(endpointId, (lease) => {
          recoveredGeneration = lease.endpointGeneration;
          return recoverManagedEndpointReady(
            managedRecoveryOwner!, endpointId, lease, wakeShared,
            // Bounded to sessions with no established state, so an endpoint whose sessions are
            // already known pays a walk over them and no requests at all.
            () => resumeManagedSessions(endpointId, {
              unavailableOnly: true,
              lease,
              isCurrent: () => isManagedRecoveryLeaseCurrent(endpointId, lease),
            }).then(() => undefined),
          );
        }),
        relay: () => relay.endpointReady(endpointId),
        observations: () => observations.endpointReady(endpointId),
        operations: () => operationReconciler?.endpointReady(endpointId) ?? Promise.resolve(),
        onError: (owner) => reportOperationalSafely(report, {
          level: "warn", code: "background_task_failed", component: `endpoint_ready_${owner}_recovery`,
        }),
      });
      if (recoveredGeneration === undefined) {
        throw new AppError("ENDPOINT_UNAVAILABLE", `endpoint recovery did not establish a ready generation: ${endpointId}`);
      }
      await endpointManager.withReadyWorkLease(endpointId, async (lease) => {
        if (lease.endpointGeneration !== recoveredGeneration || !endpointManager.validateReadyWorkLease(lease, endpointId)) {
          throw new AppError("ENDPOINT_UNAVAILABLE", `endpoint generation changed before recovery publication: ${endpointId}`);
        }
        if (!endpointManager.acknowledgeReadyRecovery(endpointId, recoveredGeneration)) {
          throw new AppError("ENDPOINT_UNAVAILABLE", `endpoint generation changed before recovery acknowledgement: ${endpointId}`);
        }
        completeEndpointRecoveryIncident(endpointRecoveryIncidents, endpointId, (incident) => {
          deliveries.prepare({
            id: `endpoint-recovered:${endpointId}:${incident.episode}`,
            kind: "system_warning",
            binding: currentOwnerBinding(),
            body: `[system] ${endpointId} app-server reconnected`,
            mandatory: true,
          });
        });
        await renderDashboardSafely();
      });
    })().finally(() => { if (projectEndpointRecoveries.get(endpointId) === recovery) projectEndpointRecoveries.delete(endpointId); });
    projectEndpointRecoveries.set(endpointId, recovery);
    return recovery;
  }

  async function handleEndpointUnavailable(
    target: ManagedEndpointContract,
    kind: EndpointLossKind = "runtime-lost",
    reason?: EndpointLossReason,
  ): Promise<void> {
    if (stopping || !endpointsCommitted) return;
    reportOperationalSafely(report, {
      level: "warn", code: "endpoint_connection_lost", endpoint: target.id, loss: kind,
      ...(reason === undefined ? {} : { reason }),
    });
    const endpointIncident = endpointRecoveryIncidents.record(target.id);
    markEndpointOwnersUnavailable({
      relay,
      observations,
      managed: managedRecoveryOwner!,
      operations: operationReconciler!,
    }, target.id);
    if (target.id === assistantEndpoint.id) endpointReadyBuffer?.pause();
    pool.markEndpointUnavailable(target.id, kind);
    for (const session of Object.values(registry.managedSnapshot().sessions)) {
      if (session.endpoint !== target.id) continue;
      managedRecoveryOwner?.recordFailure(managedRetryKey(session.endpoint, session.thread_id, session.mapping_id), "endpoint");
    }
    if (target.id === assistantEndpoint.id) {
      schedulerAccepting = false;
    }
    const identity = registry.snapshot().assistant;
    deliveries.prepare({
      id: `endpoint-unavailable:${target.id}:${endpointIncident.episode}`,
      kind: "system_warning",
      binding: currentOwnerBinding(),
      body: `[system] ${target.id} app-server is unavailable; reconnecting`,
      mandatory: true,
    });
    await durableEventSources.endpointUnavailable({
      id: `endpoint-unavailable:${target.id}:${endpointIncident.episode}`,
      endpointId: target.id,
      threadId: identity.thread_id,
      incident: endpointIncident.sequence,
      createdAt: Date.now(),
    });
    if (target.id === assistantEndpoint.id) scheduleAssistantReconnect();
    await renderDashboardSafely();
  }

  function scheduleAssistantReconnect(): void {
    const endpointId = assistantEndpoint.id;
    if (stopping || reconnectTimers.has(endpointId)) return;
    const attempt = reconnectAttempts.get(endpointId) ?? 0;
    const delay = Math.min(1_000 * 2 ** attempt, 30_000);
    reconnectAttempts.set(endpointId, attempt + 1);
    const timer = setTimeout(() => {
      reconnectTimers.delete(endpointId);
      void recoverAssistantEndpoint().catch(scheduleAssistantReconnect);
    }, delay);
    reconnectTimers.set(endpointId, timer);
    timer.unref?.();
  }

  async function recoverAssistantEndpoint(): Promise<void> {
    if (stopping) return;
    try {
      await assistantEndpoint.start();
    } catch (error) {
      if (error instanceof EndpointAuthenticationRequiredError) {
        recordAssistantAuthenticationFailure(deliveries, currentOwnerBinding, endpointRecoveryIncidents.latestSequence);
      }
      throw error;
    }
    pool.replaceEndpoint(assistantEndpoint);
    await startOrResumeAssistant();
    await dispatcher.recover();
    await dispatcher.idle();
    if (!dispatcher.isNativeRecoveryReady()) {
      const failure = dispatcher.nativeRecoveryFailure();
      await dispatcher.nativeUnavailable();
      throwAssistantNativeRecoveryFailure(failure);
    }
    await operationReconciler?.endpointReady(assistantEndpoint.id);
    assistantToolReadiness.ready();
    schedulerAccepting = true;
    await endpointReadyBuffer?.acceptAndDrain();
    reconnectAttempts.set(assistantEndpoint.id, 0);
    await enqueuePendingEvents();
    completeEndpointRecoveryIncident(endpointRecoveryIncidents, assistantEndpoint.id, (incident) => {
      deliveries.prepare({
        id: `endpoint-recovered:${assistantEndpoint.id}:${incident.episode}`,
        kind: "system_warning",
        binding: currentOwnerBinding(),
        body: `[system] ${assistantEndpoint.id} app-server reconnected`,
        mandatory: true,
      });
    });
    await renderDashboardSafely();
  }

  async function isolateLifecycleRecoveryFailure(nickname: string, session: RegistrySession): Promise<void> {
    const current = registry.get(nickname);
    if (!current || current.mapping_id !== session.mapping_id || current.endpoint !== session.endpoint || current.thread_id !== session.thread_id) return;
    warnSessionUnavailable(nickname, session.endpoint, session.thread_id);
  }

  async function verifySessionCwd(endpointId: string, actual: string, expected: string, existingLease?: EndpointWorkLease): Promise<void> {
    await endpointManager.runWithWorkLease(endpointId, existingLease, async (lease) => {
      const prepared = await workspaceRouter.prepareExisting(endpointId, actual, lease);
      await workspaceRouter.assertDispatchable(endpointId, prepared, lease);
      if (prepared.path !== expected) throw new Error("registered project directory does not match thread cwd");
    });
  }

  // The one signal that reaches the owner rather than stderr. It named the session but never what
  // went wrong, so every park read identically no matter which error caused it.
  function warnSessionUnavailable(nickname: string, endpointId: string, threadId: string, reason?: string): void {
    deliveries.prepare({
      id: `session-unavailable:${endpointId}:${threadId}:${endpointRecoveryIncidents.latestSequence}`,
      kind: "worker_warning",
      binding: currentOwnerBinding(),
      body: `[${nickname}] unavailable; its registered thread and project directory require verification`
        + (reason ? ` (${reason})` : ""),
      mandatory: true,
    });
  }

  async function reconcileDeliveryEvents(): Promise<void> {
    await durableEventSources.reconcileDeliveryStates();
  }

  async function reconcileLifecycleState(filter: { endpointId?: string; nickname?: string } = {}): Promise<void> {
    await durableEventSources.reconcileLifecycle(filter);
  }

  function failRecoveredNoEffect(operationId: string, message: string): void {
    operations.failAndUnbind(operationId, { message });
  }

  async function succeedRecovered(operation: { id: string }, receipt: unknown, project?: () => void): Promise<void> {
    project?.();
    operations.succeed(operation.id, receipt);
    await renderDashboardSafely();
  }

  function recordBackgroundFailure(label: string): void {
    backgroundFailureReporter.report(label);
  }

  function requestWorkerNativeRefresh(nickname: string, expectedLifecycleRevision: number): void {
    runBackground(
      () => sessions.refreshNativeState(nickname, expectedLifecycleRevision),
      () => recordBackgroundFailure("worker native status refresh"),
    );
  }

  function flushDeferredWorkerNativeRefreshes(nickname?: string): void {
    settleDeferredWorkerNativeRefreshes(
      deferredWorkerNativeRefreshes,
      (candidate) => registry.get(candidate),
      requestWorkerNativeRefresh,
      nickname,
    );
  }

  return composeApp(phases, (phase, elapsedMs) => {
    // Only the slow ones: a line per phase would bury the signal, and the question this exists
    // to answer is "which phase is holding startup", not "what did each cost".
    if (elapsedMs >= 1_000) report({ level: "info", code: "startup_phase_completed", phase, elapsedMs });
  });
}

export function createChatHistoryAction(
  registry: () => ChatAdapterRegistry,
  binding: (attemptId: string) => ConversationBinding,
  writeResultFile: (value: unknown) => Promise<string>,
): (args: ChatHistoryRequest, context: { attemptId: string }) => Promise<JsonValue> {
  return async (args, context) => await boundLargeToolResult(
    await registry().getHistory(binding(context.attemptId), args),
    { writeResultFile },
  ) as JsonValue;
}

export function createSlackSearchAction(
  context: () => { search(query: string, dateFrom?: string, dateTo?: string, channelId?: string): Promise<unknown> },
  writeResultFile: (value: unknown) => Promise<string>,
): (args: { query: string; date_from?: string; date_to?: string; channel_id?: string | null }) => Promise<unknown> {
  return async (args) => boundLargeToolResult(
    await context().search(args.query, args.date_from, args.date_to, args.channel_id ?? undefined),
    { writeResultFile },
  );
}

export function isUncertainAssistantTransportFailure(error: unknown, endpointState: ManagedEndpointContract["state"]): boolean {
  return endpointState !== "ready" || (error instanceof AppError && new Set(["ENDPOINT_UNAVAILABLE", "OPERATION_UNCERTAIN"]).has(error.code));
}

function workerAttachmentHoldId(contextId: string, attemptId: string, callId: string): string {
  return `worker-send:${createHash("sha256").update(`${contextId}\0${attemptId}\0${callId}`).digest("hex")}`;
}

// The one derivation of a send's per-attachment hold id. The live handler retains under it and
// recovery releases or transfers under it, so if those ever disagreed the holds would leak
// silently — the attachment row and its file are pinned until the hold is released. Shared rather
// than tested so they cannot disagree at all.
export function sendAttachmentHoldId(
  contextId: string, attemptId: string, callId: string, index: number,
): string {
  return `${workerAttachmentHoldId(contextId, attemptId, callId)}:${index}`;
}

function isProvenSendNoEffect(error: unknown): boolean {
  return error instanceof AppError && new Set(["UNKNOWN_SESSION", "SESSION_DETACHED", "SESSION_BUSY", "SESSION_IDLE", "OPERATION_CONFLICT", "CAPACITY_EXCEEDED"]).has(error.code);
}

function normalizeAppServerTime(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.abs(value) < 1_000_000_000_000 ? value * 1_000 : value;
}

async function settleAll(promises: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (errors.length > 0) throw new AggregateError(errors, "one or more chat adapters failed to stop");
}

async function shutdownAdapter(adapter: ChatAdapter): Promise<void> {
  let first: unknown;
  try { await adapter.stop(); } catch (error) { first = error; }
  try { await adapter.close(); } catch (error) { first ??= error; }
  if (first) throw first;
}

function adapterPrimaryBinding(adapter: ChatAdapter | undefined, expectedId: string): ConversationBinding | undefined {
  if (!adapter) return undefined;
  const binding = adapter.primaryBinding;
  if (!binding || binding.adapterId !== expectedId) throw new AppError("CONFIGURATION_ERROR", `${expectedId} primary binding is unavailable`);
  return binding;
}

function unavailablePrimary(label: string): never {
  throw new AppError("CONFIGURATION_ERROR", `${label} primary direct message is unavailable`);
}

function isRetryableWeixinIngressFailure(error: unknown): boolean {
  return authorizationIncident(error) !== undefined || (error instanceof WeixinApiError
    && new Set(["authorization", "rate_limit", "service", "unknown"]).has(error.category));
}

// A hostname as a file-name part: anything outside [A-Za-z0-9._-] becomes `_`.
function safeFileToken(value: string): string {
  const token = value.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "_");
  return token.length > 0 ? token.slice(0, 64) : "host";
}
