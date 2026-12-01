import { randomUUID } from "node:crypto";
import type { ConversationBinding, JsonValue } from "../chat-apps/shared/binding.ts";
import type { DeliveryState } from "../core/types.ts";
import type { Database } from "./database.ts";
import { inTransaction } from "./database.ts";

export interface DeliveryRecord {
  id: string;
  kind: string;
  binding: ConversationBinding;
  body: string;
  attachmentId?: string;
  attachmentScopeId?: string;
  mandatory: boolean;
  state: DeliveryState;
  receipt?: JsonValue;
  attemptCount: number;
}

export class DeliveryStore {
  constructor(private readonly db: Database) {}

  prepare(input: { kind: string; binding: ConversationBinding; body: string; mandatory: boolean; id?: string; attachmentId?: string; attachmentScopeId?: string }): DeliveryRecord {
    const id = input.id ?? `delivery_${randomUUID()}`;
    const existing = this.get(id);
    if (existing) return existing;
    return this.insert(id, input);
  }

  prepareAttachment(input: { kind: string; binding: ConversationBinding; body: string; mandatory: boolean; id?: string; attachmentId: string; attachmentScopeId: string }): DeliveryRecord {
    const id = input.id ?? `delivery_${randomUUID()}`;
    return inTransaction(this.db, () => {
      const existing = this.get(id);
      if (existing) return existing;
      const delivery = this.insert(id, input);
      const retained = this.db.prepare("UPDATE attachments SET ref_count = ref_count + 1 WHERE id = ? AND scope_id = ?")
        .run(input.attachmentId, input.attachmentScopeId).changes;
      if (retained !== 1) throw new Error("attachment delivery handle is missing or out of scope");
      return delivery;
    });
  }

  // Fired when a row becomes ready to send, so the worker can be told instead of looking.
  private readonly readyListeners = new Set<() => void>();
  private announcing = false;
  onReady(listener: () => void): () => void {
    this.readyListeners.add(listener);
    return () => { this.readyListeners.delete(listener); };
  }
  // Deferred and coalesced, for two reasons. A burst of prepares in one synchronous block must
  // wake ONE drain after all of them, or the first is sent before the rest exist. And an
  // attachment delivery inserts inside a transaction, where waking a sender that reads and
  // writes the same rows would re-enter it mid-flight.
  private announceReady(): void {
    if (this.announcing) return;
    this.announcing = true;
    setImmediate(() => {
      this.announcing = false;
      for (const listener of this.readyListeners) {
        try { listener(); } catch { /* a subscriber must never break the write that woke it */ }
      }
    });
  }

  private insert(id: string, input: { kind: string; binding: ConversationBinding; body: string; mandatory: boolean; attachmentId?: string; attachmentScopeId?: string }): DeliveryRecord {
    const now = Date.now();
    this.db.prepare(`INSERT INTO deliveries
      (id, kind, destination, body, attachment_id, attachment_scope_id, reply_to, mandatory, state, created_at, updated_at,
        adapter_id, conversation_key, destination_json, reply_json)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'prepared', ?, ?, ?, ?, ?, ?)`)
      .run(id, input.kind, JSON.stringify(input.binding.destination), input.body, input.attachmentId ?? null, input.attachmentScopeId ?? null,
        input.mandatory ? 1 : 0, now, now, input.binding.adapterId, input.binding.conversationKey,
        JSON.stringify(input.binding.destination), input.binding.reply === undefined ? null : JSON.stringify(input.binding.reply));
    const record = this.get(id) as DeliveryRecord;
    this.announceReady();
    return record;
  }

  // Append text to a delivery's stored body. The web surface uses this to persist an outbound file's
  // store path into the durable outbox, so it survives a browser reload (the path is generated at
  // send time, after the delivery row was prepared).
  appendToBody(id: string, suffix: string): void {
    this.db.prepare("UPDATE deliveries SET body = body || ?, updated_at = ? WHERE id = ?").run(suffix, Date.now(), id);
  }

