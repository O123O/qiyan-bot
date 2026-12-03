import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { inReadTransaction, inTransaction, isDatabaseIntegrityFailure, markDatabaseClosedCleanly, openDatabase } from "../../src/storage/database.ts";
import { migrations } from "../../src/storage/migrations.ts";
import { AppError } from "../../src/core/errors.ts";
import { preflightConversationCutover } from "../../src/storage/conversation-cutover.ts";
import { OperationStore } from "../../src/storage/operation-store.ts";

// Verifying the database copies the whole file and scans it — work proportional to the FILE,
// paid on every startup, over a network filesystem, for a database that is mostly free pages.
// It exists to catch corruption, and a database closed cleanly by the process that owned it is
// not a plausible place for corruption to have appeared. So it runs where it earns its cost.
test("a cleanly closed database is not re-verified, and any other state still is", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-clean-marker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "bot.sqlite3");
  openDatabase(path).close();

  let inspected = 0;
  const count = (inspector: DatabaseSync): void => { inspected += 1; inspector.close(); };

  openDatabase(path, { closeInspector: count }).close();
  assert.equal(inspected, 1, "with no marker the database is verified");

  markDatabaseClosedCleanly(path);
  openDatabase(path, { closeInspector: count }).close();
  assert.equal(inspected, 1, "a clean close is taken at its word");

  // The marker describes one exact file. Anything else — a crash after it was written, or a
  // database written by someone else afterwards — is not covered by it.
  markDatabaseClosedCleanly(path);
  const raw = new DatabaseSync(path);
  try { raw.exec("PRAGMA user_version = 7"); } finally { raw.close(); }
  openDatabase(path, { closeInspector: count }).close();
  assert.equal(inspected, 2, "a database that changed after the marker is verified again");

  // And the marker is consumed by the open, so the NEXT open verifies again.
  markDatabaseClosedCleanly(path);
  openDatabase(path, { closeInspector: count }).close();
  openDatabase(path, { closeInspector: count }).close();
  assert.equal(inspected, 3, "the marker vouches for exactly one open");
});

