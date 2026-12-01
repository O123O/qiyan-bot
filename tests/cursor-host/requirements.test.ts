import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppError } from "../../src/core/errors.ts";
import { runCursorLogin } from "../../src/cursor-host/login.ts";
import { cursorKeyExpiryWarning, loadCursorSdk, readCursorApiKey } from "../../src/cursor-host/requirements.ts";

async function authStore(contents: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-cursor-auth-"));
  const path = join(dir, "auth.json");
  await writeFile(path, contents, "utf8");
  return path;
}

test("a minted key is read from the SDK's own store", async () => {
  const path = await authStore(JSON.stringify({ apiKey: "key_live", apiKeyExpiresAtMs: 1_900_000_000_000 }));

  assert.deepEqual(await readCursorApiKey(path, {}), { apiKey: "key_live", apiKeyExpiresAtMs: 1_900_000_000_000 });
});

test("the environment overrides the store, as the SDK itself does", async () => {
  const path = await authStore(JSON.stringify({ apiKey: "from_store" }));

  assert.deepEqual(await readCursorApiKey(path, { CURSOR_API_KEY: "from_env" }), { apiKey: "from_env" });
});

// The distinction that cost a round of probing to establish: a machine where `cursor-agent` works
// perfectly can still have no key for the SDK, because the CLI's OAuth tokens are a different
// credential system. The message has to say so, or the operator reasonably concludes it is broken.
test("a machine with no minted key says what to run, not that Cursor is unavailable", async () => {
  await assert.rejects(() => readCursorApiKey(join(tmpdir(), "definitely-not-here.json"), {}), (error: AppError) => {
    assert.equal(error.code, "CONFIGURATION_ERROR");
    assert.match(error.message, /qiyan-bot cursor-login/u);
    assert.match(error.message, /the Cursor CLI's own login does not produce one/u);
    return true;
  });
});

test("a corrupt or keyless store is refused by name", async () => {
  const corrupt = await authStore("{not json");
  const keyless = await authStore(JSON.stringify({}));

  await assert.rejects(() => readCursorApiKey(corrupt, {}), /not valid JSON/u);
  await assert.rejects(() => readCursorApiKey(keyless, {}), /holds no apiKey/u);
});

test("an SDK that is absent or unrecognisable is reported as unsupported, not as a crash", async () => {
  await assert.rejects(() => loadCursorSdk(() => Promise.reject(new Error("Cannot find package"))), (error: AppError) => {
    assert.equal(error.code, "UNSUPPORTED_CAPABILITY");
    assert.match(error.message, /not installed/u);
    return true;
  });
  await assert.rejects(() => loadCursorSdk(async () => ({ nothing: true })), /exposes no Agent.create/u);
});

test("key expiry warns inside a week, and says so once expired", () => {
  const now = 1_000_000_000_000;
  assert.equal(cursorKeyExpiryWarning(undefined, now), undefined);
  assert.equal(cursorKeyExpiryWarning(now + 30 * 86_400_000, now), undefined);
  assert.match(cursorKeyExpiryWarning(now + 3 * 86_400_000, now)!, /expires in 3 days/u);
  assert.match(cursorKeyExpiryWarning(now + 86_400_000 + 1, now)!, /expires in 1 day\b/u);
  assert.match(cursorKeyExpiryWarning(now - 1, now)!, /has expired/u);
});

// Never auto-opened: QiYan runs on headless machines over ssh, where a browser launch either
// fails or opens a window on the wrong machine entirely.
test("login prints the URL instead of opening a browser", async () => {
  const printed: string[] = [];
  const result = await runCursorLogin({
    print: (line) => printed.push(line),
    sdk: {
      auth: {
        async login(options) {
          assert.equal(options.openBrowser, false);
          options.onLoginUrl?.("https://cursor.com/authorize?code=abc");
          return { apiKey: "key_new", apiKeyExpiresAtMs: 1_900_000_000_000 };
        },
      },
    },
  });

  assert.equal(result.apiKey, "key_new");
  assert.match(printed.join("\n"), /https:\/\/cursor\.com\/authorize\?code=abc/u);
  assert.match(printed.join("\n"), /Key stored at/u);
});

test("a login that never showed a URL says so rather than implying a browser step happened", async () => {
  const printed: string[] = [];
  await runCursorLogin({
    print: (line) => printed.push(line),
    sdk: { auth: { async login() { return { apiKey: "key_new" }; } } },
  });

  assert.match(printed.join("\n"), /already authorized/u);
});

test("a failed login is reported with its reason", async () => {
  await assert.rejects(() => runCursorLogin({
    print: () => undefined,
    sdk: { auth: { async login() { throw new Error("device flow timed out"); } } },
  }), /cursor login failed: device flow timed out/u);
});
