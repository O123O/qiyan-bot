#!/usr/bin/env node
// A scripted stand-in for `pi --mode rpc`, speaking just enough of the protocol for QiYan's tests.
// Behaviour is chosen by the prompt text, so a test reads as what it sends.
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionId = flag("--session-id") ?? "fake-session";
let model = { provider: "fake", id: "model-a", contextWindow: 1000, reasoning: true, thinkingLevelMap: { off: null, low: "low", high: "high" } };
let thinkingLevel = "low";
let streaming = false;
const dialogs = new Map();
let entrySeq = 0;
const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (cmd, data, success = true, error) => out({ id: cmd.id, type: "response", command: cmd.type, success, ...(success ? (data === undefined ? {} : { data }) : { error }) });
process.stderr.write("fake-pi started\n");

function assistant(text, stopReason = "stop", errorMessage) {
  return { role: "assistant", content: [{ type: "text", text }], usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17 }, stopReason, ...(errorMessage ? { errorMessage } : {}), timestamp: Date.now() };
}

async function run(message) {
  streaming = true;
  out({ type: "agent_start" });
  out({ type: "message_start", message: { role: "user", content: message } });
  out({ type: "message_end", message: { role: "user", content: message } });
  if (message === "dialog") {
    const id = "dlg-1";
    out({ type: "extension_ui_request", id, method: "confirm", title: "Allow?", message: "really" });
    const answer = await new Promise((resolve) => dialogs.set(id, resolve));
    message = `dialog answered ${JSON.stringify(answer)}`;
  }
  const text = message === "unicode" ? "a b" : `echo: ${message}`;
  out({ type: "message_start", message: assistant("") });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  out({ type: "message_end", message: assistant(text) });
  out({ type: "agent_end", messages: [] });
  streaming = false;
  out({ type: "agent_settled", aborted: false });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));

function handle(cmd) {
  switch (cmd.type) {
    case "get_state":
      return respond(cmd, { model, thinkingLevel, isStreaming: streaming, sessionId, sessionFile: `/tmp/${sessionId}.jsonl`, messageCount: 0 });
    case "set_model":
      model = { ...model, provider: cmd.provider, id: cmd.modelId };
      return respond(cmd, model);
    case "set_thinking_level":
      thinkingLevel = cmd.level;
      return respond(cmd);
    case "extension_ui_response": {
      const resolve = dialogs.get(cmd.id);
      dialogs.delete(cmd.id);
      return resolve?.(cmd);
    }
    case "prompt": {
      const message = cmd.message;
      if (message === "hang") return;
      if (message === "die") process.exit(3);
      // Its last records written, then gone at once: they reach the parent after (or with) its exit.
      if (message === "last-words") {
        out({ type: "agent_settled", aborted: false });
        respond(cmd, { disposition: "started" });
        process.exit(4);
      }
      if (message === "refuse") return respond(cmd, undefined, false, "nope");
      if (message.startsWith("/")) {
        const [name, ...rest] = message.slice(1).split(" ");
        out({ type: "entry_appended", entry: { type: "custom", customType: `cmd.${name}`, data: { args: rest.join(" ") }, id: `e${++entrySeq}`, parentId: null, timestamp: new Date().toISOString() } });
        return respond(cmd, { disposition: "handled" });
      }
      if (streaming) return respond(cmd, undefined, false, "Agent is already processing");
      respond(cmd, { disposition: "started" });
      void run(message);
      return;
    }
    default:
      return respond(cmd, undefined, false, `Unknown command: ${cmd.type}`);
  }
}
