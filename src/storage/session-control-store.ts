import type { Database } from "./database.ts";
import { inTransaction } from "./database.ts";

export interface PendingSessionSettings { model?: string; effort?: string; options?: Record<string, string> }

// THE ONE PLACE that decides column-versus-JSON. Three sites would otherwise each decide it --
// the write, the read, and the recovery proof -- and the first one to disagree would write an
// option the others cannot see.
//
// Invariant: `model` and `effort` NEVER appear as JSON keys.
export function optionSlot(name: string): "column" | "json" {
  return name === "model" || name === "effort" ? "column" : "json";
}
export interface GoalControlState { controlled: boolean; known: boolean; observationSequence: number }

// Defensive on purpose. `settings()` is on the SYNCHRONOUS dashboard hot path, so a parse throw
// here would break rendering for every session, not for the one row that is malformed.
function parseOptions(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>)
      .flatMap(([name, value]) => (typeof value === "string" && optionSlot(name) === "json" ? [[name, value]] : [])));
  } catch {
    return {};
  }
}

export class SessionControlStore {
  constructor(private readonly db: Database) {}

  // Carries a thread's standing model, effort and options from an earlier mapping to a new one,
  // for a provider where they live only here (settingsPersistNatively false): without it a
  // re-adopted worker silently falls back to the endpoint default. A value the new mapping
  // already has wins. Goal-control state is not carried: it is observed, not chosen.
  inherit(endpointId: string, threadId: string, fromMappingId: string, toMappingId: string): void {
    const from = this.settings(endpointId, threadId, fromMappingId);
    inTransaction(this.db, () => {
      if (from.model !== undefined && this.settings(endpointId, threadId, toMappingId).model === undefined) {
        this.setModel(endpointId, threadId, toMappingId, from.model);
      }
      if (from.effort !== undefined && this.settings(endpointId, threadId, toMappingId).effort === undefined) {
        this.setEffort(endpointId, threadId, toMappingId, from.effort);
      }
      const current = this.settings(endpointId, threadId, toMappingId).options ?? {};
      for (const [name, value] of Object.entries(from.options ?? {})) {
        if (!Object.hasOwn(current, name)) this.setOption(endpointId, threadId, toMappingId, name, value);
      }
    });
  }

  setModel(endpointId: string, threadId: string, mappingId: string, model: string): void {
    this.ensure(endpointId, threadId, mappingId);
    this.db.prepare("UPDATE session_controls SET model = ? WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?")
      .run(model, endpointId, threadId, mappingId);
  }

  setEffort(endpointId: string, threadId: string, mappingId: string, effort: string): void {
    this.ensure(endpointId, threadId, mappingId);
    this.db.prepare("UPDATE session_controls SET effort = ? WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?")
      .run(effort, endpointId, threadId, mappingId);
  }

  setOption(endpointId: string, threadId: string, mappingId: string, name: string, value: string): void {
    if (optionSlot(name) === "column") {
      if (name === "model") this.setModel(endpointId, threadId, mappingId, value);
      else this.setEffort(endpointId, threadId, mappingId, value);
      return;
    }
    this.ensure(endpointId, threadId, mappingId);
    this.db.prepare(`UPDATE session_controls SET options = json_set(COALESCE(options, '{}'), '$.' || ?, ?)
      WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?`)
      .run(name, value, endpointId, threadId, mappingId);
  }

  /** Drop recorded options by name, in the caller's transaction when it has one. */
  clearOptions(endpointId: string, threadId: string, mappingId: string, names: readonly string[]): void {
    for (const name of names) {
      if (optionSlot(name) === "column") {
        this.db.prepare(`UPDATE session_controls SET ${name === "model" ? "model" : "effort"} = NULL
          WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?`).run(endpointId, threadId, mappingId);
        continue;
      }
      this.db.prepare(`UPDATE session_controls SET options = json_remove(COALESCE(options, '{}'), '$.' || ?)
        WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?`).run(name, endpointId, threadId, mappingId);
    }
  }

  // A model change and the drop of the options it invalidates, as ONE write.
  //
  // Two statements would leave a window where `settings.model === args.model` is already true --
  // which is exactly what the recovery proof reads -- while a stale option is still recorded and
  // would ship on the next turn. The operation would be declared proven and the turn would then
  // fail: "accepted, then the turn fails", reintroduced through the recovery path.
  applyModelChange(endpointId: string, threadId: string, mappingId: string, model: string, dropped: readonly string[]): void {
    this.ensure(endpointId, threadId, mappingId);
    inTransaction(this.db, () => {
      this.db.prepare("UPDATE session_controls SET model = ? WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?")
        .run(model, endpointId, threadId, mappingId);
      this.clearOptions(endpointId, threadId, mappingId, dropped);
    });
  }

