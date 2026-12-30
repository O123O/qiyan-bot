import type { WebSocket } from "ws";
import type { Delivery } from "./protocol.ts";
import type { WorkerChatEvent } from "../webui/worker-stream.ts";

type Activity = {
  until: number;
  order: number;
  device: string | undefined;
  conversation: string | undefined;
};

// Orders change only on interaction. A heartbeat from a tab left open on a
// desktop must never take ownership back from a phone.
export class Presence {
  private order = 0;
  private web = 0;
  private phones = new Map<string, number>();
  private active = new Map<WebSocket, Activity>();

  update(socket: WebSocket, state: "active" | "heartbeat" | "idle", device?: string, conversation?: string) {
    if (state === "idle") {
      this.active.delete(socket);
      return;
    }
    let order = this.active.get(socket)?.order ?? (device ? 0 : this.web);
    if (state === "active") {
      order = ++this.order;
      if (device) this.phones.set(device, order);
      else this.web = order;
    }
    this.active.set(socket, { until: Date.now() + 35_000, order, device, conversation });
  }

  suppress(device: string, key: string, delivery: Delivery | undefined, urgent: boolean) {
    const mode = delivery?.mode ?? "automatic";
    if (mode === "off") return true;
    if (mode === "always") return false;
    const phone = this.phones.get(device) ?? 0;
    const now = Date.now();
    let webActive = false;
    for (const current of this.active.values()) {
      if (current.until <= now) continue;
      if (current.device === device && current.conversation === key) return true;
      if (!current.device && current.order > phone) webActive = true;
    }
    if (urgent && delivery?.urgent) return false;
    return mode === "phone" ? phone <= this.web : webActive;
  }

  clear() {
    this.active.clear();
    this.phones.clear();
    this.web = 0;
  }
}

type Candidate = { turn: string; preview: string | undefined; idle: boolean; timer?: NodeJS.Timeout };
type Result = (id: string, turn: string, failed: boolean, preview?: string) => void;
const delay = 5000;

function excerpt(text: string) {
  const points = Array.from(
    text
      .slice(0, 4096)
      .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
      .trim(),
  );
  return points.length > 160 ? points.slice(0, 159).join("") + "…" : points.join("");
}

// Worker stream events keep their original timing. Only the separate phone
// alert waits for a settled result, scoped to the current mapping.
export class Results {
  private answers = new Map<string, { turn: string; preview: string | undefined }>();
  private pending = new Map<string, Candidate>();
  private recent = new Map<string, number>();
  constructor(
    private idle: (id: string, verify: boolean) => boolean,
    private deliver: Result,
  ) {}

  private remember(id: string, turn: string, kind: string, ttl = 30 * 60_000) {
    const key = JSON.stringify([id, turn, kind]);
    if ((this.recent.get(key) ?? 0) > Date.now()) return false;
    this.recent.set(key, Date.now() + ttl);
    if (this.recent.size > 512) this.recent.delete(this.recent.keys().next().value!);
    return true;
  }

  blocked(id: string, turn?: string) {
    return this.remember(id, turn ?? "", "blocked", turn ? undefined : 30_000);
  }

  clear(id: string) {
    this.answers.delete(id);
    this.cancel(id);
  }
  private cancel(id: string) {
    clearTimeout(this.pending.get(id)?.timer);
    this.pending.delete(id);
  }
  dispose() {
    this.keep(new Set());
    this.recent.clear();
  }
  keep(ids: Set<string>) {
    for (const id of this.answers.keys()) if (!ids.has(id)) this.clear(id);
    for (const id of this.pending.keys()) {
      if (!ids.has(id)) this.clear(id);
      else this.check(id);
    }
  }

  private check(id: string) {
    const candidate = this.pending.get(id);
    if (!candidate) return;
    const idle = this.idle(id, false);
    if (idle === candidate.idle) return;
    candidate.idle = idle;
    clearTimeout(candidate.timer);
    if (!idle) return;
    candidate.timer = setTimeout(() => {
      if (this.pending.get(id) !== candidate) return;
      try {
        if (!this.idle(id, true)) {
          candidate.idle = false;
          return;
        }
        this.cancel(id);
        if (this.remember(id, candidate.turn, "result")) this.deliver(id, candidate.turn, false, candidate.preview);
      } catch {
        // A failed snapshot must not bring down the server or notify a new mapping.
        this.clear(id);
      }
    }, delay);
    candidate.timer.unref();
  }

  // The list can show a completed reply immediately, even if its alert is delayed or suppressed.
  worker(id: string, event: WorkerChatEvent, previews: boolean): { replyTurn: string } | void {
    if (event.kind === "tasks-updated") return this.check(id);
    if (event.kind === "turn-started" || event.kind === "stream-discontinuity") return this.clear(id);
    const turn = event.turnId;
    if (event.kind !== "turn-completed") {
      if (event.kind === "status-updated") return;
      this.cancel(id);
      if (event.kind === "item-completed" && event.item.type === "agent-message") {
        if (event.item.phase === "final_answer" && event.item.text.trim())
          this.answers.set(id, { turn, preview: previews ? excerpt(event.item.text) : undefined });
        else this.answers.delete(id);
      }
      return;
    }
    if (event.folded) return;
    const answer = this.answers.get(id);
    if (answer?.turn === turn) this.answers.delete(id);
    if (event.status === "failed") {
      this.cancel(id);
      if (this.remember(id, turn, "result")) this.deliver(id, turn, true);
      return;
    }
    if (event.status && event.status !== "completed") {
      if (this.pending.get(id)?.turn === turn) this.cancel(id);
      return;
    }
    // Full terminal items can resolve a previously streamed commentary item.
    // Empty or commentary-only completions have nothing to announce.
    const final = event.final;
    if (final !== undefined ? !final.trim() : answer?.turn !== turn) return;
    this.cancel(id);
    const preview = final !== undefined ? (previews ? excerpt(final) : undefined) : answer?.preview;
    this.pending.set(id, { turn, preview, idle: false });
    this.check(id);
    return { replyTurn: turn };
  }
}
