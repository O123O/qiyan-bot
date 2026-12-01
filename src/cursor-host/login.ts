import { AppError } from "../core/errors.ts";
import { CURSOR_SDK_AUTH_PATH } from "./requirements.ts";

// `qiyan-bot cursor-login`.
//
// This exists because the Cursor CLI's login and the Cursor SDK's auth are two different things,
// which is not obvious and was established by probing rather than from documentation: the CLI
// holds OAuth tokens at ~/.config/cursor/auth.json and uses them for its own headless runs, while
// the SDK accepts a minted user API key and nothing else. A machine where `cursor-agent` works
// perfectly can still have no key for the SDK.
//
// The key is account-level, so one login covers every host QiYan drives.

export interface CursorLoginSdk {
  readonly auth: {
    login(options: {
      openBrowser: boolean;
      onLoginUrl?(url: string): void;
      apiKeyName?: string;
      apiKeyTtlMs?: number;
    }): Promise<{ apiKey: string; apiKeyExpiresAtMs?: number }>;
  };
}

export interface CursorLoginOptions {
  readonly sdk: CursorLoginSdk;
  // Printed for the operator to open themselves. Never auto-opened: QiYan runs on headless
  // machines over ssh, where a browser launch either fails or opens on the wrong machine.
  readonly print: (line: string) => void;
  readonly apiKeyName?: string;
  readonly apiKeyTtlMs?: number;
}

export async function runCursorLogin(options: CursorLoginOptions): Promise<{ apiKey: string; apiKeyExpiresAtMs?: number }> {
  let announced = false;
  const result = await options.sdk.auth.login({
    openBrowser: false,
    onLoginUrl: (url) => {
      announced = true;
      options.print(`Open this URL to authorize Cursor for QiYan:\n\n  ${url}\n`);
    },
    ...(options.apiKeyName === undefined ? {} : { apiKeyName: options.apiKeyName }),
    ...(options.apiKeyTtlMs === undefined ? {} : { apiKeyTtlMs: options.apiKeyTtlMs }),
  }).catch((error: unknown) => {
    throw new AppError("CONFIGURATION_ERROR", `cursor login failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (!result.apiKey) throw new AppError("CONFIGURATION_ERROR", "cursor login returned no API key");
  if (!announced) {
    // Worth saying rather than passing over: a login that never produced a URL completed from a
    // session that already existed, and the operator should know no browser step happened.
    options.print("Cursor was already authorized on this machine; a new key was minted.");
  }
  options.print(`Key stored at ${CURSOR_SDK_AUTH_PATH}.`);
  if (result.apiKeyExpiresAtMs) {
    options.print(`It expires on ${new Date(result.apiKeyExpiresAtMs).toISOString().slice(0, 10)}.`);
  }
  return result;
}
