// A private, size-capped log file for diagnostic text the journal cannot hold.
//
// The operational journal is token-only on purpose (see operational-log.ts): free text from a
// provider can carry prompts, paths or credentials, and the journal is readable by whoever reads
// the machine's logs. Some diagnostics are only useful AS text -- the Cursor SDK's
// `[AGENT_ERROR_DIAGNOSTICS]` line, say, which names the request id and failure kind of an
// attempt it gave up on. Those go here: a file only this user can read, beside the bot's data.
//
// Writes are asynchronous and serialized. The data directory can be on NFS, where a synchronous
// append on the main thread stalls every chat and worker for the length of the round trip. The
// queue is bounded: a host that floods stderr loses lines (counted, and said so in the file)
// rather than growing memory without limit. Nothing here throws -- a diagnostic sink that can
// fail the caller would turn a logging problem into an outage.
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

export interface PrivateLogFile {
  write(line: string): void;
  // Resolves once every line accepted so far has been written (or dropped). For tests and shutdown.
  flush(): Promise<void>;
}

export interface PrivateLogFileOptions {
  // Past this size the file is renamed to `<path>.1` (replacing an older one) and a new one begun.
  maxBytes?: number;
  // Lines waiting to be written beyond this are dropped.
  maxPending?: number;
  now?: () => Date;
  // Called once when writes start failing, and again only after one has succeeded since. The
  // failed batch is lost either way; this is how the loss stops being silent.
  onError?: (error: unknown) => void;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_PENDING = 1_000;
// One line is one record; a single enormous line is cut rather than allowed to fill the file.
const MAX_LINE_CHARS = 8_192;

export function createPrivateLogFile(path: string, options: PrivateLogFileOptions = {}): PrivateLogFile {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  const now = options.now ?? (() => new Date());
  let pending: string[] = [];
  let dropped = 0;
  let draining: Promise<void> | undefined;
  let failing = false;

  const drain = async (): Promise<void> => {
    while (pending.length > 0 || dropped > 0) {
      const batch = pending;
      pending = [];
      if (dropped > 0) {
        batch.push(`${now().toISOString()} [private-log] dropped ${dropped} line(s): writer fell behind\n`);
        dropped = 0;
      }
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const size = await stat(path).then((info) => info.size, () => 0);
        if (size >= maxBytes) await rename(path, `${path}.1`);
        await appendFile(path, batch.join(""), { mode: 0o600 });
        failing = false;
      } catch (error) {
        // Diagnostics only: a full disk or a vanished directory must not reach the caller.
        if (!failing) {
          failing = true;
          try { options.onError?.(error); } catch { /* the reporter must not break the writer */ }
        }
      }
    }
  };

  // A line written after the loop's last check but before `draining` clears would otherwise sit
  // until the next write; restarting here closes that gap.
  const schedule = (): void => {
    draining ??= drain().finally(() => {
      draining = undefined;
      if (pending.length > 0 || dropped > 0) schedule();
    });
  };

  return {
    write(line) {
      if (pending.length >= maxPending) { dropped += 1; return; }
      const text = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
      pending.push(`${now().toISOString()} ${text.replace(/[\r\n]+/gu, " ")}\n`);
      schedule();
    },
    async flush() {
      while (draining) await draining;
    },
  };
}
