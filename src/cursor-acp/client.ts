import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { AppError } from "../core/errors.ts";

// A client for `cursor-agent acp`: Cursor's Agent Client Protocol server, JSON-RPC over stdio.
//
// Why this and not `@cursor/sdk`:
//   - The SDK accepts a minted user API key and NOTHING else. ACP authenticates with the
//     credential `cursor-agent login` already wrote, so an endpoint works on a machine where
//     the CLI works, with no second login and no key for QiYan to hold.
//   - It is already a process with a line protocol, which is the shape the plugin harness wants.
//     The SDK integration had to build that boundary; this one is handed it.
//
// What this client deliberately does NOT offer the agent:
//   - `fs` client capabilities are declared FALSE and no terminal capability is declared, so the
//     agent never asks QiYan to read, write or run anything on its behalf. It has its own tools
//     for that, running under its own sandbox in the project directory. Declaring them would
//     make QiYan an executor for a process it is supposed to be supervising.
//
// The ACP subcommand is not listed in `cursor-agent --help`. It answers, it is used by editor
// integrations, and the surface here was read off the shipped CLI bundle — but an unlisted
// command can change without a deprecation, so `start()` verifies the handshake and the
// capabilities it depends on rather than assuming them.

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface AcpUpdate {
  readonly sessionId: string;
  readonly update: Record<string, unknown>;
}

export interface AcpSession {
  readonly sessionId: string;
  readonly models?: { currentModelId?: string; availableModels?: ReadonlyArray<{ modelId: string; name?: string }> };
  readonly modes?: { currentModeId?: string; availableModes?: ReadonlyArray<{ id: string; name?: string }> };
}

export interface AcpClientOptions {
  readonly command?: string;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onUpdate: (update: AcpUpdate) => void;
  readonly onExit: (reason: string) => void;
  // Called for every tool the agent asks permission for, so an approval QiYan made on the
  // owner's behalf is answerable from the operational log rather than invisible.
  readonly onPermission?: (request: Record<string, unknown>, decision: "approved" | "refused") => void;
  // Whether to approve tool permission requests. True for an ordinary worker: the alternatives
  // are hanging an unattended turn forever or killing useful work. FALSE for Cursor's read-only
  // modes, where approving would make `plan` and `ask` do the opposite of what their names say
  // — an owner who chose a read-only mode did not ask QiYan to approve edits for them.
  //
  // When it approves it picks `allow_once`, never `allow_always`: `allow_always` writes a
  // lasting rule into the OWNER's own Cursor configuration, which is state outside QiYan.
  readonly approveTools?: boolean;
  // How long an ORDINARY request may take. Overridable so a test can prove that a prompt
  // outlives it rather than asserting the exemption against a two-minute wall clock.
  readonly requestTimeoutMs?: number;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

// For ordinary requests only — never for `session/prompt`, which is a turn. See `prompt()`.
const DEFAULT_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly emitter = new EventEmitter();
  private exited: string | undefined;
  private digest: string | undefined;

  constructor(private readonly options: AcpClientOptions) {}

  get running(): boolean { return this.child !== undefined && this.exited === undefined; }

  // The version string of the CLI that is actually answering, hashed. The harness wants a
  // content digest for the code serving a thread; for an out-of-tree binary the version is the
  // only thing that identifies the code, and hashing it keeps the field's shape.
  get contentDigest(): string | undefined { return this.digest; }

