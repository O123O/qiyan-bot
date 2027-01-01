import { startMobileHttps, type MobileHttps } from "./mobile-https.ts";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import {firebaseSender,type PushSender} from "../client-api/push.ts";
import { DeviceAuth } from "../client-api/devices.ts";
import { previewKind, previewTarget } from "../client-api/file-preview.ts";
import { ClientApi } from "../client-api/server.ts";
import { APP_VERSION } from "../version.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import type { OperationalEvent } from "../core/operational-log.ts";
import type { WebBus } from "./web-bus.ts";
import { assistantTranscript, sessionSnapshot, type WebReadsDeps } from "./web-reads.ts";
import { WorkerHistoryError, createWorkerHistoryReader, type WorkerHistoryReader, mappingCurrent } from "./worker-history-reader.ts";
import { browse, browseReadablePath, confine, createEntry, resolvePath, uploadConfinedFile, uploadReadableFile, type FileTarget, type WebFilesDeps } from "./web-files.ts";
import { cleanupUploads, storeUpload, type WebUploadsConfig } from "./web-uploads.ts";
import { runCommand } from "./web-exec.ts";
import { discoverRepos, gitCommit, gitDiff, gitStage, gitStatus, gitUnstage } from "./web-git.ts";
import { remoteBrowse, remoteCreateEntry, remoteDiscover, remoteGitCommit, remoteGitDiff, remoteGitStage, remoteGitStatus, remoteGitUnstage, remoteReadStream, remoteRunCommand, remoteUploadFile, type RemoteDeps } from "./web-remote.ts";
import type { WebGoalControlInput, WebGoalControlResult } from "./web-goal-control.ts";
import { describeAttemptFailure } from "../core/errors.ts";

const AUTH_COOKIE = "qiyan_web_token";
// A previewed HTML/SVG document opened in its own tab. A bare `sandbox` is the FULLY restrictive
// sandbox: no scripts, and no top-level navigation either, so a report's own links go dead and its
// scripts never run. That is not a preview, it is a screenshot — and the file reads as broken
// everywhere except after a manual download, which is the one place it is least useful.
//
// What stays revoked is the one that matters: `allow-same-origin` is deliberately absent, so the
// document lands in an OPAQUE origin. The auth cookie is HttpOnly and belongs to the real origin,
// so the document can neither read it nor have it attached; a call to /api/* from here is
// cross-origin and uncredentialed, and CORS blocks reading the reply. These files are written by
// workers, sometimes out of data the worker did not author, so the preview is treated as hostile.
//
// `allow-top-navigation-by-user-activation` rather than the unqualified form: a click still
// follows a link, while a script cannot silently redirect the tab somewhere else. Treat that as
// a courtesy, not a control -- the page supplies its own links, and an invisible full-page
// overlay turns any click into activation.
//
// `allow-popups-to-escape-sandbox` is the one flag with a precondition OUTSIDE this constant: a
// window it opens runs unsandboxed at the real origin, which is harmless only while no route
// serves attacker-authored HTML without these guards. Every path that can (conversation previews and /api/raw, local,
// remote and empty-file) applies them, and unknown types are octet-stream + nosniff. A future
// "just serve this file as HTML" shortcut would turn that flag into a full compromise, so it is
// named here as a dependency rather than left to be rediscovered.
const PREVIEW_SANDBOX = [
  "sandbox", "allow-scripts", "allow-forms", "allow-modals",
  "allow-popups", "allow-popups-to-escape-sandbox", "allow-downloads",
  "allow-top-navigation-by-user-activation",
].join(" ");
const NICKNAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MAX_WS_INPUT_BYTES = 4 * 1024;
const MAX_GOAL_OBJECTIVE_CODE_UNITS = 16_000;
// Browser-native types are streamed raw (Content-Type set) so a new tab renders them; everything
// else is served as JSON text via the preview endpoints. Unknown types download as octet-stream.
const RAW_CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".bmp": "image/bmp", ".svg": "image/svg+xml", ".webp": "image/webp", ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".csv": "text/csv; charset=utf-8",
};

// Whether this content type is rendered as a document the browser will execute, rather than as
// bytes. Only these two need the sandbox, and only these two can read their own URL.
function isPreviewDocument(contentType: string): boolean {
  return contentType.startsWith("text/html") || contentType === "image/svg+xml";
}

// The same question asked of a path, before the file is opened — used to decide whether ?token=
// has to be stripped from the URL the document will be able to read.
function isPreviewDocumentPath(path: string): boolean {
  const contentType = RAW_CONTENT_TYPES[extname(path).toLowerCase()];
  return contentType !== undefined && isPreviewDocument(contentType);
}

// The headers that make an executable preview safe, in one place so the local, remote and
// empty-file paths cannot drift apart. Empty for anything that is not a document.
function previewGuards(contentType: string): Record<string, string> {
  if (!isPreviewDocument(contentType)) return {};
  // `referrer-policy` here governs what this document sends onward. It does NOT control the
  // referrer it RECEIVES -- that is decided by whoever opened it, which is why the client opens
  // previews with `noreferrer` and the app page is served `no-referrer` too. All three are needed.
  return { "content-security-policy": PREVIEW_SANDBOX, "referrer-policy": "no-referrer" };
}

// Stream a resolved file with a best-effort Content-Type so the browser can render/read it inline
// (or download it, when `download` is set).
async function serveRaw(response: ServerResponse, target: string | undefined, download = false): Promise<void> {
  const info = target ? await stat(target).catch(() => undefined) : undefined;
  if (!target || !info?.isFile()) { response.writeHead(404, { "content-type": "text/plain" }); response.end("not found"); return; }
  const contentType = RAW_CONTENT_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
  // Strip CR/LF (header injection) as well as quotes/backslash — a preview may now open any path, so a
  // file whose name contains a newline must not reach writeHead (Node throws ERR_INVALID_CHAR). Matches
  // serveRemoteRaw's sanitizer.
  const disposition = download ? `attachment; filename="${(target.split("/").pop() || "download").replace(/[\r\n"\\]/g, "_")}"` : "inline";
  const headers: Record<string, string> = {
    "content-type": contentType, "content-length": String(info.size),
    "content-disposition": disposition, "x-content-type-options": "nosniff",
  };
  response.writeHead(200, { ...headers, ...previewGuards(contentType) });
  const file = createReadStream(target);
  file.on("error", () => response.destroy());
  response.once("close", () => file.destroy());
  file.pipe(response);
}

