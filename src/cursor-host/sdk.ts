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
  // Local runs only. "complete_delivered" means the steer reached the running turn.
  //
  // "revert_to_followup" is NOT VERIFIED here, and the two possible readings differ in a way
  // that matters: either the SDK has already queued the text to arrive as its own turn, or it
  // delivered nothing. QiYan assumes the first — the name says "revert TO followup", and under
  // the second reading the cost of being wrong is the owner's instruction reaching a coding
  // agent twice, which is worse than a steer they can simply repeat. So the outcome is reported
  // as uncertain and nothing is re-sent automatically. See §11 of the harness design.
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
