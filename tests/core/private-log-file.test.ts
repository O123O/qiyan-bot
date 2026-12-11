import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPrivateLogFile } from "../../src/core/private-log-file.ts";

async function scratch(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-private-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const fixed = () => new Date("2026-12-11T19:14:58.000Z");

test("lines are kept in order, one per record, in a file and directory only this user can read", async (t) => {
  const dir = await scratch(t);
  const path = join(dir, "logs", "cursor-host.log");
  const log = createPrivateLogFile(path, { now: fixed });
  log.write("cursor-sdk [AGENT_ERROR_DIAGNOSTICS] first");
  log.write("second\nwith a newline");
  await log.flush();
  log.write("third");
  await log.flush();
  assert.equal(await readFile(path, "utf8"), [
    "2026-12-11T19:14:58.000Z cursor-sdk [AGENT_ERROR_DIAGNOSTICS] first",
    "2026-12-11T19:14:58.000Z second with a newline",
    "2026-12-11T19:14:58.000Z third",
    "",
  ].join("\n"));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "logs"))).mode & 0o777, 0o700);
});

test("a full file is rotated to .1 and a new one begun", async (t) => {
  const dir = await scratch(t);
  const path = join(dir, "x.log");
  const log = createPrivateLogFile(path, { now: fixed, maxBytes: 100 });
  log.write("a".repeat(120));
  await log.flush();
  log.write("after rotation");
  await log.flush();
  assert.match(await readFile(`${path}.1`, "utf8"), /a{120}/u);
  assert.equal(await readFile(path, "utf8"), "2026-12-11T19:14:58.000Z after rotation\n");
});

test("a writer that falls behind drops lines and says how many, instead of growing without bound", async (t) => {
  const dir = await scratch(t);
  const path = join(dir, "x.log");
  const log = createPrivateLogFile(path, { now: fixed, maxPending: 2 });
  // The first write starts draining at once, so the queue holds what arrives after it.
  for (let i = 0; i < 6; i += 1) log.write(`line ${i}`);
  await log.flush();
  const text = await readFile(path, "utf8");
  assert.match(text, /line 0/u);
  assert.match(text, /dropped \d+ line\(s\): writer fell behind/u);
  assert(!text.includes("line 5"));
});

test("a log that cannot be written never throws, and says so once per run of failures", async (t) => {
  const dir = await scratch(t);
  // A path under a regular file: mkdir fails on every attempt.
  const blocker = join(dir, "file");
  const first = createPrivateLogFile(blocker, { now: fixed });
  first.write("x");
  await first.flush();
  const errors: unknown[] = [];
  const log = createPrivateLogFile(join(blocker, "nested", "x.log"), {
    now: fixed,
    onError: (error) => { errors.push(error); throw new Error("a reporter that throws is contained too"); },
  });
  assert.doesNotThrow(() => log.write("lost"));
  await log.flush();
  log.write("lost again");
  await log.flush();
  assert.equal(errors.length, 1, "a second failure in the same run is not reported again");
});
