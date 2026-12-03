import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { cursorSqliteSpecifier } from "../../src/cursor-host/requirements.ts";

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
// It SKIPS where the SDK is absent, with its reason stated, because a skip that does not say why
// cannot be told from a pass.

async function declarations(): Promise<{ dir: string } | undefined> {
  const entry = process.env.CURSOR_SDK_PATH;
  if (!entry || !entry.includes("/")) return undefined;
  const dir = dirname(entry);
  try {
    await readFile(join(dir, "agent.d.ts"), "utf8");
    return { dir };
  } catch {
    return undefined;
  }
}

const sdk = await declarations();
const skip = sdk ? undefined : "set CURSOR_SDK_PATH to an installed @cursor/sdk entry to check its declarations";

async function declaration(file: string): Promise<string> {
  return await readFile(join(sdk!.dir, file), "utf8");
}

test("an agent's identity is `agentId`, not `id`", { skip }, async () => {
  const text = await declaration("agent.d.ts");
  assert.match(text, /interface SDKAgent\s*\{[^}]*readonly agentId:\s*string/su,
    "SDKAgent must declare agentId; reading `id` returned undefined from every real agent");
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
