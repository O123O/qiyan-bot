import assert from "node:assert/strict";
import test from "node:test";
import { createTestDatabase } from "../../src/storage/database.ts";
import { OutboundAttemptStore } from "../../src/storage/outbound-attempt-store.ts";

// The whole point: this answers from durable local state, so an adapter on a transport with no
// idempotency key and no lookup by delivery id can still reconcile. Telegram has neither.
test("a send that never began is safe to resume", () => {
  const store = new OutboundAttemptStore(createTestDatabase());

  assert.deepEqual(store.reconcile("telegram", "d1"), { outcome: "resume_safe" });
});

test("a send that returned a receipt is confirmed, with the receipt it returned", () => {
  const store = new OutboundAttemptStore(createTestDatabase());
  store.begin("telegram", "d1");
  store.succeed("telegram", "d1", { messageId: 42 });

  assert.deepEqual(store.reconcile("telegram", "d1"), { outcome: "confirmed", receipt: { messageId: 42 } });
});

// The genuinely unresolvable window. Nothing on this machine or the far side can say whether the
// message arrived, and the honest answer is to say so rather than to guess.
test("a send that began and never returned is unresolved", () => {
  const store = new OutboundAttemptStore(createTestDatabase());
  store.begin("telegram", "d1");

  assert.deepEqual(store.reconcile("telegram", "d1"), { outcome: "unresolved" });
});

// Unresolved forever would leave the row spinning in the ready queue at 1Hz against a database
// on NFS. The bound takes the same choice QiYan already makes for an adapter with no reconcile —
// re-send — but as a last resort rather than a first move.
test("an unresolvable send stops being asked forever and falls back to re-sending", () => {
  const store = new OutboundAttemptStore(createTestDatabase());
  store.begin("telegram", "d1");

  assert.deepEqual(store.reconcile("telegram", "d1", 2), { outcome: "unresolved" });
  assert.deepEqual(store.reconcile("telegram", "d1", 2), { outcome: "unresolved" });
  assert.deepEqual(store.reconcile("telegram", "d1", 2), { outcome: "resume_safe" },
    "a visible duplicate beats a silent drop for a mandatory message to the owner");
});

test("adapters do not read each other's ledgers", () => {
  const store = new OutboundAttemptStore(createTestDatabase());
  store.begin("telegram", "d1");
  store.succeed("telegram", "d1", { messageId: 1 });

  assert.deepEqual(store.reconcile("slack", "d1"), { outcome: "resume_safe" });
});

test("a retried delivery begins again rather than inheriting its last outcome", () => {
  const store = new OutboundAttemptStore(createTestDatabase());
  store.begin("telegram", "d1");
  store.succeed("telegram", "d1", { messageId: 1 });
  store.begin("telegram", "d1");

  assert.deepEqual(store.reconcile("telegram", "d1"), { outcome: "unresolved" });
});

test("a finished delivery is forgotten, so the ledger tracks live work", () => {
  const store = new OutboundAttemptStore(createTestDatabase());
  store.begin("telegram", "d1");
  store.succeed("telegram", "d1", { messageId: 1 });
  store.forget("telegram", "d1");

  assert.deepEqual(store.reconcile("telegram", "d1"), { outcome: "resume_safe" });
});
