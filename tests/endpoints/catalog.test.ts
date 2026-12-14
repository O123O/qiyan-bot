import assert from "node:assert/strict";
import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EndpointCatalog } from "../../src/endpoints/catalog.ts";

async function privateTemp(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "qiyan-endpoints-"));
  await import("node:fs/promises").then(({ chmod }) => chmod(root, 0o700));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("bootstraps a private empty endpoint catalog", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  const catalog = await EndpointCatalog.open(path);
  assert.deepEqual(catalog.snapshot(), { version: 1, endpoints: {} });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1, endpoints: {} });
});

test("resolves the built-in codex/local configuration and a codex/ssh endpoint", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {
    local: { provider: "codex", transport: "local", projects_root: "/local-work" },
    devbox: { provider: "codex", transport: "ssh", host: "devbox-alias" },
  } }), { mode: 0o600 });
  const catalog = await EndpointCatalog.open(path);
  assert.deepEqual(catalog.require("local"), { id: "local", provider: "codex", transport: "local", projectsRoot: "/local-work" });
  assert.deepEqual(catalog.require("devbox"), { id: "devbox", provider: "codex", transport: "ssh", host: "devbox-alias", projectsRoot: "~/qiyan-projects" });
});

test("resolves claude endpoints — local (no host) and ssh (host + model/effort); definitions() lists all", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {
    "claude-local": { provider: "claude", transport: "local", projects_root: "/local-work", model: "opus" },
    "dfw": { provider: "claude", transport: "ssh", host: "dfw-alias", projects_root: "/work", model: "sonnet", effort: "high" },
  } }), { mode: 0o600 });
  const catalog = await EndpointCatalog.open(path);
  assert.deepEqual(catalog.require("claude-local"), { id: "claude-local", provider: "claude", transport: "local", projectsRoot: "/local-work", model: "opus" });
  assert.deepEqual(catalog.require("dfw"), { id: "dfw", provider: "claude", transport: "ssh", host: "dfw-alias", projectsRoot: "/work", model: "sonnet", effort: "high" });
  assert.deepEqual(catalog.definitions().map((d) => `${d.id}:${d.provider}:${d.transport}`).sort(), ["claude-local:claude:local", "dfw:claude:ssh"]);
});

test("rejects unknown fields, bad provider/transport combos, unsafe roots, reserved ids, broad modes, and symlinks", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  const invalid = async (value: unknown, pattern: RegExp) => {
    await rm(path, { force: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
    await assert.rejects(EndpointCatalog.open(path), pattern);
  };
  await invalid({ version: 1, endpoints: { devbox: { provider: "codex", transport: "ssh", host: "h", extra: true } } }, /extra/u);
  await invalid({ version: 1, endpoints: { devbox: { provider: "docker", transport: "ssh", host: "h" } } }, /devbox/u);
  await invalid({ version: 1, endpoints: { devbox: { provider: "codex", transport: "local" } } }, /devbox/u); // only the built-in local id may use codex/local
  await invalid({ version: 1, endpoints: { devbox: { provider: "codex", transport: "ssh" } } }, /devbox/u); // codex requires host
  await invalid({ version: 1, endpoints: { devbox: { provider: "codex", transport: "ssh", host: "h", model: "opus" } } }, /model/u); // model is claude-only
  await invalid({ version: 1, endpoints: { devbox: { provider: "claude", transport: "ssh" } } }, /host/u); // ssh requires host
  await invalid({ version: 1, endpoints: { devbox: { provider: "claude", transport: "local", host: "h" } } }, /host/u); // local forbids host
  await invalid({ version: 1, endpoints: { devbox: { provider: "claude", transport: "local", projects_root: "relative" } } }, /projects_root/u);
  await invalid({ version: 1, endpoints: { devbox: { provider: "codex", transport: "ssh", host: "h", projects_root: "relative" } } }, /projects_root/u);
  await invalid({ version: 1, endpoints: { local: { provider: "claude", transport: "local" } } }, /local/u);
  await invalid({ version: 1, endpoints: { "assistant-local": { provider: "codex", transport: "local" } } }, /assistant-local/u); // assistant endpoint remains unconfigurable
  await rm(path, { force: true });
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {} }), { mode: 0o644 });
  await assert.rejects(EndpointCatalog.open(path), /mode 0600/u);
  await rm(path, { force: true });
  const target = join(root, "target.json");
  await writeFile(target, JSON.stringify({ version: 1, endpoints: {} }), { mode: 0o600 });
  await symlink(target, path);
  await assert.rejects(EndpointCatalog.open(path), /regular owner file/u);
});

test("reload validates changed bytes and preserves the prior snapshot on failure", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, JSON.stringify({ version: 1, endpoints: { one: { provider: "codex", transport: "ssh", host: "one", projects_root: "/work" } } }), { mode: 0o600 });
  const catalog = await EndpointCatalog.open(path);
  await writeFile(path, "{", { mode: 0o600 });
  await assert.rejects(catalog.reload(), /invalid endpoint catalog/u);
  assert.equal(catalog.require("one").projectsRoot, "/work");
});