  get(id: string): DeliveryRecord | undefined {
    const row = this.db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      kind: String(row.kind),
      binding: {
        adapterId: String(row.adapter_id),
        conversationKey: String(row.conversation_key),
        destination: JSON.parse(String(row.destination_json)),
        ...(row.reply_json ? { reply: JSON.parse(String(row.reply_json)) as JsonValue } : {}),
      },
      body: String(row.body),
      ...(row.attachment_id ? { attachmentId: String(row.attachment_id) } : {}),
      ...(row.attachment_scope_id ? { attachmentScopeId: String(row.attachment_scope_id) } : {}),
      mandatory: Number(row.mandatory) === 1,
      state: String(row.state) as DeliveryState,
      ...(row.receipt_json ? { receipt: JSON.parse(String(row.receipt_json)) as JsonValue } : {}),
      attemptCount: Number(row.attempt_count),
    };
  }

  markDispatched(id: string): boolean {
    return this.db.prepare(`UPDATE deliveries SET state = 'dispatched', attempt_count = attempt_count + 1, updated_at = ?
      WHERE id = ? AND state IN ('prepared', 'uncertain')`).run(Date.now(), id).changes === 1;
  }

  confirm(id: string, receipt: JsonValue): void {
    inTransaction(this.db, () => {
      const prior = this.db.prepare("SELECT state, mandatory FROM deliveries WHERE id = ?").get(id) as
        { state: string; mandatory: number } | undefined;
      if (!prior || prior.state === "confirmed" || prior.state === "failed") return;
      const changed = this.db.prepare("UPDATE deliveries SET state = 'confirmed', receipt_json = ?, updated_at = ? WHERE id = ? AND state <> 'confirmed'")
        .run(JSON.stringify(receipt), Date.now(), id).changes;
      if (changed) this.releaseAttachmentOnce(id);
    });
  }

  fail(id: string): void {
    inTransaction(this.db, () => { this.failInTransaction(id); });
  }

  failInTransaction(id: string): boolean {
    const prior = this.db.prepare("SELECT state, mandatory FROM deliveries WHERE id = ?").get(id) as
      { state: string; mandatory: number } | undefined;
    if (!prior || prior.state === "failed" || prior.state === "confirmed") return false;
    const changed = this.db.prepare("UPDATE deliveries SET state = 'failed', updated_at = ? WHERE id = ? AND state = ?")
      .run(Date.now(), id, prior.state).changes;
    if (changed !== 1) return false;
    this.releaseAttachmentOnce(id);
    return true;
  }

  markUncertain(id: string): void {
    inTransaction(this.db, () => {
      const row = this.db.prepare("SELECT state, mandatory FROM deliveries WHERE id = ?").get(id) as { state: string; mandatory: number } | undefined;
      if (!row || row.state === "uncertain") return;
      this.db.prepare("UPDATE deliveries SET state = 'uncertain', updated_at = ? WHERE id = ?").run(Date.now(), id);
    });
  }

  resumeUncertain(id: string): boolean {
    return this.db.prepare("UPDATE deliveries SET state = 'prepared', updated_at = ? WHERE id = ? AND state = 'uncertain'")
      .run(Date.now(), id).changes === 1;
  }

  abandonUncertain(id: string): void {
    inTransaction(this.db, () => {
      const row = this.db.prepare("SELECT state FROM deliveries WHERE id = ?").get(id) as { state: string } | undefined;
      if (row?.state === "uncertain") this.releaseAttachmentOnce(id);
    });
  }

  markPrepared(id: string): void {
    this.db.prepare("UPDATE deliveries SET state = 'prepared', updated_at = ? WHERE id = ?").run(Date.now(), id);
  }

  recoverAfterCrash(): DeliveryRecord[] {
    return inTransaction(this.db, () => {
      const recovered = this.db.prepare("SELECT id FROM deliveries WHERE state = 'dispatched' ORDER BY created_at, id").all() as Array<{ id: string }>;
      this.db.prepare("UPDATE deliveries SET state = 'uncertain', updated_at = ? WHERE state = 'dispatched'").run(Date.now());
      return recovered.map(({ id }) => this.get(id)!).filter(Boolean);
    });
  }

  // The chat half of a swap (design §5 rule 5). `processOne` marks a row `dispatched` BEFORE
  // calling the adapter, and `listReady` selects only `prepared`/`uncertain`, so a plugin that
  // goes away mid-send leaves its row invisible to the worker until the next `recoverAfterCrash`
  // -- which runs once, at startup, the very thing a hot swap exists to avoid.
  //
  // Scoped to one adapter because a swap retires one adapter: touching another's `dispatched`
  // rows would convert sends that are still perfectly in flight.
  //
  // Ordering is not optional. This must run only AFTER the retiring plugin has finished or
  // failed every row it owns: flipping a row to `uncertain` while its `sendMessage` is still in
  // flight lets the worker dispatch it again while the first call is live, and the old call's
  // `confirm` then lands on a row the new plugin is also sending. Two sends to the owner.
  recoverAfterSwap(adapterId: string): DeliveryRecord[] {
    return inTransaction(this.db, () => {
      const recovered = this.db.prepare(
        "SELECT id FROM deliveries WHERE adapter_id = ? AND state = 'dispatched' ORDER BY created_at, rowid",
      ).all(adapterId) as Array<{ id: string }>;
      this.db.prepare("UPDATE deliveries SET state = 'uncertain', updated_at = ? WHERE adapter_id = ? AND state = 'dispatched'")
        .run(Date.now(), adapterId);
      return recovered.map(({ id }) => this.get(id)!).filter(Boolean);
    });
  }

  // Whether a retiring adapter still owns a row the worker has handed to it. The (a)-before-(b)
  // ordering above is only checkable because this is.
  dispatchedCount(adapterId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE adapter_id = ? AND state = 'dispatched'")
      .get(adapterId) as { n: number };
    return Number(row.n);
  }

  listReady(): DeliveryRecord[] {
    // rowid, not id, breaks the tie: two deliveries prepared in the same millisecond must send
    // in the order they were committed, and `id` is a uuid, so ordering by it is arbitrary.
    // Left implicit this was a latent ambiguity -- a temp sort happened to preserve insertion
    // order until an index made the query answerable another way, and a warning then overtook
    // the terminal it was reporting on.
    const rows = this.db.prepare("SELECT id FROM deliveries WHERE state IN ('prepared', 'uncertain') ORDER BY created_at, rowid").all() as Array<{ id: string }>;
    return rows.map(({ id }) => this.get(id) as DeliveryRecord);
  }

  private releaseAttachment(deliveryId: string): void {
    this.db.prepare(`UPDATE attachments SET ref_count = MAX(ref_count - 1, 0)
      WHERE id = (SELECT attachment_id FROM deliveries WHERE id = ?)`).run(deliveryId);
  }


  private releaseAttachmentOnce(deliveryId: string): void {
    const row = this.db.prepare("SELECT attachment_id FROM deliveries WHERE id = ?").get(deliveryId) as
      { attachment_id: string | null } | undefined;
    if (!row?.attachment_id) return;
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO delivery_attachment_releases(delivery_id, released_at)
      VALUES (?, ?)`).run(deliveryId, Date.now()).changes;
    if (inserted) this.releaseAttachment(deliveryId);
  }
}
