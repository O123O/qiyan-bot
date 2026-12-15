import assert from "node:assert/strict";
import test from "node:test";
import { createTestDatabase } from "../../src/storage/database.ts";
import { SessionControlStore } from "../../src/storage/session-control-store.ts";
import { SessionDeliveryProgressStore } from "../../src/storage/session-delivery-progress-store.ts";
import { ManagedEpochStore } from "../../src/storage/managed-epoch-store.ts";

const identity = ["prenyx", "thread-1", "mapping-1"] as const;

test("session controls persist only pending settings and goal-control intent", () => {
  const db = createTestDatabase();
  const controls = new SessionControlStore(db);
  controls.setModel(...identity, "gpt-5.4");
  controls.setEffort(...identity, "xhigh");
  controls.setGoalControlled(...identity, true, 9);

  assert.deepEqual(controls.settings(...identity), { model: "gpt-5.4", effort: "xhigh" });
  assert.deepEqual(controls.goalControl(...identity), { controlled: true, known: true, observationSequence: 9 });
  assert.deepEqual(controls.consumeSettings(...identity), { model: "gpt-5.4", effort: "xhigh" });
  assert.deepEqual(controls.settings(...identity), {});
  assert.equal(controls.clearGoalControlledBefore(...identity, 10), true);
  assert.deepEqual(controls.goalControl(...identity), { controlled: false, known: true, observationSequence: 9 });
});

test("delivery progress and managed epochs have focused durable stores", () => {
  const db = createTestDatabase();
  const progress = new SessionDeliveryProgressStore(db);
  const epochs = new ManagedEpochStore(db);

  progress.setCursor(...identity, "turn-7");
  assert.equal(progress.cursor(...identity), "turn-7");
  assert.equal(progress.markRecoveryIncident(...identity, "history budget exhausted"), true);
  assert.equal(progress.markRecoveryIncident(...identity, "duplicate"), false);
  assert.deepEqual(progress.recoveryIncident(...identity), { reason: "history budget exhausted" });

  const epochId = epochs.begin(...identity, "turn-6", 100);
  assert.deepEqual(epochs.current(...identity), {
    id: epochId, baselineTurnId: "turn-6", recoveryMode: "from_beginning", startedAt: 100,
  });
  epochs.end(...identity, 200);
  assert.equal(epochs.current(...identity), undefined);
  assert.deepEqual(epochs.latest(...identity), {
    id: epochId, baselineTurnId: "turn-6", recoveryMode: "from_beginning", startedAt: 100, endedAt: 200,
  });

  const adoptionEpochId = epochs.begin(...identity, undefined, 300, "from_first_turn");
  assert.equal(epochs.recordFirstTurn(...identity, "turn-7"), true);
  assert.equal(epochs.recordFirstTurn(...identity, "turn-8"), false);
  assert.deepEqual(epochs.current(...identity), {
    id: adoptionEpochId, recoveryMode: "from_first_turn", firstTurnId: "turn-7", startedAt: 300,
  });
});

test("focused stores contain no native status, active turn, or management state columns", () => {
  const db = createTestDatabase();
  for (const table of ["session_controls", "session_delivery_progress", "managed_epochs"]) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
    for (const forbidden of ["native_status", "active_turn_id", "management_state", "restore_state"]) {
      assert.equal(columns.has(forbidden), false, `${table}.${forbidden}`);
    }
  }
});

test("a new mapping inherits the standing settings of the thread's previous mapping", () => {
  const db = createTestDatabase();
  const epochs = new ManagedEpochStore(db);
  const controls = new SessionControlStore(db);
  epochs.begin("cursor", "thread-1", "mapping-old", undefined, 1_000);
  epochs.end("cursor", "thread-1", "mapping-old", 2_000);
  epochs.begin("cursor", "thread-1", "mapping-older", undefined, 500);
  epochs.begin("cursor", "thread-1", "mapping-new", undefined, 3_000);
  epochs.begin("cursor", "thread-2", "mapping-other", undefined, 2_500);
  controls.setModel("cursor", "thread-1", "mapping-old", "gemini-4-neon");
  controls.setEffort("cursor", "thread-1", "mapping-old", "high");
  controls.setOption("cursor", "thread-1", "mapping-old", "context_len", "1m");
  controls.setGoalControlled("cursor", "thread-1", "mapping-old", true, 1);
  // Something the new mapping already chose is not overwritten.
  controls.setEffort("cursor", "thread-1", "mapping-new", "low");

  const previous = epochs.previousMapping("cursor", "thread-1", "mapping-new");
  assert.equal(previous, "mapping-old", "the latest earlier mapping of the same thread");
  controls.inherit("cursor", "thread-1", previous!, "mapping-new");

  assert.deepEqual(controls.settings("cursor", "thread-1", "mapping-new"), {
    model: "gemini-4-neon", effort: "low", options: { context_len: "1m" },
  });
  assert.equal(controls.goalControlled("cursor", "thread-1", "mapping-new"), false, "goal control is observed, never carried");
  assert.equal(epochs.previousMapping("cursor", "thread-9", "mapping-new"), undefined);
});
