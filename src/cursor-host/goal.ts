// A Cursor agent's goal, read from its own conversation checkpoint.
//
// Cursor goals are created and updated by tools THE MODEL calls (`CreateGoal`, `UpdateGoal`), and
// the SDK publishes neither call: its tool-call projection returns null for both, so a goal never
// appears in `runEvents`. There is no `getGoal` on any public surface either. What does hold it is
// the agent's conversation state: `ConversationStateStructure.goal_state` (field 32), saved into
// the local store as the root blob of every checkpoint. Measured on a real worker: the goal its
// model created mid-run was in the latest checkpoint with status ACTIVE, while 0 of its 242
// stored tool calls mentioned it.
//
// The blob is a protobuf message the SDK does not export a decoder for, so this reads the wire
// format directly -- the two fields it needs and nothing else. That is a dependency on an
// internal format, and it is held to account by validation rather than by hope: a `goal_state`
// that does not look like one (wrong owner, non-UUID id, unknown status) is REFUSED with the
// reason, never reported as "no goal". The one answer a format change must not produce is a
// confident wrong one.

import { AppError } from "../core/errors.ts";

// `agent.v1.GoalStatus`, as declared in the SDK's bundled descriptor.
const GOAL_STATUS = ["UNSPECIFIED", "ACTIVE", "PAUSED", "COMPLETE", "CLEARED"] as const;
const CONVERSATION_GOAL_STATE_FIELD = 32;
// `agent.v1.GoalState` field numbers.
const GOAL_FIELD = {
  conversationId: 1,
  goalId: 2,
  objective: 3,
  status: 4,
  continuationCount: 8,
  agentSessionId: 9,
} as const;
// The only checkpoint schema whose `goal_state` field this was checked against. Another version
// may have moved the goal, and "field 32 is absent" would then be a confident "no goal".
const CHECKPOINT_SCHEMA_VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface CursorGoal {
  objective: string;
  // QiYan's vocabulary, shared with the other providers. CLEARED is not a status: it is no goal.
  status: "active" | "paused" | "complete";
  goalId: string;
  continuationCount: number;
}

// The two store members this needs, quoted from `SqliteLocalAgentStore`: `agents.get` resolves an
// unknown agent to null, and `checkpoints.get` a missing blob to null -- both checked against a
// real store. Optional on the shared store type, because a host built without them cannot answer.
export interface CursorCheckpointStoreLike {
  readonly agents: {
    get(input: { agentId: string }): Promise<{ latestCheckpoint?: { schemaVersion?: unknown; rootBlobId?: unknown } | null } | null>;
  };
  readonly checkpoints: {
    get(input: { agentId: string; blobId: string }): Promise<Uint8Array | null>;
  };
}

type Field = { no: number; value: bigint | Uint8Array };

function readVarint(bytes: Uint8Array, at: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  for (let i = at; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [value, i + 1];
    shift += 7n;
    if (shift > 63n) break;
  }
  throw new AppError("OPERATION_FAILED", "cursor checkpoint: malformed varint");
}

// Top-level fields of one message. Groups (wire types 3/4) are not used by these messages; meeting
// one means the bytes are not what this expects, which is said rather than skipped past.
function readFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = [];
  let at = 0;
  while (at < bytes.length) {
    const [key, next] = readVarint(bytes, at);
    at = next;
    const no = Number(key >> 3n);
    const wireType = Number(key & 7n);
    if (wireType === 0) {
      const [value, after] = readVarint(bytes, at);
      fields.push({ no, value });
      at = after;
    } else if (wireType === 2) {
      const [length, after] = readVarint(bytes, at);
      const end = after + Number(length);
      if (end > bytes.length) throw new AppError("OPERATION_FAILED", "cursor checkpoint: field overruns its message");
      fields.push({ no, value: bytes.subarray(after, end) });
      at = end;
    } else if (wireType === 1) {
      at += 8;
    } else if (wireType === 5) {
      at += 4;
    } else {
      throw new AppError("OPERATION_FAILED", `cursor checkpoint: unsupported wire type ${wireType}`);
    }
    if (at > bytes.length) throw new AppError("OPERATION_FAILED", "cursor checkpoint: truncated field");
  }
  return fields;
}

const text = new TextDecoder("utf-8", { fatal: true });

