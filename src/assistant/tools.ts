import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, observedOutcome } from "../core/errors.ts";
import { parseDirective } from "../directives/parser.ts";
import type { OperationRecord, OperationStore } from "../storage/operation-store.ts";
import type { AttemptScope } from "./attempt-scope.ts";

export interface ToolCallContext { sourceContextId: string; attemptId: string; turnId?: string; callId: string; toolFence?: number; signal?: AbortSignal }
export type ToolHandler = (context: ToolCallContext, args: unknown) => Promise<unknown>;
export interface ToolActionContext extends ToolCallContext { effectiveSourceContextId: string; operationId: string; operationCreatedAt: number; operationSequence: number; checkpoint(receipt: unknown): void }

const nickname = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u).describe("the managed session's short unique nickname");
const endpoint = () => z.string().describe("endpoint id (e.g. 'local', 'claude-local', a catalog id); omit for the default endpoint");
export const ASSISTANT_TOOL_SCHEMAS = {
  list_managed_sessions: z.object({}).strict(),
  discover_sessions: z.object({ endpoint: endpoint().optional(), search: z.string().describe("filter by a substring of the id/cwd/preview").optional(), cwd: z.string().describe("only sessions whose working directory equals this path").optional(), cursor: z.string().describe("pagination cursor from a previous call").optional(), limit: z.number().int().positive().max(100).describe("max results (1-100)").optional() }).strict(),
  get_session_status: z.object({ nickname: nickname }).strict(),
  create_session: z.object({ nickname, project_dir: z.string().min(1).describe("absolute project directory; omit to use default_projects_root/<nickname>").optional(), endpoint: endpoint().optional() }).strict(),
  adopt_session: z.object({ nickname, thread_id: z.string().min(1).describe("native thread id to adopt (from discover_sessions)"), endpoint: endpoint().optional(), cwd: z.string().min(1).describe("the thread's working directory as discover_sessions reported it; required for Cursor threads, ignored for others").optional() }).strict(),
  rename_session: z.object({ old_nickname: nickname, new_nickname: nickname }).strict(),
  unadopt_session: z.object({ nickname, force: z.boolean().describe("release without proving the session idle; use when the native state cannot be read at all").optional() }).strict(), archive_session: z.object({ nickname }).strict(),
  send_to_session: z.object({ nickname, content: z.string().describe("the message text to send to the worker"), attachment_ids: z.array(z.string()).describe("attachment ids to include, in order").default([]), mode: z.enum(["start", "steer"]).describe("'start' = new turn (fails if one is running); 'steer' = queue onto the active turn") }).strict(),
  read_worker_message: z.object({ nickname, message_id: z.string().min(1).describe("worker message id (from a notification)") }).strict(),
  inspect_worker_conversation: z.object({
    nickname,
    count: z.number().int().positive().max(50).describe("how many recent user and worker messages to inspect (1-50)").default(20),
    before: z.string().min(1).max(16_384).describe("pagination cursor from a previous call").optional(),
    include_commentary: z.boolean().describe("include worker commentary messages; false returns user messages and final answers only").default(false),
  }).strict(),
  collect_messages: z.object({ nickname, count: z.number().int().positive().describe("how many of the most-recent final messages to deliver (max 20)") }).strict(),
  interrupt_session: z.object({ nickname, turn_id: z.string().describe("specific turn to interrupt; omit for the active turn").optional() }).strict(),
  compact_session: z.object({ nickname }).strict(),
  list_models: z.object({ endpoint: endpoint().optional() }).strict(),
  disconnect_endpoint: z.object({
    endpoint: endpoint().min(1).default("local"),
    force: z.boolean().default(false).describe("stop without proving every managed thread idle; interrupts an in-flight turn"),
  }).strict(),
  restart_endpoint: z.object({
    endpoint: endpoint().min(1).default("local"),
    force: z.boolean().default(false).describe("restart without proving every managed thread idle; interrupts an in-flight turn"),
  }).strict(),
  recover_endpoint: z.object({ endpoint: endpoint().min(1).default("local") }).strict(),
  set_session_model: z.object({ nickname, model: z.string().min(1).describe("a model id from list_models; 'default' follows the account/org default") }).strict(),
  set_reasoning_effort: z.object({ nickname, effort: z.string().min(1).describe("a value from list_models.supportedReasoningEfforts (Claude: low|medium|high|xhigh|max)") }).strict(),
  get_options: z.object({
    nickname,
    option: z.enum(["model", "effort", "context_len"]).describe("one option; omitted, every option this provider has").optional(),
  }).strict(),
  set_option: z.object({
    nickname,
    option: z.enum(["model", "effort", "context_len"]),
    value: z.string().min(1).describe("one of get_options(...).values, spelled exactly as it appears there"),
  }).strict(),
  get_goal: z.object({ nickname }).strict(),
  set_goal: z.object({ nickname, objective: z.string().min(1).describe("what the worker should accomplish (replaces any current goal)"), token_budget: z.number().int().positive().describe("optional token budget bounding the goal (Codex)").optional() }).strict(),
  pause_goal: z.object({ nickname }).strict(), resume_goal: z.object({ nickname }).strict(),
  cancel_goal: z.object({ nickname, interrupt_active_turn: z.boolean().describe("also stop the currently running goal turn").optional() }).strict(),
  update_session_notes: z.object({
    nickname,
    project_summary: z.string().max(4_000).describe("concise summary of the worker's project; null to clear").nullable().optional(),
    supervision_objective: z.string().max(4_000).describe("standing supervision goal for this session; null to clear").nullable().optional(),
    pending_follow_up: z.string().max(4_000).describe("the next follow-up you owe; null to clear when resolved").nullable().optional(),
  }).strict().refine((value) => Object.keys(value).some((key) => key !== "nickname"), "at least one manager note field is required"),
  send_chat_message: z.object({ content: z.string().describe("message text to send to the current chat/user") }).strict(),
  prepare_chat_attachment: z.object({ owner: z.string().min(1).describe("owning session nickname, or 'assistant' for the assistant's own workdir"), relative_path: z.string().min(1).describe("file path relative to the owner's root directory") }).strict(),
  send_chat_attachment: z.object({ file_handle: z.string().min(1).describe("file_handle from prepare_chat_attachment"), caption: z.string().describe("optional caption").optional() }).strict(),
  get_chat_history: z.object({
    scope: z.enum(["conversation", "channel"]).describe("'conversation' = this thread; 'channel' = the whole channel"),
    count: z.number().int().positive().max(100).describe("how many messages to read (1-100)"),
    before: z.string().min(1).describe("only messages before this cursor/id").optional(),
  }).strict(),
  search_slack: z.object({
    query: z.string().min(1).describe("search text"),
    date_from: z.string().describe("ISO date lower bound").optional(),
    date_to: z.string().describe("ISO date upper bound").optional(),
    channel_id: z.string().min(1).describe("optional Slack channel id to scope the search; null searches all accessible channels").nullable().default(null),
  }).strict(),
  get_slack_mentions: z.object({ date_from: z.string().describe("ISO date to list mentions since") }).strict(),
} as const;

