// Newline-delimited JSON, the same idiom the Claude host speaks (`claude-host/protocol.ts`).
//
// Deliberately a second small copy rather than a shared import: `qiyan-claude-host` is bundled as
// its own artifact and installed on remote machines, so importing the plugin harness from it
// would pull the harness into that bundle for the sake of twelve lines.
export interface PluginFrame {
  // Correlates a result or error with the request that asked for it. Absent on events and on the
  // handshake, which are unsolicited by construction.
  id?: number;
  request?: { method: string; params?: readonly unknown[] };
  result?: unknown;
  error?: { code: string; message: string };
  event?: { type: string; [key: string]: unknown };
  // The first frame a plugin sends, before anything else, ever.
  manifest?: unknown;
}

export function encodeFrame(frame: PluginFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

export function decodeFrames(buffer: string): { frames: PluginFrame[]; rest: string } {
  const frames: PluginFrame[] = [];
  let rest = buffer;
  let index: number;
  while ((index = rest.indexOf("\n")) >= 0) {
    const line = rest.slice(0, index).trim();
    rest = rest.slice(index + 1);
    if (!line) continue;
    try { frames.push(JSON.parse(line) as PluginFrame); }
    catch { /* a partial or corrupt line is dropped; the stream stays framed */ }
  }
  return { frames, rest };
}
