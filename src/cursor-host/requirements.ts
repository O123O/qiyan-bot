import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { AppError } from "../core/errors.ts";
import type { CursorSdk } from "./sdk.ts";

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
      `@cursor/sdk is not installed on this machine: ${error instanceof Error ? error.message : String(error)}`);
  }
  const sdk = module as Partial<CursorSdk>;
  if (!sdk.Agent || typeof sdk.Agent.create !== "function") {
    throw new AppError("UNSUPPORTED_CAPABILITY", "@cursor/sdk is installed but exposes no Agent.create");
  }
  return sdk as CursorSdk;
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

// How a process that is NOT the plugin finds the SDK — the `cursor-login` command, which runs
// from the bundled `dist/qiyan-bot` and so cannot resolve a bare specifier any more than the
// plugin can. `CURSOR_SDK_PATH` is the explicit answer; the bare import is tried first because
// it works when QiYan runs from source, which is how it is developed.
export async function importCursorSdk(env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const explicit = env.CURSOR_SDK_PATH;
  if (explicit) return await import(pathToFileURL(explicit).href);
  try {
    // A dynamic specifier, so TypeScript does not demand a package this project deliberately
    // does not depend on. The SDK is the machine's, not QiYan's — exactly as the Claude Agent
    // SDK is.
    const specifier = "@cursor/sdk";
    return await import(specifier);
  } catch (error) {
    throw new AppError("UNSUPPORTED_CAPABILITY",
      "@cursor/sdk could not be resolved: install it and set CURSOR_SDK_PATH to its entry file "
      + `(${error instanceof Error ? error.message : String(error)})`);
  }
}
