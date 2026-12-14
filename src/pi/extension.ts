import { randomUUID } from "node:crypto";

// QiYan's extension, loaded into every Pi worker with `-e` (built to assets/qiyan-pi-extension.mjs).
//
// It marks where each run begins and ends in the session file, so a turn's stored id is the id its
// live twin used: Pi records messages, not runs. Everything else a worker does -- goals, schedules,
// background commands, subagents -- is mypi's, the owner's Pi harness (design §0).
//
//   - `/qiyan-turn <id>` stores the id QiYan is about to prompt under (no id withdraws it). The marker itself is written in
//     `before_agent_start`, when a run is certainly starting: under that id for a run QiYan's prompt
//     starts (`messageType: "user"`), and under a fresh id with `self: true` for a run mypi starts by
//     itself (`"custom"`: a schedule, a task's end, a goal lap). A run mypi starts between QiYan's
//     command and its prompt is therefore never filed under QiYan's id (design §4.1).
//   - `/qiyan-steer <id>` records the id of a steer about to be sent; `cancel <id>` withdraws it.
//   - Each run's end is recorded under its marker's id.
//
// Self-contained on purpose: it runs inside Pi, against Pi's API, and imports nothing of QiYan's.
// Pi's types are not imported either -- the package is the owner's, not a QiYan dependency -- so the
// few shapes used here are declared locally and checked by the contract test against a real Pi.

export const TURN_MARKER = "qiyan.turn";
export const SETTLED_ENTRY = "qiyan.settled";
export const STEER_ENTRY = "qiyan.steer";

// The parts of Pi's ExtensionAPI this uses (docs/extensions.md).
interface PiApi {
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
  registerCommand(name: string, options: { description: string; handler: (args: string, ctx: any) => unknown }): void;
  appendEntry(customType: string, data?: unknown): void;
}

export interface TurnMarker {
  turnId: string;
  // Set for a run mypi started by itself, with the type of the message that started it, and the lap
  // number when that was a goal lap.
  self?: true;
  customType?: string;
  lap?: number;
}

export function createQiyanExtension(newId: () => string = randomUUID): (pi: PiApi) => void {
  return (pi) => {
    // The id QiYan's next prompt runs under, until a run takes it.
    let pending: string | undefined;
    // The run going now, so its end is recorded under the same id.
    let turnId: string | undefined;

    pi.registerCommand("qiyan-turn", {
      description: "QiYan: the id of the turn about to start (internal)",
      // With no id it withdraws the pending one: QiYan's prompt was refused, so no run is its.
      handler: (args) => {
        const id = args.trim();
        pending = id.length > 0 ? id : undefined;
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

    pi.on("before_agent_start", (event: { messageType?: string; message?: { customType?: unknown; details?: unknown } }) => {
      const claimed = pending;
      pending = undefined;
      let marker: TurnMarker;
      if (event.messageType === "custom") {
        const lap = (event.message?.details as { lap?: unknown } | undefined)?.lap;
        marker = {
          turnId: newId(), self: true,
          ...(typeof event.message?.customType === "string" ? { customType: event.message.customType } : {}),
          ...(typeof lap === "number" ? { lap } : {}),
        };
      } else {
        // A user run QiYan did not mark (none should exist: QiYan is the only client) still gets an id.
        marker = { turnId: claimed ?? newId() };
      }
      turnId = marker.turnId;
      pi.appendEntry(TURN_MARKER, marker);
      return undefined;
    });

    // Where the run ended, in the file: without this a turn cut off by a crash reads exactly like one
    // that finished. An abort is recorded, never acted on: Pi aborts its own run when it shuts down.
    pi.on("agent_settled", (event: { aborted?: boolean }) => {
      if (turnId === undefined) return;
      pi.appendEntry(SETTLED_ENTRY, { turnId, aborted: event.aborted === true });
      turnId = undefined;
    });
  };
}

export default createQiyanExtension();