// A schema change appended to an ALREADY-CONSUMED migration is silently absent on every database
// that has run it. `migrate` skips entries below the recorded version, so the body never executes
// and the `PRAGMA table_info` guard inside it never runs either.
//
// It is silent by construction on this schema: `recordRecoveryAttempt` throws "no such column",
// the reconciliation pass reports and continues, and the wedge the recovery-attempt columns exist
// to end returns on that database with a log line as its only trace. Every other test in the tree
// builds a fresh ledger, where the mistake is invisible.
test("the newest migration reaches a database that stopped at the entry before it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-migration-reach-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "bot.sqlite3");

  const built = openDatabase(path);
  const version = Number((built.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v);
  assert.equal(version, migrations.length, "a fresh database runs every entry");
  const columns = (): Set<string> => {
    const db = new DatabaseSync(path);
    try {
      return new Set((db.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>).map((row) => row.name));
    } finally { db.close(); }
  };
  assert.equal(columns().has("recovery_started_at"), true);

  // Rewind to the state of a deployed ledger that ran every entry but the last, WITHOUT naming
  // what that entry does. Two earlier versions of this test named its artifact — a column, then
  // an index — and each was broken by the next migration appended after it, which is the same
  // shape of mistake it exists to catch. So: build a ledger that ran entries 1..N-1 and nothing
  // else, open it, and require the schema to match a fresh database exactly.
  built.close();
  const schemaOf = (file: string): string => {
    const db = new DatabaseSync(file);
    try {
      return (db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
        WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as Array<Record<string, unknown>>)
        .map((row) => JSON.stringify(row)).join("\n");
    } finally { db.close(); }
  };
  const fresh = schemaOf(path);

  const stalePath = join(root, "stale.sqlite3");
  const stale = new DatabaseSync(stalePath);
  stale.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
  for (const [index, migration] of migrations.slice(0, -1).entries()) {
    if (typeof migration === "function") migration(stale as never); else stale.exec(migration ?? "");
    stale.prepare("INSERT INTO schema_migrations(version) VALUES (?)").run(index + 1);
  }
  stale.close();

  const upgraded = openDatabase(stalePath);
  t.after(() => { upgraded.close(); });
  assert.equal(
    Number((upgraded.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v),
    migrations.length,
    "the newest migration must be reachable, or an existing database never receives it",
  );
  assert.equal(schemaOf(stalePath), fresh,
    "and it must leave the same schema a fresh database has, whatever that entry creates");

  const operations = new OperationStore(upgraded);
  operations.createSourceContext({ id: "ctx", kind: "telegram", sourceId: "s", rawText: "/restart", attachmentIds: [] });
  const record = operations.prepare({
    contextId: "ctx", attemptId: "a", callId: "c", kind: "restart_endpoint", args: {},
  });
  // The observable effect, not the column: the write that a missing column makes throw.
  assert.equal(operations.recordRecoveryAttempt(record.id).failures, 1);

  // The above proves the newest entry is reachable, but not the mistake that produced this test:
  // appending DDL to an entry that had ALREADY SHIPPED, which no schema-only check can see --
  // the damage is a function of what a previous build did, not of what the list contains now.
  //
  // What is checkable is the shape that makes it safe. Running the list one entry at a time, the
  // two recovery columns must appear at DIFFERENT indexes: the first shipped on its own, so the
  // second could never have travelled with it.
  const appearsAt = (column: string): number => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const [index, migration] of migrations.entries()) {
        if (typeof migration === "function") migration(db as never); else db.exec(migration ?? "");
        const present = (db.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>)
          .some((row) => row.name === column);
        if (present) return index;
      }
      return -1;
    } finally { db.close(); }
  };
  const attempts = appearsAt("recovery_attempts");
  const startedAt = appearsAt("recovery_started_at");
  assert.ok(attempts >= 0 && startedAt >= 0, "both recovery columns are created by some migration");
  assert.ok(startedAt > attempts,
    "recovery_started_at was added after recovery_attempts shipped, so it needs its own entry: "
    + "a database that ran the earlier one is past its version and never sees a column appended to it");
});

test("fresh absent and empty databases receive the QiYan identity marker", async () => {
  for (const kind of ["absent", "empty"]) {
    const root = await mkdtemp(join(tmpdir(), `qiyan-bot-db-${kind}-`));
    const path = join(root, "bot.sqlite3");
    if (kind === "empty") await writeFile(path, "");
    const db = openDatabase(path);
    const marker = db.prepare("SELECT product, state_version FROM qiyan_state").get()!;
    assert.equal(marker.product, "qiyan-bot");
    assert.equal(marker.state_version, 2);
    db.close();
  }
});

test("file databases use verified rollback journaling and durable synchronization", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-journal-"));
  const path = join(root, "bot.sqlite3");
  const db = openDatabase(path);

  assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "delete");
  assert.equal(db.prepare("PRAGMA synchronous").get()!.synchronous, 3);
  assert.equal(db.prepare("PRAGMA busy_timeout").get()!.timeout, 5_000);
  assert.equal(db.prepare("PRAGMA foreign_keys").get()!.foreign_keys, 1);
  db.close();

  await assertNoArtifacts(path);
});

test("a committed hot WAL survives preflight and conversion to rollback journaling", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-hot-wal-"));
  const path = join(root, "bot.sqlite3");
  const initial = openDatabase(path);
  initial.exec("CREATE TABLE preserved(value TEXT NOT NULL); INSERT INTO preserved VALUES ('checkpointed')");
  initial.close();

  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0;");
    db.prepare("INSERT INTO preserved(value) VALUES (?)").run("wal-only");
    process.exit(0);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, path], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(child.status, 0, "hot-WAL fixture child must exit successfully");
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "");
  await access(`${path}-wal`);

  const ignoresWal = new DatabaseSync(`file:${path}?immutable=1`, { readOnly: true });
  assert.equal(ignoresWal.prepare("SELECT COUNT(*) AS count FROM preserved").get()!.count, 1);
  ignoresWal.close();

  const seesWal = new DatabaseSync(path, { readOnly: true });
  assert.equal(seesWal.prepare("SELECT COUNT(*) AS count FROM preserved").get()!.count, 2);
  seesWal.close();

  const reopened = openDatabase(path);
  assert.deepEqual(reopened.prepare("SELECT value FROM preserved ORDER BY rowid").all().map((row) => row.value), ["checkpointed", "wal-only"]);
  assert.equal(reopened.prepare("PRAGMA journal_mode").get()!.journal_mode, "delete");
  reopened.close();
  await assertNoArtifacts(path);
});

