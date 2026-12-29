import { fixture } from "./fixture-server.ts";
import { WebSocket } from "ws";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
if (!global.gc) throw new Error("Run node --expose-gc --import tsx tests/client-api/memory.ts");
const api = await fixture();
const registry = api.reads.registrySnapshot();
const names = ["mobile", "example", "project", "notes"];
for (const nickname of names)
  registry.sessions[nickname] = { ...registry.sessions.mobile!, mapping_id: nickname, thread_id: nickname };
api.reads.registrySnapshot = () => registry;
async function panel(nickname: string) {
  const ws = new WebSocket(api.base.replace("http", "ws") + "/ws", {
    headers: { Authorization: "Bearer " + api.token },
  });
  await once(ws, "open");
  return new Promise<WebSocket>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (msg) => {
      const event = JSON.parse(String(msg));
      if (event.type === "welcome")
        ws.send(JSON.stringify({ type: "subscribe", conversation: { kind: "worker", nickname } }));
      if (event.type === "reset-end") resolve(ws);
    });
    ws.send(JSON.stringify({ type: "hello", protocol: 1 }));
  });
}
async function measure() {
  await wait(150);
  global.gc!();
  await wait(50);
  global.gc!();
  return process.memoryUsage();
}
const warm = await panel("mobile");
warm.send(JSON.stringify({ type: "unsubscribe" }));
warm.close();
await once(warm, "close");
const baseline = await measure();
const clients = await Promise.all(names.map(panel));
for (let i = 0; i < 800; i++) {
  for (const threadId of names) {
    api.stream.handleNotification("local", "item/completed", {
      threadId,
      turnId: "t",
      item: { type: "agentMessage", id: "item" + i, text: "Sample text ".repeat(85) + i },
    });
  }
  if (!(i % 20)) await wait(4);
}
const after = await measure();
console.log({
  open: clients.filter((c) => c.readyState === 1).length,
  heapMiB: (after.heapUsed - baseline.heapUsed) / 1048576,
  rssMiB: (after.rss - baseline.rss) / 1048576,
});
for (const ws of clients) ws.close();
await api.stop();
