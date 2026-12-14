// src/pi/extension.ts
import { randomUUID } from "node:crypto";
var TURN_MARKER = "qiyan.turn";
var SETTLED_ENTRY = "qiyan.settled";
var STEER_ENTRY = "qiyan.steer";
function createQiyanExtension(newId = randomUUID) {
  return (pi) => {
    let pending;
    let turnId;
    pi.registerCommand("qiyan-turn", {
      description: "QiYan: the id of the turn about to start (internal)",
      // With no id it withdraws the pending one: QiYan's prompt was refused, so no run is its.
      handler: (args) => {
        const id = args.trim();
        pending = id.length > 0 ? id : void 0;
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
    pi.on("before_agent_start", (event) => {
      const claimed = pending;
      pending = void 0;
      let marker;
      if (event.messageType === "custom") {
        const lap = event.message?.details?.lap;
        marker = {
          turnId: newId(),
          self: true,
          ...typeof event.message?.customType === "string" ? { customType: event.message.customType } : {},
          ...typeof lap === "number" ? { lap } : {}
        };
      } else {
        marker = { turnId: claimed ?? newId() };
      }
      turnId = marker.turnId;
      pi.appendEntry(TURN_MARKER, marker);
      return void 0;
    });
    pi.on("agent_settled", (event) => {
      if (turnId === void 0) return;
      pi.appendEntry(SETTLED_ENTRY, { turnId, aborted: event.aborted === true });
      turnId = void 0;
    });
  };
}
var extension_default = createQiyanExtension();
export {
  SETTLED_ENTRY,
  STEER_ENTRY,
  TURN_MARKER,
  createQiyanExtension,
  extension_default as default
};