export const TOOL_NAMES = Object.freeze(Object.keys(ASSISTANT_TOOL_SCHEMAS)) as readonly (keyof typeof ASSISTANT_TOOL_SCHEMAS)[];
export type AssistantToolName = keyof typeof ASSISTANT_TOOL_SCHEMAS;

// Per-tool descriptions surfaced to the assistant's MCP client (the manager MCP server falls
// back to a generic string for tools not listed here). Use these to document behavior the
// assistant must know but can't infer from the schema.
export const TOOL_DESCRIPTIONS: Partial<Record<AssistantToolName, string>> = {
  list_managed_sessions: "List all managed sessions (nickname, endpoint, provider codex|claude|cursor|pi, thread, project dir). Use get_session_status for live status.",
  discover_sessions: "Find existing native threads on an endpoint that can be adopted (most-recent-first). Returns thread ids for adopt_session; creates nothing.",
  get_session_status: "Live status of a managed session: native_status, active turn, model/effort, goal, notes.",
  create_session: "Create a new managed worker session on an endpoint (omit project_dir for default_projects_root/<nickname>).",
  adopt_session: "Adopt an existing native thread under a nickname (validates its native cwd; never repoints).",
  rename_session: "Rename a managed session's nickname (backend-side only; native thread unchanged).",
  unadopt_session: "Release a session WITHOUT archiving its native thread or deleting project files — it stays discoverable/re-adoptable. Works even when the endpoint is unreachable, reporting endpoint_unreachable when idleness could not be proven. Pass force:true for a session whose native state cannot be read at all (status unknown, so idleness is unprovable and the ordinary path can never settle): it releases locally and reports forced, having proven nothing. It stops no remote work — a thread lives in the endpoint's shared app-server, so there is no per-session process to kill; destroying that runtime is disconnect_endpoint with force. Two consequences to know: the released row no longer fences restart_endpoint, and that restart DOES kill a turn still running; and a row left `unadopting` by an earlier crashed unadopt is removed without the native unsubscribe reconciliation would have sent, leaking that subscription.",
  archive_session: "Release a session and mark its native thread archived (still returned by discover_sessions, flagged archived; unadopt leaves it unarchived). Requires a reachable endpoint, because archiving is a claim about the remote thread; if the host is down, unadopt now and re-adopt then archive once it answers.",
  send_to_session: "Send a message to a worker as a new turn (start) or onto the active turn (steer). Used by /pass.",
  read_worker_message: "Read one worker message's full body by id (notifications are metadata-only until read).",
  inspect_worker_conversation: "Inspect a bounded page of the latest native conversation on demand, including user messages, final worker answers, and notices (role 'notice') that started a turn on their own. Set include_commentary=true to also include worker commentary. Structured tool calls/results and reasoning are always excluded. No message id is required; use before to page backward. Large pages return an owner-only temporary JSON path instead of message bodies. QiYan creates no operation/receipt record; the native assistant rollout still records the tool result.",
  collect_messages: "Deliver the worker's last N final message bodies into chat. Used by /collect.",
  interrupt_session: "Interrupt the worker's active turn.",
  compact_session: "Compact a managed session's context (Codex natively; a Claude worker runs its own /compact).",
  list_models: "List an endpoint's selectable models and their supported reasoning efforts. Call before set_session_model / set_reasoning_effort.",
  disconnect_endpoint: "Disconnect an endpoint's runtime; managed sessions recover on next use. Pass force:true to stop an endpoint whose worker status cannot be read or is still working — it destroys the runtime by location rather than proving its identity, interrupts whatever is running, and never queues behind an earlier action. A forced result also reports destroyed_identity, survivors (what outlived SIGKILL, or why nothing could be signalled), server_survived, and interrupted_turns.",
  restart_endpoint: "Restart an endpoint's runtime and restore its managed sessions. Pass force:true to restart an endpoint whose worker status cannot be read or is still working — it interrupts that turn, and is the way past a wedged or unknown status, a parked earlier restart, or an unreachable host. Always reports sessions_restored: false (with sessions_restored_error) when the runtime restarted but its sessions did not recover — the restart itself still succeeded, and recover_endpoint is the retry. A forced result also reports destroyed_identity, survivors, server_survived and interrupted_turns.",
  recover_endpoint: "Retry recovery for an endpoint's managed sessions WITHOUT stopping its runtime: interrupts no turn and needs no idle proof, so prefer it over restart_endpoint whenever the endpoint is reachable. Recovers sessions whose native state is unavailable or unknown, and may resume an idle worker's goal; it does NOT repair a session already reporting error, and no endpoint tool clears a stale writer lock on a remote host. Returns state: recovered | superseded (the endpoint changed under it — call again) | unreachable (go look at the host).",
  set_session_model: "Set a session's model for its next new turn onward (sticky for Claude). Use a list_models value; 'default' = account default.",
  set_reasoning_effort: "Set a session's reasoning effort for its next new turn (sticky for Claude); values from list_models.supportedReasoningEfforts. Prefer get_options/set_option. On Cursor a level the model lacks is mapped to the nearest one below it (or the model's lowest) and reported as `resolved`; other providers refuse it.",
  get_options: "Read a session's settable options -- model, reasoning effort, and (Cursor) context length -- with the exact values its CURRENT model declares, what is requested and what the last turn was sent with. Call this before set_option. An option the provider does not have refuses by name; an option this model does not offer reports settable:false. `maxModeValues` names the values that raise the provider's billing tier (on Cursor, the 1m context is max mode): say so before setting one.",
  set_option: "Set one option on a session for its next new turn, using a value exactly as get_options reported it. Changing the model drops any recorded option the new model does not offer, and the notice names what it dropped.",
  get_goal: "Read the session's current goal (objective + status) or null.",
  set_goal: "Set/replace a worker's goal; the worker's runtime keeps driving it until the worker ends it. A Claude or Cursor goal may report status `pending`: the command was delivered but the session has not acted on it yet. Check get_goal later; re-sending now only queues a duplicate, and a Cursor worker may never apply it.",
  pause_goal: "Pause the goal so its runtime stops driving it (resume_goal continues). Unsupported on Claude and Cursor.",
  resume_goal: "Resume a paused, blocked, or usageLimited goal, or an active goal nothing is running on Cursor and Pi. Unsupported on Claude. A budgetLimited Codex goal needs set_goal with a token_budget above its tokensUsed. On Cursor `pending` means not confirmed yet; check get_goal later.",
  cancel_goal: "Clear the session's goal (interrupt_active_turn also stops the running goal turn).",
  update_session_notes: "Set your manager notes (project_summary / supervision_objective / pending_follow_up); null clears a field.",
  send_chat_message: "Send a message to the current chat/user.",
  prepare_chat_attachment: "Stage a worker's file for chat; returns a file_handle for send_chat_attachment.",
  send_chat_attachment: "Send a prepared attachment (file_handle) to chat with an optional caption.",
  get_chat_history: "Read recent chat history (conversation or channel), up to count messages. Large results return an owner-only temporary JSON path and warning instead of inline bodies.",
  search_slack: "Search Slack messages (query, optional date range and channel_id; null searches all accessible channels). Large results return an owner-only temporary JSON path and warning instead of inline bodies.",
  get_slack_mentions: "List Slack mentions of you since date_from.",
};

