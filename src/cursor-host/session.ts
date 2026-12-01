import { AppError } from "../core/errors.ts";
import type { CursorAgent, CursorRun, CursorSdk, CursorStreamEvent } from "./sdk.ts";

// One Cursor session: an `Agent` plus whichever run is live on it.
//
// Mirrors ClaudeHostSession deliberately. The two providers differ in their SDKs and not in what
// a session IS, so the shapes core sees — accepted, completed, interrupted, with a uuid the
// caller chose — stay the same and the dispatcher above never learns which it has.

export type CursorSessionEvent =
  | { type: "session/init"; sessionId: string; at: number; message: Record<string, unknown> }
  | { type: "session/error"; sessionId: string; at: number; message: string }
  | { type: "session/closed"; sessionId: string; at: number }
  | { type: "turn/accepted"; sessionId: string; at: number; uuid: string }
  | { type: "turn/completed"; sessionId: string; at: number; uuid?: string; status: "completed" | "failed" | "interrupted"; result?: Record<string, unknown> }
  | { type: "content/assistant"; sessionId: string; at: number; message: Record<string, unknown> };

export interface CursorSessionStatus {
  sessionId: string;
  activity: "idle" | "working";
  inFlightTurns: string[];
  // Cursor has no equivalent of Claude's backgrounded tasks, so this is always empty. It is
  // reported anyway so a quiesce reading has the same shape for both providers and the drain
  // contract does not need to know which it is looking at.
  backgroundTasks: never[];
}

export interface CursorSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly model: string;
  readonly apiKey: string;
  readonly mcpServers?: Record<string, unknown>;
  readonly agentId?: string;
  readonly now?: () => number;
}

export class CursorSession {
  private agent: CursorAgent | undefined;
  private run: CursorRun | undefined;
  private activeUuid: string | undefined;
  private closed = false;
  private readonly accepted = new Set<string>();
  private readonly listeners = new Set<(event: CursorSessionEvent) => void>();
  private settling: Promise<void> | undefined;

  constructor(private readonly sdk: CursorSdk, private readonly options: CursorSessionOptions) {}

  private get now(): number { return (this.options.now ?? Date.now)(); }

  subscribe(listener: (event: CursorSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // `resume` reopens an existing agent rather than forking one, so a worker that QiYan restarts
  // continues its own conversation instead of starting a second one beside it.
  async open(): Promise<CursorSessionStatus> {
    if (this.agent) return this.status();
    this.agent = this.options.agentId === undefined
      ? await this.sdk.Agent.create({
        apiKey: this.options.apiKey,
        // Required for a local agent, not optional: the SDK refuses to pick one.
        model: { id: this.options.model },
        local: { cwd: this.options.cwd },
        // Inline, per session. The alternative is writing `.cursor/mcp.json` into the user's
        // own repository, which is not QiYan's file to create.
        ...(this.options.mcpServers ? { mcpServers: this.options.mcpServers } : {}),
      })
      : await this.sdk.Agent.resume(this.options.agentId, { apiKey: this.options.apiKey });
    this.emit({ type: "session/init", sessionId: this.options.sessionId, at: this.now, message: { agentId: this.agent.id, cwd: this.options.cwd, model: this.options.model } });
    return this.status();
  }

  get agentId(): string | undefined { return this.agent?.id; }

  // False when this uuid was already accepted, so a retry after an ambiguous transport failure
  // reports "already accepted" instead of queueing a second turn.
  async send(uuid: string, text: string): Promise<boolean> {
    if (this.closed) throw new AppError("SESSION_DETACHED", `cursor session is closed: ${this.options.sessionId}`);
    if (this.accepted.has(uuid)) return false;
    const agent = this.agent;
    if (!agent) throw new AppError("UNKNOWN_SESSION", `cursor session is not open: ${this.options.sessionId}`);
    if (this.run) throw new AppError("SESSION_BUSY", `cursor session has a turn in flight: ${this.options.sessionId}`);
    this.accepted.add(uuid);
    const run = await agent.send(text);
    this.run = run;
    this.activeUuid = uuid;
    this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid });
    this.settling = this.consume(run, uuid);
    return true;
  }

  // A steer is reported as delivered ONLY when the SDK says `complete_delivered`.
  // `revert_to_followup` means the text will arrive as a new turn instead, which is a different
  // outcome and would be a lie to report as a steer.
  async steer(text: string): Promise<"complete_delivered" | "revert_to_followup"> {
    const run = this.run;
    if (!run) throw new AppError("SESSION_IDLE", `cursor session has no turn to steer: ${this.options.sessionId}`);
    return await run.steer(text);
  }

  async interrupt(): Promise<void> {
    const run = this.run;
    if (!run) return;
    await run.cancel();
    await this.settling;
  }

  status(): CursorSessionStatus {
    return {
      sessionId: this.options.sessionId,
      activity: this.run ? "working" : "idle",
      inFlightTurns: this.activeUuid ? [this.activeUuid] : [],
      backgroundTasks: [],
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // Cancel before waiting: an uncancelled run settles on its own schedule, and a close that
    // waited for it would be unbounded. The turn settles as interrupted either way, which is
    // what a caller waiting on it has to be told.
    if (this.run) await this.run.cancel().catch(() => undefined);
    await this.settling?.catch(() => undefined);
    this.emit({ type: "session/closed", sessionId: this.options.sessionId, at: this.now });
    this.listeners.clear();
  }

  // Drains the run's event stream and settles the turn exactly once, whatever the stream does.
  // A turn that ends without a terminal event is reported as failed rather than left in flight:
  // core is waiting on it, and "no answer" is not a state it can reconcile.
  private async consume(run: CursorRun, uuid: string): Promise<void> {
    let status: "completed" | "failed" | "interrupted" = "failed";
    let result: Record<string, unknown> | undefined;
    try {
      for await (const event of run.stream()) {
        this.project(event);
      }
      const outcome = await run.wait();
      result = outcome as Record<string, unknown>;
      status = terminalStatus(outcome.status);
    } catch (error) {
      status = this.closed ? "interrupted" : "failed";
      this.emit({
        type: "session/error", sessionId: this.options.sessionId, at: this.now,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.run = undefined;
      this.activeUuid = undefined;
      this.emit({
        type: "turn/completed", sessionId: this.options.sessionId, at: this.now, uuid, status,
        ...(result === undefined ? {} : { result }),
      });
    }
  }

  private project(event: CursorStreamEvent): void {
    if (event.type === "assistant" && event.message) {
      this.emit({ type: "content/assistant", sessionId: this.options.sessionId, at: this.now, message: event.message });
      return;
    }
    if (event.type === "system" && event.subtype === "init") {
      this.emit({ type: "session/init", sessionId: this.options.sessionId, at: this.now, message: { ...event } });
    }
  }

  private emit(event: CursorSessionEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* a subscriber must never break the session that fed it */ }
    }
  }
}

function terminalStatus(value: unknown): "completed" | "failed" | "interrupted" {
  if (value === "completed" || value === "success") return "completed";
  if (value === "cancelled" || value === "canceled" || value === "interrupted") return "interrupted";
  return "failed";
}
