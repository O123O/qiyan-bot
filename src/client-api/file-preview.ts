import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, basename, isAbsolute, join, relative, resolve } from "node:path";
import type { FileTarget } from "../webui/web-files.ts";
import { remotePreview, remotePreviewStream } from "../webui/web-remote.ts";
import type { WebServerOptions } from "../webui/web-server.ts";

async function canonical(path: string) {
  return realpath(path).catch(() => resolve(path));
}

async function localFile(deps: WebServerOptions, root: string, rel: string, upload: boolean) {
  const base = await realpath(root);
  if (base === "/") return;
  const file = join(base, rel);
  if (await realpath(file) !== file) return;
  // A worker can be rooted above QiYan's own data or configured Firebase files.
  // Only the dedicated, server-named upload route may read from the data tree.
  if (deps.deviceFile && !upload) {
    const data = await canonical(dirname(deps.deviceFile));
    if (file.startsWith(data + "/")) return;
  }
  for (const secret of [deps.pushKeyPath, deps.pushAndroidPath]) {
    if (secret && file === await canonical(secret)) return;
  }
  const before = await stat(file);
  if (!before.isFile()) return;
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let accepted = false;
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino || await realpath(file) !== file) return;
    accepted = true;
    return { fd, size: info.size };
  } finally {
    if (!accepted) await fd.close();
  }
}