type Action = (args: any, context: ToolActionContext) => Promise<any>;

export const EPHEMERAL_READ_TOOLS = new Set<AssistantToolName>(["inspect_worker_conversation", "get_chat_history", "search_slack", "get_slack_mentions"]);

export const READ_ONLY_TOOLS = new Set<AssistantToolName>([
  "list_managed_sessions", "discover_sessions", "get_session_status", "read_worker_message", "inspect_worker_conversation", "list_models", "get_options", "get_goal", "get_chat_history", "search_slack", "get_slack_mentions",
]);

const WAIT_FOR_DURABLE_RECOVERY_TOOLS = new Set<AssistantToolName>(["create_session", "compact_session"]);

export function createAssistantTools(
  operations: OperationStore,
  actions: Partial<Record<AssistantToolName, Action>>,
  options: { maxCollectCount: number; attemptScope?: AttemptScope; waitForTerminal?(operationId: string, signal?: AbortSignal): Promise<void> },
): Record<AssistantToolName, ToolHandler> {
  const result = {} as Record<AssistantToolName, ToolHandler>;
  for (const name of TOOL_NAMES) {
    result[name] = async (context, raw) => {
      const args = ASSISTANT_TOOL_SCHEMAS[name].parse(raw) as any;
      const source = operations.getSourceContext(context.sourceContextId);
      if (!source) throw new AppError("OPERATION_CONFLICT", "tool call is not bound to an active source context");
      if (EPHEMERAL_READ_TOOLS.has(name)) {
        const action = actions[name];
        if (!action) throw new AppError("UNSUPPORTED_CAPABILITY", `tool is not configured: ${name}`);
        return action(args, {
          ...context,
          effectiveSourceContextId: context.sourceContextId,
          operationId: `ephemeral:${context.attemptId}:${context.callId}:${name}`,
          operationCreatedAt: Date.now(),
          operationSequence: 0,
          checkpoint: () => { throw new AppError("UNSUPPORTED_CAPABILITY", `${name} cannot create a durable checkpoint`); },
        });
      }
      let directive: { kind: "pass" | "collect"; binding: unknown } | undefined;
      let operation: OperationRecord | undefined;
      let effectiveSourceContextId = context.sourceContextId;
      const guarded = name === "send_to_session" || name === "collect_messages";
      if (guarded && options.attemptScope) {
        const resolved = await options.attemptScope.resolveSafeguard({
          attemptId: context.attemptId,
          callId: context.callId,
          tool: name,
          args,
          ...(context.toolFence === undefined ? {} : { toolFence: context.toolFence }),
        });
        operation = resolved.operation;
        effectiveSourceContextId = resolved.effectiveSourceContextId;
        if (resolved.directiveKind === "pass") directive = { kind: "pass", binding: { nickname: args.nickname, mode: args.mode, content: args.content, attachment_ids: args.attachment_ids } };
        if (resolved.directiveKind === "collect") directive = { kind: "collect", binding: { nickname: args.nickname, count: args.count } };
      } else if (guarded) {
        const parsed = parseDirective(source.rawText, source.attachmentIds, options.maxCollectCount);
        if (parsed.kind === "malformed") throw new AppError("DIRECTIVE_MISMATCH", parsed.reason);
        if (name === "send_to_session" && parsed.kind === "pass") {
          if (args.content !== parsed.payload || !equalStrings(args.attachment_ids, source.attachmentIds)) {
            throw new AppError("DIRECTIVE_MISMATCH", "send content or attachments differ from the immutable /pass payload", { expectedPayload: parsed.payload, expectedAttachmentIds: source.attachmentIds });
          }
          directive = { kind: "pass", binding: { nickname: args.nickname, mode: args.mode, content: args.content, attachment_ids: args.attachment_ids } };
        } else if (name === "collect_messages" && parsed.kind === "collect") {
          if (args.count !== parsed.count) throw new AppError("DIRECTIVE_MISMATCH", `collection count must be ${parsed.count}`);
          directive = { kind: "collect", binding: { nickname: args.nickname, count: args.count } };
        } else if ((name === "send_to_session" && parsed.kind === "collect") || (name === "collect_messages" && parsed.kind === "pass")) {
          throw new AppError("DIRECTIVE_MISMATCH", `source context requires /${parsed.kind}`);
        }
      }

      const sideEffecting = name === "collect_messages" ? directive?.kind === "collect" : !READ_ONLY_TOOLS.has(name);
      const effectClass = sideEffecting ? "side_effecting" : "read_only";
      if (!options.attemptScope && directive) operation = operations.replayDirective(context.sourceContextId, directive.kind, directive.binding);
      operation ??= operations.prepare({ contextId: effectiveSourceContextId, attemptId: context.attemptId, callId: context.callId, kind: name, args, effectClass, ...(context.toolFence === undefined ? {} : { toolFence: context.toolFence }) });
      if (operation.state === "succeeded") return operation.receipt;
      if (operation.state === "dispatched" || operation.state === "uncertain") {
        if (operation.state === "uncertain" && WAIT_FOR_DURABLE_RECOVERY_TOOLS.has(name) && options.waitForTerminal) {
          return waitForCertainResult(operations, operation.id, name, options.waitForTerminal, context.signal);
        }
        throw new AppError("OPERATION_UNCERTAIN", `${name} may already have taken effect`);
      }
      if (operation.state === "failed") {
        if (name === "create_session" && options.waitForTerminal) throw definiteOperationFailure(name, operation);
        throw new AppError("OPERATION_UNCERTAIN", `${name} previously failed and requires reconciliation`);
      }
      if (!options.attemptScope && directive) operations.bindDirective(context.sourceContextId, directive.kind, directive.binding, operation.id);

      const action = actions[name];
      if (!action) throw new AppError("UNSUPPORTED_CAPABILITY", `tool is not configured: ${name}`);
      if (sideEffecting) operations.markDispatched(operation.id, context.toolFence);
      try {
        const actionResult = await action(directive?.kind === "collect" ? { ...args, direct: true } : args, {
          ...context,
          effectiveSourceContextId,
          operationId: operation.id,
          operationCreatedAt: operation.createdAt,
          operationSequence: operation.sequence,
          checkpoint: (receipt) => operations.checkpoint(operation!.id, receipt, context.toolFence),
        });
        const receipt = directive?.kind === "pass"
          ? { ...(isRecord(actionResult) ? actionResult : { result: actionResult }), nickname: args.nickname, actualText: args.content, attachmentIds: args.attachment_ids, payloadHash: createHash("sha256").update(args.content).digest("hex") }
          : directive?.kind === "collect"
            ? { deliveries: Array.isArray(actionResult) ? actionResult.map((item) => item.deliveryId) : [], count: args.count, nickname: args.nickname }
            : actionResult;
        operations.succeed(operation.id, receipt, context.toolFence);
        return receipt;
      } catch (error) {
        if (operations.get(operation.id)?.state === "uncertain") {
          throw error instanceof AppError && error.code === "OPERATION_UNCERTAIN"
            ? error
            : new AppError("OPERATION_UNCERTAIN", `${name} terminalized before its result could be committed`);
        }
        // An observed outcome outranks every inference below it. `isProvenNoEffect` reasons from
        // what the ledger happens to hold; a handler that went and LOOKED at the target after its
        // call failed knows better, and says so on the error. Both of its verdicts are terminal --
        // see ObservedOutcome for why "unknown on the host" is still an answer and not a fence.
        const uncertain = sideEffecting && observedOutcome(error) === undefined
          && !isProvenNoEffect(error, operations.get(operation.id));
        const failure = { message: error instanceof Error ? error.message : String(error) };
        if (uncertain) {
          operations.fail(operation.id, failure, true, context.toolFence);
          if (WAIT_FOR_DURABLE_RECOVERY_TOOLS.has(name) && options.waitForTerminal) {
            return waitForCertainResult(operations, operation.id, name, options.waitForTerminal, context.signal);
          }
          throw new AppError("OPERATION_UNCERTAIN", `${name} may already have taken effect; wait for durable reconciliation before retrying`);
        }
        operations.failAndUnbind(operation.id, failure, context.toolFence);
        throw error;
      }
    };
  }
  return result;
}

