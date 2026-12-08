import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { ThreadHistoryReader } from "../app-server/thread-history.ts";
import type { EndpointWorkLease } from "../endpoints/types.ts";
import type { WorkerNativeHistoryPage } from "./worker-history-reader.ts";
import { openWorkerTurnIds, pageWorkerConversation, terminalWorkerTurnIds } from "./worker-conversation.ts";

export interface ReadyWorkerReadDeps {
  withReadyWorkLease<T>(endpointId: string, run: (lease: EndpointWorkLease) => Promise<T>): Promise<T>;
  request(endpointId: string, method: string, params: unknown, signal?: AbortSignal, lease?: EndpointWorkLease): Promise<unknown>;
}

interface ReadyHistoryCursor {
  version: 1;
  nativeCursor?: string;
  messageCursor?: string;
  pageKey?: string;
}

// How many bounded native pages one read may walk to satisfy its message count. Enough that
// a handful of very large turns cannot starve a normal request, small enough that a pathological
// transcript cannot turn one read into an unbounded ssh transfer.
const READY_PAGE_WALK_BUDGET = 8;

const MAX_CURSOR_BYTES = 16_384;
const MAX_NATIVE_CURSOR_BYTES = 8_192;

function decodeReadyCursor(value: string | undefined): ReadyHistoryCursor {
  if (value === undefined) return { version: 1 };
  if (!value || value.length > MAX_CURSOR_BYTES || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("invalid worker history cursor");
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); }
  catch { throw new Error("invalid worker history cursor"); }
  const cursor = parsed as Partial<ReadyHistoryCursor>;
  if (!cursor || typeof cursor !== "object" || cursor.version !== 1
    || (cursor.nativeCursor !== undefined && (typeof cursor.nativeCursor !== "string" || !cursor.nativeCursor || cursor.nativeCursor.length > MAX_NATIVE_CURSOR_BYTES))
    || (cursor.messageCursor !== undefined && (typeof cursor.messageCursor !== "string" || !cursor.messageCursor || cursor.messageCursor.length > 512))
    || (cursor.pageKey !== undefined && (typeof cursor.pageKey !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(cursor.pageKey)))
    || Boolean(cursor.messageCursor) !== Boolean(cursor.pageKey)) throw new Error("invalid worker history cursor");
  return cursor as ReadyHistoryCursor;
}

function encodeReadyCursor(cursor: ReadyHistoryCursor): string {
  const value = Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  if (value.length > MAX_CURSOR_BYTES) throw new Error("worker history cursor exceeds limit");
  return value;
}

// What a message cursor depends on: which turns the window holds, and what each of them holds.
//
// Except what a RUNNING turn adds. The message cursor is a position, every row older than it, so a
// turn still being written only adds rows after any cursor already handed out -- the rows it
// pages through do not move. Fingerprinting those additions made "load older" fail as stale for
// the whole of a long turn, on a reader that re-reads the store while a turn runs: every scroll
// up met a worker that had said something since. The running turn's id and status stay in the
// key, so its ending, or a turn appearing, still retires the cursor.
function readyPageKey(turns: readonly unknown[]): string {
  const structural = turns.map((raw) => {
    const turn = raw && typeof raw === "object" ? raw as { id?: unknown; status?: unknown; items?: unknown } : {};
    if (turn.status === "inProgress") return [turn.id, turn.status];
    const items = Array.isArray(turn.items) ? turn.items.map((rawItem) => {
      const item = rawItem && typeof rawItem === "object" ? rawItem as { id?: unknown; type?: unknown } : {};
      return [item.id, item.type];
    }) : [];
    return [turn.id, turn.status, items];
  });
  return createHash("sha256").update(JSON.stringify(structural)).digest("base64url");
}

// Both providers expose this native turn-page contract. History stays behind the endpoint runtime;
// the Web UI requests only the foreground page it needs.
// Conversational messages a set of turns would yield — user rows plus delivered agent text.
// Counted before flattening so the walk stops as soon as the request is answerable.
function workerConversationSize(turns: readonly { items?: readonly { type: string }[] }[]): number {
  return turns.reduce((total, turn) => total
    + (turn.items ?? []).filter((item) => item.type === "userMessage" || item.type === "agentMessage").length, 0);
}

export async function readReadyWorkerTurns(
  deps: ReadyWorkerReadDeps,
  endpointId: string,
  threadId: string,
  limit: number,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<WorkerNativeHistoryPage> {
  return deps.withReadyWorkLease(endpointId, async (lease) => {
    const cursorState = decodeReadyCursor(cursor);
    const history = new ThreadHistoryReader((method, params) => deps.request(endpointId, method, params, signal, lease));
    // One native page is a bounded transfer, so a single large turn can fill it and leave
    // far fewer messages than the caller asked for — a `count: 20` request coming back with
    // one or two. Keep walking older pages until the request is satisfiable, the transcript
    // runs out, or the walk budget is spent. Each transfer stays bounded; only the number of
    // them grows, and only when a page was genuinely too small to answer.
    let page = await history.turnsPage(threadId, {
      ...(cursorState.nativeCursor === undefined ? {} : { cursor: cursorState.nativeCursor }),
      // The foreground panel needs conversational text, never historical tool payloads. Request
      // Codex's summary projection so a large turn cannot fill or stall the app-server transport.
      limit: 12,
      sortDirection: "desc",
      itemsView: "summary",
    });
    let collected = [...page.data];
    for (let walked = 1; walked < READY_PAGE_WALK_BUDGET; walked += 1) {
      if (page.nextCursor === null || page.nextCursor === undefined) break;
      if (workerConversationSize(collected) >= limit) break;
      page = await history.turnsPage(threadId, {
        cursor: page.nextCursor,
        limit: 12,
        sortDirection: "desc",
        itemsView: "summary",
      });
      collected = [...collected, ...page.data];
    }
    const turns = [...collected].reverse();
    const pageKey = readyPageKey(turns);
    if (cursorState.pageKey && cursorState.pageKey !== pageKey) throw new Error("worker history cursor is stale");
    const conversation = pageWorkerConversation(turns, limit, cursorState.messageCursor);
    const nextCursor = conversation.hasOlder && conversation.nextCursor
      ? encodeReadyCursor({
        version: 1,
        ...(cursorState.nativeCursor ? { nativeCursor: cursorState.nativeCursor } : {}),
        messageCursor: conversation.nextCursor,
        pageKey,
      })
      : page.nextCursor
        ? encodeReadyCursor({ version: 1, nativeCursor: page.nextCursor })
        : undefined;
    return {
      messages: conversation.messages.map((row) => ({
        id: row.id, turnId: row.turnId, body: row.body, completedAt: row.completedAt,
        terminalStatus: row.terminalStatus, turnOrder: row.turnOrder, itemOrder: row.itemOrder,
        ...(row.role === "you" ? { role: "you" as const } : {}),
        ...(row.clientId ? { clientId: row.clientId } : {}),
        ...(row.phase ? { phase: row.phase } : {}),
      })),
      hasOlder: nextCursor !== undefined,
      ...(nextCursor ? { nextCursor } : {}),
      openTurnIds: openWorkerTurnIds(turns),
      terminalTurnIds: terminalWorkerTurnIds(turns).slice(-50),
    };
  });
}
