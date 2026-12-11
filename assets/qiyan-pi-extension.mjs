// src/pi/extension.ts
import { randomUUID } from "node:crypto";
var TURN_MARKER = "qiyan.turn";
var SETTLED_ENTRY = "qiyan.settled";
var STEER_ENTRY = "qiyan.steer";
var GOAL_ENTRY = "qiyan.goal";
var GOAL_TOOL = "qiyan_goal_update";
var MAX_FAILED_LAPS = 3;
var MAX_IDLE_LAPS = 3;
function createQiyanExtension(clock = { now: () => Date.now() }) {
  return (pi) => {
    let goal = null;
    let lapTools = 0;
    let lapGoalUpdated = false;
    let failedLaps = 0;
    let idleLaps = 0;
    let turnId;
    const record = (next) => {
      goal = next;
      pi.appendEntry(GOAL_ENTRY, next === null ? { cleared: true, updatedAt: clock.now() } : next);
    };
    const resetLap = () => {
      lapTools = 0;
      lapGoalUpdated = false;
    };
    const change = (status, reason) => {
      if (goal === null) return null;
      const next = { ...goal, status, updatedAt: clock.now() };
      if (reason === void 0) delete next.reason;
      else next.reason = reason;
      return next;
    };
    pi.on("session_start", (_event, ctx) => {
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
      }
    });
    pi.registerCommand("qiyan-steer", {
      description: "QiYan: record the id of the steer about to be sent (internal)",
      handler: (args) => {
        const words = args.trim().split(/\s+/u).filter((word) => word.length > 0);
        if (words[0] === "cancel" && words[1] !== void 0) {
          pi.appendEntry(STEER_ENTRY, { clientId: words[1], cancelled: true });
          return;
        }
        if (words[0] !== void 0) pi.appendEntry(STEER_ENTRY, { clientId: words[0] });
      }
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
        if (verb === "interrupt" && goal?.status === "active") {
          record(change("paused", "interrupted by the owner"));
          return;
        }
        if (verb === "resume" && goal !== null && goal.status !== "active") {
          failedLaps = 0;
          idleLaps = 0;
          record(change("active"));
          return;
        }
        if (verb === "clear" && goal !== null) record(null);
      }
    });
    pi.registerTool({
      name: GOAL_TOOL,
      label: "Update goal",
      description: 'Only when you are working toward a goal QiYan gave you. Call with status "complete" once the goal is fully achieved, or "paused" when you are blocked on something only the owner can resolve. Include a short summary.',
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["complete", "paused"] },
          summary: { type: "string", description: "What was achieved, or what you need from the owner." }
        },
        required: ["status", "summary"],
        additionalProperties: false
      },
      async execute(_toolCallId, params) {
        const status = params?.status === "complete" ? "complete" : params?.status === "paused" ? "paused" : void 0;
        const summary = typeof params?.summary === "string" ? params.summary.trim() : "";
        if (goal === null || goal.status !== "active" || status === void 0) {
          return { content: [{ type: "text", text: "There is no active goal to update." }], details: {} };
        }
        lapGoalUpdated = true;
        record(change(status, summary.length > 0 ? summary : void 0));
        return { content: [{ type: "text", text: `Goal marked ${status}.` }], details: {} };
      }
    });
    pi.on("tool_execution_start", () => {
      lapTools += 1;
    });
    pi.on("agent_before_settle", (event) => {
      const tools = lapTools;
      const updated = lapGoalUpdated;
      resetLap();
      if (goal === null || goal.status !== "active") return void 0;
      if (event.outcome === "aborted") return void 0;
      if (event.outcome === "error") failedLaps += 1;
      else failedLaps = 0;
      if (failedLaps >= MAX_FAILED_LAPS) {
        const reason = `paused after ${failedLaps} failed attempts in a row; the last one ended in a model error`;
        failedLaps = 0;
        return { entries: [...event.entries ?? [], goalDraft(change("paused", reason))], continue: false };
      }
      if (tools === 0 && !updated && event.outcome !== "error") idleLaps += 1;
      else idleLaps = 0;
      if (idleLaps >= MAX_IDLE_LAPS) {
        idleLaps = 0;
        return {
          entries: [...event.entries ?? [], goalDraft(change("paused", `paused after ${MAX_IDLE_LAPS} turns with no progress`))],
          continue: false
        };
      }
      const next = { ...goal, continuations: goal.continuations + 1, updatedAt: clock.now() };
      return {
        entries: [
          ...event.entries ?? [],
          goalDraft(next),
          { type: "custom_message", customType: "qiyan.goal.continue", content: continuationText(next), display: false }
        ],
        continue: true
      };
    });
    pi.on("agent_settled", (event) => {
      if (turnId === void 0) return;
      pi.appendEntry(SETTLED_ENTRY, { turnId, aborted: event.aborted === true });
      turnId = void 0;
    });
    function goalDraft(next) {
      goal = next;
      return { type: "custom", customType: GOAL_ENTRY, data: next ?? { cleared: true, updatedAt: clock.now() } };
    }
  };
}
function continuationText(goal) {
  return [
    `[QiYan goal, continuation ${goal.continuations}] Your goal is still active:`,
    "",
    goal.objective,
    "",
    `Keep working toward it. When it is fully achieved, call the ${GOAL_TOOL} tool with status "complete" and a short summary.`,
    `If you are blocked on something only the owner can resolve, call it with status "paused" and say what you need.`
  ].join("\n");
}
function restoreGoal(entries) {
  let goal = null;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY) continue;
    const data = entry.data;
    if (!data || data.cleared === true) {
      goal = null;
      continue;
    }
    if (typeof data.goalId !== "string" || typeof data.objective !== "string") continue;
    if (data.status !== "active" && data.status !== "paused" && data.status !== "complete") continue;
    goal = {
      goalId: data.goalId,
      objective: data.objective,
      status: data.status,
      continuations: typeof data.continuations === "number" ? data.continuations : 0,
      updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
      ...typeof data.reason === "string" ? { reason: data.reason } : {}
    };
  }
  return goal;
}
var extension_default = createQiyanExtension();
export {
  GOAL_ENTRY,
  GOAL_TOOL,
  MAX_FAILED_LAPS,
  MAX_IDLE_LAPS,
  SETTLED_ENTRY,
  STEER_ENTRY,
  TURN_MARKER,
  continuationText,
  createQiyanExtension,
  extension_default as default,
  restoreGoal
};
