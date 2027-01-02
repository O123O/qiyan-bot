import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { cursorSqliteSpecifier } from "../../src/cursor-host/requirements.ts";
import { readAgentHistory } from "../../src/cursor-host/history.ts";
import { CursorSession, CURSOR_SETTING_SOURCES } from "../../src/cursor-host/session.ts";
import { LocalCursorHost } from "../../src/cursor-host/host.ts";
import { contextParameter, defaultSelection, effortParameter } from "../../src/cursor-host/effort.ts";

// The spellings this host reads off @cursor/sdk, checked against the SDK'S OWN DECLARATIONS
// rather than against a stand-in written from the same assumption.
//
// Why this file exists: three defects in this provider had one cause. `id` instead of `agentId`,
// "completed" instead of "finished", and uppercase run statuses were each confirmed by a fake
// that agreed with the mistake, so 2000+ unit tests passed while every real agent id was
// undefined and every successful turn was reported as a failure. Making the fakes spell things
// correctly only moves that agreement one level up: it still encodes a reading of the SDK.
//
// A type-only import of @cursor/sdk would be stronger, but it would mean depending on a package
// this project deliberately does not depend on -- the SDK is the machine's, as the Claude Agent
// SDK is. Reading the declarations where they are installed keeps that stance and still checks
// against the thing that produces the values.
//
// BE PRECISE ABOUT WHAT THIS COVERS. Every assertion but the last reads ONLY the SDK. A host
// that went back to reading `.id` instead of `.agentId` would pass all of them -- they state
// what the SDK says, not that this host agrees with it, so they catch a defect only by a human
// reading them beside the host. What they DO close automatically is the SDK changing underneath
// us, which nothing closed before.
//
// The last test is the pattern the others should grow into: it runs the host's own function
// against a value derived from the declaration, so BOTH SIDES are in one assertion and a host
// reading the wrong field fails rather than needing to be noticed.
//
// It SKIPS where the SDK is absent, with its reason stated, because a skip that does not say why
// cannot be told from a pass.

async function declarations(): Promise<{ dir: string } | undefined> {
  const entry = process.env.CURSOR_SDK_PATH;
  if (!entry || !entry.includes("/")) return undefined;
  // The stock SDK's own entry, or the cursor-sdk-subagents wrapper and the SDK it depends on.
  for (const dir of [dirname(entry), join(dirname(entry), "..", "node_modules", "@cursor", "sdk", "dist", "esm"),
    join(dirname(entry), "..", "..", "@cursor", "sdk", "dist", "esm")]) {
    try {
      await readFile(join(dir, "agent.d.ts"), "utf8");
      return { dir };
    } catch { /* try the next layout */ }
  }
  return undefined;
}

const sdk = await declarations();
const skip = sdk ? undefined : "set CURSOR_SDK_PATH to an installed @cursor/sdk entry to check its declarations";
// The live catalogue needs the SDK AND a reachable account, so it is opted into rather than
// assumed: a network failure here would otherwise read as a renamed parameter.
const skipLive = process.env.QIYAN_CURSOR_LIVE === "1"
  ? skip
  : "set QIYAN_CURSOR_LIVE=1 (with CURSOR_SDK_PATH) to check the ids against the live catalogue";

async function declaration(file: string): Promise<string> {
  return await readFile(join(sdk!.dir, file), "utf8");
}

test("an agent's identity is `agentId`, not `id`", { skip }, async () => {
  const text = await declaration("agent.d.ts");
  assert.match(text, /interface SDKAgent\s*\{[^}]*readonly agentId:\s*string/su,
    "SDKAgent must declare agentId; reading `id` returned undefined from every real agent");
});