async function localBytes(deps: WebServerOptions, root: string, rel: string, limit: number, upload: boolean) {
  const file = await localFile(deps, root, rel, upload);
  if (!file) return;
  const { fd, size } = file;
  try {
    const data = Buffer.alloc(Math.min(size, limit));
    let n = 0;
    while (n < data.length) {
      const { bytesRead } = await fd.read(data, n, data.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    return data.subarray(0, n);
  } finally {
    await fd.close();
  }
}

export function previewTarget(deps: WebServerOptions, nickname: string | undefined, path: string): (FileTarget & { upload?: boolean }) | undefined {
  const uploads = deps.uploads;
  if (uploads && isAbsolute(path) && dirname(path) === resolve(uploads.dir) &&
      /^\d{13}-[a-z0-9]{6}-[a-z0-9._-]+$/i.test(basename(path))) {
    return { transport: "local", projectDir: uploads.dir, upload: true };
  }
  return nickname ? deps.files.fileTarget(nickname) : undefined;
}

export function previewKind(path: string) {
  const image = /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(path);
  return image ? "image" : /\.pdf$/i.test(path) ? "pdf"
    : /\.(?:zip|docx?|xlsx?|pptx?|odt|ods|odp|gz|tar|7z)$/i.test(path) ? "file" : "text";
}

function scopedPath(deps: WebServerOptions, nickname: string | undefined, path: string) {
  if (/^[a-z][a-z0-9+.-]*:|^\/\/|[\\\p{Cc}\p{Cf}]/iu.test(path) || path.split("/").includes("..")) return;
  const target = previewTarget(deps, nickname, path);
  if (!target || !isAbsolute(target.projectDir) || resolve(target.projectDir) === "/") return;
  const root = target.projectDir;
  const rel = relative(root, resolve(root, path));
  if (!rel || rel.split("/").some((part) => part.startsWith(".")) ||
      /(?:^|\/)(?:id_(?:rsa|ed25519|dsa|ecdsa)|credentials|google-services\.json|linked-devices\.json)$|\.(?:key|p8|p12|pfx|jks|keystore|pkcs12|pem)$/i.test(rel)) return;
  return { root, rel, target };
}

export async function filePreview(deps: WebServerOptions, nickname: string | undefined, path: string, download = false) {
  const scoped = scopedPath(deps, nickname, path);
  if (!scoped) return;
  const { root, rel, target } = scoped;
  const kind = previewKind(rel);
  // The browser must receive a complete document. Keep the normal UTF-8 checks.
  const html = download && /\.html?$/i.test(rel);
  const limit = Math.min(deps.files.maxFileBytes, kind === "text" && !html ? 128 * 1024 : 4 * 1024 * 1024);
  const remote = target.transport === "remote" ? deps.remote?.() : undefined;
  const bytes = target.transport === "remote"
    ? remote && target.host ? await remotePreview(remote, target.host, root, rel, limit + 1) : undefined
    : await localBytes(deps, root, rel, limit + 1, !!target.upload);
  if (!bytes) return;
  const truncated = bytes.length > limit;
  if (kind !== "text") {
    if (truncated) return "too-large";
    return { kind, bytes, truncated };
  }
  if (html && truncated) return "too-large";
  if (bytes.includes(0)) return "binary";
  let end = Math.min(bytes.length, limit);
  if (truncated) while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  if (!isUtf8(bytes.subarray(0, end))) return "binary";
  if (html) return { kind: "file" as const, bytes, truncated };
  return { kind: "text" as const, bytes: bytes.subarray(0, end), truncated };
}

export interface DownloadSink {
  signal: AbortSignal;
  write(kind: string, size: number, chunk: Buffer): Promise<void>;
}

async function openStream(deps: WebServerOptions, scoped: NonNullable<ReturnType<typeof scopedPath>>, signal: AbortSignal) {
  const { root, rel, target } = scoped;
  if (target.transport === "remote") {
    const remote = deps.remote?.();
    if (remote && target.host) return remotePreviewStream(remote, target.host, root, rel, signal, deps.files.maxFileBytes);
    return;
  }
  const file = await localFile(deps, root, rel, !!target.upload);
  if (!file) return;
  const { fd, size } = file;
  async function* read() {
    for (let at = 0; at < size;) {
      signal.throwIfAborted();
      const data = Buffer.allocUnsafe(Math.min(size - at, 64 * 1024));
      const { bytesRead } = await fd.read(data, 0, data.length, at);
      if (!bytesRead) throw new Error("Short read");
      at += bytesRead;
      yield data.subarray(0, bytesRead);
    }
  }
  return { size, chunks: read(), close: () => fd.close() };
}

// Hold the last chunk until the exact length, SSH exit and final mapping are
// confirmed. A failed read must never look like a complete download.
export async function streamPreview(
  deps: WebServerOptions, nickname: string | undefined, path: string, sink: DownloadSink, current: () => boolean,
  saveOnly = false,
) {
  const scoped = scopedPath(deps, nickname, path);
  if (!scoped) return;
  const source = await openStream(deps, scoped, sink.signal);
  if (!source) return;
  try {
    const { size, chunks } = source;
    if (!Number.isSafeInteger(size) || size > deps.files.maxFileBytes) return "too-large";
    // An explicit save transfers opaque project bytes as an attachment. It
    // never opts into inline rendering or relaxes the device path checks.
    const kind = saveOnly ? "file" : previewKind(scoped.rel);
    const decoder = kind === "text" ? new TextDecoder("utf-8", { fatal: true }) : undefined;
    const wireKind = /\.html?$/i.test(scoped.rel) ? "file" : kind;
    let total = 0;
    let checkAt = 0;
    let last: Buffer = Buffer.alloc(0);
    for await (const chunk of chunks) {
      sink.signal.throwIfAborted();
      total += chunk.length;
      if (total > size) throw new Error("Unexpected file length");
      if (decoder) {
        if (chunk.includes(0)) return "binary";
        try { decoder.decode(chunk, { stream: true }); } catch { return "binary"; }
      }
      if (Date.now() >= checkAt) {
        if (!current()) return "stale";
        checkAt = Date.now() + 1000;
      }
      if (total === size) last = chunk;
      else await sink.write(wireKind, size, chunk);
    }
    if (total !== size) throw new Error("Incomplete download");
    try { decoder?.decode(); } catch { return "binary"; }
    if (!current()) return "stale";
    await sink.write(wireKind, size, last);
    return "complete";
  } finally {
    await source.close();
  }
}
