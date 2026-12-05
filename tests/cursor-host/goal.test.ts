import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { decodeCheckpointGoal, readAgentGoal, type CursorCheckpointStoreLike } from "../../src/cursor-host/goal.ts";

// The checkpoint is a protobuf the SDK will not decode for us, so these bytes are encoded by hand
// from the field numbers the SDK's own descriptor declares -- the decoder is checked against the
// wire format, not against a second copy of itself.
function varint(value: number | bigint): number[] {
  let v = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return out;
}
const key = (no: number, wireType: number) => varint((no << 3) | wireType);
const bytesField = (no: number, value: Uint8Array) => [...key(no, 2), ...varint(value.length), ...value];
const stringField = (no: number, value: string) => bytesField(no, new TextEncoder().encode(value));
const intField = (no: number, value: number) => [...key(no, 0), ...varint(value)];

const AGENT = "agent-4c011fb9-6a8a-4cb8-9cb6-90ded8105043";
const GOAL_ID = "734089b6-f43a-55a8-bcea-4c66e72a3bd6";

function goalState(fields: { conversationId?: string | undefined; goalId?: string | undefined; objective?: string | undefined; status?: number | undefined; continuationCount?: number | undefined; agentSessionId?: string | undefined }): Uint8Array {
  return new Uint8Array([
    ...(fields.conversationId === undefined ? [] : stringField(1, fields.conversationId)),
    ...(fields.goalId === undefined ? [] : stringField(2, fields.goalId)),
    ...(fields.objective === undefined ? [] : stringField(3, fields.objective)),
    ...(fields.status === undefined ? [] : intField(4, fields.status)),
    ...(fields.continuationCount === undefined ? [] : intField(8, fields.continuationCount)),
    ...(fields.agentSessionId === undefined ? [] : stringField(9, fields.agentSessionId)),
  ]);
}

// A conversation state with neighbours of every wire type the decoder must step over, before and
// after field 32 -- a real checkpoint carries dozens of fields, and the goal is one of them.
function checkpoint(goal?: Uint8Array): Uint8Array {
  return new Uint8Array([
    ...stringField(1, "turns"),
    ...intField(26, 1796449956836),
    ...key(5, 1), 1, 2, 3, 4, 5, 6, 7, 8,
    ...key(6, 5), 1, 2, 3, 4,
    ...bytesField(31, new Uint8Array([10, 2, 104, 105])),
    ...(goal === undefined ? [] : bytesField(32, goal)),
    ...intField(33, 1),
  ]);
}

const live = { conversationId: AGENT, goalId: GOAL_ID, objective: "  Eliminate the mismatch  ", status: 1, continuationCount: 3 };

test("an active goal is read out of the checkpoint with QiYan's status words", () => {
  assert.deepEqual(decodeCheckpointGoal(checkpoint(goalState(live)), AGENT), {
    objective: "Eliminate the mismatch", status: "active", goalId: GOAL_ID, continuationCount: 3,
  });
  assert.equal(decodeCheckpointGoal(checkpoint(goalState({ ...live, status: 2 })), AGENT)?.status, "paused");
  assert.equal(decodeCheckpointGoal(checkpoint(goalState({ ...live, status: 3 })), AGENT)?.status, "complete");
  // Never continued: proto3 omits a zero, and an omitted count is zero, not unknown.
  assert.equal(decodeCheckpointGoal(checkpoint(goalState({ ...live, continuationCount: undefined })), AGENT)?.continuationCount, 0);
});

test("no goal_state, and a cleared one, are both no goal", () => {
  assert.equal(decodeCheckpointGoal(checkpoint(), AGENT), null);
  assert.equal(decodeCheckpointGoal(checkpoint(goalState({ ...live, status: 4 })), AGENT), null);
});

// The one outcome a format change must not produce is a confident wrong answer, so anything that
// does not look like a goal is refused with the reason instead of being read as "no goal".
test("a goal_state that does not validate is refused, not read as no goal", () => {
  const refused = (bytes: Uint8Array, pattern: RegExp) => assert.throws(() => decodeCheckpointGoal(bytes, AGENT), (error: AppError) => {
    assert.equal(error.code, "OPERATION_FAILED");
    assert.match(error.message, pattern);
    return true;
  });
  refused(checkpoint(goalState({ ...live, status: 0 })), /unrecognised status 0/u);
  refused(checkpoint(goalState({ ...live, status: 9 })), /unrecognised status 9/u);
  refused(checkpoint(goalState({ ...live, conversationId: "agent-someone-else" })), /belongs to agent-someone-else/u);
  refused(checkpoint(goalState({ ...live, goalId: "not-a-uuid" })), /not a UUID/u);
  refused(checkpoint(goalState({ ...live, objective: "   " })), /no objective/u);
  refused(new Uint8Array([...key(32, 2), ...varint(50), 1, 2]), /overruns/u);
  refused(new Uint8Array([...key(7, 3)]), /wire type 3/u);
});

// The SDK's own ownership rule: a session id, when present, decides instead of the conversation.
test("a goal scoped to an agent session is accepted on the SDK's own rule", () => {
  const scoped = goalState({ ...live, conversationId: "conversation-x", agentSessionId: "session-1" });
  assert.equal(decodeCheckpointGoal(checkpoint(scoped), AGENT)?.status, "active");
});

function store(options: { agent?: { latestCheckpoint?: { schemaVersion?: unknown; rootBlobId?: unknown } | null } | null; blob?: Uint8Array | null }): CursorCheckpointStoreLike & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    agents: { get: async ({ agentId }) => { asked.push(`agent:${agentId}`); return options.agent === undefined ? null : options.agent; } },
    checkpoints: { get: async ({ agentId, blobId }) => { asked.push(`blob:${agentId}:${blobId}`); return options.blob ?? null; } },
  };
}

test("the goal is read from the agent's own latest checkpoint", async () => {
  const s = store({ agent: { latestCheckpoint: { schemaVersion: 1, rootBlobId: "root-1" } }, blob: checkpoint(goalState(live)) });
  const answer = await readAgentGoal(s, AGENT);
  assert.equal(answer.known, true);
  assert.equal(answer.goal?.objective, "Eliminate the mismatch");
  assert.deepEqual(s.asked, [`agent:${AGENT}`, `blob:${AGENT}:root-1`]);
});

test("an agent that has never checkpointed has no goal; an unknown one or a lost blob is a failure", async () => {
  assert.deepEqual(await readAgentGoal(store({ agent: { latestCheckpoint: null } }), AGENT), { goal: null, known: true });
  await assert.rejects(() => readAgentGoal(store({ agent: null }), AGENT), (error: AppError) => error.code === "THREAD_NOT_FOUND");
  // The record names the very blob the goal would be in; its absence is not evidence of no goal.
  await assert.rejects(
    () => readAgentGoal(store({ agent: { latestCheckpoint: { schemaVersion: 1, rootBlobId: "root-1" } }, blob: null }), AGENT),
    /checkpoint root-1 is missing/u,
  );
  await assert.rejects(() => readAgentGoal(store({ agent: { latestCheckpoint: { schemaVersion: 1, rootBlobId: 5 } } }), AGENT), /malformed checkpoint reference/u);
  // A schema this was not checked against may keep the goal elsewhere: refused, not "no goal".
  await assert.rejects(
    () => readAgentGoal(store({ agent: { latestCheckpoint: { schemaVersion: 2, rootBlobId: "root-1" } }, blob: checkpoint() }), AGENT),
    /checkpoint schema 2 is not the one/u,
  );
});