test("diagnostic logs and HTTP/1.1 are switched on through `configureCursorSdk({ local: { diagnosticLogs, useHttp1ForAgent } })`", { skip }, async () => {
  const index = await declaration("index.d.ts");
  assert.match(index, /\bconfigureCursorSdk\b/u, "the switch must be exported from the entry the host imports");
  const config = await declaration("sdk-config.d.ts");
  assert.match(config, /local\?:\s*\{[\s\S]*diagnosticLogs\?:\s*boolean/u,
    "without it, a turn the SDK abandons records no reason (see configureCursorSdkDefaults)");
  assert.match(config, /local\?:\s*\{[\s\S]*useHttp1ForAgent\?:\s*boolean/u,
    "without it, a long agent loses each turn's final checkpoint over HTTP/2 (see configureCursorSdkDefaults)");
});

test("a failed run carries its error as `error: { message, code? }`", { skip }, async () => {
  // SDK 1.7 documents the expired code between the two fields.
  const text = (await declaration("run.d.ts")).replace(/\/\*\*[\s\S]*?\*\//gu, "");
  assert.match(text, /interface RunError\s*\{\s*message:\s*string;\s*code\?:\s*string;/su);
  assert.match(text, /interface RunResult\s*\{[^}]*error\?:\s*RunError;/su);
});

test("a run settles as `finished`, not `completed`", { skip }, async () => {
  const text = await declaration("run.d.ts");
  assert.match(text, /type RunStatus =[^;]*"finished"/u,
    "a success spelling the SDK never sends made correct turns settle as failed");
  assert.match(text, /type RunStatus =[^;]*"error"[^;]*/u);
  assert.match(text, /type RunStatus =[^;]*"cancelled"[^;]*/u);
});

test("a stored run's status is lowercase", { skip }, async () => {
  const text = await declaration("store/local-agent-store.d.ts");
  assert.match(text, /type LocalAgentRunStatus =[^;]*"finished"/u);
  assert.match(text, /type LocalAgentRunStatus =[^;]*"cancelled"/u);
  // Uppercase names belong to the Cloud Agent API, a different surface. Comparing against them
  // made every turn in a worker's history read as "completed".
  assert.doesNotMatch(text, /type LocalAgentRunStatus =[^;]*"CANCELLED"/u);
});

test("a stored run carries the fields the transcript is built from", { skip }, async () => {
  const text = await declaration("store/local-agent-store.d.ts");
  for (const field of ["runId", "turnNumber", "status", "result", "error"]) {
    assert.match(text, new RegExp(`interface LocalAgentRunDocument\\s*\\{[^}]*readonly ${field}`, "su"),
      `readAgentHistory reads ${field} off every run row`);
  }
});

test("a queued steer names the run its follow-up starts", { skip }, async () => {
  const text = await declaration("run.d.ts");
  assert.match(text, /SteerAckOutcome = "complete_delivered" \| "revert_to_followup" \| \{\s*outcome: "queued";\s*run\?: Run;/su,
    "the three outcomes, and the run id that makes a queued steer attributable");
});

// The store is on the `@cursor/sdk/sqlite` subpath; the main entry has no
// `openDefaultLocalAgentStore`, and assuming it did refused every history read.
test("the local store is where this host looks for it", { skip }, async () => {
  const text = await readFile(join(sdk!.dir, "sqlite.d.ts"), "utf8");
  assert.match(text, /SqliteLocalAgentStore/u);
  assert.equal(cursorSqliteSpecifier(join(sdk!.dir, "index.js")), join(sdk!.dir, "sqlite.js"));
});

// ---- Both sides in one assertion ----
//
// Everything above states what the SDK says. These drive THIS HOST with values taken from the
// declaration, so a host that reads the wrong field or compares the wrong spelling FAILS rather
// than having to be noticed by someone reading the file.

function unionMembers(text: string, name: string): string[] {
  const declared = new RegExp(`type ${name} =([^;]*);`, "u").exec(text);
  assert.ok(declared, `${name} should be declared`);
  return [...declared[1]!.matchAll(/"([^"]+)"/gu)].map((match) => match[1]!);
}

test("every status the store can hold is mapped by this host, none falling through by accident", { skip }, async () => {
  const members = unionMembers(await declaration("store/local-agent-store.d.ts"), "LocalAgentRunStatus");
  assert.ok(members.length >= 6, `expected the full status union, got ${members.join(",")}`);

  // The mapping the owner acts on, asserted per DECLARED value rather than per value I chose to
  // write down. When the host compared uppercase names, every one of these read "completed".
  const expected: Record<string, string> = {
    queued: "inProgress", running: "inProgress",
    finished: "completed", error: "completed", expired: "completed",
    cancelled: "interrupted",
  };
  for (const status of members) {
    const store = {
      runs: { list: async () => ({ items: [{ runId: "r", turnNumber: 1, status }] }) },
      runEvents: { list: async () => ({ items: [] }) },
    };
    const [turn] = await readAgentHistory(store, "agent-1");
    assert.ok(status in expected, `the SDK declares a status this test does not know: ${status}`);
    assert.equal(turn!.status, expected[status],
      `a stored run with status "${status}" must read as ${expected[status]}`);
  }
});

test("the field the SDK calls an agent's identity is the field this host reports", { skip }, async () => {
  const text = await declaration("agent.d.ts");
  const field = /interface SDKAgent\s*\{\s*readonly (\w+):\s*string/su.exec(text)?.[1];
  assert.ok(field, "SDKAgent should declare its identity first");

  // An agent shaped by the DECLARATION, not by what this host expects to find. Reading `.id`
  // against the real SDK returned undefined from every agent, and no stand-in caught it because
  // every stand-in was written from the same assumption.
  const agent = { [field]: "agent-from-declaration", async send() { throw new Error("unused"); } };
  const session = new CursorSession(
    { Agent: { create: async () => agent as never, resume: async () => agent as never } } as never,
    { sessionId: "s1", cwd: "/w", model: "composer-2.5", apiKey: "k" },
  );
  await session.open();
  assert.equal(session.agentId, "agent-from-declaration");
});

// Both sides in one assertion: the value this host actually passes, checked against the union
// the SDK declares. `settingSources` fails CLOSED -- the SDK's normalizer turns every layer off
// when the value is absent or empty, and an unrecognized member throws -- so if "all" were
// renamed or dropped, a worker would silently run with no skills, no project rules and no user
// configuration. Nothing else in this repo would notice, because "loaded no settings" looks
// exactly like "the user has no settings".
test("the settings layers this host asks for are layers the SDK declares", { skip }, async () => {
  const declared = unionMembers(await declaration("options.d.ts"), "SettingSource");
  assert.ok(declared.length > 0, "SettingSource should declare members");
  assert.ok(CURSOR_SETTING_SOURCES.length > 0, "an empty list turns every settings layer off");
  for (const source of CURSOR_SETTING_SOURCES) {
    assert.ok(declared.includes(source), `the SDK does not declare the settings layer ${source}`);
  }
});

// Both sides: a row spelled the way `SDKAgentInfo` declares it, driven through the host's own
// list. Three defects in this provider came from reading a field the SDK does not have
// (`id` for `agentId`), each confirmed by a fake that agreed with the mistake. `lastModified`
// and `summary` are the same shape of risk, and a list that silently produced `updatedAt: 0`
// and an empty preview would look like a machine with old, nameless sessions rather than a bug.
test("the agent-list fields this host reads are the fields the SDK declares", { skip }, async () => {
  const text = await declaration("agent.d.ts");
  const info = /export type SDKAgentInfo = \{([^}]*)\}/u.exec(text);
  assert.ok(info, "SDKAgentInfo should be declared");
  const fields = [...info[1]!.matchAll(/^\s*(\w+)\??:/gmu)].map((match) => match[1]!);
  for (const field of ["agentId", "summary", "lastModified", "archived"]) {
    assert.ok(fields.includes(field), `SDKAgentInfo should declare ${field}`);
  }

  const host = new LocalCursorHost({
    Agent: {
      create: async () => { throw new Error("unused"); },
      resume: async () => { throw new Error("unused"); },
      list: async () => ({ items: [Object.fromEntries(fields.map((field) => [field, declaredValue(field)]))] }),
    },
  } as never, { apiKey: "key" });

  const [row] = (await host.listAgents({})).items;
  assert.equal(row?.agentId, "agent-from-declaration");
  assert.equal(row?.lastModified, 1234);
  assert.equal(row?.summary, "summary-from-declaration");
});

function declaredValue(field: string): unknown {
  if (field === "archived") return false;
  if (field === "lastModified" || field === "createdAt") return 1234;
  if (field === "agentId") return "agent-from-declaration";
  return `${field}-from-declaration`;
}

// The parameter ids this host recognises, against the LIVE catalogue.
//
// A rename on Cursor's side would make every effort silently unsettable -- `effortParameter`
// returns undefined, the option reports `settable: false`, and that looks exactly like a model
// that genuinely has no dial. Nothing else in this repo would notice.
//
// Verified 2026-12-03 across 53 models: the complete set is `context`, `effort`, `fast`,
// `optimize_for`, `reasoning`, `reasoning_effort`, `thinking`. This asserts that every id
// carrying an effort-shaped or context-shaped vocabulary is one of the ids the host knows,
// rather than that the set never grows -- a new unrelated dial is not a regression.
test("the parameter ids this host reads are ids the live catalogue still uses", { skip: skipLive }, async () => {
  const entry = process.env.CURSOR_SDK_PATH!;
  const sdk = await import(entry) as { Cursor: { models: { list(): Promise<Array<{ id: string; parameters?: unknown }>> } } };
  const items = await sdk.Cursor.models.list();
  assert.ok(items.length > 0, "the account's catalogue should not be empty");

  // At least one model must still carry each dial this host depends on. If none does, either the
  // ids were renamed or the account lost access -- both are things to find out now rather than
  // from a worker that quietly stopped honouring an effort.
  assert.ok(items.some((item) => effortParameter(item.parameters) !== undefined),
    "no model in the catalogue declares an effort parameter this host recognises");
  assert.ok(items.some((item) => contextParameter(item.parameters) !== undefined),
    "no model in the catalogue declares a context parameter this host recognises");
});

// The premise of the whole defaults change, against the LIVE catalogue: that Cursor declares
// what a model runs when nothing is set, so QiYan can send it rather than invent it.
//
// If this fails, the defaults are no longer the provider's -- and the right answer is to send
// nothing again, not to write a value into QiYan. Measured 2026-12-04 across 51 models: every
// one declares exactly one `isDefault` variant, and every parameter on a chosen variant is one
// the model's own `parameters` list declares.
test("every model in the live catalogue declares the default this host sends", { skip: skipLive }, async () => {
  const entry = process.env.CURSOR_SDK_PATH!;
  const sdk = await import(entry) as {
    Cursor: { models: { list(): Promise<Array<{ id: string; parameters?: unknown; variants?: unknown }>> } };
  };
  const items = await sdk.Cursor.models.list();
  assert.ok(items.length > 0, "the account's catalogue should not be empty");

  const undeclared: string[] = [];
  const noVariant: string[] = [];
  const multipleDefaults: string[] = [];
  for (const item of items) {
    const variants = Array.isArray(item.variants) ? item.variants : [];
    const marked = variants.filter((variant: { isDefault?: unknown }) => variant.isDefault === true);
    if (marked.length > 1) multipleDefaults.push(item.id);
    const declared = new Set((Array.isArray(item.parameters) ? item.parameters : [])
      .map((parameter: { id?: unknown }) => parameter.id));
    // Measured: seven models in this account declare no parameters at all and one variant with
    // an empty `params` -- `default` (Auto), the Gemini Flash tier, `gpt-5-mini`, `kimi-k2.7-code`.
    // There is nothing to send on those, and sending nothing is the right answer, not a gap.
    // A model that DOES declare parameters but names no variant is a different thing, and falls
    // through to `noVariant` below rather than being skipped with them.
    if (declared.size === 0) continue;
    if (variants.length === 0) { noVariant.push(item.id); continue; }
    const selection = defaultSelection(item.parameters, item.variants);
    // A model whose every variant is max mode deliberately yields no params of QiYan's own.
    if (selection === undefined || selection.everyVariantMaxMode === true) {
      if (selection?.everyVariantMaxMode !== true) noVariant.push(item.id);
      continue;
    }
    if (selection.params.length === 0) noVariant.push(item.id);
    for (const param of selection.params) if (!declared.has(param.id)) undeclared.push(`${item.id}:${param.id}`);
  }

  assert.deepEqual(multipleDefaults, [], "a model marking more than one variant as its default");
  assert.deepEqual(noVariant, [], "a model with variants from which no default could be chosen");
  // The guard that matters most: a parameter the model does not declare is one QiYan would be
  // passing on nobody's authority.
  assert.deepEqual(undeclared, [], "a chosen default carries a parameter the model does not declare");
});
