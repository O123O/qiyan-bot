import type { DatabaseSync } from "node:sqlite";

export type Migration = string | ((db: DatabaseSync) => void);

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

export const migrations: readonly Migration[] = [
  `
  CREATE TABLE qiyan_state (
    product TEXT PRIMARY KEY,
    state_version INTEGER NOT NULL
  );
  INSERT INTO qiyan_state(product, state_version) VALUES ('qiyan-bot', 2);

  CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS telegram_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    next_update_id INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO telegram_state(singleton, next_update_id) VALUES (1, 0);

  CREATE TABLE IF NOT EXISTS source_contexts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    raw_text TEXT NOT NULL,
    attachment_ids_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    superseded_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS source_context_source_idx ON source_contexts(kind, source_id);

  CREATE TABLE IF NOT EXISTS assistant_attempts (
    id TEXT PRIMARY KEY,
    context_id TEXT NOT NULL REFERENCES source_contexts(id),
    turn_id TEXT,
    trigger_kind TEXT NOT NULL DEFAULT 'user',
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS operations (
    id TEXT PRIMARY KEY,
    context_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    args_json TEXT NOT NULL,
    state TEXT NOT NULL,
    receipt_json TEXT,
    error_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(context_id, attempt_id, call_id, kind)
  );
  CREATE TABLE IF NOT EXISTS directive_consumptions (
    context_id TEXT PRIMARY KEY REFERENCES source_contexts(id),
    kind TEXT NOT NULL,
    binding_hash TEXT NOT NULL,
    operation_id TEXT NOT NULL REFERENCES operations(id),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    destination TEXT NOT NULL,
    body TEXT NOT NULL,
    mandatory INTEGER NOT NULL,
    state TEXT NOT NULL,
    telegram_message_id TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    item_id TEXT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS event_batches (
    id TEXT PRIMARY KEY,
    event_ids_json TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS logical_final_messages (
    id TEXT PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    completed_at INTEGER NOT NULL,
    item_order INTEGER NOT NULL,
    body TEXT NOT NULL,
    terminal_status TEXT NOT NULL,
    UNIQUE(endpoint_id, thread_id, turn_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS terminal_turn_observations (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY(endpoint_id, thread_id, turn_id)
  );

  CREATE TABLE IF NOT EXISTS session_runtime (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    mapping_id TEXT NOT NULL,
    management_state TEXT NOT NULL,
    restore_state TEXT,
    native_status TEXT NOT NULL DEFAULT 'notLoaded',
    delivery_cursor TEXT,
    model TEXT,
    effort TEXT,
    active_turn_id TEXT,
    last_error TEXT,
    PRIMARY KEY(endpoint_id, thread_id, mapping_id)
  );
  CREATE TABLE IF NOT EXISTS managed_epochs (
    id TEXT PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    mapping_id TEXT NOT NULL,
    baseline_turn_id TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS discovery_snapshots (
    id TEXT PRIMARY KEY,
    query_hash TEXT NOT NULL,
    rows_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    local_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    ref_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(deliveries)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("attachment_id")) db.exec("ALTER TABLE deliveries ADD COLUMN attachment_id TEXT");
    if (!columns.has("attachment_scope_id")) db.exec("ALTER TABLE deliveries ADD COLUMN attachment_scope_id TEXT");
    if (!columns.has("reply_to")) db.exec("ALTER TABLE deliveries ADD COLUMN reply_to INTEGER");
  },
  `
  CREATE TABLE IF NOT EXISTS source_attachment_releases (
    context_id TEXT PRIMARY KEY REFERENCES source_contexts(id),
    released_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS turn_attachment_refs (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL REFERENCES attachments(id),
    PRIMARY KEY(endpoint_id, thread_id, turn_id, attachment_id)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS operation_attachment_refs (
    hold_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL REFERENCES attachments(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY(hold_id, attachment_id)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS session_dashboard_facts (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    last_sent_json TEXT,
    last_sent_operation_sequence INTEGER,
    last_worker_event_json TEXT,
    last_worker_turn_ordinal INTEGER,
    current_model TEXT,
    current_effort TEXT,
    current_settings_observed_at INTEGER,
    current_settings_observation_sequence INTEGER,
    token_usage_json TEXT,
    token_turn_id TEXT,
    token_turn_ordinal INTEGER,
    token_observation_sequence INTEGER,
    goal_json TEXT,
    goal_observed INTEGER NOT NULL DEFAULT 0,
    goal_source_time INTEGER,
    goal_observation_sequence INTEGER,
    lifecycle_observed_at INTEGER,
    newest_observation_at INTEGER,
    PRIMARY KEY(endpoint_id, thread_id)
  );
  CREATE TABLE IF NOT EXISTS session_manager_notes (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    project_summary TEXT,
    supervision_objective TEXT,
    pending_follow_up TEXT,
    updated_at INTEGER,
    PRIMARY KEY(endpoint_id, thread_id)
  );
  CREATE TABLE IF NOT EXISTS session_turn_order (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    started_at INTEGER,
    turn_ordinal INTEGER NOT NULL,
    PRIMARY KEY(endpoint_id, thread_id, turn_id),
    UNIQUE(endpoint_id, thread_id, turn_ordinal)
  );
  CREATE TABLE IF NOT EXISTS session_note_operations (
    operation_id TEXT PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    patch_json TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_dashboard_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    assistant_root TEXT,
    dirty INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 0,
    next_observation_sequence INTEGER NOT NULL DEFAULT 1,
    last_render_error TEXT,
    render_failure_generation INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO session_dashboard_meta(singleton) VALUES (1);
  CREATE TABLE IF NOT EXISTS session_dashboard_notifications (
    sequence INTEGER PRIMARY KEY,
    endpoint_id TEXT NOT NULL,
    method TEXT NOT NULL,
    params_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    received_at INTEGER NOT NULL,
    error_json TEXT
  );
  CREATE INDEX IF NOT EXISTS session_dashboard_notifications_state_idx
    ON session_dashboard_notifications(state, sequence);
  `,
  (db) => {
    if (!tableExists(db, "session_runtime")) return;
    const columns = tableColumns(db, "session_runtime");
    if (!columns.has("native_observation_sequence")) db.exec("ALTER TABLE session_runtime ADD COLUMN native_observation_sequence INTEGER NOT NULL DEFAULT 0");
  },
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("sequence")) db.exec("ALTER TABLE operations ADD COLUMN sequence INTEGER");
    db.exec("UPDATE operations SET sequence = rowid WHERE sequence IS NULL");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS operations_sequence_idx ON operations(sequence)");
  },
  `
  ALTER TABLE source_contexts ADD COLUMN adapter_id TEXT;
  ALTER TABLE source_contexts ADD COLUMN conversation_key TEXT;
  ALTER TABLE source_contexts ADD COLUMN destination_json TEXT;
  ALTER TABLE source_contexts ADD COLUMN native_reply_json TEXT;
  ALTER TABLE source_contexts ADD COLUMN arrival_sequence INTEGER;
  ALTER TABLE source_contexts ADD COLUMN source_class TEXT NOT NULL DEFAULT 'internal'
    CHECK(source_class IN ('chat', 'internal'));
  ALTER TABLE source_contexts ADD COLUMN queue_notice_required INTEGER NOT NULL DEFAULT 0
    CHECK(queue_notice_required IN (0, 1));

  DROP INDEX source_context_source_idx;
  CREATE UNIQUE INDEX source_context_adapter_source_idx ON source_contexts(adapter_id, source_id)
    WHERE adapter_id IS NOT NULL;
  CREATE UNIQUE INDEX source_context_internal_source_idx ON source_contexts(kind, source_id)
    WHERE adapter_id IS NULL;

  CREATE TABLE arrival_sequence (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    next_value INTEGER NOT NULL
  );
  INSERT INTO arrival_sequence(singleton, next_value) VALUES (1, 1);

  CREATE TABLE conversation_cutover (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    phase TEXT NOT NULL CHECK(phase IN ('schema_added', 'routing_backfilled', 'complete'))
  );
  INSERT INTO conversation_cutover(singleton, phase) VALUES (1, 'schema_added');

  ALTER TABLE assistant_attempts ADD COLUMN adapter_id TEXT;
  ALTER TABLE assistant_attempts ADD COLUMN conversation_key TEXT;
  ALTER TABLE assistant_attempts ADD COLUMN destination_json TEXT;
  ALTER TABLE assistant_attempts ADD COLUMN native_reply_json TEXT;
  ALTER TABLE assistant_attempts ADD COLUMN tool_fence INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE assistant_attempts ADD COLUMN accepting_tools INTEGER NOT NULL DEFAULT 1;

  CREATE TABLE assistant_turn_lease (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    phase TEXT NOT NULL CHECK(phase IN ('starting', 'active', 'terminalizing')),
    attempt_id TEXT NOT NULL UNIQUE REFERENCES assistant_attempts(id),
    primary_context_id TEXT NOT NULL REFERENCES source_contexts(id),
    adapter_id TEXT,
    conversation_key TEXT,
    destination_json TEXT,
    native_reply_json TEXT,
    client_user_message_id TEXT NOT NULL,
    turn_id TEXT,
    trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('chat', 'internal')),
    capacity_claim_id TEXT NOT NULL,
    steer_paused INTEGER NOT NULL DEFAULT 0 CHECK(steer_paused IN (0, 1)),
    pause_reason TEXT
  );

  CREATE TABLE assistant_attempt_sources (
    attempt_id TEXT NOT NULL REFERENCES assistant_attempts(id),
    context_id TEXT NOT NULL REFERENCES source_contexts(id),
    source_ordinal INTEGER NOT NULL,
    client_user_message_id TEXT NOT NULL,
    submission_kind TEXT NOT NULL CHECK(submission_kind IN ('start', 'steer')),
    state TEXT NOT NULL CHECK(state IN ('pending', 'start_submitting', 'steer_submitting', 'uncertain', 'submitted', 'completed', 'failed', 'superseded')),
    expected_turn_id TEXT,
    observed_turn_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(attempt_id, context_id),
    UNIQUE(attempt_id, source_ordinal)
  );
  CREATE UNIQUE INDEX assistant_source_nonterminal_idx ON assistant_attempt_sources(context_id)
    WHERE state IN ('start_submitting', 'steer_submitting', 'uncertain', 'submitted');
  CREATE UNIQUE INDEX assistant_single_unresolved_input_idx ON assistant_attempt_sources((1))
    WHERE state IN ('start_submitting', 'steer_submitting', 'uncertain');

  ALTER TABLE operations ADD COLUMN effect_class TEXT NOT NULL DEFAULT 'side_effecting'
    CHECK(effect_class IN ('read_only', 'side_effecting'));

  ALTER TABLE deliveries ADD COLUMN adapter_id TEXT;
  ALTER TABLE deliveries ADD COLUMN conversation_key TEXT;
  ALTER TABLE deliveries ADD COLUMN destination_json TEXT;
  ALTER TABLE deliveries ADD COLUMN reply_json TEXT;
  ALTER TABLE deliveries ADD COLUMN receipt_json TEXT;
  `,
  `
  CREATE UNIQUE INDEX operations_attempt_call_kind_idx
    ON operations(attempt_id, call_id, kind);
  `,
  `
  ALTER TABLE source_contexts ADD COLUMN failed_attachments_json TEXT NOT NULL DEFAULT '[]';

  CREATE TABLE slack_inbox_sequence (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    next_value INTEGER NOT NULL
  );
  INSERT INTO slack_inbox_sequence(singleton, next_value) VALUES (1, 1);

  CREATE TABLE slack_inbox (
    event_id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_ts TEXT NOT NULL,
    thread_ts TEXT,
    user_id TEXT NOT NULL,
    text TEXT NOT NULL,
    files_json TEXT NOT NULL,
    file_state_json TEXT NOT NULL DEFAULT '{}',
    arrival_sequence INTEGER NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('pending', 'processing', 'processed', 'retry')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    received_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX slack_inbox_state_sequence_idx ON slack_inbox(state, arrival_sequence);

  CREATE TABLE activated_chat_conversations (
    adapter_id TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    destination_json TEXT NOT NULL,
    activated_at INTEGER NOT NULL,
    PRIMARY KEY(adapter_id, conversation_key)
  );

  CREATE TABLE latest_owner_route (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    adapter_id TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    destination_json TEXT NOT NULL,
    reply_json TEXT,
    source_context_id TEXT NOT NULL REFERENCES source_contexts(id),
    accepted_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE slack_workspace_identity (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    team_id TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE weixin_account_generations (
    generation_id TEXT PRIMARY KEY,
    credential_revision_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    api_base_url TEXT NOT NULL,
    authorization_state TEXT NOT NULL
      CHECK(authorization_state IN ('active', 'relogin_required', 'credential_changed')),
    active INTEGER NOT NULL CHECK(active IN (0, 1)),
    activated_at INTEGER NOT NULL,
    retired_at INTEGER
  );
  CREATE UNIQUE INDEX weixin_single_active_generation_idx
    ON weixin_account_generations(active) WHERE active = 1;

  CREATE TABLE weixin_auth_incidents (
    incident_id TEXT PRIMARY KEY,
    generation_id TEXT NOT NULL REFERENCES weixin_account_generations(generation_id),
    authorization_state TEXT NOT NULL
      CHECK(authorization_state IN ('relogin_required', 'credential_changed')),
    category TEXT NOT NULL,
    warning_delivery_id TEXT REFERENCES deliveries(id),
    no_route INTEGER NOT NULL DEFAULT 0 CHECK(no_route IN (0, 1)),
    created_at INTEGER NOT NULL,
    CHECK(no_route = 0 OR warning_delivery_id IS NULL)
  );
  CREATE INDEX weixin_auth_incidents_unwarned_idx
    ON weixin_auth_incidents(created_at, incident_id)
    WHERE warning_delivery_id IS NULL;

  CREATE TABLE weixin_sync_state (
    generation_id TEXT PRIMARY KEY REFERENCES weixin_account_generations(generation_id),
    cursor TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE weixin_inbox_sequence (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    next_value INTEGER NOT NULL CHECK(next_value > 0)
  );
  INSERT INTO weixin_inbox_sequence(singleton, next_value) VALUES (1, 1);

  CREATE TABLE weixin_route_tokens (
    id TEXT PRIMARY KEY,
    generation_id TEXT NOT NULL REFERENCES weixin_account_generations(generation_id),
    token TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 0 CHECK(is_current IN (0, 1)),
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX weixin_current_route_token_idx
    ON weixin_route_tokens(generation_id) WHERE is_current = 1;
  CREATE UNIQUE INDEX weixin_route_token_generation_idx
    ON weixin_route_tokens(generation_id, id);

  CREATE TABLE weixin_inbox (
    generation_id TEXT NOT NULL REFERENCES weixin_account_generations(generation_id),
    identity_kind TEXT NOT NULL CHECK(identity_kind IN ('message', 'client')),
    identity_value TEXT NOT NULL,
    arrival_sequence INTEGER NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('pending', 'processing', 'retry', 'processed', 'fenced')),
    normalized_json TEXT NOT NULL,
    route_token_id TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
    last_error_category TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(generation_id, identity_kind, identity_value),
    FOREIGN KEY(generation_id, route_token_id)
      REFERENCES weixin_route_tokens(generation_id, id)
  );
  CREATE INDEX weixin_inbox_state_sequence_idx
    ON weixin_inbox(generation_id, state, arrival_sequence);
  CREATE UNIQUE INDEX weixin_single_processing_head_idx
    ON weixin_inbox(generation_id) WHERE state = 'processing';

  CREATE TABLE weixin_inbox_media (
    generation_id TEXT NOT NULL,
    identity_kind TEXT NOT NULL,
    identity_value TEXT NOT NULL,
    item_ordinal INTEGER NOT NULL CHECK(item_ordinal >= 0),
    hold_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending', 'completed', 'failed')),
    descriptor_json TEXT NOT NULL,
    attachment_id TEXT REFERENCES attachments(id),
    attachment_scope_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(generation_id, identity_kind, identity_value, item_ordinal),
    FOREIGN KEY(generation_id, identity_kind, identity_value)
      REFERENCES weixin_inbox(generation_id, identity_kind, identity_value)
  );
  CREATE UNIQUE INDEX weixin_single_media_attachment_idx
    ON weixin_inbox_media(attachment_id) WHERE attachment_id IS NOT NULL;

  CREATE TABLE weixin_inbox_attachment_refs (
    hold_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    identity_kind TEXT NOT NULL,
    identity_value TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL REFERENCES attachments(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY(hold_id, attachment_id),
    FOREIGN KEY(generation_id, identity_kind, identity_value)
      REFERENCES weixin_inbox(generation_id, identity_kind, identity_value)
  );
  CREATE UNIQUE INDEX weixin_single_inbox_attachment_hold_idx
    ON weixin_inbox_attachment_refs(attachment_id);

  CREATE TABLE weixin_outbound_steps (
    id TEXT PRIMARY KEY,
    delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    generation_id TEXT NOT NULL REFERENCES weixin_account_generations(generation_id),
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('prepared', 'dispatching', 'succeeded', 'uncertain')),
    request_hash TEXT NOT NULL,
    request_json TEXT NOT NULL,
    receipt_json TEXT,
    route_token_id TEXT,
    client_id TEXT,
    plan_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(delivery_id, ordinal),
    FOREIGN KEY(generation_id, route_token_id)
      REFERENCES weixin_route_tokens(generation_id, id)
  );
  CREATE INDEX weixin_outbound_generation_idx
    ON weixin_outbound_steps(generation_id, delivery_id, ordinal);
  `,
  `
  CREATE TABLE delivery_attachment_releases (
    delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id),
    released_at INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO delivery_attachment_releases(delivery_id, released_at)
    SELECT id, updated_at FROM deliveries
    WHERE attachment_id IS NOT NULL
      AND (state IN ('confirmed', 'failed') OR (state = 'uncertain' AND mandatory = 0));
  `,
  `
  CREATE TABLE endpoint_bindings (
    endpoint_id TEXT PRIMARY KEY,
    destination_sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE session_rollout_ownership (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    mapping_id TEXT NOT NULL,
    rollout_path TEXT NOT NULL,
    device TEXT NOT NULL,
    inode TEXT NOT NULL,
    byte_offset INTEGER NOT NULL CHECK(byte_offset >= 0),
    external_turn_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(endpoint_id, thread_id, mapping_id)
  );
  CREATE TABLE session_rollout_owned_turns (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    mapping_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY(endpoint_id, thread_id, mapping_id, turn_id),
    FOREIGN KEY(endpoint_id, thread_id, mapping_id)
      REFERENCES session_rollout_ownership(endpoint_id, thread_id, mapping_id)
      ON DELETE CASCADE
  );
  `,
  `
  ALTER TABLE session_rollout_ownership
    ADD COLUMN materialized INTEGER NOT NULL DEFAULT 1 CHECK(materialized IN (0, 1));
  `,
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("recovery_protocol")) {
      db.exec(`ALTER TABLE operations ADD COLUMN recovery_protocol INTEGER NOT NULL DEFAULT 0
        CHECK(recovery_protocol IN (0, 1))`);
    }
  },
  (db) => {
    if (!tableExists(db, "session_runtime")) return;
    const columns = tableColumns(db, "session_runtime");
    if (!columns.has("goal_controlled")) {
      db.exec(`ALTER TABLE session_runtime ADD COLUMN goal_controlled INTEGER NOT NULL DEFAULT 0
        CHECK(goal_controlled IN (0, 1))`);
    }
  },
  (db) => {
    if (!tableExists(db, "session_runtime")) return;
    const columns = tableColumns(db, "session_runtime");
    if (!columns.has("goal_control_sequence")) {
      db.exec(`ALTER TABLE session_runtime ADD COLUMN goal_control_sequence INTEGER NOT NULL DEFAULT 0
        CHECK(goal_control_sequence >= 0)`);
    }
  },
  (db) => {
    if (!tableExists(db, "session_runtime")) return;
    const columns = tableColumns(db, "session_runtime");
    if (!columns.has("goal_control_known")) {
      db.exec(`ALTER TABLE session_runtime ADD COLUMN goal_control_known INTEGER NOT NULL DEFAULT 0
        CHECK(goal_control_known IN (0, 1))`);
    }
  },
  // Emulated goal state for Claude sessions (Phase 1.5). Codex persists goals inside
  // its app-server; a headless Claude session has no native goal engine, so QiYan
  // stores the objective/status/budget here and the thread/goal/* handlers read it.
  `
  CREATE TABLE IF NOT EXISTS claude_session_goals (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    objective TEXT NOT NULL,
    status TEXT NOT NULL,
    token_budget INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (endpoint_id, thread_id)
  );`,
  // Provider-agnostic durable schedules (Phase 2.1). Net-new additive table: on any
  // trigger (wakeup timer / cron / monitor condition) the engine drives a turn via
  // the unified send_to_session. Fire idempotency lives in the durable send enqueue
  // (unique-constraint insert), not this row. Codex and Claude sessions share this.
  `
  CREATE TABLE IF NOT EXISTS session_schedules (
    id TEXT PRIMARY KEY,
    nickname TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    spec TEXT NOT NULL,
    message TEXT NOT NULL,
    state TEXT NOT NULL,
    next_fire_at INTEGER,
    interval_ms INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_schedules_due ON session_schedules(state, next_fire_at);`,
  // Durable idempotent outbox for schedule fires (Phase 2.2 wiring). The single_fire_key
  // PRIMARY KEY makes claiming a fire a true unique-constraint insert, so even two
  // instances polling the same DB deliver at most once. state: sending -> sent; a
  // crashed 'sending' row is reclaimed by age on recovery.
  `
  CREATE TABLE IF NOT EXISTS scheduled_sends (
    single_fire_key TEXT PRIMARY KEY,
    nickname TEXT NOT NULL,
    message TEXT NOT NULL,
    state TEXT NOT NULL,
    claimed_at INTEGER NOT NULL
  );`,
  // Backstop counter for the Claude goal auto-drive: how many follow-up turns QiYan
  // has driven since the objective was (re)set. Primary termination is the worker
  // calling set_goal_status(complete|blocked); this cap only guards a model that
  // never marks its goal done.
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(claude_session_goals)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("driven_turns")) {
      db.exec("ALTER TABLE claude_session_goals ADD COLUMN driven_turns INTEGER NOT NULL DEFAULT 0");
    }
  },
  // Emulated archive tombstones for Claude sessions. Claude has no native archive, so an
  // archived thread is recorded here and the runtime's thread/list (discover) hides it,
  // matching Codex archive semantics. Cleared when the thread is driven or re-adopted.
  `
  CREATE TABLE IF NOT EXISTS claude_archived_threads (
    endpoint_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    archived_at INTEGER NOT NULL,
    PRIMARY KEY (endpoint_id, thread_id)
  );`,
  // Historical ownership marker for direct `/to` relays. A direct send carries neither an MCP send_to_session
  // operation nor a scheduler outbox key, and every Claude/Codex turn reports a user message — so
  // without a marker its turn is misread as an external client's and the session is wrongly released.
  // This table is removed by the current ownership-inference removal migration below.
  `
  CREATE TABLE IF NOT EXISTS direct_send_turns (
    client_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );`,
  // Actions QiYan schedules from inside its own turn and which are therefore safe to run only
  // after that turn becomes terminal. The operation id is the idempotency key shared with the
  // manager-tool operation ledger.
  `
  CREATE TABLE IF NOT EXISTS assistant_post_turn_actions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('compact', 'restart')),
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending', 'running', 'completed', 'failed')),
    error_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_post_turn_actions_pending
    ON assistant_post_turn_actions(state, created_at, id);`,
  // Durable anchor for bounded assistant start reconciliation. `baseline_recorded`
  // distinguishes a legitimately empty thread (NULL baseline) from a legacy row that
  // predates this checkpoint and therefore cannot safely prove an absent dispatch.
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(assistant_attempt_sources)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("baseline_turn_id")) db.exec("ALTER TABLE assistant_attempt_sources ADD COLUMN baseline_turn_id TEXT");
    if (!columns.has("baseline_recorded")) {
      db.exec(`ALTER TABLE assistant_attempt_sources ADD COLUMN baseline_recorded INTEGER NOT NULL DEFAULT 0
        CHECK(baseline_recorded IN (0, 1))`);
    }
  },
  // Split durable control and delivery facts out of the legacy mixed runtime table. The final
  // authoritative-lifecycle cutover drops session_runtime after every consumer has moved.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_controls (
        endpoint_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        mapping_id TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        goal_controlled INTEGER NOT NULL DEFAULT 0 CHECK(goal_controlled IN (0, 1)),
        goal_control_known INTEGER NOT NULL DEFAULT 0 CHECK(goal_control_known IN (0, 1)),
        goal_control_sequence INTEGER NOT NULL DEFAULT 0 CHECK(goal_control_sequence >= 0),
        PRIMARY KEY(endpoint_id, thread_id, mapping_id)
      );
      CREATE TABLE IF NOT EXISTS session_delivery_progress (
        endpoint_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        mapping_id TEXT NOT NULL,
        delivery_cursor TEXT,
        PRIMARY KEY(endpoint_id, thread_id, mapping_id)
      );
      DROP INDEX IF EXISTS assistant_single_unresolved_input_idx;
      CREATE TABLE IF NOT EXISTS assistant_input_reconciliation (
        attempt_id TEXT NOT NULL,
        context_id TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
        deadline_at INTEGER NOT NULL,
        next_retry_at INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('pending', 'resolved', 'needs_attention')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(attempt_id, context_id),
        FOREIGN KEY(attempt_id, context_id) REFERENCES assistant_attempt_sources(attempt_id, context_id)
      );
    `);
    if (tableExists(db, "session_runtime")) {
      db.exec(`
        INSERT OR IGNORE INTO session_controls(endpoint_id, thread_id, mapping_id, model, effort,
            goal_controlled, goal_control_known, goal_control_sequence)
          SELECT endpoint_id, thread_id, mapping_id, model, effort,
            goal_controlled, goal_control_known, goal_control_sequence
          FROM session_runtime;
        INSERT OR IGNORE INTO session_delivery_progress(endpoint_id, thread_id, mapping_id, delivery_cursor)
          SELECT endpoint_id, thread_id, mapping_id, delivery_cursor
          FROM session_runtime WHERE delivery_cursor IS NOT NULL;
      `);
    }
    if (tableExists(db, "assistant_attempt_sources")) {
      db.exec(`
        INSERT OR IGNORE INTO assistant_input_reconciliation(
            attempt_id, context_id, attempt_count, deadline_at, next_retry_at, outcome, created_at, updated_at)
          SELECT attempt_id, context_id, 0, created_at + 300000, created_at, 'pending', created_at, updated_at
          FROM assistant_attempt_sources WHERE state IN ('start_submitting', 'steer_submitting', 'uncertain');
      `);
    }
    db.exec("DROP TABLE IF EXISTS assistant_turn_lease; DROP TABLE IF EXISTS session_runtime;");
    if (tableExists(db, "session_dashboard_facts") && tableColumns(db, "session_dashboard_facts").has("lifecycle_observed_at")) {
      db.exec("ALTER TABLE session_dashboard_facts DROP COLUMN lifecycle_observed_at");
    }
  },
  // A missing delivery cursor must open a durable mapping-scoped circuit instead of
  // re-scanning the same remote history forever after every reconnect or restart.
  (db) => {
    const columns = tableColumns(db, "session_delivery_progress");
    if (!columns.has("recovery_incident")) db.exec("ALTER TABLE session_delivery_progress ADD COLUMN recovery_incident TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_terminal_reconciliation (
      attempt_id TEXT PRIMARY KEY REFERENCES assistant_attempts(id),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
      deadline_at INTEGER NOT NULL,
      next_retry_at INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending', 'needs_attention')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
  },
  // Historical migration slots above are immutable. Ownership inference has been removed;
  // managed membership is now the only durable session-policy fact.
  `
  DROP TABLE IF EXISTS direct_send_turns;
  DROP TABLE IF EXISTS session_rollout_owned_turns;
  DROP TABLE IF EXISTS session_rollout_ownership;
  `,
  // Adoption does not read historical turns. Persist the first native turn observed after the
  // reservation so missed-final recovery has an exact, clock-free inclusive boundary.
  (db) => {
    const columns = tableColumns(db, "managed_epochs");
    if (!columns.has("recovery_mode")) {
      db.exec(`ALTER TABLE managed_epochs ADD COLUMN recovery_mode TEXT NOT NULL DEFAULT 'from_beginning'
        CHECK(recovery_mode IN ('from_beginning', 'from_first_turn'))`);
    }
    if (!columns.has("first_turn_id")) db.exec("ALTER TABLE managed_epochs ADD COLUMN first_turn_id TEXT");
  },
  // Only worker turns started through QiYan's send_to_session tool report completion back to
  // QiYan. Direct /to and Web UI sends share the transport but intentionally have no row here.
  (db) => {
    const columns = tableColumns(db, "qiyan_state");
    const firstUpgrade = !columns.has("delegation_backfill_completed");
    if (firstUpgrade) {
      db.exec(`ALTER TABLE qiyan_state ADD COLUMN delegation_backfill_completed INTEGER NOT NULL DEFAULT 0
        CHECK(delegation_backfill_completed IN (0, 1))`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_delegated_turns (
        endpoint_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        mapping_id TEXT NOT NULL,
        operation_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(endpoint_id, thread_id, turn_id)
      );
    `);
    if (firstUpgrade) db.exec(`
      UPDATE source_contexts SET state = 'completed'
        WHERE source_class = 'internal' AND kind IN ('direct_to', 'system_notice') AND state = 'pending';
      UPDATE events SET state = 'coalesced'
        WHERE kind = 'turn_terminal' AND state = 'pending';
    `);
  },
  // The dashboard notification table is a durable inbox, not an audit log. Projection
  // watermarks make replay idempotent, so only unresolved rows need to survive restart.
  `DELETE FROM session_dashboard_notifications WHERE state <> 'pending';`,
  // The delivery queue is polled four times a second, and the queue is empty almost always:
  // every row reaches 'confirmed' and stays. Without an index that poll was a full scan --
  // reading every page of a table whose bodies are megabytes, to return zero rows, 4x per
  // second, synchronously. Measured on a live bot: 0.117s per scan and 15 MB/s of sustained
  // reads on an idle system, which on a network home blocked the event loop badly enough that
  // an in-memory endpoint answering in 20ms reached a 33-second p90.
  //
  // Ordered by created_at so the queue drains in commit order off the index itself, with no
  // temp b-tree. Covers the 'dispatched' recovery scan on the same shape.
  `CREATE INDEX IF NOT EXISTS deliveries_state_created_idx ON deliveries(state, created_at, id);`,
  // The owner transcript is what the web panel shows you; `deliveries` is an outbound queue that
  // says "send this text to Slack / web / WeChat". They coincided only by accident, for turns that
  // had a chat recipient. A turn QiYan starts itself -- goal awareness, a worker event, a schedule
  // -- has no recipient, so nothing was queued, and because the transcript was READ from that
  // queue the turn left no record either. The panel streams every turn live regardless, so its
  // output appeared once and was gone on reload. Measured on a live bot: internal-triggered
  // attempts 11, durable records 0; user-triggered 65, records 64.
  //
  // This table records what the panel displayed, whether or not anything was sent anywhere, and is
  // unioned with the delivery queue on read without duplicating a turn that did have a recipient.
  // kind distinguishes the two exclusion rules below. Commentary is one row per item and is hidden
  // by an identically-id'd delivery. A final answer is one row per ITEM but a turn can emit several
  // (measured: 5 of 1340 turns), which completeAttempt joins into ONE delivery keyed by turn -- so
  // final rows are hidden per TURN. Keying final rows by turn instead would have let the second
  // answer overwrite the first, losing it outright on exactly the turns this fixes.
  //
  // No index: the only reader filters and orders on a CASE expression over created_at, not the
  // column, so an index on it is never used and only costs a write per row.
  `CREATE TABLE IF NOT EXISTS owner_transcript_entries (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('final', 'commentary')),
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );`,
  // A recovery-attempt count that survives the process. The give-up for a wedged
  // endpoint-lifecycle row was counted in memory, so a bot restart inside the retry window lost
  // the streak and the row could never reach its budget -- one sat uncertain for 97 hours,
  // fencing its endpoint. Durable because the operation is durable, and because two bot
  // instances share this ledger: the budget has to mean the same thing to both of them.
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("recovery_attempts")) {
      db.exec("ALTER TABLE operations ADD COLUMN recovery_attempts INTEGER NOT NULL DEFAULT 0");
    }
  },
  // When the CURRENT failure streak began. `created_at` cannot answer that: it is when the
  // operation was created, so any row that outlived a bot restart is already past any age budget
  // and the budget collapses back to counting passes -- precisely the class of row a durable
  // count exists for.
  //
  // Its OWN entry, not another statement inside the one above. A database that has already run
  // that entry is past its version and never runs it again, so a column appended to its body is
  // never created -- and the `PRAGMA table_info` guard cannot help, because the guard is inside
  // the body that is not invoked. The failure is silent by construction: `recordRecoveryAttempt`
  // throws "no such column", the pass reports and continues, and the wedge this whole series
  // exists to end comes back on that database with a log line as the only trace. No test can
  // catch it either, because every test builds a fresh ledger.
  (db) => {
    const columns = new Set((db.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("recovery_started_at")) {
      db.exec("ALTER TABLE operations ADD COLUMN recovery_started_at INTEGER");
    }
  },
  // A swap of one chat plugin has to find the rows IT owns and no others. `listReady` filters on
  // state alone, and the adapter lives in the row's hydrated binding, so without this the
  // per-adapter recovery is a full scan of a table on NFS-latency-sensitive storage -- on a path
  // that runs while the adapter is closed to new work.
  `CREATE INDEX IF NOT EXISTS deliveries_adapter_state_idx ON deliveries(adapter_id, state);`,
  // What an adapter did with a delivery, recorded by the adapter itself around its own transport
  // call. This is what lets an adapter answer `reconcileUncertain` on a transport that offers no
  // idempotency key and no lookup by delivery id -- Telegram has neither -- without assuming
  // anything about the remote API.
  //
  // `began` is written and COMMITTED before the call. A record written afterwards would make a
  // death between the call and the record look identical to a send that never started, and the
  // reconcile would then resume it: one message delivered twice.
  `CREATE TABLE IF NOT EXISTS outbound_attempts (
      adapter_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('began', 'succeeded')),
      receipt_json TEXT,
      unresolved_reads INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (adapter_id, delivery_id)
    );`,
  // Settable session options beyond `model` and `effort`, as one JSON object.
  //
  // `model` and `effort` KEEP THEIR COLUMNS. They are read by the live send path, two recovery
  // paths and the recovery proof; moving them would put a migration under crash recovery for no
  // gain. `optionSlot` in the control store is the one place that knows which of the two a given
  // option lives in, and the invariant it enforces is that `model` and `effort` never appear as
  // JSON keys.
  //
  // Nothing is backfilled and nothing is fetched: this adds an empty column. A migration here is
  // synchronous by type and runs at startup under the database lease, so it could not consult a
  // provider catalogue even if a value needed resolving.
  (db) => {
    if (!tableExists(db, "session_controls")) return;
    if (tableColumns(db, "session_controls").has("options")) return;
    db.exec("ALTER TABLE session_controls ADD COLUMN options TEXT");
  },
  // Local workers that are mid-turn. A local runtime dies with QiYan, and what QiYan knew about a
  // running turn was only in memory, so a restart lost the fact that the worker needed waking.
  // Written when a worker starts working and removed when it settles: two small writes a turn.
  `CREATE TABLE IF NOT EXISTS working_sessions (
      endpoint_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      mapping_id TEXT NOT NULL,
      marked_at INTEGER NOT NULL,
      PRIMARY KEY (endpoint_id, thread_id, mapping_id)
    );`,
  // Match the normalized completion time in FinalMessageStore.latestReplyAt so each worker
  // needs only the first index entry, even when a provider has changed timestamp units.
  `CREATE INDEX IF NOT EXISTS logical_final_latest_reply_idx ON logical_final_messages (
      endpoint_id, thread_id,
      (CASE WHEN completed_at < 1000000000000 THEN completed_at * 1000 ELSE completed_at END) DESC
    ) WHERE terminal_status = 'completed';`,
];