test("a hot rollback journal is recovered only after byte-stable copied preflight", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-hot-journal-"));
  const path = join(root, "bot.sqlite3");
  const initial = openDatabase(path);
  initial.exec(`
    CREATE TABLE rollback_fixture(id INTEGER PRIMARY KEY, payload BLOB NOT NULL);
    WITH RECURSIVE sequence(value) AS (
      SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 2000
    ) INSERT INTO rollback_fixture(id, payload) SELECT value, zeroblob(2000) FROM sequence;
  `);
  initial.close();

  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA cache_size=5; PRAGMA cache_spill=ON; BEGIN IMMEDIATE;");
    db.exec("UPDATE rollback_fixture SET payload = randomblob(2000)");
    process.exit(0);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, path], { encoding: "utf8", env: {} });
  assert.equal(child.status, 0);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "");
  await access(`${path}-journal`);
  const before = await databaseArtifactBytes(path);
  assert.deepEqual(Object.keys(before).sort(), ["-journal", "main"]);

  let atPreflightBoundary: Record<string, string> | undefined;
  const reopened = openDatabase(path, {
    closeInspector: (inspector) => {
      atPreflightBoundary = databaseArtifactBytesSync(path);
      inspector.close();
    },
  });
  assert.deepEqual(atPreflightBoundary, before);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM rollback_fixture WHERE payload != zeroblob(2000)").get()!.count, 0);
  assert.equal(reopened.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  reopened.close();
  await assertNoArtifacts(path);
});

test("preflight reads a WAL-only unsupported state marker without mutating legacy state", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-hot-wal-marker-"));
  const path = join(root, "bot.sqlite3");
  openDatabase(path).close();

  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0;");
    db.prepare("UPDATE qiyan_state SET state_version = 4 WHERE product = ?").run("qiyan-bot");
    process.exit(0);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, path], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(child.status, 0, "hot-WAL marker fixture child must exit successfully");
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "");
  await access(`${path}-wal`);

  const ignoresWal = new DatabaseSync(`file:${path}?immutable=1`, { readOnly: true });
  assert.equal(ignoresWal.prepare("SELECT state_version FROM qiyan_state WHERE product = 'qiyan-bot'").get()!.state_version, 2);
  ignoresWal.close();
  const before = await databaseArtifactBytes(path);
  assert.deepEqual(Object.keys(before).sort(), ["-shm", "-wal", "main"]);
  assert.throws(() => openDatabase(path), (error: unknown) => error instanceof AppError
    && error.code === "CONFIGURATION_ERROR" && error.message === "not a QiYan Bot state database");
  assert.deepEqual(await databaseArtifactBytes(path), before);
  await removeArtifacts(path);
});

test("a corrupt legacy-WAL database is rejected without mutating pre-existing bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-corrupt-"));
  const path = join(root, "bot.sqlite3");
  const db = openDatabase(path);
  const rootPage = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE type = 'table' AND name = 'session_dashboard_meta'").get()!.rootpage);
  const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
  db.close();
  const legacy = new DatabaseSync(path);
  assert.equal(legacy.prepare("PRAGMA journal_mode=WAL").get()!.journal_mode, "wal");
  legacy.close();

  const handle = await open(path, "r+");
  try { await handle.write(Buffer.alloc(pageSize), 0, pageSize, (rootPage - 1) * pageSize); }
  finally { await handle.close(); }
  const beforeBytes = await readFile(path);
  const beforeStat = await stat(path);

  let failure: unknown;
  let unexpectedlyOpened: DatabaseSync | undefined;
  try { unexpectedlyOpened = openDatabase(path); }
  catch (error) { failure = error; }
  finally { unexpectedlyOpened?.close(); }

  assert.equal(failure instanceof AppError && failure.code === "CONFIGURATION_ERROR"
    && failure.message === "QiYan Bot state database failed integrity check; restore or recover it before starting", true);
  assert.equal(isDatabaseIntegrityFailure(failure), true);
  assert.deepEqual(await readFile(path), beforeBytes);
  const afterStat = await stat(path);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  await removeArtifacts(path);
});

