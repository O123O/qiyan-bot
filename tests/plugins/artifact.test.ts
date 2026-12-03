import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppError } from "../../src/core/errors.ts";
import { digestFile, PluginArtifactStore } from "../../src/plugins/artifact.ts";

async function workspace(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "qiyan-artifact-"));
}

test("a published build is addressed by its content", async () => {
  const dir = await workspace();
  const store = new PluginArtifactStore(join(dir, "plugins"));
  const source = join(dir, "build.mjs");
  await writeFile(source, "export const value = 1;\n", "utf8");
  const expected = await digestFile(source);

  const digest = await store.publish(source);

  assert.equal(digest, expected);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(await readFile(await store.resolve(digest), "utf8"), "export const value = 1;\n");
});

// Rollback restarts the previous digest (§5 rule 4), so two builds of the same content are the
// same plugin and the earlier one is still there to go back to.
test("publishing the same content twice keeps one build and both digests agree", async () => {
  const dir = await workspace();
  const store = new PluginArtifactStore(join(dir, "plugins"));
  const first = join(dir, "a.mjs");
  const second = join(dir, "b.mjs");
  await writeFile(first, "same\n", "utf8");
  await writeFile(second, "same\n", "utf8");

  assert.equal(await store.publish(first), await store.publish(second));
});

// The one failure a rollback cannot survive, so it is named here rather than surfacing as an
// ENOENT from a spawn several layers down.
test("a build that is not on disk is named, not discovered during a spawn", async () => {
  const store = new PluginArtifactStore(join(await workspace(), "plugins"));
  const missing = `sha256:${"0".repeat(64)}`;

  assert.equal(await store.has(missing), false);
  await assert.rejects(() => store.resolve(missing), (error: AppError) => {
    assert.equal(error.code, "CONFIGURATION_ERROR");
    assert.match(error.message, /is not on disk/u);
    return true;
  });
});
