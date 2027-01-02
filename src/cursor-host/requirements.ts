import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { AppError } from "../core/errors.ts";
import type { CursorSdk } from "./sdk.ts";
import { cursorRoutesAgentStreams, cursorSdkPath } from "./sdk-location.ts";

// Where `Cursor.auth.login()` persists the key it mints. Its own default, not a path QiYan
// chooses: a key minted by `qiyan-bot cursor-login` must be the same key the SDK finds on its
// own, or the two would disagree about whether this machine is logged in.
export const CURSOR_SDK_AUTH_PATH = join(homedir(), ".cursor", "sdk", "auth.json");

export interface CursorRuntimeRequirements {
  sdkVersion: string;
  apiKey: string;
  // Account-level, so one login covers every host. Undefined when the store records no expiry.
  apiKeyExpiresAtMs?: number;
}

export async function loadCursorSdk(importer: () => Promise<unknown>): Promise<CursorSdk> {
  let module: unknown;
  try {
    module = await importer();
  } catch (error) {
    // Actionable, because the alternative is an endpoint that accepts turns and drops them.
    throw new AppError("UNSUPPORTED_CAPABILITY",
      `@cursor/sdk is not installed on this machine (install cursor-sdk-subagents under ~/.local or set CURSOR_SDK_PATH): ${error instanceof Error ? error.message : String(error)}`);
  }
  const sdk = module as Partial<CursorSdk>;
  if (!sdk.Agent || typeof sdk.Agent.create !== "function") {
    throw new AppError("UNSUPPORTED_CAPABILITY", "@cursor/sdk is installed but exposes no Agent.create");
  }
  return sdk as CursorSdk;
}

// The SDK's process-wide defaults, set once before any agent is made. An SDK without the switch
// is still served: neither setting is something a turn cannot run without.
//
// `diagnosticLogs`: a turn the SDK abandons says why on stderr -- which the parent keeps (see
// `cursorHostDiagnosticsLog`). Without them, a turn the SDK gave up on after repeated stream
// failures recorded only "Agent turn stopped after repeated resume attempts made no progress",
// with the failure kind and request ids of the attempts dropped.
//
// `useHttp1ForAgent`: over HTTP/2, once an agent's saved conversation grows past roughly 45-60 KB
// (it grows with every message and tool step, and compaction does not shrink it), Cursor resets
// the stream with NGHTTP2_INTERNAL_ERROR right after the turn ends and the turn's final checkpoint
// never arrives. The next turn then starts from the one before, so the agent forgets its own last
// answer and answers old questions again. Reproduced with the bare SDK and no QiYan in the process,
// on local disk and NFS alike; over HTTP/1.1 the same growth kept every checkpoint. Turns are
// slower, which is the price of not losing them.
//
// The resets happen only on the SDK's default host. A wrapper that routes agent streams to the
// agent host in Cursor's server config, and falls back to HTTP/1.1 by itself, keeps HTTP/2. The
// stock SDK and an older or disabled wrapper do not report that, so they stay on HTTP/1.1.
export function configureCursorSdkDefaults(sdk: CursorSdk): boolean {
  if (typeof sdk.configureCursorSdk !== "function") return false;
  sdk.configureCursorSdk({ local: { diagnosticLogs: true, useHttp1ForAgent: !cursorRoutesAgentStreams(sdk) } });
  return true;
}

// CONFIGURATION_ERROR rather than a new code: a machine with no key is not configured to run
// Cursor turns, and that code already classifies as proven-not-dispatched everywhere a send is
// recovered — which is exactly true here, since nothing was sent.
//
// The CLI's own OAuth tokens (`~/.config/cursor/auth.json`) cannot be used here: the SDK accepts
// a minted user API key and nothing else. Verified against the SDK rather than assumed — three
// separate probes with the CLI logged in and no key present were refused.
export async function readCursorApiKey(
  path = CURSOR_SDK_AUTH_PATH,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ apiKey: string; apiKeyExpiresAtMs?: number }> {
  const fromEnv = env.CURSOR_API_KEY;
  if (fromEnv) return { apiKey: fromEnv };
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new AppError("CONFIGURATION_ERROR",
      `no Cursor API key: run \`qiyan-bot cursor-login\` (the Cursor CLI's own login does not produce one)`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new AppError("CONFIGURATION_ERROR", `Cursor API key store at ${path} is not valid JSON`); }
  const record = parsed as { apiKey?: unknown; apiKeyExpiresAtMs?: unknown };
  if (typeof record.apiKey !== "string" || record.apiKey.length === 0) {
    throw new AppError("CONFIGURATION_ERROR", `Cursor API key store at ${path} holds no apiKey`);
  }
  return {
    apiKey: record.apiKey,
    ...(typeof record.apiKeyExpiresAtMs === "number" ? { apiKeyExpiresAtMs: record.apiKeyExpiresAtMs } : {}),
  };
}