async function waitForCertainResult(
  operations: OperationStore,
  operationId: string,
  name: AssistantToolName,
  waitForTerminal: (operationId: string, signal?: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<unknown> {
  await waitForTerminal(operationId, signal);
  const operation = operations.get(operationId);
  if (operation?.state === "succeeded") return operation.receipt;
  if (operation?.state === "failed") throw definiteOperationFailure(name, operation);
  throw new AppError("OPERATION_UNCERTAIN", `${name} reconciliation returned without a terminal result`);
}

function definiteOperationFailure(name: AssistantToolName, operation: OperationRecord): AppError {
  const reason = isRecord(operation.error) && typeof operation.error.message === "string"
    ? operation.error.message
    : "durable reconciliation proved that it did not complete";
  return new AppError("OPERATION_FAILED", `${name} failed: ${reason}`, { operationId: operation.id });
}

function equalStrings(left: readonly string[], right: readonly string[]): boolean { return left.length === right.length && left.every((value, index) => value === right[index]); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }

const provenNoEffectCodes = new Set([
  "UNKNOWN_SESSION", "AMBIGUOUS_SESSION", "SESSION_DETACHED", "SESSION_BUSY", "SESSION_IDLE", "THREAD_NOT_FOUND",
  "UNSUPPORTED_CAPABILITY", "ATTACHMENT_INVALID", "OPERATION_CONFLICT", "CAPACITY_EXCEEDED", "PERMISSION_BLOCKED",
  "CONFIGURATION_ERROR",
]);
// The lifecycle verbs checkpoint `draining` as the FIRST thing they do once a shutdown target is
// resolved -- before a single managed thread is drained, and long before the runtime is stopped.
const endpointLifecycleKinds = new Set(["restart_endpoint", "disconnect_endpoint"]);

function isProvenNoEffect(error: unknown, operation?: OperationRecord): boolean {
  if (operation?.kind === "create_session" && isRecord(operation.receipt)) {
    if (operation.receipt.dispatchStarted === true) return false;
    if (operation.receipt.dispatchStarted === false) return true;
  }
  // No receipt AT ALL on a lifecycle verb means not even `draining` was written, so the failure
  // happened while resolving the shutdown target and no runtime was stopped. That is the whole
  // hazard `uncertain` fences an endpoint against: a stop that may or may not have completed.
  //
  // Recording it uncertain instead was self-defeating on the exact endpoints it mattered for. An
  // endpoint whose runtime cannot be reached fails here EVERY time, and while the row is
  // uncertain it fences every later lifecycle action on that endpoint -- so the disconnect that
  // would end the situation is refused by the wreckage of the restart that could not happen.
  // One endpoint spent four days that way and another 97 hours.
  //
  // Deliberately an ABSENT receipt, not an early phase. `idle_proven` is checkpointed before a
  // non-atomic stop, so it can sit on a row whose runtime did go down; only "nothing was written"
  // is proof.
  //
  // An absent receipt does NOT prove that nothing happened. Resolving the shutdown target can
  // start an endpoint for proof, and it can now also RECLAIM one -- tearing down a tmux session
  // and signalling a process group, including work the endpoint's own user started. Neither is
  // what this fence protects against: it exists for a stop that may or may not have completed on
  // the target runtime, and the reclaim proves the runtime it tore down was not serving. The
  // manager reopens or discards a started endpoint on its own way out, and a reclaim reports its
  // collateral through `onReclaimed` rather than through this row.
  if (operation && endpointLifecycleKinds.has(operation.kind) && operation.receipt === undefined) return true;
  return error instanceof AppError && provenNoEffectCodes.has(error.code);
}
