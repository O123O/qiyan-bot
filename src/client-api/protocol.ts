import { z } from "zod";

export const protocol = 1;
const id = z.string().min(1);
const count = z.int().nonnegative();
const revision = z.string().regex(/^[A-Za-z0-9+/]{43}=$/u);
const uuid = z.uuid();
// Owner input and goal receipts use the same canonical UUIDs as the Web UI.
const requestId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const conversation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("qiyan") }),
  z.object({ kind: z.literal("worker"), nickname: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }),
]);
export type Conversation = z.infer<typeof conversation>;
const summary = z.object({
  conversation,
  title: id,
  provider: z.string(),
  mappingId: z.string(),
  activeTurnId: id.optional(),
  host: z.string(),
  projectDir: z.string(),
  status: z.enum(["working", "waiting", "idle", "error", "unavailable"]),
  lastActivityAt: count.optional(),
  lastReplyAt: count.optional(),
  goal: z.object({ objective: z.string(), status: z.string() }).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  options: z
    .array(
      z.object({
        name: id,
        settable: z.boolean(),
        requested: z.string().nullable(),
        applied: z.string().nullable(),
        maxModeValues: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});
export type Summary = z.infer<typeof summary>;
const row = z.object({
  id,
  order: id,
  role: z.enum(["you", "agent", "notice"]),
  author: z.string().optional(),
  body: z.string(),
  at: count.optional(),
  turnId: z.string().optional(),
  state: z.enum(["streaming", "complete", "pending"]),
  clientId: id.optional(),
  turnStatus: z.enum(["completed", "failed", "interrupted"]).optional(),
});
export type Row = z.infer<typeof row>;
const paging = { hasOlder: z.boolean(), olderCursor: id.nullable() };
const sub = { subscriptionId: uuid };
const seq = { ...sub, seq: z.int().positive() };
const error = z.object({
  code: z.enum([
    "unauthorized",
    "forbidden",
    "protocol",
    "unknown-conversation",
    "stale",
    "stale-cursor",
    "invalid",
    "too-large",
    "unavailable",
  ]),
  message: id,
});
export type ApiError = z.infer<typeof error>;
export const delivery = z.object({
  mode: z.enum(["automatic", "always", "phone", "off"]),
  urgent: z.boolean(),
});
export type Delivery = z.infer<typeof delivery>;
export const command = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol: z.literal(protocol),
    previews: z.boolean().optional(),
    delivery: delivery.optional(),
    alertsAfter: z.union([uuid, z.literal("")]).optional(),
  }),
  z.object({
    type: z.literal("subscribe"),
    conversation,
    mappingId: id.optional(),
    historyLimit: z.int().min(1).max(20).optional(),
    cached: z.array(revision).max(6).optional(),
    resume: z.object({ ...sub, afterSeq: count }).optional(),
  }),
  z.object({ type: z.literal("unsubscribe") }),
  z.object({ type: z.literal("refresh") }),
  z.object({
    type: z.literal("presence"),
    state: z.enum(["active", "heartbeat", "idle"]),
    conversation: conversation.optional(),
  }),
]);
export const event = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    protocol: z.literal(protocol),
    serverVersion: id,
    presence: z.boolean().optional(),
    previewBytes: z.boolean().optional(),
    previewStream: z.boolean().optional(),
    alertCursor: uuid.optional(),
  }),
  error.extend({ type: z.literal("error") }),
  z.object({ type: z.literal("conversations"), conversations: z.array(summary) }),
  z.object({ type: z.literal("activity"), conversation, at: count, lastReplyAt: count.optional() }),
  z.object({
    type: z.literal("attention"),
    mappingId: id.optional(),
    alertCursor: uuid.optional(),
    preview: z.string().max(320).optional(),
    conversation,
    kind: z.enum(["turn-finished", "turn-failed", "blocked"]),
    at: count,
    turnId: id.optional(),
  }),
  z.object({ type: z.literal("subscribed"), ...sub, conversation }),
  z.object({ type: z.literal("ended"), ...sub, reason: z.enum(["remapped", "unknown-conversation"]) }),
  z.object({
    type: z.literal("state"),
    ...sub,
    activity: z.object({ turnId: id, text: z.string(), atMs: count.optional() }).optional(),
    tasks: z.object({
      background: count, subagents: count, descriptions: z.array(z.string()),
      agents: z.array(z.object({
        description: z.string().max(256).optional(), model: z.string().max(128).optional(),
      })).max(32).optional(),
    }).optional(),
    schedule: z.object({ count, nextAt: count.optional() }).optional(),
  }),
  z.object({ type: z.literal("reset-begin"), ...seq, ...paging, from: id.nullable() }),
  z.object({ type: z.literal("reset-end"), ...seq }),
  z.object({ type: z.literal("upsert"), ...seq, row, revision: revision.optional() }),
  z.object({ type: z.literal("reuse"), ...seq, revision }),
  z.object({ type: z.literal("reorder"), ...seq, id, order: id }),
  z.object({ type: z.literal("append"), ...seq, id, text: z.string() }),
  z.object({ type: z.literal("remove"), ...seq, id }),
]);
export type Event = z.infer<typeof event>;
export const sendBody = z.object({
  clientId: requestId,
  mappingId: z.string().optional(),
  text: z.string().regex(/\S/),
});
const goalRequest = { requestId, mappingId: z.string().optional() };
export const goalBody = z.discriminatedUnion("action", [
  z.object({ ...goalRequest, action: z.literal("set"), objective: z.string().max(16000).regex(/\S/) }),
  z.object({ ...goalRequest, action: z.enum(["pause", "resume", "cancel"]) }),
]);
export const page = z.object({ ...paging, rows: z.array(row) });
export type Page = z.infer<typeof page>;
export const previewBody = z.object({ mappingId: id, path: z.string().min(1).max(2048) }).strict();
export const wire = z.union([
  previewBody,
  z.object({ kind: z.enum(["text", "image", "pdf", "file"]), content: z.string(), truncated: z.boolean() }),
  command,
  event,
  sendBody,
  z.object({ mappingId: z.string(), turnId: id }),
  goalBody,
  page,
  z.object({ conversations: z.array(summary) }),
  z.object({ entries: z.array(z.object({ text: z.string(), atMs: count.optional() })) }),
  z.object({ ok: z.literal(true) }),
  z.object({ error }),
]);
