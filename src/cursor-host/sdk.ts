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
}

// Cursor's stream-json events, as observed from the headless CLI and the SDK: `system` (init,
// carrying session_id/cwd/model), `thinking`, `assistant`, `tool_call`, `result`.
export interface CursorStreamEvent {
  readonly type: string;
  readonly subtype?: string;
  readonly session_id?: string;
  readonly message?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface CursorRun {
  readonly id: string;
  stream(): AsyncIterable<CursorStreamEvent>;
  // Local runs only. "complete_delivered" means the steer reached the running turn;
  // "revert_to_followup" means it did not and the text will be delivered as a new turn instead,
  // which is a different thing from a delivered steer and must not be reported as one.
  steer(text: string): Promise<"complete_delivered" | "revert_to_followup">;
  cancel(): Promise<void>;
  wait(): Promise<CursorRunResult>;
}

export interface CursorAgent {
  readonly id: string;
  send(input: string | { text: string }): Promise<CursorRun>;
}

export interface CursorAgentFactory {
  create(options: {
    apiKey: string;
    model: { id: string };
    local: { cwd: string };
    mcpServers?: Record<string, unknown>;
  }): Promise<CursorAgent>;
  resume(agentId: string, options?: { apiKey: string }): Promise<CursorAgent>;
}

export interface CursorSdk {
  readonly Agent: CursorAgentFactory;
  readonly version?: string;
}
