export type OperationalEventCode =
  // Recording what the web panel displayed is best-effort; routing the notification is not.
  // Managed sessions stopped being retried on this endpoint, with the reason they stopped. The
  // next reconnect re-enters them, so this is not a terminal state and may repeat.
  | "managed_session_parked"
  // A Codex worker turn failed with a transient upstream error and is being retried, or has run
  // out of retries. reason is the provider's error code lowercased (safeToken rejects capitals);
  // consecutive_failures is the attempt number.
  | "turn_retry_scheduled"
  | "turn_retry_exhausted"
  | "owner_transcript_record_failed"
  // A created worker whose thread was not materialized is one reconcile away from being reaped.
  | "worker_thread_not_materialized"
  // A Cursor worker that did NOT get the endpoint's rules_file (a rule of that name was already
  // in the project), or got it without the local git ignore. Both are silent otherwise, and a
  // worker that quietly lacks the owner's standing instructions looks exactly like one that has
  // them.
  | "cursor_rules_not_copied"
  | "cursor_rules_not_ignored"
  | "chat_ingress_started"
  | "chat_input_accepted"
  | "direct_to_delivered"
  | "direct_to_failed"
  | "web_ui_lan_exposure"
  | "chat_input_ignored"
  | "chat_ingress_failed"
  | "startup_phase_completed"
  | "chat_ingress_recovered"
  | "chat_connection_lost"
  | "chat_reconnect_failed"
  | "chat_connection_reconnected"
  | "assistant_turn_started"
  | "assistant_turn_steered"
  | "assistant_submission_uncertain"
  | "assistant_turn_terminal"
  | "delivery_failed"
  | "database_metadata_recovered"
  | "database_metadata_recovery_required"
  | "worker_scheduling_unavailable"
  // A managed Claude session inherits the user's own permission settings; "default" mode
  // denies every tool call, so an unattended worker silently does nothing without this.
  | "claude_permission_mode"
  // The Cursor plugin writing to stderr: a prerequisite it could not satisfy, or a warning from
  // the SDK. Surfaced rather than swallowed, because the plugin is a separate process whose
  // output nobody else is reading.
  | "cursor_plugin_stderr"
  // Which SDK the Cursor plugin loads. reason is wrapper, stock, override, or wrapper_overridden;
  // the path itself is in the private cursor host log.
  | "cursor_sdk_selected"
  // A worker's pi writing to stderr (the full text is in the private pi log), and a dialog its
  // extensions or tools opened that was declined because nobody is there to answer it.
  | "pi_stderr"
  | "pi_extension_ui_declined"
  // A private diagnostics file (core/private-log-file.ts) could not be written. Said once per
  // run of failures, so an operator learns the file is not being kept.
  | "private_log_write_failed"
  | "cursor_tool_permission"
  | "endpoint_recovery_paused"
  | "endpoint_reconnect_gave_up"
  | "endpoint_connection_lost"
  | "endpoint_runtime_reclaimed"
  | "worker_memory_unmeasured"
  // A ledger write on the path that produces a wedged lifecycle row's ONLY terminal verdict failed
  // -- the durable attempt count, or the give-up itself. Neither aborts the pass, because that
  // would discard every other row's attempt, so without this the row would sit uncertain with
  // nothing saying why it never reached its budget.
  | "operation_recovery_write_failed"
  // An assistant attempt failed with no effects. The cause used to be dropped on the floor: the
  // owner got "needs attention" and the journal recorded only that a turn started and ended, so a
  // reproducible failure was indistinguishable from a wedged one. reason is the error's class.
  | "assistant_attempt_failed"
  | "background_task_failed";

export interface OperationalEvent {
  level: "info" | "warn";
  code: OperationalEventCode;
  adapter?: string;
  endpoint?: string;
  reason?: string;
  component?: string;
  // How the endpoint was lost, alongside `reason` (how the transport failed). The two answer
  // different questions -- whether the remote runtime is gone, and what the wire reported -- and
  // collapsing them left "the worker died" and "the socket hiccuped" looking identical.
  loss?: string;
  // Processes a reclaim killed that the runtime had started but did not own.
  survivors?: number;
  consecutiveFailures?: number;
  sessions?: number;
  phase?: string;
  elapsedMs?: number;
}

export type OperationalEventSink = (event: OperationalEvent) => void;

export function createOperationalLogSink(
  write: (line: string) => void = (line) => { process.stderr.write(line); },
): OperationalEventSink {
  return (event) => {
    const fields = [`event=${safeToken(event.code)}`];
    if (event.adapter !== undefined) fields.push(`adapter=${safeToken(event.adapter)}`);
    if (event.endpoint !== undefined) fields.push(`endpoint=${safeEndpoint(event.endpoint)}`);
    if (event.reason !== undefined) fields.push(`reason=${safeToken(event.reason)}`);
    if (event.loss !== undefined) fields.push(`loss=${safeToken(event.loss)}`);
    if (event.component !== undefined) fields.push(`component=${safeToken(event.component)}`);
    if (event.survivors !== undefined) fields.push(`survivors=${safeCount(event.survivors)}`);
    if (event.consecutiveFailures !== undefined) fields.push(`consecutive_failures=${safeCount(event.consecutiveFailures)}`);
    if (event.sessions !== undefined) fields.push(`sessions=${safeCount(event.sessions)}`);
    if (event.phase !== undefined) fields.push(`phase=${safeToken(event.phase)}`);
    if (event.elapsedMs !== undefined) fields.push(`elapsed_ms=${safeCount(event.elapsedMs)}`);
    try { write(`qiyan-bot: ${event.level.toUpperCase()} ${fields.join(" ")}\n`); }
    catch { /* operational logging must not change runtime behavior */ }
  };
}

function safeToken(value: string): string {
  return /^[a-z][a-z0-9_-]{0,63}$/u.test(value) ? value : "unknown";
}

// Endpoint ids are allowed to begin with a digit (src/endpoints/catalog.ts), which the token rule
// is not: `3090-box` printed as `endpoint=unknown`, on exactly the lines written to say which
// endpoint something happened to. The id's own validated charset is the right test here — it is
// already bounded and already slug-shaped, so nothing is being let through that a token would not
// have been trusted with.
function safeEndpoint(value: string): string {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value) ? value : "unknown";
}

function safeCount(value: number): string {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? String(value) : "unknown";
}
