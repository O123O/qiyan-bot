import { spawn, type ChildProcess } from "node:child_process";
import { AppError } from "../core/errors.ts";
import { decodeFrames, encodeFrame, type PluginFrame } from "./frames.ts";
import { parsePluginManifest, type PluginManifest } from "./manifest.ts";

// A plugin is a process (design §2). Node's ESM loader has no cache invalidation, so there is no
// provable in-process code swap: a module once imported stays imported for the life of the
// process, and anything claiming otherwise is claiming something the runtime does not offer.
// A process boundary is the only unit of code whose replacement can be OBSERVED rather than
// hoped for — which is the whole point of the harness.

export interface PluginProcessOptions {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  // How long the plugin has to send its manifest. A plugin that has not spoken by then has not
  // started, whatever its process table entry says.
  readonly handshakeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  // How long a plugin gets to exit on its own before it is killed.
  readonly stopGraceMs?: number;
  readonly onEvent?: (event: { type: string; [key: string]: unknown }) => void;
  // Reported, never swallowed: a plugin that dies while serving is §5 rule 7's `lost`.
  readonly onExit?: (reason: string) => void;
  readonly onStderr?: (line: string) => void;
}

const DEFAULT_HANDSHAKE_MS = 10_000;
const DEFAULT_REQUEST_MS = 60_000;
const DEFAULT_STOP_GRACE_MS = 5_000;

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface PluginRequestOptions {
  // Overrides the process's `requestTimeoutMs` for this one request; `null` sets no limit.
  readonly timeoutMs?: number | null;
}

export class PluginProcess {
  private child: ChildProcess | undefined;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private manifestValue: PluginManifest | undefined;
  private exitReason: string | undefined;
  private stopping = false;

  constructor(private readonly options: PluginProcessOptions) {}

  get manifest(): PluginManifest {
    if (!this.manifestValue) throw new AppError("ENDPOINT_UNAVAILABLE", `plugin ${this.options.id} has not attested`);
    return this.manifestValue;
  }

  get running(): boolean {
    return this.child !== undefined && this.exitReason === undefined;
  }

