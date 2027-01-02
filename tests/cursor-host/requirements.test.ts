import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppError } from "../../src/core/errors.ts";
import { runCursorLogin, resolveCursorAuth } from "../../src/cursor-host/login.ts";
import {
  cursorKeyExpiryWarning, cursorSqliteSpecifier, configureCursorSdkDefaults, loadCursorLocalStore, loadCursorSdk, readCursorApiKey,
} from "../../src/cursor-host/requirements.ts";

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

test("the SDK's diagnostic logs and HTTP/1.1 are switched on, and an SDK without the switch is still usable", async () => {
  const calls: unknown[] = [];
  const sdk = await loadCursorSdk(async () => ({ Agent: { create() {} }, configureCursorSdk: (options: unknown) => { calls.push(options); } }));
  assert.equal(configureCursorSdkDefaults(sdk), true);
  assert.deepEqual(calls, [{ local: { diagnosticLogs: true, useHttp1ForAgent: true } }]);
  const older = await loadCursorSdk(async () => ({ Agent: { create() {} } }));
  assert.equal(configureCursorSdkDefaults(older), false);
});

test("HTTP/1.1 is left off only while the wrapper routes agent streams", async () => {
  const chosen = async (extra: object) => {
    const calls: unknown[] = [];
    const sdk = await loadCursorSdk(async () => ({ Agent: { create() {} }, configureCursorSdk: (options: unknown) => { calls.push(options); }, ...extra }));
    assert.equal(configureCursorSdkDefaults(sdk), true);
    return calls;
  };
  assert.deepEqual(await chosen({ agentTransport: { get active() { return true; } } }), [{ local: { diagnosticLogs: true, useHttp1ForAgent: false } }]);
  const forced = [{ local: { diagnosticLogs: true, useHttp1ForAgent: true } }];
  assert.deepEqual(await chosen({ subagents: { active: true } }), forced);
  assert.deepEqual(await chosen({ agentTransport: { active: false } }), forced);
  assert.deepEqual(await chosen({ agentTransport: { active: "yes" } }), forced);
  assert.deepEqual(await chosen({ agentTransport: null }), forced);
  assert.deepEqual(await chosen({ agentTransport: { get active() { throw new Error("broken"); } } }), forced);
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

// Everything below was established by probing the installed @cursor/sdk 1.5.3 rather than from
// its documentation, and each case is one QiYan got wrong first: the login refused a machine
// where login works, and the history read refused a store that is right there on disk.

// `auth` is a static on the exported `Cursor` class, NOT a top-level export. Reading only the
// top level made `cursor-login` answer "exposes no auth.login" on every machine.
test("auth is found where the SDK actually puts it", () => {
  const login = async () => ({ apiKey: "k" });
  assert.ok(resolveCursorAuth({ Cursor: { auth: { login } } }), "Cursor.auth is the shipped location");
  assert.ok(resolveCursorAuth({ auth: { login } }), "a top-level auth is still accepted");
  assert.equal(resolveCursorAuth({ Cursor: {} }), undefined);
  // An `auth` that is present but carries no callable login is not auth. Accepting it would
  // trade a clear refusal for a TypeError mid-login.
  assert.equal(resolveCursorAuth({ auth: { login: "soon" } }), undefined);
});

// The store ships on the `@cursor/sdk/sqlite` subpath. A bare specifier must stay bare so the
// package's own exports map resolves it; a file path has a sibling of the same extension.
test("the local store is addressed as the sibling of the SDK entry", () => {
  assert.equal(cursorSqliteSpecifier("@cursor/sdk"), "@cursor/sdk/sqlite");
  assert.equal(cursorSqliteSpecifier("/opt/@cursor/sdk/dist/esm/index.js"), "/opt/@cursor/sdk/dist/esm/sqlite.js");
  assert.equal(cursorSqliteSpecifier("/opt/sdk/dist/cjs/index.cjs"), "/opt/sdk/dist/cjs/sqlite.cjs");
});

test("an SDK whose store cannot be loaded is named, not read as an empty conversation", async () => {
  await assert.rejects(
    () => loadCursorLocalStore(() => Promise.reject(new Error("ERR_MODULE_NOT_FOUND"))),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY" && /ERR_MODULE_NOT_FOUND/u.test(error.message),
  );
  await assert.rejects(
    () => loadCursorLocalStore(() => Promise.resolve({})),
    (error: AppError) => error.code === "UNSUPPORTED_CAPABILITY" && /SqliteLocalAgentStore\.open/u.test(error.message),
  );
  const store = { open: async () => ({ runs: {}, runEvents: {} }) };
  assert.equal(await loadCursorLocalStore(() => Promise.resolve({ SqliteLocalAgentStore: store })), store);
});
