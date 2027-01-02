// `qiyan-cursor-host`: the plugin process a Cursor endpoint's sessions run inside.
//
// It is a plugin rather than an in-process runtime for the reason the whole harness exists: a
// module imported into QiYan's process can never be replaced while that process lives, so a
// provider whose code is expected to change has to be a process of its own.
//
// It speaks the plugin protocol — manifest first, then one request per host method — so the swap
// machinery that supervises it has no Cursor-specific knowledge at all.
import { defaultPromptLogRoot } from "./prompt-log.ts";
import { pathToFileURL } from "node:url";
import { AppError } from "../core/errors.ts";
import { encodeFrame, decodeFrames, type PluginFrame } from "../plugins/frames.ts";
import { digestFile } from "../plugins/artifact.ts";
import { PLUGIN_PROTOCOL_VERSION } from "../plugins/manifest.ts";
import { LocalCursorHost, type OpenCursorSessionRequest } from "./host.ts";
import {
  loadCursorSdk, loadCursorLocalStore, cursorSqliteSpecifier, importCursorModule, readCursorApiKey,
  configureCursorSdkDefaults,
} from "./requirements.ts";

export interface CursorHostBinOptions {
  // Absolute path to the installed `@cursor/sdk` entry. Mandatory for the same reason the Claude
  // host takes one: this bundle lives outside any node_modules tree, where an ESM import of a
  // bare specifier cannot resolve, and NODE_PATH does not apply to ESM.
  sdkPath: string;
  // The file whose content identifies this build. Hashed here rather than passed in, so a plugin
  // attests to what it actually IS and a substituted build cannot answer to a reviewed digest.
  selfPath: string;
  mcpConfig?: string;
}

export function parseCursorHostArgs(argv: readonly string[]): CursorHostBinOptions {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    const found = index < 0 ? undefined : argv[index + 1];
    return found === undefined || found.startsWith("--") ? undefined : found;
  };
  const sdkPath = value("--sdk");
  if (!sdkPath) throw new AppError("CONFIGURATION_ERROR", "qiyan-cursor-host requires --sdk <path>");
  return {
    sdkPath,
    selfPath: value("--self") ?? process.argv[1] ?? "",
    ...(value("--mcp-config") === undefined ? {} : { mcpConfig: value("--mcp-config")! }),
  };
}

export async function serveCursorHost(
  options: CursorHostBinOptions,
  io: { write(line: string): void; input: AsyncIterable<string> },
): Promise<void> {
  const sdk = await loadCursorSdk(() => importCursorModule(options.sdkPath));
  if (!configureCursorSdkDefaults(sdk)) {
    process.stderr.write("qiyan-cursor-host: this @cursor/sdk has no configureCursorSdk; its diagnostic logs stay off and it stays on HTTP/2\n");
  }
  const sqlitePath = cursorSqliteSpecifier(options.sdkPath);
  const { apiKey } = await readCursorApiKey();
  const host = new LocalCursorHost(sdk, {
    apiKey,
    // The plugin's stderr is read by the parent and surfaced as a `cursor_plugin_stderr`
    // operational event, so this is the one channel the host has for something an operator needs
    // and no caller is waiting on.
    report: (line) => { process.stderr.write(`qiyan-cursor-host: ${line}\n`); },
    // Beside Cursor's own per-project folders, where the SDK keeps each workspace's store.
    promptLogRoot: defaultPromptLogRoot(),
    ...(options.mcpConfig ? { mcpServers: JSON.parse(options.mcpConfig) as Record<string, unknown> } : {}),
    // The SDK's own local store, opened per read, from the `@cursor/sdk/sqlite` subpath it is
    // published on. This is not reaching into private state — the conversation it holds is JSON
    // the host already understands, unlike the protobuf turns `Agent.messages.list()` returns,
    // whose field names the SDK does not publish.
    //
    // Resolved lazily rather than at startup: a machine whose SDK has no store should still run
    // turns, and fail only the history read that actually needs it.
    openStore: async (workspaceRef) => {
      const factory = await loadCursorLocalStore(() => importCursorModule(sqlitePath));
      return await factory.open({ workspaceRef }) as never;
    },
  });

  // The manifest goes out before anything is read, let alone served. A plugin that takes traffic
  // before identifying itself is a plugin whose identity nobody checked.
  io.write(encodeFrame({
    manifest: {
      id: "cursor",
      protocolVersion: PLUGIN_PROTOCOL_VERSION,
      contentDigest: await digestFile(options.selfPath),
      // Data, not identity: the dispatcher asks these, never `provider === "cursor"`.
      capabilities: { steer: true, cancel: true, resume: true },
    },
  }));

  host.subscribe((event) => { io.write(encodeFrame({ event: { ...event } })); });

  let buffer = "";
  const lanes = new SessionLanes();
  for await (const chunk of io.input) {
    buffer += chunk;
    const { frames, rest } = decodeFrames(buffer);
    buffer = rest;
    // Not awaited. This loop once awaited each request before reading the next, so every Cursor
    // worker shared one queue: one call the SDK never answered -- a steer into a turn whose
    // stream had died -- left every worker's history, sends and even interrupts waiting behind
    // it until each timed out, and a long history read made every other panel wait its turn.
    for (const frame of frames) lanes.run(frame, () => dispatch(host, frame, io.write));
  }
}