test("rejects oversized, hard-linked, executable, and FIFO catalogs", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, Buffer.alloc(1024 * 1024 + 1), { mode: 0o600 });
  await assert.rejects(EndpointCatalog.open(path), /exceeds 1 MiB/u);

  await rm(path);
  const target = join(root, "hardlink-target.json");
  await writeFile(target, JSON.stringify({ version: 1, endpoints: {} }), { mode: 0o600 });
  await link(target, path);
  await assert.rejects(EndpointCatalog.open(path), /regular owner file/u);

  await rm(path);
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {} }), { mode: 0o700 });
  await chmod(path, 0o700);
  await assert.rejects(EndpointCatalog.open(path), /mode 0600/u);

  await rm(path);
  await promisify(execFile)("mkfifo", [path]);
  await assert.rejects(EndpointCatalog.open(path), /regular owner file/u);
});

// Cursor's model is required where the others' is optional: the SDK refuses to pick one for a
// local agent, so an endpoint configured without a model would fail at its first turn instead of
// at the moment it was written down.
test("a cursor endpoint must name its model and is local only", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {
    "cursor-box": { provider: "cursor", transport: "local", model: "composer-1" },
  } }), { mode: 0o600 });
  const catalog = await EndpointCatalog.open(path);

  assert.deepEqual(catalog.require("cursor-box"), {
    id: "cursor-box", provider: "cursor", transport: "local",
    projectsRoot: "~/qiyan-projects", model: "composer-1",
  });

  const second = join(root, "missing-model.json");
  await writeFile(second, JSON.stringify({ version: 1, endpoints: {
    "cursor-box": { provider: "cursor", transport: "local" },
  } }), { mode: 0o600 });
  await assert.rejects(() => EndpointCatalog.open(second), /invalid endpoint catalog/u);
});

// Pi's model is optional and must name its provider; Pi is local only like Cursor.
test("a pi endpoint may name a model, rules and command, and is local only", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {
    "pi-box": { provider: "pi", transport: "local", model: "nvidia-inference/gcp/google/x", rules_file: "~/rules.md", command: "/opt/pi" },
    "pi-bare": { provider: "pi", transport: "local" },
  } }), { mode: 0o600 });
  const catalog = await EndpointCatalog.open(path);
  assert.deepEqual(catalog.require("pi-box"), {
    id: "pi-box", provider: "pi", transport: "local", projectsRoot: "~/qiyan-projects",
    model: "nvidia-inference/gcp/google/x", rulesFile: "~/rules.md", command: "/opt/pi",
  });
  assert.deepEqual(catalog.require("pi-bare"), { id: "pi-bare", provider: "pi", transport: "local", projectsRoot: "~/qiyan-projects" });

  for (const [name, value] of Object.entries({
    "no-provider-in-model": { provider: "pi", transport: "local", model: "gemini" },
    "ssh": { provider: "pi", transport: "ssh", host: "box" },
    "effort": { provider: "pi", transport: "local", effort: "high" },
  })) {
    const bad = join(root, `${name}.json`);
    await writeFile(bad, JSON.stringify({ version: 1, endpoints: { "pi-box": value } }), { mode: 0o600 });
    await assert.rejects(() => EndpointCatalog.open(bad), /invalid endpoint catalog/u, name);
  }
});

// Cursor reads rules from the PROJECT and nowhere above it, so the owner's standing instructions
// reach a worker only as a file inside its project directory. `rules_file` names what to copy.
test("a cursor endpoint can name the rules file copied into each new project", async (t) => {
  const root = await privateTemp(t);
  const path = join(root, "endpoints.json");
  await writeFile(path, JSON.stringify({ version: 1, endpoints: {
    "cursor-box": { provider: "cursor", transport: "local", model: "composer-1", rules_file: "~/.cursor/rules/global.mdc" },
  } }), { mode: 0o600 });
  const catalog = await EndpointCatalog.open(path);

  assert.deepEqual(catalog.require("cursor-box"), {
    id: "cursor-box", provider: "cursor", transport: "local",
    projectsRoot: "~/qiyan-projects", model: "composer-1", rulesFile: "~/.cursor/rules/global.mdc",
  });

  // A relative path would resolve against whatever directory the bot happens to run in, so it is
  // refused here rather than at the first worker creation.
  const relative = join(root, "relative-rules.json");
  await writeFile(relative, JSON.stringify({ version: 1, endpoints: {
    "cursor-box": { provider: "cursor", transport: "local", model: "composer-1", rules_file: "rules/global.mdc" },
  } }), { mode: 0o600 });
  await assert.rejects(() => EndpointCatalog.open(relative), /invalid endpoint catalog/u);

  // Only Cursor carries it. A codex or claude entry naming it is a typo that would otherwise sit
  // in the file doing nothing.
  const wrongProvider = join(root, "claude-rules.json");
  await writeFile(wrongProvider, JSON.stringify({ version: 1, endpoints: {
    "claude-box": { provider: "claude", transport: "local", rules_file: "~/.cursor/rules/global.mdc" },
  } }), { mode: 0o600 });
  await assert.rejects(() => EndpointCatalog.open(wrongProvider), /invalid endpoint catalog/u);
});