test("an inspector close failure cannot expose its raw error", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-inspector-close-"));
  const path = join(root, "bot.sqlite3");
  openDatabase(path).close();

  let failure: unknown;
  let capturedInspector: DatabaseSync | undefined;
  let unexpectedlyOpened: DatabaseSync | undefined;
  try {
    unexpectedlyOpened = openDatabase(path, {
      closeInspector: (inspector) => {
        capturedInspector = inspector;
        throw new Error("secret close diagnostic");
      },
    });
  } catch (error) { failure = error; }
  finally { unexpectedlyOpened?.close(); }

  assert.equal(failure instanceof AppError && failure.code === "CONFIGURATION_ERROR"
    && failure.message === "QiYan Bot state database inspection cleanup failed", true);
  assert.equal(isDatabaseIntegrityFailure(failure), false);
  assert.doesNotMatch(failure instanceof Error ? failure.message : "", /secret close diagnostic/u);
  assert.throws(() => capturedInspector!.prepare("SELECT 1"));
});

test("a pre-QiYan database is rejected without mutation or sidecars", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-legacy-"));
  const path = join(root, "bot.sqlite3");
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE legacy_state(value TEXT); INSERT INTO legacy_state(value) VALUES ('preserve-me')");
  legacy.close();
  const beforeBytes = await readFile(path);
  const beforeStat = await stat(path);

  assert.throws(() => openDatabase(path), (error: unknown) => {
    assert.equal(isDatabaseIntegrityFailure(error), false);
    return error instanceof AppError && error.code === "CONFIGURATION_ERROR" && /not a QiYan Bot state database/.test(error.message);
  });
  assert.deepEqual(await readFile(path), beforeBytes);
  const afterStat = await stat(path);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(afterStat.ctimeMs, beforeStat.ctimeMs);
  await assert.rejects(access(`${path}-wal`));
  await assert.rejects(access(`${path}-shm`));

  const unchanged = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(unchanged.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name), ["legacy_state"]);
  assert.equal(unchanged.prepare("SELECT value FROM legacy_state").get()!.value, "preserve-me");
  unchanged.close();
});