// What changes one session's state keeps the order it was sent in, per session; that is the
// order the caller relies on (a turn is opened before it is sent to). Reads, interrupt and
// everything not tied to one session run at once: an interrupt queued behind the very steer it
// exists to get past would never arrive.
//
// A steer is not ordered here either. It waits for Cursor's answer as long as its turn runs,
// which can be many minutes, and a close queued behind it would wait as long -- while the close
// is what would end the turn. Steers still reach Cursor in the order they were sent: once the
// run exists nothing before `run.steer` awaits, so each is handed to the SDK as its frame is
// read; one that arrives while the send is still starting the run waits for it in the session.
const ORDERED_PER_SESSION = new Set(["open", "close", "send", "compact"]);

export class SessionLanes {
  private readonly tails = new Map<string, Promise<void>>();

  run(frame: PluginFrame, task: () => Promise<void>): void {
    const method = frame.request?.method;
    const first = frame.request?.params?.[0];
    const session = method === "open" ? (first as { sessionId?: unknown } | undefined)?.sessionId : first;
    if (method === undefined || !ORDERED_PER_SESSION.has(method) || typeof session !== "string") {
      void task();
      return;
    }
    const next = (this.tails.get(session) ?? Promise.resolve()).then(task, task);
    const tail = next.catch(() => undefined);
    this.tails.set(session, tail);
    void tail.then(() => { if (this.tails.get(session) === tail) this.tails.delete(session); });
  }
}

async function dispatch(host: LocalCursorHost, frame: PluginFrame, write: (line: string) => void): Promise<void> {
  const request = frame.request;
  if (!request) return;
  if (request.method === "shutdown") {
    await host.shutdown().catch(() => undefined);
    process.exit(0);
  }
  if (frame.id === undefined) return;
  try {
    write(encodeFrame({ id: frame.id, result: await invoke(host, request.method, request.params ?? []) }));
  } catch (error) {
    const code = error instanceof AppError ? error.code : "ENDPOINT_UNAVAILABLE";
    write(encodeFrame({ id: frame.id, error: { code, message: error instanceof Error ? error.message : String(error) } }));
  }
}

// Mechanical, one wire method per host method, so the wire cannot drift from the interface.
async function invoke(host: LocalCursorHost, method: string, params: readonly unknown[]): Promise<unknown> {
  switch (method) {
    case "open": return await host.open(params[0] as OpenCursorSessionRequest);
    case "close": return await host.close(params[0] as string);
    case "send": return await host.send(
      params[0] as string, params[1] as string, params[2] as string,
      params[3] as Parameters<typeof host.send>[3],
    );
    case "history": return await host.history(params[0] as string, params[1] as string);
    case "trace": return await host.trace(params[0] as string, params[1] as string, params[2] as string);
    case "goal": return await host.goal(params[0] as string, params[1] as string);
    case "models": return await host.models();
    case "agents": return await host.listAgents(params[0] as Parameters<typeof host.listAgents>[0]);
    case "setArchived": return await host.setArchived(
      params[0] as string, params[1] as boolean, params[2] as string | undefined,
    );
    case "steer": return await host.steer(params[0] as string, params[1] as string);
    case "interrupt": return await host.interrupt(params[0] as string);
    case "stopBackgroundWork": return await host.stopBackgroundWork(params[0] as string);
    case "compact": return await host.compact(params[0] as string);
    case "status": return await host.status(params[0] as string);
    case "agentId": return await host.agentId(params[0] as string);
    case "quiesce": return await host.quiesce();
    default:
      throw new AppError("UNSUPPORTED_CAPABILITY", `cursor host does not implement ${method}`);
  }
}

// Runs only when this module IS the process entry, so a test can import serveCursorHost without
// binding stdio.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdin.setEncoding("utf8");
  void serveCursorHost(parseCursorHostArgs(process.argv.slice(2)), {
    write: (line) => { process.stdout.write(line); },
    input: process.stdin,
  }).catch((error: unknown) => {
    process.stderr.write(`qiyan-cursor-host: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
