import { spawn, type ChildProcess } from "node:child_process";
import { AppError } from "../core/errors.ts";

// One `pi --mode rpc` child: the whole of the wire protocol QiYan speaks to Pi.
//
// Pi's RPC mode is JSONL over stdio (docs/rpc.md): commands on stdin, `response` records and session
// events on stdout, diagnostics on stderr. This class owns the framing, the request/response
// correlation and the child's lifetime, and nothing else -- what a record MEANS is the runtime's.
//
// Framing is split on LF bytes only. Node's `readline` also splits on U+2028/U+2029, which are
// legal inside JSON strings, and Pi's docs call that out as a way to corrupt the stream.

export type PiEvent = Record<string, unknown> & { type: string };

export interface PiProcessOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onEvent: (event: PiEvent) => void;
  // Once, when the child is gone for any reason other than `close()`: `exit_<code>`,
  // `signal_<name>`, `spawn_failed:<message>`.
  readonly onExit: (reason: string) => void;
  readonly onStderr?: (line: string) => void;
  // A dialog an extension opened. There is no owner at the other end of an RPC dialog, so it is
  // declined here (see `answerDialog`) and reported, never left waiting: an unanswered dialog
  // blocks the extension, and with it the run, forever.
  readonly onDialogDeclined?: (method: string, title: string) => void;
  // How long one command may go unanswered. A `prompt` is answered on acceptance, not completion,
  // so this bounds the protocol, not the work.
  readonly requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const CLOSE_GRACE_MS = 5_000;
const EXIT_DRAIN_MS = 500;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

interface Pending {
  command: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class PiProcess {
  private child: ChildProcess | undefined;
  private readonly pending = new Map<string, Pending>();
  private sequence = 0;
  private buffer: Buffer = Buffer.alloc(0);
  private stderrBuffer = "";
  private closing = false;
  private exited = false;
  // Set at `exit`, before stdout has drained: nothing more may be written, though records still arrive.
  private dead = false;

  constructor(private readonly options: PiProcessOptions) {}

  get running(): boolean { return this.child !== undefined && !this.exited && !this.dead; }
  get pid(): number | undefined { return this.child?.pid; }

  async start(): Promise<void> {
    if (this.child) throw new AppError("OPERATION_CONFLICT", "pi process already started");
    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => this.receiveStderr(chunk));
    // EPIPE on a child that died between our check and the write is reported by the exit path.
    child.stdin!.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (error) => {
        this.finish(`spawn_failed:${error.message}`);
        reject(new AppError("ENDPOINT_UNAVAILABLE", `could not start pi (${this.options.command}): ${error.message}`));
      });
    });
    // The last records Pi wrote (a settle, a response) can still be in the pipe when `exit` fires, so
    // the process is declared gone only once stdout has drained -- or shortly after, since a
    // grandchild that inherited the pipe could otherwise hold it open indefinitely.
    const drained = new Promise<void>((resolve) => {
      child.stdout!.once("end", () => resolve());
      child.stdout!.once("close", () => resolve());
    });
    child.on("exit", (code, signal) => {
      this.dead = true;
      const reason = signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`;
      const grace = setTimeout(() => this.finish(reason), EXIT_DRAIN_MS);
      grace.unref?.();
      void drained.then(() => { clearTimeout(grace); this.finish(reason); });
    });
  }

  // Sends one command and resolves with its `data`. A `success: false` response is the command
  // refused -- nothing happened -- and is thrown as OPERATION_FAILED with Pi's own reason.
  // `timeoutMs` overrides the process default for commands Pi answers only after real work: a
  // `prompt` is answered after the pre-run compaction check, a `compact` after the whole summary.
  async request<T = unknown>(command: Record<string, unknown> & { type: string }, options: { timeoutMs?: number } = {}): Promise<T> {
    if (!this.running || this.closing) {
      throw new AppError("ENDPOINT_UNAVAILABLE", `pi process is not running (${command.type})`);
    }
    const id = `q${++this.sequence}`;
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Unanswered is not refused: Pi may have acted on it.
        reject(new AppError("OPERATION_UNCERTAIN", `pi did not answer ${command.type} within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { command: command.type, resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ ...command, id });
    });
  }

  // Orderly shutdown: stdin EOF asks Pi to finish and exit (docs/rpc.md "Shutdown"); SIGTERM after
  // the grace period, SIGKILL after another. Resolves once the child is gone.
  async close(graceMs = CLOSE_GRACE_MS): Promise<void> {
    const child = this.child;
    if (!child || this.exited || this.dead) return;
    this.closing = true;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stdin!.end();
    const term = setTimeout(() => child.kill("SIGTERM"), graceMs);
    const kill = setTimeout(() => child.kill("SIGKILL"), graceMs * 2);
    term.unref?.();
    kill.unref?.();
    await gone;
    clearTimeout(term);
    clearTimeout(kill);
  }

  private write(record: Record<string, unknown>): void {
    this.child?.stdin?.write(`${JSON.stringify(record)}\n`);
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    let start = 0;
    for (;;) {
      const newline = this.buffer.indexOf(10, start);
      if (newline < 0) break;
      let line = this.buffer.toString("utf8", start, newline);
      start = newline + 1;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) this.record(line);
    }
    this.buffer = start === 0 ? this.buffer : this.buffer.subarray(start);
  }

  private record(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Stdout is reserved for protocol records, so this is Pi misbehaving; it is reported where a
      // diagnostic belongs rather than dropped.
      this.options.onStderr?.(`qiyan: unparseable pi stdout record: ${line.slice(0, 200)}`);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || typeof (parsed as { type?: unknown }).type !== "string") return;
    const record = parsed as PiEvent;
    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (!pending) return;
      this.pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.success === true) pending.resolve(record.data);
      else {
        const reason = typeof record.error === "string" ? record.error : "refused without a reason";
        pending.reject(new AppError("OPERATION_FAILED", `pi ${pending.command}: ${reason}`));
      }
      return;
    }
    if (record.type === "extension_ui_request") {
      this.answerDialog(record);
      return;
    }
    this.options.onEvent(record);
  }

  // Dialogs are answered so the extension that asked can carry on: a confirm is declined, the rest
  // cancelled -- the fail-closed answer, since no one approved anything. Notices (`notify`,
  // `setStatus`, ...) need no answer and are passed on as events.
  private answerDialog(record: PiEvent): void {
    const method = typeof record.method === "string" ? record.method : "";
    if (!DIALOG_METHODS.has(method) || typeof record.id !== "string") {
      this.options.onEvent(record);
      return;
    }
    this.write(method === "confirm"
      ? { type: "extension_ui_response", id: record.id, confirmed: false }
      : { type: "extension_ui_response", id: record.id, cancelled: true });
    this.options.onDialogDeclined?.(method, typeof record.title === "string" ? record.title : "");
  }

  private receiveStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    const lines = this.stderrBuffer.split("\n");
    this.stderrBuffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim().length > 0) this.options.onStderr?.(line);
  }

  private finish(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    if (this.stderrBuffer.trim().length > 0) this.options.onStderr?.(this.stderrBuffer);
    this.stderrBuffer = "";
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      // The child is gone with the command unanswered: it may or may not have acted on it.
      pending.reject(new AppError("OPERATION_UNCERTAIN", `pi exited (${reason}) before answering ${pending.command}`));
    }
    if (!this.closing) this.options.onExit(reason);
  }
}