  // Resolves only once the plugin has identified itself. A process that spawns and says nothing
  // is a failed start, not a started plugin — the distinction matters because the swap treats a
  // failed start as free and a started plugin as something it must stop.
  async start(): Promise<PluginManifest> {
    if (this.child) throw new AppError("OPERATION_CONFLICT", `plugin ${this.options.id} is already started`);
    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.options.cwd ?? process.cwd(),
      // The plugin inherits nothing it was not given. A plugin's whole point is that it is code
      // that changed without review of the process it runs in.
      env: { ...(this.options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { this.ingest(chunk); });
    child.stderr?.on("data", (chunk: string) => { this.ingestStderr(chunk); });
    child.once("error", (error: Error) => { this.settleExit(`spawn_failed:${error.message}`); });
    child.once("exit", (code, signal) => {
      this.settleExit(signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`);
    });

    return await this.awaitManifest();
  }

  // `timeoutMs: null` is for a request the plugin itself bounds, and whose answer is worth waiting
  // for however long it takes; the plugin exiting still ends it.
  async request<T>(method: string, params: readonly unknown[] = [], options: PluginRequestOptions = {}): Promise<T> {
    const child = this.child;
    if (!child || this.exitReason !== undefined) {
      throw new AppError("ENDPOINT_UNAVAILABLE", `plugin ${this.options.id} is not running (${this.exitReason ?? "never started"})`);
    }
    const id = this.nextId++;
    return await new Promise<T>((resolve, reject) => {
      const limit = options.timeoutMs === undefined ? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_MS : options.timeoutMs;
      const timer = limit === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new AppError("OPERATION_UNCERTAIN", `plugin ${this.options.id} did not answer ${method} in time`));
      }, limit);
      timer?.unref?.();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      child.stdin?.write(encodeFrame({ id, request: { method, params } }), (error) => {
        if (!error) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new AppError("ENDPOINT_UNAVAILABLE", `plugin ${this.options.id} stdin is closed`));
      });
    });
  }

  // Asks first, kills second. A plugin that exits on request gets to finish whatever its own
  // shutdown does; one that does not is not given an unbounded say in whether it stops.
  async stop(): Promise<void> {
    const child = this.child;
    if (!child || this.exitReason !== undefined) return;
    this.stopping = true;
    const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    child.stdin?.write(encodeFrame({ request: { method: "shutdown" } }), () => undefined);
    child.stdin?.end();
    const grace = this.options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    const killed = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => { const timer = setTimeout(() => resolve(false), grace); timer.unref?.(); }),
    ]);
    if (killed) return;
    child.kill("SIGTERM");
    const terminated = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => { const timer = setTimeout(() => resolve(false), grace); timer.unref?.(); }),
    ]);
    if (terminated) return;
    child.kill("SIGKILL");
    // Awaited, not assumed. A stop that returns while the process is still alive would report a
    // retired plugin that still holds its socket, its tmux session and its half of the swap.
    const reaped = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => { const timer = setTimeout(() => resolve(false), grace); timer.unref?.(); }),
    ]);
    if (!reaped) {
      throw new AppError("OPERATION_UNCERTAIN", `plugin ${this.options.id} did not exit after SIGKILL`);
    }
  }

  private async awaitManifest(): Promise<PluginManifest> {
    const timeoutMs = this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_MS;
    return await new Promise<PluginManifest>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        void this.stop();
        reject(new AppError("ENDPOINT_UNAVAILABLE", `plugin ${this.options.id} sent no manifest within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      const onManifest = (manifest: PluginManifest): void => { cleanup(); resolve(manifest); };
      const onFailure = (error: unknown): void => { cleanup(); reject(error); };
      const cleanup = (): void => {
        clearTimeout(timer);
        this.handshake = undefined;
      };
      this.handshake = { onManifest, onFailure };
    });
  }

  private handshake: { onManifest(manifest: PluginManifest): void; onFailure(error: unknown): void } | undefined;

  private ingest(chunk: string): void {
    this.stdoutBuffer += chunk;
    const { frames, rest } = decodeFrames(this.stdoutBuffer);
    this.stdoutBuffer = rest;
    for (const frame of frames) this.handleFrame(frame);
  }

  private ingestStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    let index: number;
    while ((index = this.stderrBuffer.indexOf("\n")) >= 0) {
      const line = this.stderrBuffer.slice(0, index);
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
      if (line.trim()) this.options.onStderr?.(line);
    }
  }

  private handleFrame(frame: PluginFrame): void {
    if (frame.manifest !== undefined) {
      if (this.manifestValue) return; // a plugin re-announcing itself does not get to change what it is
      try {
        this.manifestValue = parsePluginManifest(frame.manifest);
        this.handshake?.onManifest(this.manifestValue);
      } catch (error) {
        this.handshake?.onFailure(error);
      }
      return;
    }
    if (frame.event) {
      this.options.onEvent?.(frame.event);
      return;
    }
    if (frame.id === undefined) return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.error) {
      pending.reject(new AppError(asErrorCode(frame.error.code), frame.error.message));
      return;
    }
    pending.resolve(frame.result);
  }

  // Every in-flight request is settled, never left hanging: a caller waiting on a plugin that
  // died would otherwise wait for its request timeout to discover what the process table already
  // knew.
  private settleExit(reason: string): void {
    if (this.exitReason !== undefined) return;
    this.exitReason = reason;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new AppError("ENDPOINT_UNAVAILABLE", `plugin ${this.options.id} exited (${reason})`));
      this.pending.delete(id);
    }
    this.handshake?.onFailure(new AppError("ENDPOINT_UNAVAILABLE", `plugin ${this.options.id} exited before attesting (${reason})`));
    if (!this.stopping) this.options.onExit?.(reason);
  }
}

// A plugin names its own failures, but it does not get to invent error codes core branches on.
function asErrorCode(code: string): "ENDPOINT_UNAVAILABLE" | "UNSUPPORTED_CAPABILITY" | "OPERATION_UNCERTAIN" | "CONFIGURATION_ERROR" {
  switch (code) {
    case "UNSUPPORTED_CAPABILITY": return "UNSUPPORTED_CAPABILITY";
    case "OPERATION_UNCERTAIN": return "OPERATION_UNCERTAIN";
    case "CONFIGURATION_ERROR": return "CONFIGURATION_ERROR";
    default: return "ENDPOINT_UNAVAILABLE";
  }
}