const MAX_REMOTE_STREAM = 64 * 1024 * 1024;
// Stream a remote file (ssh) to the HTTP response with backpressure; kill the ssh child on client
// disconnect (which SIGPIPEs the remote `cat`), cap the bytes, and 404 if the confinement guard fails.
// All response writes happen inside child/stream event listeners, so they're guarded (headersSent +
// try/catch) — an uncaught throw here would crash the whole process (handle().catch can't reach it).
async function serveRemoteRaw(response: ServerResponse, remote: RemoteDeps, host: string, root: string, path: string, download: boolean): Promise<void> {
  const child = await remoteReadStream(remote, host, root, path);
  const contentType = RAW_CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  let started = false, finished = false, size = 0;
  const killChild = (): void => { try { child.kill("SIGKILL"); } catch { /* gone */ } };
  const safeHead = (status: number, headers: Record<string, string>): boolean => {
    if (response.headersSent) return false;
    try { response.writeHead(status, headers); return true; } catch { return false; }
  };
  const finish = (body?: string): void => { if (finished) return; finished = true; try { response.end(body); } catch { /* already ended */ } };
  // Sanitize the download filename — strip CR/LF (header injection) and quotes/backslash.
  const name = (path.split("/").pop() || "download").replace(/[\r\n"\\]/g, "_");
  const headers: Record<string, string> = { "content-type": contentType, "content-disposition": download ? `attachment; filename="${name}"` : "inline", "x-content-type-options": "nosniff", ...previewGuards(contentType) };
  // Once headers have been sent, a clean end would turn a failed SSH read
  // into a successful partial download. Abort the transport instead.
  const abort = () => { finished = true; killChild(); response.destroy(); };
  child.stderr.resume();
  child.stdout.on("error", abort);
  response.on("close", killChild);
  child.stdout.on("data", (chunk: Buffer) => {
    if (finished) return;
    if (!started) {
      started = true;
      if (!safeHead(200, headers)) { killChild(); finish(); return; }
    }
    size += chunk.length;
    if (size > MAX_REMOTE_STREAM) { abort(); return; }
    if (!response.write(chunk)) { child.stdout.pause(); response.once("drain", () => child.stdout.resume()); }
  });
  child.on("close", (code) => {
    if (finished) return;
    if (started) { if (code === 0) finish(); else abort(); return; }
    // Empty file. The body is zero bytes so nothing can execute, but it is served with the same
    // guards as any other preview rather than a bare content-type: a header set only on the
    // non-empty path is a header someone will later assume is always there.
    if (code === 0) { safeHead(200, headers); finish(); }
    else { finish(safeHead(404, { "content-type": "text/plain" }) ? "not found" : undefined); } // guard fail / ssh down
  });
  child.on("error", () => {
    if (finished) return;
    if (started) { abort(); return; }
    safeHead(502, { "content-type": "text/plain" });
    finish();
  });
  if (response.destroyed) abort();
}
// Owner file access is OS-scoped, including paths outside a worker project.
// A missing remote transport must never turn a remote path into a local read.
async function serveOwnerPreview(response: ServerResponse, options: WebServerOptions, url: URL,
  session: string | undefined, path: string): Promise<void> {
  response.setHeader("cache-control", "no-store");
  const target = previewTarget(options, session, path);
  const download = url.searchParams.get("download") === "1";
  const local = resolvePath(target?.projectDir, path);
  const name = target?.transport === "remote" ? path : local ?? path;
  // A script in an HTML or SVG preview can read its own URL. Trade query
  // credentials for the HttpOnly cookie before serving any such document.
  if (url.searchParams.has("token") && isPreviewDocumentPath(name) && !download) {
    const clean = new URL(url);
    clean.searchParams.delete("token");
    response.writeHead(302, { location: `${clean.pathname}${clean.search}`, "referrer-policy": "no-referrer" });
    response.end();
    return;
  }
  response.setHeader("x-qiyan-kind", previewKind(name));
  response.setHeader("x-qiyan-truncated", "0");
  if (target?.transport === "remote") {
    const remote = options.remote?.();
    if (!remote || !target.host) { response.writeHead(404); response.end("not found"); return; }
    await serveRemoteRaw(response, remote, target.host, target.projectDir, path, download);
    return;
  }
  await serveRaw(response, session && !target ? undefined : local, download);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png",
};

export interface WebInterruptResult { ok: boolean; stale?: boolean; error?: string }

export interface WebServerOptions {
  host: string;
  port: number;
  token: string;
  deviceFile?: string;
  mobileHome?: string;
  push?: PushSender;
  pushKeyPath?: string;
  pushAndroidPath?: string;
  pushProject?: string;
  staticDir: string;
  bus: WebBus;
  reads: WebReadsDeps;
  files: WebFilesDeps;
  uploads?: WebUploadsConfig;
  // ssh access for remote-worker files (reuses the user's ControlMaster). A PROVIDER, not a value: the
  // ssh runtime root is only known after startup, so it must be resolved per request, not at wiring time.
  remote?: () => RemoteDeps | undefined;
  submitInput(text: string, target: string | undefined, clientInputId?: string, echoInAssistant?: boolean): Promise<{ ok: boolean; error?: string; clientUserMessageId?: string }>;
  controlGoal(input: WebGoalControlInput): Promise<WebGoalControlResult>;
  // A supplied turn ID must still match at dispatch. An unguarded worker stop can also
  // stop background work when there is no running turn. Queued input always survives.
  interruptAssistant?(expectedTurnId?: string): Promise<WebInterruptResult>;
  interruptSession(nickname: string, expectedTurnId?: string): Promise<WebInterruptResult>;
  openGoalAdmission(): void;
  closeGoalAdmission(): void;
  waitForGoalControls(): Promise<void>;
  report(event: OperationalEvent): void;
}

export interface WebServer {
  start(): Promise<{ url: string }>;
  stop(): Promise<void>;
}

// Parse ?limit= (1..50, default 20) and an optional ?before= millis cursor for scroll-up paging.
function pageParams(url: URL): { limit: number; before: number | undefined } {
  const rawLimit = Number(url.searchParams.get("limit") ?? "20");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.trunc(rawLimit))) : 20;
  const rawBefore = url.searchParams.get("before");
  const before = rawBefore !== null && Number.isFinite(Number(rawBefore)) ? Number(rawBefore) : undefined;
  return { limit, before };
}