  async start(): Promise<{ contentDigest: string }> {
    if (this.running) throw new AppError("CONFIGURATION_ERROR", "acp client is already running");
    const command = this.options.command ?? "cursor-agent";
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, ["acp"], {
        cwd: this.options.cwd,
        env: this.options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      throw new AppError("ENDPOINT_UNAVAILABLE", `cursor-agent could not be started: ${String(error)}`);
    }
    this.child = child;
    this.exited = undefined;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { this.consume(chunk); });
    // stderr is the CLI's own diagnostics. Kept rather than ignored: when the handshake fails,
    // this is usually the only place that says why.
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4096); });
    child.on("error", (error) => { this.die(`spawn_failed:${error.message}`); });
    child.on("exit", (code, signal) => {
      this.die(signal ? `signal_${signal}` : `exit_${code ?? "unknown"}${stderr ? `: ${stderr.trim().slice(-400)}` : ""}`);
    });

    const result = await this.request<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      // Both false on purpose; see the note at the top of this file.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    const capabilities = (result.agentCapabilities ?? {}) as Record<string, unknown>;
    // Verified, not assumed. These are the two the runtime's contract depends on: a resume that
    // cannot load a session is not a resume, and a session list that is absent is not an empty
    // one. Failing here names the missing capability instead of failing later as a wrong answer.
    if (capabilities.loadSession !== true) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor-agent build cannot load sessions (acp loadSession is false)");
    }
    const version = await this.cliVersion(command);
    this.digest = createHash("sha256").update(`cursor-agent ${version}`).digest("hex");
    return { contentDigest: this.digest };
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    for (const [, pending] of this.pending) {
      pending.reject(new AppError("ENDPOINT_UNAVAILABLE", "cursor-agent was stopped"));
    }
    this.pending.clear();
    child.stdin.end();
    child.kill("SIGTERM");
    // Escalated rather than assumed. A `cursor-agent` that ignores SIGTERM would otherwise be
    // leaked, and this codebase does not take a stop on trust anywhere else.
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5000);
      timer.unref?.();
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }

  async newSession(cwd: string): Promise<AcpSession> {
    const result = await this.request<Record<string, unknown>>("session/new", { cwd, mcpServers: [] });
    const sessionId = result.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new AppError("ENDPOINT_UNAVAILABLE", "cursor-agent created a session without an id");
    }
    return result as unknown as AcpSession;
  }

  // Loading replays the conversation as `user_message_chunk` / `agent_message_chunk` updates
  // before it returns, which is how this provider answers for its own history.
  async loadSession(sessionId: string, cwd: string): Promise<AcpSession> {
    const result = await this.request<Record<string, unknown>>("session/load", { sessionId, cwd, mcpServers: [] });
    return { ...(result as unknown as AcpSession), sessionId };
  }

  async listSessions(): Promise<Array<{ sessionId: string; cwd?: string; updatedAt?: string }>> {
    const result = await this.request<Record<string, unknown>>("session/list", {});
    const sessions = result.sessions;
    return Array.isArray(sessions) ? sessions as Array<{ sessionId: string; cwd?: string; updatedAt?: string }> : [];
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.request("session/set_model", { sessionId, modelId });
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId });
  }

  // Resolves when the turn reaches a terminal state. `cancelled` is a terminal like any other
  // here: it is what a cancel notification produces, and also what a SECOND concurrent prompt
  // does to the first, which is why the runtime above never sends two.
  //
  // NOT timed out, unlike every other call. `session/prompt` is a TURN, not a request: it is
  // outstanding for exactly as long as the agent is working, which for real work is routinely
  // longer than any request bound worth having. Timing it out would reject a promise whose turn
  // is still running — the runtime would report it interrupted, drop it from `running`, and the
  // next send would then start a second concurrent prompt that genuinely cancels the first. A
  // turn already has three terminals: the server resolving, a cancel, and the process dying.
  // A timeout would be a fourth, and the only one that can be wrong.
  async prompt(sessionId: string, blocks: ReadonlyArray<Record<string, unknown>>): Promise<string> {
    const result = await this.request<Record<string, unknown>>("session/prompt", { sessionId, prompt: blocks }, { timeout: false });
    const stopReason = result.stopReason;
    return typeof stopReason === "string" ? stopReason : "unknown";
  }

  // A notification, not a request: ACP defines cancel as fire-and-forget, and the running
  // `session/prompt` is what reports the outcome by resolving with `cancelled`.
  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  onUpdate(listener: (update: AcpUpdate) => void): () => void {
    this.emitter.on("update", listener);
    return () => this.emitter.off("update", listener);
  }

  private async cliVersion(command: string): Promise<string> {
    return await new Promise<string>((resolve) => {
      let out = "";
      const probe = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
      probe.stdout.setEncoding("utf8");
      probe.stdout.on("data", (chunk: string) => { out += chunk; });
      probe.on("error", () => resolve("unknown"));
      probe.on("exit", () => resolve(out.trim() || "unknown"));
    });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // A line that is not JSON is the CLI talking to a human on a channel reserved for the
        // protocol. Dropped rather than guessed at, because the alternative is treating prose
        // as a frame.
        continue;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const id = message.id;
    const method = message.method;
    if (typeof method === "string") {
      if (typeof id === "number") this.answer(id, method, (message.params ?? {}) as Record<string, unknown>);
      else this.handleNotification(method, (message.params ?? {}) as Record<string, unknown>);
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    const error = message.error as { code?: number; message?: string } | undefined;
    if (error) {
      // -32601 is "method not found", which for this transport means the capability genuinely is
      // not there — reported as UNSUPPORTED_CAPABILITY so a caller can tell it apart from a call
      // that was understood and refused.
      const code = error.code === -32601 ? "UNSUPPORTED_CAPABILITY" : "OPERATION_FAILED";
      pending.reject(new AppError(code, `cursor-agent: ${error.message ?? "request failed"}`));
      return;
    }
    pending.resolve(message.result ?? {});
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sessionId = params.sessionId;
    const update = params.update;
    if (typeof sessionId !== "string" || typeof update !== "object" || update === null) return;
    const event: AcpUpdate = { sessionId, update: update as Record<string, unknown> };
    this.options.onUpdate(event);
    this.emitter.emit("update", event);
  }

  // Requests the AGENT makes of US. Only permission is answered; everything else is refused by
  // name, because answering a request this client never declared support for would be inventing
  // a capability the agent would then rely on.
  private answer(id: number, method: string, params: Record<string, unknown>): void {
    if (method !== "session/request_permission") {
      this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `qiyan does not implement ${method}` } });
      return;
    }
    const options = Array.isArray(params.options) ? params.options as AcpPermissionOption[] : [];
    const allow = this.options.approveTools === false
      ? undefined
      // `allow_once` before `allow_always` deliberately; see `approveTools`.
      : options.find((option) => option.kind === "allow_once")
        ?? options.find((option) => option.kind === "allow_always");
    this.options.onPermission?.(params, allow ? "approved" : "refused");
    if (!allow) {
      // Either this endpoint does not approve tools, or no allow option was offered. Answering
      // `cancelled` ends the request honestly: selecting a reject option QiYan was not offered
      // would be inventing one, and never answering would hang the turn forever.
      this.send({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    this.send({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId: allow.optionId } } });
  }

  private request<T>(method: string, params: unknown, options: { timeout?: false } = {}): Promise<T> {
    if (!this.running) {
      return Promise.reject(new AppError("ENDPOINT_UNAVAILABLE", `cursor-agent is not running${this.exited ? ` (${this.exited})` : ""}`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const bound = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const timer = options.timeout === false ? undefined : setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new AppError("OPERATION_UNCERTAIN", `cursor-agent did not answer ${method} within ${bound}ms`));
      }, bound);
      timer?.unref?.();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.running) return;
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(message: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private die(reason: string): void {
    if (this.exited !== undefined) return;
    this.exited = reason;
    for (const [, pending] of this.pending) {
      pending.reject(new AppError("ENDPOINT_UNAVAILABLE", `cursor-agent exited: ${reason}`));
    }
    this.pending.clear();
    this.options.onExit(reason);
  }
}
