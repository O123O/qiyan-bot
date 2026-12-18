import type { Database } from "./database.ts";

export interface WorkingSessionKey {
  endpointId: string;
  threadId: string;
  mappingId: string;
}

// The local workers that were mid-turn, kept across a QiYan restart. A local runtime dies with
// QiYan, so after a restart a worker listed here was cut off mid-turn, not finished.
export class WorkingSessionStore {
  constructor(private readonly db: Database) {}

  mark(key: WorkingSessionKey, now: number): void {
    this.db.prepare(`INSERT OR IGNORE INTO working_sessions(endpoint_id, thread_id, mapping_id, marked_at)
      VALUES (?, ?, ?, ?)`).run(key.endpointId, key.threadId, key.mappingId, now);
  }

  // True when a row was there to remove.
  take(key: WorkingSessionKey): boolean {
    return Number(this.db.prepare(`DELETE FROM working_sessions
      WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?`)
      .run(key.endpointId, key.threadId, key.mappingId).changes) === 1;
  }
}