// Read a small JSON request body (capped); undefined on invalid JSON or overflow.
async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let raw = "";
  for await (const chunk of request) { raw += chunk; if (raw.length > 256 * 1024) return undefined; }
  try { return raw ? JSON.parse(raw) : {}; } catch { return undefined; }
}

async function readBytes(request: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) { request.resume(); return undefined; }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) { request.resume(); return undefined; }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

function parseGoalControl(nickname: string, body: Record<string, unknown>): WebGoalControlInput | undefined {
  if (Array.isArray(body)) return undefined;
  const requestId = body.requestId;
  const action = body.action;
  if (typeof requestId !== "string" || !UUID.test(requestId)
    || (action !== "set" && action !== "pause" && action !== "resume" && action !== "cancel")) return undefined;
  const expected = action === "set" ? ["action", "objective", "requestId"] : ["action", "requestId"];
  if (Object.keys(body).sort().join("\0") !== expected.join("\0")) return undefined;
  if (action === "set") {
    if (typeof body.objective !== "string") return undefined;
    const objective = body.objective.trim();
    if (!objective || objective.length > MAX_GOAL_OBJECTIVE_CODE_UNITS) return undefined;
    return { requestId, nickname, action, objective };
  }
  return { requestId, nickname, action };
}

function tokenValid(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function tokenFromRequest(request: IncomingMessage, url: URL): string | undefined {
  const auth = request.headers.authorization;
  if (auth !== undefined) return /^Bearer +([^ ]+)$/i.exec(auth)?.[1];
  const query = url.searchParams.get("token");
  if (query) return query;
  const cookie = request.headers.cookie;
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === AUTH_COOKIE) { try { return decodeURIComponent(rest.join("=")); } catch { return undefined; } }
  }
  return undefined;
}

