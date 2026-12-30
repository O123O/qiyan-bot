import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, basename, isAbsolute, join, relative, resolve } from "node:path";
import type { FileTarget } from "../webui/web-files.ts";
import { remotePreview } from "../webui/web-remote.ts";
import type { WebServerOptions } from "../webui/web-server.ts";

async function canonical(path: string) {
  return realpath(path).catch(() => resolve(path));
}

async function localBytes(deps: WebServerOptions, root: string, rel: string, limit: number, upload: boolean) {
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
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino || await realpath(file) !== file) return;
    const data = Buffer.alloc(Math.min(info.size, limit));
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

export async function filePreview(deps: WebServerOptions, nickname: string | undefined, path: string, download = false) {
  if (/^[a-z][a-z0-9+.-]*:|^\/\/|[\\\p{Cc}\p{Cf}]/iu.test(path) || path.split("/").includes("..")) return;
  const target = previewTarget(deps, nickname, path);
  if (!target || !isAbsolute(target.projectDir) || resolve(target.projectDir) === "/") return;
  const root = target.projectDir;
  const rel = relative(root, resolve(root, path));
  if (!rel || rel.split("/").some((part) => part.startsWith(".")) ||
      /(?:^|\/)(?:id_(?:rsa|ed25519|dsa|ecdsa)|credentials|google-services\.json|linked-devices\.json)$|\.(?:key|p12|pfx|jks|pem)$/i.test(rel)) return;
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
