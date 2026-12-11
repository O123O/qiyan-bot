import { randomUUID } from "node:crypto";

// QiYan's extension, loaded into every Pi worker with `-e` (built to assets/qiyan-pi-extension.mjs).
//
// It does two things QiYan cannot do from outside the process:
//
//   1. Marks where each QiYan turn begins (`/qiyan-turn <id>`), so a turn's stored id is the id its
//      live twin used. Pi records messages, not runs.
//   2. Runs the GOAL LOOP. Pi has no goals; this gives it one, inside Pi, at Pi's own boundary for it
//      (`agent_before_settle`), so a goal keeps going for as long as the process does without QiYan
//      holding a loop of its own. QiYan sets, pauses, resumes and clears it with commands, and reads
//      it from the session file. Docs: docs/development/pi-provider-design.md §7.
//
// Self-contained on purpose: it runs inside Pi, against Pi's API, and imports nothing of QiYan's.
// Pi's types are not imported either -- the package is the owner's, not a QiYan dependency -- so the
// few shapes used here are declared locally and checked by the contract test against a real Pi.

export const TURN_MARKER = "qiyan.turn";
export const SETTLED_ENTRY = "qiyan.settled";
export const STEER_ENTRY = "qiyan.steer";
export const GOAL_ENTRY = "qiyan.goal";
export const GOAL_TOOL = "qiyan_goal_update";

// A lap that ends in a model error still continues (Pi has already run its own retries); this many in
// a row and the goal is paused with the error, so a dead provider does not spin forever.
export const MAX_FAILED_LAPS = 3;
// A lap with no tool call and no goal update is the model with nothing left to do but not saying so.
export const MAX_IDLE_LAPS = 3;

type GoalStatus = "active" | "paused" | "complete";

export interface GoalRecord {
  goalId: string;
  objective: string;
  status: GoalStatus;
  continuations: number;
  reason?: string;
  updatedAt: number;
}

// The parts of Pi's ExtensionAPI this uses (docs/extensions.md).
interface Entry { type: string; customType?: string; data?: unknown }
interface CommandContext { sessionManager?: { getBranch?: () => Entry[] } }
interface PiApi {
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
  registerCommand(name: string, options: { description: string; handler: (args: string, ctx: any) => unknown }): void;
  registerTool(tool: {
    name: string; label: string; description: string; parameters: unknown;
    execute(toolCallId: string, params: any, signal?: unknown, onUpdate?: unknown, ctx?: unknown): Promise<unknown>;
  }): void;
  appendEntry(customType: string, data?: unknown): void;
}

export interface ExtensionClock { now(): number }