// A key that expires while a worker is mid-task fails the turn, so the warning is worth raising
// before it does. The default key TTL is 90 days.
export function cursorKeyExpiryWarning(expiresAtMs: number | undefined, now = Date.now()): string | undefined {
  if (expiresAtMs === undefined) return undefined;
  const remaining = expiresAtMs - now;
  if (remaining <= 0) return "the Cursor API key has expired: run `qiyan-bot cursor-login`";
  const days = Math.floor(remaining / 86_400_000);
  if (days > 7) return undefined;
  return `the Cursor API key expires in ${days} day${days === 1 ? "" : "s"}: run \`qiyan-bot cursor-login\``;
}

// How a process that is NOT the plugin finds the SDK: the `cursor-login` command. It looks where
// the plugin does, so both use the same SDK. A failure is a CONFIGURATION_ERROR because the CLI
// shows the operator no other top-level message.
export async function importCursorSdk(env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const located = cursorSdkPath(env);
  try {
    // The SDK is the machine's, not QiYan's — exactly as the Claude Agent SDK is.
    return await importCursorModule(located);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AppError("CONFIGURATION_ERROR", located === "@cursor/sdk"
      ? "@cursor/sdk could not be resolved: install cursor-sdk-subagents under ~/.local, or install "
        + `@cursor/sdk and set CURSOR_SDK_PATH to its entry file (${reason})`
      : `the Cursor SDK at ${located} could not be loaded: ${reason}`);
  }
}

// The SDK's local agent store, which is where a Cursor worker's past actually lives.
//
// It is NOT on the main entry. Verified against @cursor/sdk 1.5.3: the store ships on the
// `@cursor/sdk/sqlite` subpath as `SqliteLocalAgentStore`, and the main entry exports no
// `openDefaultLocalAgentStore` at all — so the first wiring of this would have refused every
// history read with "this @cursor/sdk exposes no local agent store".
//
// `open({ workspaceRef })` with no `stateRoot` resolves the SAME directory the SDK's own runs
// write to — `~/.cursor/projects/<slug>/sdk-agent-store/<sha256(workspaceRef)>` — which is the
// only reason reading it returns a worker's real conversation rather than an empty one.
export interface CursorLocalStoreFactory {
  open(options: { workspaceRef: string; stateRoot?: string }): Promise<unknown>;
}

// The entry path points at the SDK's main module; the store is its sibling. A bare specifier is
// extended rather than rewritten, so a from-source run resolves `@cursor/sdk/sqlite` through the
// package's own exports map instead of guessing at a file layout.
export function cursorSqliteSpecifier(sdkPath: string): string {
  // A scoped package name contains a slash too ("@cursor/sdk"), so "looks like a path" is the
  // same test the importer uses, not "contains a separator".
  if (!isModulePath(sdkPath)) return `${sdkPath}/sqlite`;
  return sdkPath.replace(/(^|[\\/])index(\.[^\\/.]+)$/u, "$1sqlite$2");
}

function isModulePath(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(specifier);
}

export async function loadCursorLocalStore(importer: () => Promise<unknown>): Promise<CursorLocalStoreFactory> {
  let module: unknown;
  try {
    module = await importer();
  } catch (error) {
    throw new AppError("UNSUPPORTED_CAPABILITY",
      `@cursor/sdk exposes no local agent store on this machine: ${error instanceof Error ? error.message : String(error)}`);
  }
  const factory = (module as { SqliteLocalAgentStore?: Partial<CursorLocalStoreFactory> }).SqliteLocalAgentStore;
  if (!factory || typeof factory.open !== "function") {
    throw new AppError("UNSUPPORTED_CAPABILITY", "@cursor/sdk/sqlite exposes no SqliteLocalAgentStore.open");
  }
  return factory as CursorLocalStoreFactory;
}

// A path is made a file URL; a bare specifier is left alone so the package's own exports map
// resolves it. `pathToFileURL` applied to `@cursor/sdk` yields a file under the CWD, which is
// nowhere, and the import fails with "not installed" on a machine where it IS installed.
export async function importCursorModule(specifier: string): Promise<unknown> {
  return await import(isModulePath(specifier) ? pathToFileURL(specifier).href : specifier);
}