function stringField(fields: Field[], no: number): string | undefined {
  const value = fields.findLast((field) => field.no === no)?.value;
  return value instanceof Uint8Array ? text.decode(value) : undefined;
}

function numberField(fields: Field[], no: number): number {
  const value = fields.findLast((field) => field.no === no)?.value;
  return typeof value === "bigint" ? Number(value) : 0;
}

// The goal held by one checkpoint, or null for none. Exported for the tests, which build the
// bytes by hand so that the decoder is checked against the format rather than against itself.
export function decodeCheckpointGoal(checkpoint: Uint8Array, agentId: string): CursorGoal | null {
  const state = readFields(checkpoint).findLast((field) => field.no === CONVERSATION_GOAL_STATE_FIELD)?.value;
  if (state === undefined) return null;
  if (!(state instanceof Uint8Array)) {
    throw new AppError("OPERATION_FAILED", "cursor checkpoint: goal_state is not a message");
  }
  const fields = readFields(state);
  const rawStatus = numberField(fields, GOAL_FIELD.status);
  const status = GOAL_STATUS[rawStatus];
  if (status === undefined || status === "UNSPECIFIED") {
    throw new AppError("OPERATION_FAILED", `cursor checkpoint: goal has unrecognised status ${rawStatus}`);
  }
  if (status === "CLEARED") return null;
  // Whose goal it is, by the SDK's own rule for deciding whether to continue one: the session id
  // when the state carries one, the conversation id otherwise -- and for a local agent the
  // conversation id IS the agent id.
  const sessionId = stringField(fields, GOAL_FIELD.agentSessionId);
  const conversationId = stringField(fields, GOAL_FIELD.conversationId);
  if (sessionId === undefined && conversationId !== agentId) {
    throw new AppError("OPERATION_FAILED", `cursor checkpoint: goal belongs to ${conversationId ?? "no conversation"}, not ${agentId}`);
  }
  const goalId = stringField(fields, GOAL_FIELD.goalId) ?? "";
  if (!UUID.test(goalId)) throw new AppError("OPERATION_FAILED", "cursor checkpoint: goal id is not a UUID");
  const objective = stringField(fields, GOAL_FIELD.objective)?.trim() ?? "";
  if (objective.length === 0) throw new AppError("OPERATION_FAILED", "cursor checkpoint: goal has no objective");
  return {
    objective,
    status: status === "ACTIVE" ? "active" : status === "PAUSED" ? "paused" : "complete",
    goalId,
    continuationCount: numberField(fields, GOAL_FIELD.continuationCount),
  };
}

// The agent's goal AS OF ITS LATEST CHECKPOINT. `known: true` always: every path either reads the
// state that would hold a goal or throws. A step still running has not been checkpointed, so a
// goal the model creates mid-step appears when that step's checkpoint is written -- this is the
// goal the agent would resume with, not a live view inside the step. An agent with no checkpoint
// yet has completed nothing, so it has no goal it could resume with either.
export async function readAgentGoal(
  store: CursorCheckpointStoreLike,
  agentId: string,
): Promise<{ goal: CursorGoal | null; known: true }> {
  const agent = await store.agents.get({ agentId });
  if (agent === null) throw new AppError("THREAD_NOT_FOUND", `cursor agent ${agentId} is not in this workspace's store`);
  const latest = agent.latestCheckpoint;
  if (latest === undefined || latest === null) return { goal: null, known: true };
  if (latest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
    throw new AppError("OPERATION_FAILED", `cursor checkpoint schema ${String(latest.schemaVersion)} is not the one goals are read from (${CHECKPOINT_SCHEMA_VERSION})`);
  }
  const blobId = latest.rootBlobId;
  if (typeof blobId !== "string" || blobId.length === 0) {
    throw new AppError("OPERATION_FAILED", "cursor agent record carries a malformed checkpoint reference");
  }
  const checkpoint = await store.checkpoints.get({ agentId, blobId });
  // The record names a checkpoint the store cannot produce. That is not "no goal" -- the goal, if
  // any, is in exactly the blob that is missing.
  if (checkpoint === null) throw new AppError("OPERATION_FAILED", `cursor checkpoint ${blobId} is missing from the store`);
  return { goal: decodeCheckpointGoal(checkpoint, agentId), known: true };
}
