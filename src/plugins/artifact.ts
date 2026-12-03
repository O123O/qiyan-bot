import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../core/errors.ts";

// Plugin builds, addressed by content.
//
// They live under `dataDir`, never under NFS `/home`: the known lock-latency stalls there are
// measured in tens of milliseconds per operation, and a swap reads an artifact on a path where a
// stall is indistinguishable from a hung plugin.
export class PluginArtifactStore {
  constructor(private readonly root: string) {}

  private path(digest: string): string {
    // The digest is the file name, so a corrupted or substituted build cannot answer to the name
    // of a reviewed one.
    return join(this.root, `${digest.replace("sha256:", "")}.mjs`);
  }

  async publish(sourcePath: string): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const digest = await digestFile(sourcePath);
    const target = this.path(digest);
    // Content-addressed, so an artifact that is already published is already correct.
    if (await exists(target)) return digest;
    await rename(sourcePath, target);
    return digest;
  }

  async resolve(digest: string): Promise<string> {
    const target = this.path(digest);
    if (!await exists(target)) {
      // The one failure a rollback cannot survive, so it is named rather than left to an ENOENT
      // from a spawn several layers down.
      throw new AppError("CONFIGURATION_ERROR", `plugin build ${digest} is not on disk`);
    }
    return target;
  }

  async has(digest: string): Promise<boolean> {
    return exists(this.path(digest));
  }
}

export async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return `sha256:${hash.digest("hex")}`;
}

async function exists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch { return false; }
}
