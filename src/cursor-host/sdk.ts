// The slice of `@cursor/sdk` this host uses, declared here rather than imported as types.
//
// The SDK is NOT bundled, for the same reason the Claude Agent SDK is not: it is resolved from
// the machine's own installation at runtime. Declaring the surface we depend on means the host
// compiles and is testable without it installed, and means the exact set of SDK behaviour QiYan
// relies on is readable in one place instead of inferred from call sites.

export interface CursorRunResult {
  readonly status?: string;
  readonly request_id?: string;
  readonly usage?: Record<string, unknown>;
  // `RunResult.error`, "terminal failure details when available" (run.d.ts): `{ message, code? }`.
  readonly error?: { readonly message?: unknown; readonly code?: unknown };
}

// Cursor's stream-json events, as observed from the headless CLI and the SDK: `system` (init,
// carrying session_id/cwd/model), `thinking`, `assistant`, `tool_call`, `result`.
//
// Every one of them carries `run_id` and `agent_id` (messages.d.ts:17-62). `tool_call` adds
// `call_id`, `name`, `status` ("running" | "completed" | "error"), and optional `args`/`result`;
// `thinking` adds `text`. Measured on a real run, `assistant` arrives as token-level deltas --
// 66 events for one short answer -- and a `tool_call` between two runs of them is the only
// message boundary the SDK publishes, since `SDKAssistantMessage.message` is `{ role, content }`
// and carries no message id.
export interface CursorStreamEvent {
  readonly type: string;
  readonly subtype?: string;
  readonly session_id?: string;
  readonly message?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

// The SDK's own shape: two bare strings, or an object for the queued case. Modelled exactly,
// because a `!== "complete_delivered"` check against an OBJECT silently takes the wrong branch.
//
// Quoted from `@cursor/sdk/dist/esm/run.d.ts:9-28`, so the next reader can re-check it in ten
// seconds instead of re-deriving it, and so an SDK bump that changes it is visible:
//
//   "What the caller must do with a steered message: drop it because the turn has it
//    ("complete_delivered"), send it as an ordinary follow-up ("revert_to_followup"), or drop it
//    because the server queued it as a follow-up ({ outcome: "queued" }). `run` is the run that
//    follow-up starts, absent when the server does not name it. Ownership transfers on
//    "complete_delivered" and "queued"."
export type SteerAckOutcome =
  | "complete_delivered"
  | "revert_to_followup"
  | { outcome: "queued"; run?: unknown };

export interface CursorRun {
  readonly id: string;
  stream(): AsyncIterable<CursorStreamEvent>;
  // Local runs only. VERIFIED against the SDK's own definition of SteerAckOutcome, which states
  // what the caller must do with each:
  //
  //   "complete_delivered"    drop it, the turn has it
  //   "revert_to_followup"    SEND IT as an ordinary follow-up — the SDK did not take it
  //   { outcome: "queued" }   drop it, the server queued it as a follow-up itself
  //
  // Ownership transfers on "complete_delivered" and "queued"; it stays with the caller on
  // "revert_to_followup". So a re-send is required there, not merely permitted — an earlier
  // reading of this as "the SDK will deliver it" would have dropped the owner's steer entirely.
  // "confirm_steering" is documented as never observable here, because `steer` stays pending
  // through it and settles on whichever terminal outcome follows.
  // OPTIONAL on the SDK's own `Run` (`@cursor/sdk/dist/esm/run.d.ts:71`): a run that does
  // not support steering simply has no method, so callers must check before calling.
  steer?(text: string): Promise<SteerAckOutcome>;
  cancel(): Promise<void>;
  wait(): Promise<CursorRunResult>;
}

export interface CursorModelSelection {
  readonly id: string;
  readonly params?: ReadonlyArray<{ id: string; value: string }>;
}

export interface CursorAgent {
  // `agentId`, NOT `id`. Declared as `readonly agentId: string` on the SDK's own `SDKAgent`
  // (`@cursor/sdk/dist/esm/agent.d.ts:9`). This interface said `id`, so every read was
  // `undefined`: QiYan never learned the agent it had just created, could not checkpoint a
  // thread id, and every `create_session` fell through to recovery, which reported it as
  // "worker discovery proved the requested thread was not created" -- a message about the wrong
  // thing entirely. The stand-in agreed because the stand-in was written from the same mistake.
  readonly agentId: string;
  // Mirrors `SDKAgent.send(message, options?)`: the message carries text and optional images,
  // and the options carry a model that applies to this turn and is kept afterwards.
  send(
    input: string | { text: string; images?: ReadonlyArray<Record<string, unknown>> },
    // `model` is a ModelSelection OBJECT, not a string. A string throws
    // `ConfigurationError: Cannot use this model: undefined` at the first real send -- the SDK
    // reads `.id` off it. `params` is how a reasoning effort is carried, since Cursor has no
    // separate effort setting.
    options?: { model?: CursorModelSelection },
  ): Promise<CursorRun>;
  // The CLI's `/summarize`: compacts the conversation now to free context. Compaction also
  // happens AUTOMATICALLY, and both report through the same `summary` stream message — so
  // observing it and triggering it are two separate jobs, not one.
  summarize(): Promise<CursorRun>;
  // Continues the interrupted turn from its last saved step, as a new run, without sending the
  // prompt again (`agent.d.ts`: "never sends a prompt again"). Optional on the SDK's own
  // interface; an SDK without it leaves a dropped turn failed, as before.
  resumeTurn?(): Promise<CursorRun>;
}

// `settingSources` names the ambient Cursor settings layers the SDK loads from disk: project
// (`AGENTS.md`, `.cursor/rules/`), user (`~/.cursor/skills/`, `~/.cursor/mcp.json`), team, mdm,
// and plugins. It FAILS CLOSED: omit it and the SDK's normalizer returns every layer false, so
// none of the machine's Cursor configuration is read. The `cursor-agent` CLI is a separate
// embedder that turns these on for itself; nothing is shared between them, and there is no
// config file, `Cursor.configure` field, or environment variable that supplies this.
export interface CursorLocalAgentOptions {
  cwd: string;
  settingSources?: readonly string[];
  // Told when a run's transport retry changes state. "reconnecting" comes when the SDK commits to
  // a retry that is not immediate -- the first retry of a run is immediate and is not reported --
  // and "connected" on the first frame a retried attempt receives, which may be only a
  // keep-alive. A healthy run, however long its tool call, reports neither.
  // Not persisted by the SDK: passed on create and on resume alike.
  onConnectionStateChange?: (state: { state: "connected" } | { state: "reconnecting"; attempt: number }) => void;
}

// One row of `Agent.list`. `archived` is documented as "undefined on older shapes", so an
// absent value means NOT archived rather than unknown -- the SDK has no third state here.
export interface CursorAgentInfo {
  readonly agentId?: unknown;
  readonly name?: unknown;
  readonly summary?: unknown;
  readonly lastModified?: unknown;
  readonly createdAt?: unknown;
  readonly status?: unknown;
  readonly archived?: unknown;
  readonly cwd?: unknown;
}

export interface CursorAgentFactory {
  create(options: {
    apiKey: string;
    model: { id: string };
    local: CursorLocalAgentOptions;
    mcpServers?: Record<string, unknown>;
  }): Promise<CursorAgent>;
  // `local` is accepted here too, because the SDK does not persist these options with the agent:
  // "Not persisted. Pass it again on `Agent.resume`" (options.d.ts:296). A resume that omits them
  // reopens the conversation with different ambient context than the one that created it.
  // `model` is NOT persisted either, and a local agent resumed without one can still run a turn
  // (`send` carries its own) while every call that has no model of its own -- `summarize()`
  // among them -- throws "Local SDK agents require an explicit `model`".
  resume(agentId: string, options?: {
    apiKey: string;
    model?: { id: string };
    local?: CursorLocalAgentOptions;
    mcpServers?: Record<string, unknown>;
  }): Promise<CursorAgent>;
  // Optional, like the model catalogue: the host pins no SDK version, so a build without these
  // must refuse by name rather than crash on an undefined call.
  list?(options: {
    runtime: "local";
    cwd?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items?: ReadonlyArray<CursorAgentInfo>; nextCursor?: string }>;
  archive?(agentId: string, options?: { cwd?: string }): Promise<unknown>;
  unarchive?(agentId: string, options?: { cwd?: string }): Promise<unknown>;
  // `Agent.cancelRun(runId, options?)` (stubs.d.ts:59), which marks the run terminal as
  // CANCELLED and clears the agent's `activeRunId` (`markRunTerminal`). Optional for the same
  // reason as the rest: this host pins no SDK version, so a build without it must refuse by name
  // rather than crash.
  //
  // The options are `GetRunOptions` (agent.d.ts:150), whose LOCAL variant is
  // `{ runtime?: "local"; cwd?: string; store?: LocalAgentStore }` -- `cwd` at the top level and
  // no `apiKey`, which belongs to the cloud variant only. The bundle also accepts
  // `local: { cwd }` as an undeclared fallback, and that spelling is what the first version of
  // this declaration invented; it works, which is exactly how `filter: { agentId }` survived in
  // history.ts long enough to make every read return the whole workspace. Quoted now.
  //
  // `cwd` is what scopes the lookup: it becomes `scopedWorkspaceRef`, and without it `listAgents`
  // drops its filter and `findRunById` walks every agent in the state root -- so a missing `cwd`
  // is not a slower cancel, it is a cancel that can resolve a run id from another workspace.
  cancelRun?(runId: string, options?: { runtime?: "local"; cwd?: string }): Promise<void>;
}

// Background commands, as the `cursor-sdk-subagents` wrapper reports them (`src/shells.ts` there).
// The stock SDK keeps such commands running after their turn and never says that one ended.
export interface CursorBackgroundShell {
  readonly id: string;
  readonly title: string;
  readonly startedAt: number;
}

export interface CursorFinishedShell {
  readonly id: string;
  readonly title: string;
  readonly status: "success" | "error" | "aborted";
  // For example `exit_code=1` or `signal=SIGTERM`.
  readonly detail?: string;
  readonly outputPath?: string;
}

export interface CursorShellState {
  readonly running: readonly CursorBackgroundShell[];
  // Ended, and not yet told to the agent. An ordinary `send` or `resumeTurn` carries these along.
  readonly finished: readonly CursorFinishedShell[];
}

export interface CursorShellWatch {
  state(): CursorShellState;
  // Starts a run that tells the agent about every finished command; undefined when there is none.
  // Rejects as `send` does. Results the run did not take before it ended are pending again.
  deliver(options?: { model?: CursorModelSelection }): Promise<{ run: CursorRun; finished: readonly CursorFinishedShell[] } | undefined>;
  // Ends the running commands and drops pending results.
  stop(): Promise<{ stopped: number; remaining: number }>;
  // Stops watching and leaves running commands alone.
  close(): void;
}

export interface CursorSdk {
  readonly Agent: CursorAgentFactory;
  // Present only in the wrapper. `watch` returns undefined when this agent's commands cannot be watched.
  readonly backgroundShells?: {
    watch(agent: CursorAgent, onChange: (state: CursorShellState) => void): CursorShellWatch | undefined;
  };
  // Present only in the wrapper. `active` means it routes HTTP/2 agent streams to Cursor's agent
  // host and falls back to HTTP/1.1 by itself.
  readonly agentTransport?: { readonly active?: boolean };
  // Present only in the wrapper. `active` means it sits in the agent's transport.
  readonly subagents?: { readonly active?: boolean };
  readonly version?: string;
  // Process-wide SDK defaults. `local.diagnosticLogs` makes the local agent write its internal
  // warnings and errors to stderr, among them the `[AGENT_ERROR_DIAGNOSTICS]` line naming each
  // failed attempt's request id and why it was retried or given up. Off by default, which is how
  // a turn the SDK abandoned left no trace of why. Present on builds that have it (1.5.x).
  // `local.useHttp1ForAgent` sends the agent's traffic over HTTP/1.1 (see configureCursorSdkDefaults).
  readonly configureCursorSdk?: (options: { local?: { diagnosticLogs?: boolean | null; useHttp1ForAgent?: boolean | null } }) => void;
  // The account's real model catalogue. The SDK says so itself when a bad id is sent: "Use
  // Cursor.models.list() to discover valid selections." Present on builds that have it.
  readonly Cursor?: {
    readonly models?: {
      // `variants` names each (params -> tier) combination the model offers, including which
      // of them are max mode. It is what makes a context value's PRICE readable.
      list(): Promise<ReadonlyArray<{ id?: unknown; displayName?: unknown; parameters?: unknown; variants?: unknown }>>;
    };
  };
}
