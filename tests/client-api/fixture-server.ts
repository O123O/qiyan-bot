import { WebBus } from "../../src/webui/web-bus.ts";
import { createWebServer } from "../../src/webui/web-server.ts";
import { createWorkerStream } from "../../src/webui/worker-stream.ts";
import type { OwnerConversationMessage, WebReadsDeps } from "../../src/webui/web-reads.ts";
import type { WorkerHistoryMessage } from "../../src/webui/worker-history-reader.ts";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// The production HTTP and WebSocket server with synthetic native records and ingress only.
export async function fixture(
  port = 0,
  token: string = randomUUID(),
  push?: import("../../src/client-api/push.ts").PushSender,
  mobileHome?: string,
) {
  const bus = new WebBus();
  const stream = createWorkerStream({
    bus,
    resolveSession: (nickname) =>
      nickname === "mobile"
        ? { endpointId: worker.endpoint, threadId: worker.thread_id, mappingId: worker.mapping_id }
        : undefined,
  });
  const owner: OwnerConversationMessage[] = [
    { id: "assistant:hello", at: Date.now(), role: "assistant", body: "What should we work on today?" },
  ];
  const history: WorkerHistoryMessage[] = Array.from({ length: 32 }, (_, i) => ({
    id: "a:" + i,
    turnId: "turn-" + i,
    completedAt: Date.now() - (32 - i) * 60000,
    terminalStatus: "completed",
    turnOrder: i,
    itemOrder: 1,
    body: i === 31 ? "The build is green. **32 tests passed.**" : "Build check " + (i + 1),
  }));
  const worker = {
    endpoint: "local",
    thread_id: "thread",
    project_dir: "/project",
    mapping_id: "mapping",
    lifecycle_state: "managed",
  };
  let notify = () => {};
  let goal: { objective: string; status: string } | null = null;
  const calls: string[] = [];
  const reads: WebReadsDeps = {
    readBatch: (run) => run(),
    onSessionsChanged: (fn) => {
      notify = fn;
      return () => {
        notify = () => {};
      };
    },
    registrySnapshot: () => ({ assistant: { ...worker, thread_id: "owner" }, sessions: { mobile: worker } }) as never,
    dashboardSnapshot: () =>
      ({
        sessions: {
          mobile: {
            auto_session_info: { model: { current: "gpt-5" }, reasoning_effort: { current: "high" }, goal },
          },
        },
      }) as never,
    assistantSession: () => ({
      nickname: "assistant",
      mappingId: "q",
      endpoint: "local",
      provider: "codex",
      host: "local",
      projectDir: "",
      lifecycleState: "managed",
      nativeStatus: "idle",
      activeTurnId: null,
      model: null,
      effort: null,
      goal: null,
    }),
    nativeSession: () => ({ availability: "ready", status: "idle", activeTurnId: null }) as never,
    provider: () => "cursor",
    host: () => "local",
    listOwnerConversation: (before, limit, beforeId) =>
      owner
        .filter((row) => before === undefined || row.at < before ||
          (row.at === before && (beforeId === undefined || row.id < beforeId)))
        .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(-limit),
    readWorkerTrace: async () => [{ text: "Checked the build output." }],
    readWorkerTurns: async (_, __, ___, limit, before) => {
      const end = before ? Number(before) : history.length;
      if (!Number.isInteger(end)) throw new Error("cursor is stale");
      const start = Math.max(0, end - limit);
      return {
        messages: history.slice(start, end),
        hasOlder: start > 0,
        ...(start ? { nextCursor: String(start) } : {}),
        openTurnIds: [],
        terminalTurnIds: [],
      };
    },
  };
  const dir = await mkdtemp(join(tmpdir(), "qiyan-fixture-"));
  const project = join(dir, "workspace");
  await mkdir(join(project, "private-data"), { recursive: true });
  await writeFile(join(project, "Notes.md"), "# Release notes\nA project preview.");
  await copyFile("assets/brand/qiyan-logo.png", join(project, "logo.png"));
  await writeFile(join(project, "report.pdf"), samplePdf());
  worker.project_dir = project;
  const server = createWebServer({
    ...(mobileHome ? { mobileHome } : {}),
    deviceFile: join(project, "private-data", "linked-devices.json"),
    pushAndroidPath: join(project, "android-settings.json"),
    ...(push ? { push } : {}),
    uploads: { dir: join(dir, ".qiyan-bot", "data", "web-uploads"), maxBytes: 1024 * 1024, ttlMs: 60000 },
    token,
    port,
    bus,
    reads,
    host: "127.0.0.1",
    staticDir: process.env.QIYAN_TEST_WEBUI_DIR ?? "assets/webui",
    files: {
      fileTarget: (name) => name === "mobile" ? { transport: "local", projectDir: project } : undefined,
      projectDir: (name) => name === "mobile" ? project : undefined,
      maxFileBytes: 8 * 1024 * 1024,
    },
    openGoalAdmission() {},
    closeGoalAdmission() {},
    async waitForGoalControls() {},
    report() {},
    controlGoal: async (input) => {
      calls.push(input.action);
      goal =
        input.action === "set"
          ? { objective: input.objective, status: "active" }
          : input.action === "cancel"
            ? null
            : goal && { ...goal, status: input.action === "pause" ? "paused" : "active" };
      notify();
      return { ok: true };
    },
    interruptSession: async (nickname) => {
      calls.push("stop " + nickname);
      return { ok: true };
    },
    submitInput: async (text, target, id, echo) => {
      calls.push(target ?? "qiyan");
      if (text === "reject") return { ok: false };
      if (!target || echo) owner.push({ id: "web:" + id, role: "you", at: Date.now(), body: text });
      if (!target) {
        const reply = { id: "assistant:" + id, at: Date.now() + 1, body: "Ready to help. " + text };
        owner.push({ ...reply, role: "assistant" });
        setTimeout(() => bus.broadcast({ type: "message", ...reply }), 25);
      } else if (text !== "queue") {
        const turnId = randomUUID();
        setTimeout(() => {
          const emit = (method: string, params: object) =>
            stream.handleNotification("local", method, { threadId: "thread", turnId, ...params });
          emit("item/completed", {
            item: { type: "userMessage", id, clientId: "to:web:" + id, content: [{ type: "text", text }] },
          });
          emit("item/agentMessage/delta", { itemId: turnId, delta: "All " });
          emit("item/agentMessage/delta", { itemId: turnId, delta: "done." });
          emit("item/completed", {
            item: { id: turnId, type: "agentMessage", phase: "final_answer", text: "All done. " + text },
          });
          const common = {
            turnId,
            completedAt: Date.now(),
            terminalStatus: "completed",
            turnOrder: history.length,
          };
          history.push(
            { ...common, itemOrder: 0, role: "you", id: "u:" + id, clientId: "to:web:" + id, body: text },
            { ...common, itemOrder: 1, id: "a:" + turnId, body: "All done. " + text },
          );
          emit("turn/completed", { turn: { id: turnId, status: "completed" } });
        }, text === "delayed steer" ? 5000 : 60);
      }
      return { ok: true };
    },
  });
  const { url } = await server.start();
  return {
    base: new URL(url).origin,
    token,
    calls,
    bus,
    stream,
    reads,
    worker,
    history,
    notify: () => notify(),
    stop: async () => {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

if (import.meta.main) {
  const ports = process.env.QIYAN_TEST_SECOND_SERVER === "1" ? [18765, 18766] : [18765];
  const servers = await Promise.all(ports.map((port) => fixture(port, "fixture-only")));
  const root = servers[0]!.worker.project_dir;
  const padding = "x".repeat(5 * 1024 * 1024);
  await writeFile(join(root, "big-report.htm"), "<!--" + padding + "--><h1>QiYan browser fixture</h1>");
  await writeFile(join(root, "big-report.pdf"), samplePdf(padding));
  await writeFile(join(root, "big-notes.txt"), padding + "end");
  await writeFile(join(root, "big-archive.zip"), Buffer.alloc(5 * 1024 * 1024, 92));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void Promise.all(servers.map((server) => server.stop())));
  }
}

// Two small pages with different content for native PDF rendering tests.
function samplePdf(padding = "") {
  const page = (stream: number) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 440] /Contents ${stream} 0 R >>`;
  const fill = (rgb: string) => {
    const data = `${rgb} rg 20 20 280 400 re f\n`;
    return `<< /Length ${data.length} >>\nstream\n${data}endstream`;
  };
  let pdf = "%PDF-1.4\n" + (padding ? "%" + padding + "\n" : "");
  const entries = ["0000000000 65535 f "];
  for (const part of ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    page(5), page(6), fill("0 0.2 0.4"), fill("0.9 0.3 0.1")]) {
    entries.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += `${entries.length - 1} 0 obj\n${part}\nendobj\n`;
  }
  return pdf + `xref\n0 7\n${entries.join("\n")}\ntrailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}