  settings(endpointId: string, threadId: string, mappingId: string): PendingSessionSettings {
    const row = this.db.prepare("SELECT model, effort, options FROM session_controls WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?")
      .get(endpointId, threadId, mappingId) as { model: string | null; effort: string | null; options?: string | null } | undefined;
    if (!row) return {};
    const options = parseOptions(row.options);
    return {
      ...(row.model ? { model: row.model } : {}),
      ...(row.effort ? { effort: row.effort } : {}),
      ...(Object.keys(options).length > 0 ? { options } : {}),
    };
  }

  consumeSettings(
    endpointId: string,
    threadId: string,
    mappingId: string,
    expected: PendingSessionSettings = this.settings(endpointId, threadId, mappingId),
  ): PendingSessionSettings {
    return inTransaction(this.db, () => {
      if (Object.hasOwn(expected, "model")) {
        this.db.prepare("UPDATE session_controls SET model = NULL WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ? AND model = ?")
          .run(endpointId, threadId, mappingId, expected.model ?? null);
      }
      if (Object.hasOwn(expected, "effort")) {
        this.db.prepare("UPDATE session_controls SET effort = NULL WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ? AND effort = ?")
          .run(endpointId, threadId, mappingId, expected.effort ?? null);
      }
      // Compare-and-clear PER KEY for the JSON column too. A blanket `options = NULL` would
      // discard an option set between the read and this write; the column case has never done
      // that, and the JSON case must not start.
      for (const [name, value] of Object.entries(expected.options ?? {})) {
        this.db.prepare(`UPDATE session_controls SET options = json_remove(COALESCE(options, '{}'), '$.' || ?)
          WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?
            AND json_extract(COALESCE(options, '{}'), '$.' || ?) = ?`)
          .run(name, endpointId, threadId, mappingId, name, value);
      }
      return { ...expected };
    });
  }

  setGoalControlled(endpointId: string, threadId: string, mappingId: string, controlled: boolean, observationSequence = 0): void {
    this.ensure(endpointId, threadId, mappingId);
    this.db.prepare(`UPDATE session_controls SET goal_controlled = ?, goal_control_known = 1,
      goal_control_sequence = CASE WHEN ? = 1 THEN ? ELSE goal_control_sequence END
      WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?`)
      .run(controlled ? 1 : 0, controlled ? 1 : 0, observationSequence, endpointId, threadId, mappingId);
  }

  goalControlled(endpointId: string, threadId: string, mappingId: string): boolean {
    return this.goalControl(endpointId, threadId, mappingId).controlled;
  }

  goalControl(endpointId: string, threadId: string, mappingId: string): GoalControlState {
    const row = this.db.prepare(`SELECT goal_controlled, goal_control_known, goal_control_sequence FROM session_controls
      WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?`).get(endpointId, threadId, mappingId) as
      { goal_controlled: number; goal_control_known: number; goal_control_sequence: number } | undefined;
    return {
      controlled: Number(row?.goal_controlled ?? 0) === 1,
      known: row !== undefined && Number(row.goal_control_known) === 1,
      observationSequence: Number(row?.goal_control_sequence ?? 0),
    };
  }

  clearGoalControlledBefore(endpointId: string, threadId: string, mappingId: string, observationSequence: number): boolean {
    return this.db.prepare(`UPDATE session_controls SET goal_controlled = 0, goal_control_known = 1
      WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?
        AND goal_controlled = 1 AND goal_control_sequence < ?`)
      .run(endpointId, threadId, mappingId, observationSequence).changes === 1;
  }

  delete(endpointId: string, threadId: string, mappingId: string): void {
    this.db.prepare("DELETE FROM session_controls WHERE endpoint_id = ? AND thread_id = ? AND mapping_id = ?")
      .run(endpointId, threadId, mappingId);
  }

  private ensure(endpointId: string, threadId: string, mappingId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO session_controls(endpoint_id, thread_id, mapping_id)
      VALUES (?, ?, ?)`).run(endpointId, threadId, mappingId);
  }
}
