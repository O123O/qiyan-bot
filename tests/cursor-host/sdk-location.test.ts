import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { cursorSdkChoice, cursorSdkPath, describeCursorSdk } from "../../src/cursor-host/sdk-location.ts";
import { cursorSqliteSpecifier, importCursorSdk, loadCursorSdk } from "../../src/cursor-host/requirements.ts";

async function home(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-cursor-sdk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function installWrapper(prefix: string): Promise<string> {
  const entry = join(prefix, "lib", "node_modules", "cursor-sdk-subagents", "dist", "index.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(join(dirname(entry), "..", "package.json"), '{"type":"module"}');
  await writeFile(entry, 'export const marker = "wrapper";\n');
  return entry;
}

test("an installed Cursor wrapper under ~/.local is found without configuration", async (t) => {
  const dir = await home(t);
  const entry = await installWrapper(join(dir, ".local"));

  assert.equal(cursorSdkPath({ HOME: dir }, join(dir, "checkout")), entry);
  assert.equal(cursorSqliteSpecifier(entry), join(dirname(entry), "sqlite.js"));
});

test("a wrapper installed beside QiYan in another global prefix is preferred", async (t) => {
  const dir = await home(t);
  await installWrapper(join(dir, ".local"));
  const beside = await installWrapper(join(dir, "opt"));

  assert.equal(cursorSdkPath({ HOME: dir }, join(dir, "opt", "lib", "node_modules", "qiyan-bot")), beside);
});

test("CURSOR_SDK_PATH overrides an installed wrapper", async (t) => {
  const dir = await home(t);
  await installWrapper(join(dir, ".local"));

  assert.equal(cursorSdkPath({ HOME: dir, CURSOR_SDK_PATH: "/opt/sdk/index.js" }, dir), "/opt/sdk/index.js");
});

test("without a wrapper the stock SDK specifier is used", async (t) => {
  const dir = await home(t);
  // A sibling of a project-local install is not a global install.
  await installWrapper(dir);
  await mkdir(join(dir, "app", "node_modules", "cursor-sdk-subagents", "dist"), { recursive: true });
  await writeFile(join(dir, "app", "node_modules", "cursor-sdk-subagents", "dist", "index.js"), "");

  assert.equal(cursorSdkPath({ HOME: dir, CURSOR_SDK_PATH: "" }, join(dir, "app", "node_modules", "qiyan-bot")), "@cursor/sdk");
});

test("cursor-login loads the installed wrapper too", async (t) => {
  const dir = await home(t);
  await installWrapper(join(dir, ".local"));

  assert.equal((await importCursorSdk({ HOME: dir }) as { marker?: string }).marker, "wrapper");
});

test("the chosen SDK is named, and an override that hides an installed wrapper is called out", async (t) => {
  const dir = await home(t);
  assert.deepEqual(cursorSdkChoice({ HOME: dir }, dir), { path: "@cursor/sdk", source: "stock" });
  const entry = await installWrapper(join(dir, ".local"));
  assert.deepEqual(cursorSdkChoice({ HOME: dir }, dir), { path: entry, source: "wrapper" });
  assert.deepEqual(cursorSdkChoice({ HOME: dir, CURSOR_SDK_PATH: entry }, dir), { path: entry, source: "override" });
  assert.deepEqual(cursorSdkChoice({ HOME: dir, CURSOR_SDK_PATH: "/opt/sdk/index.js" }, dir),
    { path: "/opt/sdk/index.js", source: "override", ignoredWrapper: entry });
});

test("the description says whether the wrapper's subagent control is active", () => {
  const choice = { path: "/w/index.js", source: "wrapper" } as const;
  assert.match(describeCursorSdk(choice, { subagents: { active: true } }), /\/w\/index\.js.*subagent control on/u);
  assert.match(describeCursorSdk(choice, { subagents: { active: false } }), /subagent control off/u);
  assert.match(describeCursorSdk(choice, { subagents: { active: true }, agentTransport: { active: true } }), /subagent control on, HTTP\/2 routing on/u);
  assert.match(describeCursorSdk(choice, { subagents: { active: true }, agentTransport: { active: false } }), /HTTP\/2 routing off/u);
  assert.match(describeCursorSdk({ path: "/s/index.js", source: "override", ignoredWrapper: "/w/index.js" }, {}),
    /stock.*CURSOR_SDK_PATH.*\/w\/index\.js/u);
});

test("a missing SDK names where the wrapper is looked for", async (t) => {
  const dir = await home(t);
  await assert.rejects(loadCursorSdk(() => Promise.reject(new Error("nope"))), /~\/\.local/u);
  await assert.rejects(importCursorSdk({ HOME: dir, CURSOR_SDK_PATH: join(dir, "gone.mjs") }),
    (error: Error & { code?: string }) => error.code === "CONFIGURATION_ERROR" && /gone\.mjs/u.test(error.message));
});