export function createQiyanExtension(clock: ExtensionClock = { now: () => Date.now() }): (pi: PiApi) => void {
  return (pi) => {
    let goal: GoalRecord | null = null;
    // Per lap: whether the model did anything, and whether it touched the goal itself.
    let lapTools = 0;
    let lapGoalUpdated = false;
    let failedLaps = 0;
    let idleLaps = 0;
    // The turn QiYan last marked, so its end can be recorded under the same id.
    let turnId: string | undefined;

    const record = (next: GoalRecord | null): void => {
      goal = next;
      pi.appendEntry(GOAL_ENTRY, next === null ? { cleared: true, updatedAt: clock.now() } : next);
    };
    const resetLap = (): void => { lapTools = 0; lapGoalUpdated = false; };
    const change = (status: GoalStatus, reason?: string): GoalRecord | null => {
      if (goal === null) return null;
      const next: GoalRecord = { ...goal, status, updatedAt: clock.now() };
      if (reason === undefined) delete next.reason; else next.reason = reason;
      return next;
    };

    pi.on("session_start", (_event, ctx: CommandContext) => {
      goal = restoreGoal(ctx.sessionManager?.getBranch?.() ?? []);
      failedLaps = 0;
      idleLaps = 0;
      resetLap();
    });

    pi.registerCommand("qiyan-turn", {
      description: "QiYan: mark the start of a turn (internal)",
      handler: (args) => {
        const id = args.trim();
        if (id.length === 0) return;
        turnId = id;
        pi.appendEntry(TURN_MARKER, { turnId: id });
      },
    });

    // Recorded just before QiYan steers, so the steered user message can be found again by the id the
    // caller gave it: Pi's own message has no field to carry one. `cancel <id>` withdraws a record
    // whose steer never reached Pi, so it cannot hand its id to the next steer that does.
    pi.registerCommand("qiyan-steer", {
      description: "QiYan: record the id of the steer about to be sent (internal)",
      handler: (args) => {
        const words = args.trim().split(/\s+/u).filter((word) => word.length > 0);
        if (words[0] === "cancel" && words[1] !== undefined) {
          pi.appendEntry(STEER_ENTRY, { clientId: words[1], cancelled: true });
          return;
        }
        if (words[0] !== undefined) pi.appendEntry(STEER_ENTRY, { clientId: words[0] });
      },
    });

    pi.registerCommand("qiyan-goal", {
      description: "QiYan: set, pause, resume or clear this session's goal",
      handler: (args) => {
        const text = args.trim();
        const space = text.indexOf(" ");
        const verb = (space < 0 ? text : text.slice(0, space)).toLowerCase();
        const rest = space < 0 ? "" : text.slice(space + 1).trim();
        if (verb === "set" && rest.length > 0) {
          failedLaps = 0;
          idleLaps = 0;
          record({ goalId: randomUUID(), objective: rest, status: "active", continuations: 0, updatedAt: clock.now() });
          return;
        }
        if (verb === "pause" && goal?.status === "active") {
          record(change("paused", rest.length > 0 ? rest : "paused by the owner"));
          return;
        }
        // Sent by QiYan right before it aborts a run for the owner. An abort alone is NOT taken as
        // "stop the goal": Pi aborts its own run when it shuts down, so that reading would pause every
        // goal on every restart of the bot -- exactly the goals the restart is meant to resume.
        if (verb === "interrupt" && goal?.status === "active") { record(change("paused", "interrupted by the owner")); return; }
        if (verb === "resume" && goal !== null && goal.status !== "active") {
          failedLaps = 0;
          idleLaps = 0;
          record(change("active"));
          return;
        }
        if (verb === "clear" && goal !== null) record(null);
      },
    });

    pi.registerTool({
      name: GOAL_TOOL,
      label: "Update goal",
      description: "Only when you are working toward a goal QiYan gave you. Call with status \"complete\" once the goal is "
        + "fully achieved, or \"paused\" when you are blocked on something only the owner can resolve. Include a short summary.",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["complete", "paused"] },
          summary: { type: "string", description: "What was achieved, or what you need from the owner." },
        },
        required: ["status", "summary"],
        additionalProperties: false,
      },
      async execute(_toolCallId, params) {
        const status = params?.status === "complete" ? "complete" : params?.status === "paused" ? "paused" : undefined;
        const summary = typeof params?.summary === "string" ? params.summary.trim() : "";
        if (goal === null || goal.status !== "active" || status === undefined) {
          return { content: [{ type: "text", text: "There is no active goal to update." }], details: {} };
        }
        lapGoalUpdated = true;
        record(change(status, summary.length > 0 ? summary : undefined));
        return { content: [{ type: "text", text: `Goal marked ${status}.` }], details: {} };
      },
    });

    pi.on("tool_execution_start", () => { lapTools += 1; });

    // The loop. Pi calls this once a run has nothing left to do on its own; returning `continue` gives
    // it one more request, with the reminder below as its newest context.
    pi.on("agent_before_settle", (event: { outcome?: string; entries?: unknown[] }) => {
      const tools = lapTools;
      const updated = lapGoalUpdated;
      resetLap();
      if (goal === null || goal.status !== "active") return undefined;
      if (event.outcome === "aborted") return undefined;
      if (event.outcome === "error") failedLaps += 1; else failedLaps = 0;
      if (failedLaps >= MAX_FAILED_LAPS) {
        const reason = `paused after ${failedLaps} failed attempts in a row; the last one ended in a model error`;
        failedLaps = 0;
        return { entries: [...(event.entries ?? []), goalDraft(change("paused", reason))], continue: false };
      }
      if (tools === 0 && !updated && event.outcome !== "error") idleLaps += 1; else idleLaps = 0;
      if (idleLaps >= MAX_IDLE_LAPS) {
        idleLaps = 0;
        return {
          entries: [...(event.entries ?? []), goalDraft(change("paused", `paused after ${MAX_IDLE_LAPS} turns with no progress`))],
          continue: false,
        };
      }
      // No `event.context.canContinue` check here: Pi builds that context from the drafts proposed
      // so far -- none, for this handler -- and a lap that ended on an assistant reply always reads
      // as unable to continue. Pi judges the context again AFTER applying these drafts, where the
      // continuation message below is the newest entry; that is the check that counts.
      const next: GoalRecord = { ...goal, continuations: goal.continuations + 1, updatedAt: clock.now() };
      return {
        entries: [
          ...(event.entries ?? []),
          goalDraft(next),
          { type: "custom_message", customType: "qiyan.goal.continue", content: continuationText(next), display: false },
        ],
        continue: true,
      };
    });

    // Where the turn ended, in the file: Pi records messages, not runs, so without this a turn cut off
    // by a crash reads exactly like one that finished. An abort is recorded, never acted on (see
    // `interrupt` above for why).
    pi.on("agent_settled", (event: { aborted?: boolean }) => {
      if (turnId === undefined) return;
      pi.appendEntry(SETTLED_ENTRY, { turnId, aborted: event.aborted === true });
      turnId = undefined;
    });

    // A draft entry the boundary appends; adopted as the current goal once Pi commits it.
    function goalDraft(next: GoalRecord | null): { type: "custom"; customType: string; data: unknown } {
      goal = next;
      return { type: "custom", customType: GOAL_ENTRY, data: next ?? { cleared: true, updatedAt: clock.now() } };
    }
  };
}

export function continuationText(goal: GoalRecord): string {
  return [
    `[QiYan goal, continuation ${goal.continuations}] Your goal is still active:`,
    "",
    goal.objective,
    "",
    `Keep working toward it. When it is fully achieved, call the ${GOAL_TOOL} tool with status "complete" and a short summary.`,
    `If you are blocked on something only the owner can resolve, call it with status "paused" and say what you need.`,
  ].join("\n");
}

export function restoreGoal(entries: readonly Entry[]): GoalRecord | null {
  let goal: GoalRecord | null = null;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY) continue;
    const data = entry.data as Partial<GoalRecord> & { cleared?: boolean } | undefined;
    if (!data || data.cleared === true) { goal = null; continue; }
    if (typeof data.goalId !== "string" || typeof data.objective !== "string") continue;
    if (data.status !== "active" && data.status !== "paused" && data.status !== "complete") continue;
    goal = {
      goalId: data.goalId, objective: data.objective, status: data.status,
      continuations: typeof data.continuations === "number" ? data.continuations : 0,
      updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
      ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    };
  }
  return goal;
}

export default createQiyanExtension();
