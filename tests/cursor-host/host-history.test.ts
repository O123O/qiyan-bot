import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { LocalCursorHost } from "../../src/cursor-host/host.ts";
import type { CursorSdk } from "../../src/cursor-host/sdk.ts";

const AGENT = "agent-1";

// One finished run whose answer the transcript holds, so the owner's prompt is read from it.
function store(stateRoot: string): Record<string, unknown> {
  return {
    stateRoot,
    runs: { list: async () => ({ items: [{ runId: "run-1", agentId: AGENT, turnNumber: 1, status: "finished", result: "the answer" }] }) },
    runEvents: { list: async () => ({ items: [] }) },
  };
}

async function workspace(reports: string[] = []): Promise<{ root: string; transcript: string; host: LocalCursorHost }> {
  const root = await mkdtemp(join(tmpdir(), "cursor-history-"));
  const stateRoot = join(root, "sdk-agent-store", "hash");
  const transcript = join(root, "agent-transcripts", AGENT, `${AGENT}.jsonl`);
  const host = new LocalCursorHost({} as CursorSdk, { apiKey: "key", openStore: async () => store(stateRoot) as never, report: (line) => reports.push(line) });
  return { root, transcript, host };
}

const exchange = [
  JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>\nwhat is it?\n</user_query>" }] } }),
  JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "the answer" }] } }),
].join("\n");

const prompts = (turns: Awaited<ReturnType<LocalCursorHost["history"]>>) =>
  turns.flatMap((turn) => turn.items.filter((item) => item.type === "userMessage").map((item) => item.text));

test("the owner's prompt is read from the transcript beside the store", async () => {
  const { root, transcript, host } = await workspace();
  try {
    await mkdir(join(transcript, ".."), { recursive: true });
    await writeFile(transcript, exchange);
    assert.deepEqual(prompts(await host.history(AGENT, "/w")), ["what is it?"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// No transcript at all is a real state -- pruned, or never written -- and the replies are still
// worth serving.
test("a transcript that does not exist yields the replies without prompts, said once", async () => {
  const reports: string[] = [];
  const { root, host } = await workspace(reports);
  try {
    const turns = await host.history(AGENT, "/w");
    assert.equal(turns.length, 1);
    assert.deepEqual(prompts(turns), []);
    await host.history(AGENT, "/w");
    assert.equal(reports.length, 1, "a missing transcript is reported once, not on every read");
    assert.match(reports[0]!, /no transcript for agent-1 at .*agent-transcripts/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// One that exists and cannot be read is NOT that state. Answering it with no prompts served a
// history missing every owner message, which the runtime then cached for the rest of the turn.
test("a transcript that exists and cannot be read fails the read instead of dropping every prompt", async () => {
  const { root, transcript, host } = await workspace();
  try {
    await mkdir(transcript, { recursive: true });
    await assert.rejects(() => host.history(AGENT, "/w"), (error: AppError) => {
      assert.equal(error.code, "OPERATION_FAILED");
      assert.match(error.message, /transcript is unreadable for agent-1/u);
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
