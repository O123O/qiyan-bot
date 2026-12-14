import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { PiProcess, type PiEvent } from "../../src/pi/rpc-process.ts";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

function harness(extra: { requestTimeoutMs?: number } = {}) {
  const events: PiEvent[] = [];
  const exits: string[] = [];
  const stderr: string[] = [];
  const declined: string[] = [];
  const waiters: Array<{ match: (event: PiEvent) => boolean; resolve: (event: PiEvent) => void }> = [];
  const pi = new PiProcess({
    command: process.execPath,
    args: [fakePi, "--mode", "rpc", "--session-id", "s-1"],
    cwd: process.cwd(),
    env: process.env,
    onEvent: (event) => {
      events.push(event);
      for (const waiter of [...waiters]) {
        if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); }
      }
    },
    onExit: (reason) => exits.push(reason),
    onStderr: (line) => stderr.push(line),
    onDialogDeclined: (method, title) => declined.push(`${method}:${title}`),
    ...extra,
  });
  const next = (match: (event: PiEvent) => boolean) => new Promise<PiEvent>((resolve) => {
    const hit = events.find(match);
    if (hit) resolve(hit); else waiters.push({ match, resolve });
  });
  return { pi, events, exits, stderr, declined, next };
}

test("a command resolves with its data, correlated by id", async () => {
  const { pi } = harness();
  await pi.start();
  const state = await pi.request<{ sessionId: string }>({ type: "get_state" });
  assert.equal(state.sessionId, "s-1");
  await pi.close();
});

test("a refused command is thrown with Pi's own reason, as nothing having happened", async () => {
  const { pi } = harness();
  await pi.start();
  await assert.rejects(pi.request({ type: "prompt", message: "refuse" }), (error: unknown) =>
    error instanceof AppError && error.code === "OPERATION_FAILED" && /nope/u.test(error.message));
  await pi.close();
});

test("events reach the caller in order, and a run settles", async () => {
  const { pi, events, next } = harness();
  await pi.start();
  const accepted = await pi.request<{ disposition: string }>({ type: "prompt", message: "hello" });
  assert.equal(accepted.disposition, "started");
  await next((event) => event.type === "agent_settled");
  const types = events.map((event) => event.type);
  assert.deepEqual(types.slice(0, 2), ["agent_start", "message_start"]);
  assert.ok(types.indexOf("message_end") < types.indexOf("agent_settled"));
  await pi.close();
});

test("a record carrying U+2028 inside a string is one record, not two", async () => {
  const { pi, next } = harness();
  await pi.start();
  await pi.request({ type: "prompt", message: "unicode" });
  const end = await next((event) => event.type === "message_end"
    && (event.message as { role?: string }).role === "assistant");
  const text = ((end.message as { content: Array<{ text: string }> }).content[0]!).text;
  assert.equal(text, "a b");
  await pi.close();
});

test("an extension dialog is declined so the run can go on, and reported", async () => {
  const { pi, next, declined } = harness();
  await pi.start();
  await pi.request({ type: "prompt", message: "dialog" });
  const end = await next((event) => event.type === "message_end"
    && (event.message as { role?: string }).role === "assistant");
  assert.match(JSON.stringify(end), /confirmed\\":false/u);
  assert.deepEqual(declined, ["confirm:Allow?"]);
  await pi.close();
});

test("stderr arrives line by line, and close() is not reported as an exit", async () => {
  const { pi, stderr, exits } = harness();
  await pi.start();
  await pi.request({ type: "get_state" });
  await pi.close();
  assert.ok(stderr.includes("fake-pi started"));
  assert.deepEqual(exits, []);
  assert.equal(pi.running, false);
});

test("a child that dies fails its pending command as uncertain and reports the exit once", async () => {
  const { pi, exits } = harness();
  await pi.start();
  await assert.rejects(pi.request({ type: "prompt", message: "die" }), (error: unknown) =>
    error instanceof AppError && error.code === "OPERATION_UNCERTAIN");
  assert.deepEqual(exits, ["exit_3"]);
  await assert.rejects(pi.request({ type: "get_state" }), (error: unknown) =>
    error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE");
});

test("an unanswered command times out as uncertain, not as refused", async () => {
  const { pi } = harness({ requestTimeoutMs: 200 });
  await pi.start();
  await assert.rejects(pi.request({ type: "prompt", message: "hang" }), (error: unknown) =>
    error instanceof AppError && error.code === "OPERATION_UNCERTAIN");
  await pi.close();
});

test("a command can wait longer than the process default", async () => {
  const { pi } = harness({ requestTimeoutMs: 50 });
  await pi.start();
  const slow = pi.request({ type: "prompt", message: "hang" }, { timeoutMs: 400 });
  const started = Date.now();
  await assert.rejects(slow, (error: unknown) => error instanceof AppError && error.code === "OPERATION_UNCERTAIN");
  assert.ok(Date.now() - started >= 350, "the per-command timeout applied");
  await pi.close();
});

test("records written just before the child exits still arrive, before the exit is reported", async () => {
  const { pi, events, exits } = harness();
  await pi.start();
  const answer = await pi.request<{ disposition: string }>({ type: "prompt", message: "last-words" });
  assert.equal(answer.disposition, "started");
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(events.some((event) => event.type === "agent_settled"));
  assert.deepEqual(exits, ["exit_4"]);
  await pi.close();
});

test("a command that cannot be spawned is reported as unavailable", async () => {
  const pi = new PiProcess({
    command: "/nonexistent/pi-binary", args: [], cwd: process.cwd(), env: process.env,
    onEvent: () => undefined, onExit: () => undefined,
  });
  await assert.rejects(pi.start(), (error: unknown) => error instanceof AppError && error.code === "ENDPOINT_UNAVAILABLE");
});
