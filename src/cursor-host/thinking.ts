// Cursor sends both self-contained Markdown summaries and streams of fragments.
// An empty string closes a streamed block. A space can be a whole fragment.
// Keep the accumulator local to one SDK run, including when a turn resumes.
export class CursorThinking {
  private text = "";
  private started: number | undefined;
  private lastUpdate = 0;
  private shown = "";

  constructor(
    private readonly mode: "live" | "trace",
    private readonly publish: (text: string, atMs: number | undefined) => void,
  ) {}

  push(event: { type?: unknown; text?: unknown; thinking_duration_ms?: unknown }, atMs?: number): void {
    if (event.type !== "thinking") {
      if (event.type === "assistant" || event.type === "tool_call" || event.type === "user" ||
          event.type === "summary" || event.type === "result") this.finish();
      return;
    }
    const part = event.text;
    if (typeof part !== "string" || !part) {
      this.finish();
      return;
    }
    // Some models send consecutive titled summaries with no intervening end marker.
    const titled = /^\s*\*\*[^*\n]+\*\*(?:\s|$)/u.test(part);
    if (titled) this.finish();
    if (!this.text) {
      this.started = atMs;
      this.lastUpdate = atMs ?? 0;
    }
    if (this.mode === "trace") this.text += part;
    else {
      // Bound live state and publish at most twice a second during a long stream.
      // A short burst needs just the final update. No per-token timers.
      this.text += part.slice(0, 2048 - this.text.length);
      if (titled || (this.text.length >= 32 && atMs !== undefined && atMs - this.lastUpdate >= 500)) {
        this.show();
        this.lastUpdate = atMs ?? 0;
      }
    }
    if (typeof event.thinking_duration_ms === "number") this.finish();
  }

  finish(): void {
    if (!this.text) return;
    this.show();
    this.text = "";
    this.shown = "";
  }

  private show(): void {
    // A live preview can end between the two halves of an emoji.
    const text = this.text.replace(/[\uD800-\uDBFF]$/u, "").trim();
    if (text && text !== this.shown) {
      this.shown = text;
      this.publish(text, this.started);
    }
  }
}