export function createWebServer(options: WebServerOptions): WebServer {
  let push = options.push;
  if (options.pushKeyPath) {
    try { push = firebaseSender(options.pushKeyPath, options.pushProject, options.pushAndroidPath); }
    catch { options.report({level:"warn", code:"background_task_failed", component:"client_api",reason:"push_configuration"}); }
  }
  const devices = options.deviceFile ? new DeviceAuth(options.deviceFile,Date.now,push) : undefined;
  const api = new ClientApi(options,devices);
  const host = options.host; // WEB_HOST/--host directly; a non-loopback bind prints the warning below
  // Recreated on each start() (and closed+cleared on stop()) so the handle is re-startable for the
  // manual web-UI toggle — a closed ws.Server rejects later handleUpgrade calls.
  let wss: WebSocketServer | undefined;
  let server: Server | undefined;
  let mobile: MobileHttps | undefined;
  let unsubscribeSessions: (() => void) | undefined;
  let uploadSweep: ReturnType<typeof setInterval> | undefined;
  let lastSessions = "";
  let historyReader: WorkerHistoryReader | undefined;
  // Subscriptions with a trace read in flight. See the route for why it is one at a time.
  const traceReads = new Set<string>();

  const streamIdentity = (nickname: string) => {
    if (nickname === "assistant") {
      const session = options.reads.assistantSession();
      return { endpointId: session.endpoint, threadId: options.reads.registrySnapshot().assistant.thread_id, mappingId: session.mappingId };
    }
    const session = options.reads.registrySnapshot().sessions[nickname];
    return session ? { endpointId: session.endpoint, threadId: session.thread_id, mappingId: session.mapping_id } : undefined;
  };

  const publishSessions = (socket?: WebSocket): void => {
    if (!socket && options.bus.size === 0) return;
    try {
      const snapshot = sessionSnapshot(options.reads);
      const serialized = JSON.stringify(snapshot);
      if (socket) options.bus.send(socket, { type: "sessions", serverVersion: APP_VERSION, presence: true, ...snapshot, at: Date.now() });
      else if (serialized !== lastSessions) {
        lastSessions = serialized;
        options.bus.broadcast({ type: "sessions", serverVersion: APP_VERSION, presence: true, ...snapshot, at: Date.now() });
      }
    } catch (error) { options.report({ level: "warn", code: "background_task_failed", component: "web_ui", reason: describeAttemptFailure(error).token }); }
  };

  const json = (response: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(payload);
  };

  // The Web UI is one inlined 2.4 MB bundle, and it was re-read from disk and re-sent whole on
  // every request: no compression, no validator, no reuse. On an NFS home that cold read cost
  // seconds, and because it is also the SPA fallback, any route-like path paid it -- while the
  // read and the send blocked the event loop, so every API call queued behind a page load and
  // the whole UI felt stalled. Held in memory, revalidated by mtime+size, and compressed once.
  const staticCache = new Map<string, { stamp: string; etag: string; body: Buffer; type: string; gzipped?: Buffer }>();
  const gzipAsync = promisify(gzip);
  const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|xml)|image\/svg)/u;

  const loadStatic = async (full: string): Promise<{ etag: string; body: Buffer; type: string; gzipped?: Buffer } | undefined> => {
    const info = await stat(full).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    // mtime+size is the same identity the clean-shutdown marker uses; a rebuilt asset changes
    // both, and an unchanged one never pays the read again.
    const stamp = `${info.size}:${info.mtimeMs}`;
    const cached = staticCache.get(full);
    if (cached?.stamp === stamp) return cached;
    const body = await readFile(full);
    const type = CONTENT_TYPES[extname(full)] ?? "application/octet-stream";
    // Compressed once per build, not once per request: gzip on a 2.4 MB buffer is far too slow
    // to run on the request path of a single-threaded server.
    const gzipped = COMPRESSIBLE.test(type) && body.byteLength >= 1024
      ? await gzipAsync(body).catch(() => undefined)
      : undefined;
    const entry = { stamp, etag: `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`, body, type, ...(gzipped ? { gzipped } : {}) };
    staticCache.set(full, entry);
    return entry;
  };

  const serveStatic = async (response: ServerResponse, pathname: string, request?: IncomingMessage): Promise<void> => {
    // Confine to the static dir; a normalized path that escapes it falls back to index.html (SPA).
    const relative = normalize(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
    const candidate = relative.startsWith("..") ? "index.html" : relative;
    // Only fall back to the SPA for route-like paths (no file extension). A path with an extension that
    // isn't a real static asset 404s rather than returning index.html — otherwise a stray navigation to
    // e.g. /home/…/notes.md would render the chat page in a new tab.
    const candidates = extname(candidate) ? [candidate] : [candidate, "index.html"];
    for (const file of candidates) {
      const full = join(options.staticDir, file);
      try {
        const asset = await loadStatic(full);
        if (!asset) continue;
        // A reload then costs one conditional request instead of the whole bundle again.
        // The referrer policy is repeated here because a browser updates a STORED response's
        // headers from the 304. Omit it and a client whose cached bundle still matches by etag
        // (which is size-mtime, so a server-only change can leave it untouched) would keep a
        // stored copy with no policy, and start leaking ?token= in referrers again.
        if (request?.headers["if-none-match"] === asset.etag) {
          response.writeHead(304, { etag: asset.etag, "cache-control": "no-cache", "referrer-policy": "no-referrer" });
          response.end();
          return;
        }
        const accepts = String(request?.headers["accept-encoding"] ?? "").includes("gzip");
        const send = accepts && asset.gzipped ? asset.gzipped : asset.body;
        response.writeHead(200, {
          "content-type": asset.type,
          "content-length": send.byteLength,
          etag: asset.etag,
          // Revalidate every time rather than caching by age: the asset is replaced by a
          // deploy, and a stale UI against a new backend is its own class of bug report.
          "cache-control": "no-cache",
          // This document's URL can carry ?token=, and it is the one that opens previews, which
          // now run scripts. Without this the browser would send that full URL as the `Referer`
          // of every navigation it starts, which is where `document.referrer` comes from.
          "referrer-policy": "no-referrer",
          ...(send === asset.gzipped ? { "content-encoding": "gzip", vary: "accept-encoding" } : { vary: "accept-encoding" }),
        });
        response.end(send);
        return;
      } catch { /* try the SPA fallback */ }
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
  };

  const handle = async (request: IncomingMessage, response: ServerResponse, phone: boolean): Promise<void> => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (phone && (url.searchParams.has("token") || url.pathname === "/api/devices")) {
      response.writeHead(403).end();
      return;
    }
    const token = phone ? undefined : tokenFromRequest(request, url);
    const v1 = url.pathname.startsWith("/api/v1/");
    const owner = tokenValid(options.token, token);
    const admin = url.pathname === "/api/devices";
    if (devices && (admin || url.pathname.startsWith("/api/device/"))) {
      response.setHeader("cache-control", "no-store");
      if (admin && !owner) { json(response, 401, { error: "Unauthorized" }); return; }
      if (request.method !== "POST" || request.headers["x-qiyan-device"] !== "1" ||
          (admin && request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")) {
        json(response, 403, { error: "Forbidden" }); return;
      }
      const bytes = await readBytes(request, 4096);
      let body: unknown;
      try { body = JSON.parse(bytes?.toString() ?? ""); }
      catch { json(response, 400, {error:"Invalid request"}); return; }
      const action = admin && body && typeof body === "object" && "action" in body ? body.action : undefined;
      if (mobile && action === "start") {
        if (!mobile.pairing) { json(response, 503, { error: "Mobile HTTPS unavailable" }); return; }
        body = { action, origin: mobile.pairing.origin };
      }
      const result = devices.handle(url.pathname, body, request.headers.authorization);
      if (mobile && result.status === 200 && (action === "list" || action === "start")) {
        const extra = action === "start" ? { certificate: mobile.pairing?.certificate } : { mobileOrigin: mobile.pairing?.origin ?? null };
        json(response, 200, { ...result.data, ...extra });
        return;
      }
      if (url.pathname === "/api/device/push" && result.status === 200) options.bus.observe(() => api.changed());
      json(response, result.status, result.data);
      return;
    }
    const device = devices?.authorize(request.headers.authorization);
    const mobileRoute = url.pathname === "/api/v1/conversations" || url.pathname.startsWith("/api/v1/conversations/") ||
      (request.method === "POST" && url.pathname === "/api/upload");
    if (!owner && !(device && mobileRoute)) {
      if (v1) { json(response, 401, { error: { code: "unauthorized", message: "Invalid access token." } }); return; }
      // A correct ?token= sets the cookie so later same-origin requests (and the WS) authenticate.
      response.writeHead(401, { "content-type": "text/plain" });
      response.end("unauthorized");
      return;
    }
    if (device && device.access === "read" && request.method !== "GET") {
      json(response, 403, {error:{code:"forbidden",message:"This device is read-only."}}); return;
    }
    if (!request.headers.authorization && url.searchParams.has("token")) {
      response.setHeader("set-cookie", `${AUTH_COOKIE}=${encodeURIComponent(options.token)}; HttpOnly; SameSite=Lax; Path=/`);
    }
    if (v1) {
      let body: unknown;
      if (request.method === "POST") {
        const bytes = await readBytes(request, 256 * 1024);
        if (!bytes) { json(response, 413, { error: { code: "too-large", message: "Request exceeds 256 KiB." } }); return; }
        try { body = JSON.parse(bytes.toString() || "{}"); }
        catch { json(response, 400, { error: { code: "invalid", message: "Invalid JSON." } }); return; }
      }
      if (device && !devices?.authorize(request.headers.authorization)) { json(response, 401, {error:{code:"unauthorized",message:"Device session ended."}}); return; }
      const streaming = device && request.method === "GET" && url.pathname.endsWith("/preview") &&
        url.searchParams.get("stream") === "1";
      const controller = streaming ? new AbortController() : undefined;
      if (controller) {
        response.setHeader("cache-control", "no-store, no-transform");
        response.once("close", () => controller.abort());
        response.setTimeout(45_000, () => response.destroy());
        if (response.destroyed) controller.abort();
      }
      const result = await api.http(request.method ?? "", url, body, device?.access ?? "owner", controller && {
        signal: controller.signal,
        async write(kind, size, chunk) {
          controller.signal.throwIfAborted();
          if (!devices?.authorize(request.headers.authorization)) throw new Error("Device session ended");
          if (!response.headersSent) response.writeHead(200, {
            "content-type": "application/octet-stream", "content-length": size,
            "content-disposition": "attachment", "x-content-type-options": "nosniff",
            "x-qiyan-kind": kind, "x-qiyan-truncated": "0", "x-qiyan-stream": "1",
          });
          if (!response.write(chunk)) await once(response, "drain", { signal: controller.signal });
        },
      });
      if ("streamed" in result) { response.end(); return; }
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      if (url.pathname.endsWith("/preview")) {
        response.setHeader("cache-control", "no-store");
        if (device && !devices?.authorize(request.headers.authorization)) {
          json(response, 401, { error: { code: "unauthorized", message: "Device session ended." } });
          return;
        }
      }
      if ("ownerFile" in result) {
        if (!owner) { response.writeHead(403); response.end(); return; }
        await serveOwnerPreview(response, options, url, result.ownerFile.nickname, result.ownerFile.path);
        return;
      }
      if ("preview" in result) {
        const { kind, bytes, truncated } = result.preview;
        const path = url.searchParams.get("path")!;
        // Scoped HTML and SVG are inert UTF-8 source, never executable documents.
        const type = kind === "text" ? "text/plain; charset=utf-8"
          : kind === "file" && /\.html?$/i.test(path) ? "application/octet-stream"
          : RAW_CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
        response.writeHead(200, {
          "content-type": type, "content-length": bytes.length, "x-content-type-options": "nosniff",
          "x-qiyan-kind": kind, "x-qiyan-truncated": truncated ? "1" : "0",
          "content-disposition": url.searchParams.get("download") === "1" ? "attachment" : "inline",
        });
        response.end(bytes);
        return;
      }
      json(response, result.status, result.body);
      return;
    }
    const remote = options.remote?.(); // resolved per request (available after startup)

    if (request.method === "GET" && url.pathname === "/api/sessions") { json(response, 200, sessionSnapshot(options.reads)); return; }
    if (request.method === "GET" && url.pathname === "/api/assistant/messages") {
      const { limit, before } = pageParams(url);
      json(response, 200, assistantTranscript(options.reads, limit, before));
      return;
    }
    // One turn's reasoning trace, on demand.
    //
    // The gate is the SUBSCRIPTION ITSELF, resolved out of the bus for this nickname, not the
    // shape of the id in the query string. An earlier version only ran `UUID.test` on it and
    // consulted `historyReader` for truthiness -- which is a global "has any panel ever
    // subscribed" flag, nothing to do with this worker -- so any well-formed random UUID was
    // accepted and the read ran against a worker nobody was watching.
    //
    // Reading the subscription also settles WHICH worker: the endpoint and thread come from it
    // rather than from the nickname in the path, so a panel holding one worker's subscription
    // cannot pull another's reasoning by changing the URL.
    const trace = /^\/api\/sessions\/([a-z0-9][a-z0-9_-]{0,63})\/trace$/u.exec(url.pathname);
    if (request.method === "GET" && trace) {
      const nickname = trace[1]!;
      const turnId = url.searchParams.get("turnId") ?? "";
      const subscriptionId = url.searchParams.get("subscriptionId") ?? "";
      const subscription = UUID.test(subscriptionId) ? options.bus.subscription(subscriptionId, nickname) : undefined;
      if (!subscription || !mappingCurrent(streamIdentity, subscription)) {
        json(response, 409, { error: "active worker subscription required" });
        return;
      }
      if (!turnId || !options.reads.readWorkerTrace) { json(response, 200, { entries: [] }); return; }
      // One trace read at a time, for the same reason the history reader has a busy guard: the
      // read walks every event of a run through a synchronous SQLite driver on the cursor host's
      // main thread -- the same process running turns -- so letting a handful of clicks fan out
      // into parallel full-run walks would stall the worker, not just the panel.
      if (traceReads.has(subscriptionId)) { json(response, 409, { error: "worker trace read already in progress" }); return; }
      traceReads.add(subscriptionId);
      const abort = new AbortController();
      const cancel = () => { if (!response.writableEnded) abort.abort(); };
      request.once("aborted", cancel);
      response.once("close", cancel);
      try {
        const entries = await options.reads.readWorkerTrace(subscription.endpointId, subscription.threadId, turnId, abort.signal);
        // Checked again on the way out, as the history reader does: the walk is long enough for
        // the panel to have been torn down or the session re-mapped underneath it, and a result
        // is only worth sending while the subscription that asked for it is still the one this
        // worker has.
        if (!options.bus.isSubscriptionCurrent(subscription) || !mappingCurrent(streamIdentity, subscription)) {
          if (!response.writableEnded) json(response, 409, { error: "active worker subscription required" });
        } else if (!response.writableEnded) json(response, 200, { entries });
      } catch (error) {
        if (!response.writableEnded && !abort.signal.aborted) {
          json(response, 503, { error: error instanceof Error ? error.message : "worker trace unavailable" });
        }
      } finally {
        traceReads.delete(subscriptionId);
        request.off("aborted", cancel);
        response.off("close", cancel);
      }
      return;
    }
    const messages = /^\/api\/sessions\/([a-z0-9][a-z0-9_-]{0,63})\/messages$/u.exec(url.pathname);
    if (request.method === "GET" && messages) {
      const { limit } = pageParams(url);
      const before = url.searchParams.get("before") || undefined;
      const nickname = messages[1]!;
      const subscriptionId = url.searchParams.get("subscriptionId") ?? "";
      // A pre-filter, NOT the gate: the real check is one layer down, where the reader resolves
      // the subscription out of the bus, tests `mappingCurrent`, and tests both again after the
      // read. Do not copy this line to a route that has no such reader behind it -- the trace
      // route did, and accepted any well-formed id for months.
      if (!UUID.test(subscriptionId) || !historyReader) { json(response, 409, { error: "active worker subscription required" }); return; }
      const abort = new AbortController();
      const cancel = () => { if (!response.writableEnded) abort.abort(); };
      request.once("aborted", cancel);
      response.once("close", cancel);
      try {
        const result = await historyReader.read(subscriptionId, nickname, limit, before, abort.signal);
        const current = !before && options.bus.subscription(subscriptionId, nickname);
        if (current) api.reconcileBrowserHistory(current, result.messages);
        if (!response.writableEnded) json(response, 200, result);
      } catch (error) {
        if (!response.writableEnded && !abort.signal.aborted) {
          const status = error instanceof WorkerHistoryError && (error.code === "busy" || error.code === "stale") ? 409 : 503;
          json(response, status, { error: error instanceof Error ? error.message : "worker history unavailable" });
        }
      } finally {
        request.off("aborted", cancel);
        response.off("close", cancel);
      }
      return;
    }
    const stop = /^\/api\/sessions\/([a-z0-9][a-z0-9_-]{0,63})\/interrupt$/u.exec(url.pathname);
    if (request.method === "POST" && stop) {
      const result = await options.interruptSession(stop[1]!);
      json(response, result.ok ? 200 : 400, result);
      return;
    }
    const goal = /^\/api\/sessions\/([a-z0-9][a-z0-9_-]{0,63})\/goal$/u.exec(url.pathname);
    if (request.method === "POST" && goal) {
      const body = await readJson(request);
      const input = body ? parseGoalControl(goal[1]!, body) : undefined;
      if (!input) { json(response, 400, { error: "invalid goal command" }); return; }
      const result = await options.controlGoal(input);
      json(response, result.ok ? 200 : 400, result);
      return;
    }
    // Read-only owner filesystem tree. The OS user's read permissions are the boundary; worker
    // browse/write/git routes below retain their project confinement.
    if (request.method === "GET" && url.pathname === "/api/filesystem") {
      if (!options.files.userHome) { json(response, 404, { error: "filesystem browser unavailable" }); return; }
      const result = await browseReadablePath(options.files.userHome, url.searchParams.get("path") ?? "", options.files.maxFileBytes);
      json(response, "error" in result ? 400 : 200, result);
      return;
    }
    if (request.method === "PUT" && url.pathname === "/api/filesystem") {
      if (!options.files.userHome) { json(response, 404, { error: "filesystem browser unavailable" }); return; }
      const path = url.searchParams.get("path") ?? "";
      if (!path) { json(response, 400, { error: "path required" }); return; }
      const bytes = await readBytes(request, options.files.maxFileBytes);
      if (!bytes) { json(response, 413, { error: "file exceeds the size limit" }); return; }
      const result = await uploadReadableFile(options.files.userHome, path, bytes, options.files.maxFileBytes);
      json(response, "error" in result ? 400 : 201, result);
      return;
    }
    // File tree, confined to the session's project — local via fs, remote via ssh.
    const files = /^\/api\/files\/([a-z0-9][a-z0-9_-]{0,63})$/u.exec(url.pathname);
    if (request.method === "GET" && files) {
      const target = options.files.fileTarget(files[1]!);
      const path = url.searchParams.get("path") ?? "";
      if (!target) { json(response, 404, { error: "unknown session" }); return; }
      const result = target.transport === "remote" && target.host && remote
        ? await remoteBrowse(remote, target.host, target.projectDir, path)
        : await browse(options.files, files[1]!, path);
      json(response, "error" in result ? 400 : 200, result);
      return;
    }
    if (request.method === "PUT" && files) {
      const target = options.files.fileTarget(files[1]!);
      const path = url.searchParams.get("path") ?? "";
      if (!target) { json(response, 404, { error: "unknown session" }); return; }
      if (!path) { json(response, 400, { error: "path required" }); return; }
      const bytes = await readBytes(request, options.files.maxFileBytes);
      if (!bytes) { json(response, 413, { error: "file exceeds the size limit" }); return; }
      const result = target.transport === "remote"
        ? target.host && remote
          ? await remoteUploadFile(remote, target.host, target.projectDir, path, bytes)
          : { error: "remote host not connected" }
        : await uploadConfinedFile(options.files, files[1]!, path, bytes);
      json(response, "error" in result ? 400 : 201, result);
      return;
    }
    // Send-file: store the uploaded bytes in the backend upload dir; the client appends the returned
    // path to its message so the assistant/worker reads the file by path.
    if (request.method === "POST" && url.pathname === "/api/upload") {
      if (!options.uploads) { json(response, 501, { error: "uploads are disabled" }); return; }
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += chunk.length; if (size > options.uploads.maxBytes) { json(response, 413, { error: "file exceeds the size limit" }); return; } chunks.push(chunk as Buffer); }
      if (device && !devices?.authorize(request.headers.authorization)) { json(response, 401, { error: "Device session ended." }); return; }
      const result = await storeUpload(options.uploads, url.searchParams.get("name") ?? "file", Buffer.concat(chunks), Date.now());
      json(response, "error" in result ? 400 : 200, result);
      return;
    }
    // Compatibility for tabs that loaded the previous Web UI bundle.
    if (request.method === "GET" && url.pathname === "/api/raw" && owner) {
      await serveOwnerPreview(response, options, url, url.searchParams.get("session") || undefined,
        url.searchParams.get("path") ?? "");
      return;
    }
    // Create a file/folder in a session's project (tree write ops).
    if (request.method === "POST" && url.pathname === "/api/fs") {
      const body = await readJson(request);
      if (!body) { json(response, 400, { error: "invalid json" }); return; }
      const { op, session, path } = body as { op?: string; session?: string; path?: string };
      if ((op !== "mkfile" && op !== "mkdir") || typeof session !== "string" || typeof path !== "string" || !path) { json(response, 400, { error: "op, session, path required" }); return; }
      const target = options.files.fileTarget(session);
      if (!target) { json(response, 404, { error: "unknown session" }); return; }
      const kind = op === "mkdir" ? "dir" : "file";
      const result = target.transport === "remote"
        ? target.host && remote
          ? await remoteCreateEntry(remote, target.host, target.projectDir, path, kind)
          : { error: "remote host not connected" }
        : await createEntry(options.files, session, path, kind);
      json(response, "error" in result ? 400 : 201, result);
      return;
    }
    // Run a one-shot shell command in a session's project dir (the `!` command).
    if (request.method === "POST" && url.pathname === "/api/exec") {
      const body = await readJson(request);
      if (!body) { json(response, 400, { error: "invalid json" }); return; }
      const { session, command } = body as { session?: string; command?: string };
      const target = typeof session === "string" ? options.files.fileTarget(session) : undefined;
      if (!target) { json(response, 400, { error: "unknown session" }); return; }
      if (typeof command !== "string" || !command.trim()) { json(response, 400, { error: "command required" }); return; }
      if (target.transport === "remote" && (!target.host || !remote)) {
        json(response, 400, { error: "remote host not connected" });
        return;
      }
      const execOptions = { maxBytes: 256 * 1024, timeoutMs: 30_000 };
      const result = target.transport === "remote"
        ? await remoteRunCommand(remote!, target.host!, target.projectDir, command, execOptions)
        : await runCommand(target.projectDir, command, execOptions);
      json(response, 200, result);
      return;
    }
    // Git source control. Repos are tracked MANUALLY by the client (a worker's cwd may not be a repo,
    // or may hold several in subdirs), so ops take a `repo` sub-path confined to the session's project.
    // Local: git in a `confine()`d dir. Remote: git over ssh, confined on the remote (web-remote.ts).
    const gitTarget = (session: unknown): FileTarget | undefined => (typeof session === "string" ? options.files.fileTarget(session) : undefined);
    const withLocalRepo = async <T>(t: FileTarget, repo: string, fn: (dir: string) => Promise<T>): Promise<T | { error: string }> => {
      const dir = await confine(t.projectDir, repo || ".");
      return dir ? fn(dir) : { error: "repo not found" };
    };
    if (request.method === "GET" && url.pathname === "/api/git/discover") {
      const t = gitTarget(url.searchParams.get("session"));
      const repos = !t ? [] : t.transport === "remote" && t.host && remote ? await remoteDiscover(remote, t.host, t.projectDir) : await discoverRepos(t.projectDir);
      json(response, 200, { repos });
      return;
    }
    if (request.method === "GET" && (url.pathname === "/api/git/status" || url.pathname === "/api/git/diff")) {
      const t = gitTarget(url.searchParams.get("session"));
      if (!t) { json(response, 400, { error: "repo not found" }); return; }
      const repo = url.searchParams.get("repo") ?? "";
      const gitRemote = t.transport === "remote" && t.host && remote ? remote : undefined;
      if (url.pathname === "/api/git/status") {
        const result = gitRemote ? await remoteGitStatus(gitRemote, t.host!, t.projectDir, repo) : await withLocalRepo(t, repo, (dir) => gitStatus(dir));
        json(response, "error" in result ? 400 : 200, result);
        return;
      }
      const path = url.searchParams.get("path") ?? "", staged = url.searchParams.get("staged") === "1";
      const result = gitRemote ? await remoteGitDiff(gitRemote, t.host!, t.projectDir, repo, path, staged) : await withLocalRepo(t, repo, (dir) => gitDiff(dir, path, staged));
      json(response, "error" in result ? 400 : 200, result);
      return;
    }
    const gitOp = /^\/api\/git\/(stage|unstage|commit)$/u.exec(url.pathname);
    if (request.method === "POST" && gitOp) {
      const body = await readJson(request);
      if (!body) { json(response, 400, { error: "invalid json" }); return; }
      const t = gitTarget(body.session);
      if (!t) { json(response, 400, { error: "repo not found" }); return; }
      const repo = typeof body.repo === "string" ? body.repo : "";
      const gitRemote = t.transport === "remote" && t.host && remote ? remote : undefined;
      const op = gitOp[1];
      const path = typeof body.path === "string" ? body.path : "";
      const message = typeof body.message === "string" ? body.message : "";
      const result = op === "commit"
        ? (gitRemote ? await remoteGitCommit(gitRemote, t.host!, t.projectDir, repo, message) : await withLocalRepo(t, repo, (dir) => gitCommit(dir, message)))
        : !path ? { error: "path required" }
          : gitRemote ? await (op === "stage" ? remoteGitStage : remoteGitUnstage)(gitRemote, t.host!, t.projectDir, repo, path)
            : await withLocalRepo(t, repo, (dir) => (op === "stage" ? gitStage : gitUnstage)(dir, path));
      json(response, "error" in result ? 400 : 200, result);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/input") {
      let raw = "";
      for await (const chunk of request) { raw += chunk; if (raw.length > 256 * 1024) { json(response, 413, { error: "too large" }); return; } }
      let parsed: { text?: unknown; target?: unknown; clientInputId?: unknown; echoInAssistant?: unknown };
      try { parsed = JSON.parse(raw || "{}"); } catch { json(response, 400, { error: "invalid json" }); return; }
      const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      const target = typeof parsed.target === "string" && parsed.target ? parsed.target : undefined;
      const clientInputId = typeof parsed.clientInputId === "string" ? parsed.clientInputId : undefined;
      const echoInAssistant = parsed.echoInAssistant === true;
      if (!text) { json(response, 400, { error: "text is required" }); return; }
      if (target && (!clientInputId || !UUID.test(clientInputId))) { json(response, 400, { error: "valid clientInputId is required for worker input" }); return; }
      if (echoInAssistant && !target) { json(response, 400, { error: "assistant echo requires a worker target" }); return; }
      if (target && !NICKNAME.test(target)) { json(response, 400, { error: "invalid worker nickname" }); return; }
      const result = target
        ? await api.sendInput({ kind: "worker", nickname: target }, clientInputId!, text, echoInAssistant)
        : await options.submitInput(text, target, clientInputId, echoInAssistant);
      json(response, result.ok ? 200 : 400, result);
      return;
    }
    if (request.method === "GET") { await serveStatic(response, url.pathname, request); return; }
    response.writeHead(405, { "content-type": "text/plain" });
    response.end("method not allowed");
  };

  return {
    async start() {
      wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_INPUT_BYTES });
      historyReader = createWorkerHistoryReader({ bus: options.bus, resolveSession: streamIdentity, readTurns: options.reads.readWorkerTurns });
      lastSessions = "";
      options.bus.observer = api;
      unsubscribeSessions = options.reads.onSessionsChanged?.(() => {
        publishSessions();
        try { api.changed(); }
        catch { options.report({ level: "warn", code: "background_task_failed", component: "client_api", reason: "snapshot" }); }
      });
      const serve = (phone: boolean) => (request: IncomingMessage, response: ServerResponse) => {
        void handle(request, response, phone).catch(() => {
          if (response.headersSent) response.destroy();
          else response.writeHead(500).end("error");
        });
      };
      server = createServer(serve(false));
      const upgrade = (phone: boolean) => (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        let url: URL;
        try { url = new URL(request.url ?? "/", "http://localhost"); }
        catch { socket.destroy(); return; }
        if (phone && url.searchParams.has("token")) { socket.destroy(); return; }
        if (url.pathname !== "/ws" || !wss) { socket.destroy(); return; }
        const device = devices?.authorize(request.headers.authorization);
        if (!device && (phone || !tokenValid(options.token, tokenFromRequest(request, url)))) {
          socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          // Legacy tabs require an immediate sessions push. Decide at upgrade so that
          // even a slow native client receives no frames before its hello.
          if (request.headers.authorization || url.searchParams.get("protocol") === "1") {
            if (device) devices?.bind(device, ws);
            api.attach(ws, device?.id);
            return;
          }
          options.bus.add(ws);
          publishSessions(ws);
          ws.on("message", (raw) => handleWorkerCommand(ws, raw));
          const remove = () => {
            api.presence.update(ws, "idle");
            options.bus.remove(ws);
          };
          ws.on("close", remove);
          ws.on("error", remove);
        });
      };
      server.on("upgrade", upgrade(false));
      // Do not mint a loopback invitation while the private identity is being loaded.
      if (options.mobileHome && devices) mobile = { async stop() {} };
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(options.port, host, () => { server!.off("error", reject); resolve(); });
      });
      if (options.mobileHome && devices) {
        const warn = () => options.report({ level: "warn", code: "background_task_failed", component: "web_ui", reason: "mobile_https" });
        try { mobile = await startMobileHttps(options.mobileHome, serve(true), upgrade(true), warn); }
        catch {
          warn();
          mobile = { async stop() {} };
        }
      }
      devices?.start();
      if (push) { try { api.changed(); } catch { /* session reads may still be starting */ } }
      options.openGoalAdmission();
      // Expire uploaded files past their TTL: once now, then periodically.
      if (options.uploads) {
        const sweep = () => void cleanupUploads(options.uploads!, Date.now()).catch(() => {});
        sweep();
        uploadSweep = setInterval(sweep, 6 * 60 * 60 * 1000);
        uploadSweep.unref?.();
      }
      const address = server!.address();
      const boundPort = typeof address === "object" && address ? address.port : options.port;
      // Loud warning: a non-loopback bind exposes a danger-full-access surface on the LAN over
      // plain HTTP — the access token travels in cleartext (URL + cookie) and grants a full shell.
      if (host !== "127.0.0.1") {
        // The sentence here printed as `reason=unknown`, so the one warning about an unauthenticated
        // full-access UI on the LAN said nothing about why. The bound address is already in
        // webui.json; what this line owes the reader is the name of the hazard.
        options.report({ level: "warn", code: "web_ui_lan_exposure", component: "web_ui", reason: "lan_reachable_plain_http" });
        process.stderr.write(`\n*** SECURITY WARNING: QiYan web UI is bound to ${host}:${boundPort} (NOT loopback). This is a danger-full-access surface over plain HTTP; the access token is sniffable on the network. Prefer WEB_HOST=127.0.0.1 + an SSH tunnel. ***\n\n`);
      }
      return { url: `http://${host}:${boundPort}/?token=${options.token}` };
    },
    async stop() {
      options.bus.observer = undefined;
      await mobile?.stop();
      mobile = undefined;
      devices?.stop();
      api.dispose();
      options.closeGoalAdmission();
      unsubscribeSessions?.();
      unsubscribeSessions = undefined;
      lastSessions = "";
      if (uploadSweep) clearInterval(uploadSweep);
      historyReader?.dispose(); historyReader = undefined;
      if (wss) { for (const ws of wss.clients) { try { ws.close(); } catch { /* closing */ } } wss.close(); wss = undefined; }
      await new Promise<void>((resolve) => {
        if (!server) { resolve(); return; }
        server.close(() => resolve());
        // Force-close lingering HTTP keep-alive sockets (a polling browser) so a `web-ui start --port`
        // rebind or shutdown completes promptly instead of waiting out keepAliveTimeout.
        server.closeAllConnections?.();
      });
      await options.waitForGoalControls();
    },
  };

  function subscriptionError(socket: WebSocket, requestId: string, code: string): void {
    options.bus.send(socket, { type: "worker/subscription-error", requestId, code });
  }

  function handleWorkerCommand(socket: WebSocket, raw: unknown): void {
    let command: Record<string, unknown> | undefined;
    try {
      const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      if (Buffer.byteLength(text) > MAX_WS_INPUT_BYTES) { socket.close(1009, "worker command too large"); return; }
      const parsed = JSON.parse(text) as unknown;
      command = parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
    } catch { /* invalid command below */ }
    if (command?.type === "presence" && (command.state === "active" || command.state === "idle" || command.state === "heartbeat")) {
      api.presence.update(socket, command.state);
      return;
    }
    const requestId = typeof command?.requestId === "string" ? command.requestId : "";
    if (!command || !UUID.test(requestId)) { subscriptionError(socket, requestId, "invalid-request"); return; }
    if (command.type === "worker/unsubscribe") {
      options.bus.unsubscribe(socket);
      options.bus.send(socket, { type: "worker/unsubscribed", requestId });
      return;
    }
    const nickname = typeof command.nickname === "string" ? command.nickname : "";
    if (command.type !== "worker/subscribe" || !NICKNAME.test(nickname)) { subscriptionError(socket, requestId, "invalid-request"); return; }
    const resumeSubscriptionId = typeof command.resumeSubscriptionId === "string" ? command.resumeSubscriptionId : undefined;
    const afterSeq = command.afterSeq;
    if ((resumeSubscriptionId === undefined) !== (afterSeq === undefined)
      || (resumeSubscriptionId !== undefined && (!UUID.test(resumeSubscriptionId)
        || !Number.isSafeInteger(afterSeq) || Number(afterSeq) < 0))) {
      subscriptionError(socket, requestId, "invalid-request"); return;
    }
    const session = streamIdentity(nickname);
    if (!session) { options.bus.unsubscribe(socket); subscriptionError(socket, requestId, "unknown-worker"); return; }
    const subscription = options.bus.subscribe(socket, {
      nickname, ...session, requestId,
    }, resumeSubscriptionId ? { subscriptionId: resumeSubscriptionId, afterSeq: Number(afterSeq) } : undefined);
    options.bus.send(socket, {
      type: "worker/subscribed", nickname, requestId,
      subscriptionId: subscription.subscriptionId, mappingId: subscription.mappingId,
      sharedPending: true, resumed: subscription.resumed, replayGap: subscription.replayGap, latestSeq: subscription.latestSeq,
    });
    // After the reply, never before it: the panel drops events for a subscription id it has not
    // been told. Replays what the panel missed, when the buffer still holds it, and the worker's
    // current status line and task counts either way.
    options.bus.replay(subscription.subscriptionId, subscription.resumed ? Number(afterSeq) : 0);
    api.replayPending(subscription);
  }
}
