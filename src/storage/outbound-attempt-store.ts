import type { JsonValue } from "../chat-apps/shared/binding.ts";
import type { UncertainDeliveryResolution } from "../chat-apps/shared/contracts.ts";
import type { Database } from "./database.ts";

// An adapter's own record of what it did with a delivery.
//
// `reconcileUncertain` is what makes a chat plugin swappable (design §5 rule 5), and WeChat was
// the only adapter with one. Its implementation is the model for this: it answers from a durable
// local ledger, NOT by asking the remote service. That matters, because Telegram's Bot API has
// neither an idempotency key nor any way for a bot to look up what it sent — so an adapter that
// could only reconcile by asking could never reconcile at all.
//
// What this can and cannot prove, exactly:
//   no record   — the call never started, so re-sending is safe
//   succeeded   — the transport returned a receipt, so the delivery is confirmed
//   began       — the call started and never returned. Genuinely unresolvable: with no
//                 idempotency and no lookup, nothing on this machine or the far side can say
//                 whether the message arrived.
export class OutboundAttemptStore {
  constructor(private readonly db: Database, private readonly now: () => number = () => Date.now()) {}

  // Committed before the transport call. See the migration for why the order is not negotiable.
  begin(adapterId: string, deliveryId: string): void {
    const at = this.now();
    this.db.prepare(`INSERT INTO outbound_attempts (adapter_id, delivery_id, state, created_at, updated_at)
      VALUES (?, ?, 'began', ?, ?)
      ON CONFLICT(adapter_id, delivery_id) DO UPDATE SET
        state = 'began', updated_at = excluded.updated_at,
        -- Reset, or the bound is spent for the life of the row rather than per attempt: after
        -- one give-up and re-send, a second ambiguous failure would be given up on its FIRST
        -- read, with no reconcile attempted at all.
        unresolved_reads = 0`)
      .run(adapterId, deliveryId, at, at);
  }

  succeed(adapterId: string, deliveryId: string, receipt: JsonValue): void {
    this.db.prepare(`UPDATE outbound_attempts SET state = 'succeeded', receipt_json = ?, updated_at = ?
      WHERE adapter_id = ? AND delivery_id = ?`)
      .run(JSON.stringify(receipt), this.now(), adapterId, deliveryId);
  }

  // Forgets a delivery the adapter has finished with, so the ledger tracks live work rather than
  // growing for the life of the database.
  forget(adapterId: string, deliveryId: string): void {
    this.db.prepare("DELETE FROM outbound_attempts WHERE adapter_id = ? AND delivery_id = ?").run(adapterId, deliveryId);
  }

  // How many times `began` has been read without resolving. Bounded on purpose — see reconcile.
  private countUnresolved(adapterId: string, deliveryId: string): number {
    const row = this.db.prepare(`UPDATE outbound_attempts SET unresolved_reads = unresolved_reads + 1, updated_at = ?
      WHERE adapter_id = ? AND delivery_id = ? RETURNING unresolved_reads`)
      .get(this.now(), adapterId, deliveryId) as { unresolved_reads: number } | undefined;
    return Number(row?.unresolved_reads ?? 0);
  }

  // `maxUnresolved` is what stops an unresolvable row spinning forever. After it, the adapter
  // takes the SAME choice QiYan already makes for an adapter with no reconcile at all — re-send,
  // with the worker's `[recovery retry]` envelope — because for a mandatory message to the owner
  // a visible duplicate is less harmful than a silent drop. The difference is that it is now the
  // last resort rather than the first move.
  //
  // `resend_unproven`, NOT `resume_safe`. They look interchangeable and are not: `resume_safe`
  // means the send is PROVEN not to have happened, which is what WeChat returns it for, and the
  // worker answers it by putting the row back to `prepared` — where the recovery envelope no
  // longer applies. Returning it here would re-send an unproven duplicate with a plain body, so
  // the owner would have no way to tell the second copy from the first. That is the one shape
  // the "a duplicate beats a drop" trade cannot be defended in.
  reconcile(adapterId: string, deliveryId: string, maxUnresolved = 3): UncertainDeliveryResolution {
    const row = this.db.prepare("SELECT state, receipt_json FROM outbound_attempts WHERE adapter_id = ? AND delivery_id = ?")
      .get(adapterId, deliveryId) as { state: string; receipt_json: string | null } | undefined;
    if (!row) return { outcome: "resume_safe" };
    if (row.state === "succeeded") {
      return { outcome: "confirmed", receipt: row.receipt_json ? JSON.parse(row.receipt_json) as JsonValue : null };
    }
    if (this.countUnresolved(adapterId, deliveryId) > maxUnresolved) return { outcome: "resend_unproven" };
    return { outcome: "unresolved" };
  }
}