test("legacy Telegram cutover is rejected read-only when Telegram configuration is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-telegram-preflight-"));
  const path = join(root, "bot.sqlite3");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE qiyan_state(product TEXT PRIMARY KEY, state_version INTEGER NOT NULL);
    INSERT INTO qiyan_state VALUES ('qiyan-bot', 2);
    CREATE TABLE source_contexts(id TEXT PRIMARY KEY, kind TEXT NOT NULL);
    INSERT INTO source_contexts VALUES ('one', 'telegram');
    CREATE TABLE deliveries(id TEXT PRIMARY KEY);
  `);
  legacy.close();
  const bytes = await readFile(path);
  assert.throws(() => preflightConversationCutover(path, false), (error: unknown) =>
    error instanceof AppError && error.code === "CONFIGURATION_ERROR" && /Telegram configuration/i.test(error.message));
  assert.deepEqual(await readFile(path), bytes);
  await assert.rejects(access(`${path}-wal`));
  await assert.rejects(access(`${path}-shm`));
});

test("a QiYan state-version-1 database is rejected read-only without mutation or sidecars", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-v1-"));
  const path = join(root, "bot.sqlite3");
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE qiyan_state(product TEXT PRIMARY KEY, state_version INTEGER NOT NULL); INSERT INTO qiyan_state VALUES ('qiyan-bot', 1)");
  legacy.close();
  const before = await readFile(path);

  assert.throws(() => openDatabase(path), /not a QiYan Bot state database/);
  assert.deepEqual(await readFile(path), before);
  await assert.rejects(access(`${path}-wal`));
  await assert.rejects(access(`${path}-shm`));
});

test("an existing QiYan database reopens normally", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-reopen-"));
  const path = join(root, "bot.sqlite3");
  openDatabase(path).close();
  const reopened = openDatabase(path);
  assert.equal(reopened.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()!.count, migrations.length);
  reopened.close();
});

test("the ownership-inference removal migration drops its durable classifier state", () => {
  const removalIndex = migrations.findIndex((migration) =>
    typeof migration === "string" && migration.includes("DROP TABLE IF EXISTS session_rollout_ownership"));
  assert.ok(removalIndex > 0);
  const removal = migrations[removalIndex];
  assert.equal(typeof removal, "string");
  assert.match(removal as string, /DROP TABLE IF EXISTS session_rollout_ownership/u);
  const db = new DatabaseSync(":memory:");
  for (const migration of migrations.slice(0, removalIndex)) {
    if (typeof migration === "function") migration(db);
    else db.exec(migration);
  }
  for (const table of ["direct_send_turns", "session_rollout_owned_turns", "session_rollout_ownership"]) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
  }

  db.exec(removal as string);

  for (const table of ["direct_send_turns", "session_rollout_owned_turns", "session_rollout_ownership"]) {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table), undefined);
  }
  db.close();
});

test("operation recovery protocol migration marks old rows legacy and new rows current", () => {
  const protocolMigrationIndex = migrations.findIndex((migration) =>
    typeof migration === "function" && migration.toString().includes("recovery_protocol"));
  assert.ok(protocolMigrationIndex > 0);
  const db = new DatabaseSync(":memory:");
  for (const migration of migrations.slice(0, protocolMigrationIndex)) {
    if (typeof migration === "function") migration(db);
    else db.exec(migration);
  }
  db.prepare(`INSERT INTO operations
    (id, context_id, attempt_id, call_id, kind, args_hash, args_json, state, created_at, updated_at, sequence, effect_class)
    VALUES ('legacy', 'ctx', 'attempt', 'legacy', 'create_session', 'hash', '{}', 'uncertain', 1, 1, 1, 'side_effecting')`).run();
  const migration = migrations[protocolMigrationIndex];
  assert.equal(typeof migration, "function");
  (migration as (database: DatabaseSync) => void)(db);

  assert.equal(db.prepare("SELECT recovery_protocol FROM operations WHERE id = 'legacy'").get()!.recovery_protocol, 0);
  const current = new OperationStore(db).prepare({
    contextId: "ctx", attemptId: "attempt", callId: "current", kind: "create_session", args: {},
  });
  assert.equal(current.recoveryProtocol, 1);
  db.close();
});

test("goal-control migration marks legacy mappings as not yet observed", () => {
  const knownMigrationIndex = migrations.findIndex((migration) =>
    typeof migration === "function" && migration.toString().includes("goal_control_known"));
  assert.ok(knownMigrationIndex > 0);
  const db = new DatabaseSync(":memory:");
  for (const migration of migrations.slice(0, knownMigrationIndex)) {
    if (typeof migration === "function") migration(db);
    else db.exec(migration);
  }
  db.prepare(`INSERT INTO session_runtime
    (endpoint_id, thread_id, mapping_id, management_state, native_status)
    VALUES ('local', 'legacy-thread', 'legacy-mapping', 'managed', 'idle')`).run();
  const migration = migrations[knownMigrationIndex];
  assert.equal(typeof migration, "function");
  (migration as (database: DatabaseSync) => void)(db);

  assert.equal(db.prepare(`SELECT goal_control_known FROM session_runtime
    WHERE mapping_id = 'legacy-mapping'`).get()!.goal_control_known, 0);
  db.close();
});

test("a cut-over QiYan state-version-3 database reopens normally", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-v3-"));
  const path = join(root, "bot.sqlite3");
  const db = openDatabase(path);
  db.prepare("UPDATE qiyan_state SET state_version = 3 WHERE product = 'qiyan-bot'").run();
  db.close();
  const reopened = openDatabase(path);
  assert.equal(reopened.prepare("SELECT state_version FROM qiyan_state WHERE product = 'qiyan-bot'").get()!.state_version, 3);
  reopened.close();
});

test("an unknown future QiYan state version is rejected read-only", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-v4-"));
  const path = join(root, "bot.sqlite3");
  const db = openDatabase(path);
  db.prepare("UPDATE qiyan_state SET state_version = 4 WHERE product = 'qiyan-bot'").run();
  db.close();
  const before = await readFile(path);
  assert.throws(() => openDatabase(path), /not a QiYan Bot state database/);
  assert.deepEqual(await readFile(path), before);
});

async function assertNoArtifacts(path: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) await assert.rejects(access(`${path}${suffix}`));
}

async function removeArtifacts(path: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) await rm(`${path}${suffix}`, { force: true });
}

async function databaseArtifactBytes(path: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try { result[suffix || "main"] = (await readFile(`${path}${suffix}`)).toString("base64"); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return result;
}

function databaseArtifactBytesSync(path: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try { result[suffix || "main"] = readFileSync(`${path}${suffix}`).toString("base64"); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return result;
}

// Batched reads exist because the database is on an NFS home, where every implicit transaction
// costs a lock cycle and a change-counter re-read over the wire. This asserts what the batch
// actually guarantees, which is narrower than "writers are unaffected":
//
// BEGIN DEFERRED takes no lock at all until the first read, so a test that writes before reading
// proves nothing -- an earlier version of this test did exactly that and passed for that reason.
// Once a read has happened the batch holds SHARED, which a writer's RESERVED coexists with but its
// COMMIT (EXCLUSIVE) does not. So a concurrent writer buffers fine and is fenced only at commit,
// for the batch's duration.
//
// Within one process that window is unreachable: the batch is synchronous, so no other JS runs
// during it. It matters when a second instance shares this database, which is why the window being
// short is the whole point -- batching cut it from ~1.6s to ~5ms.
test("a read batch holds no write lock, and fences a writer only at commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-bot-db-read-batch-"));
  const path = join(root, "read-batch.sqlite3");
  const db = openDatabase(path);
  const writer = openDatabase(path);
  db.exec("CREATE TABLE probe (x INTEGER)");
  // Fail fast rather than waiting out the 5s busy_timeout.
  writer.exec("PRAGMA busy_timeout=0");

  inReadTransaction(db, () => {
    // The read comes first, exactly as the production snapshot does; SHARED is held from here.
    db.prepare("SELECT count(*) FROM probe").get();
    // No write lock is held by the batch, so the writer still takes RESERVED and buffers its work.
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("INSERT INTO probe VALUES (1)");
    // Its COMMIT needs EXCLUSIVE, which waits on the batch's SHARED. This is the real cost, stated
    // rather than hidden: a batch longer than a competing writer's busy_timeout fails that write.
    assert.throws(() => { writer.exec("COMMIT"); }, /lock|busy/iu);
    // Nesting is a no-op: callers batch without knowing whether they are already inside one.
    inReadTransaction(db, () => { assert.equal(db.isTransaction, true); });
  });
  assert.equal(db.isTransaction, false, "the batch closed its transaction");

  // With the batch closed the same commit goes through, so the write was delayed, not lost.
  writer.exec("COMMIT");
  assert.equal((db.prepare("SELECT count(*) AS n FROM probe").get() as { n: number }).n, 1);

  // A throw must roll back rather than strand an open transaction that would fence later writes.
  assert.throws(() => inReadTransaction(db, () => { throw new Error("read failed"); }), /read failed/u);
  assert.equal(db.isTransaction, false, "a failed batch leaves no transaction open");

  writer.close();
  db.close();
  await rm(root, { recursive: true, force: true });
});
