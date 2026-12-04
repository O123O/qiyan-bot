import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { ProjectWorkspacePolicy } from "../../src/sessions/project-workspace.ts";
import { PROJECT_RULES_FILENAME, readProjectRules, writeProjectRules } from "../../src/sessions/project-rules.ts";

// create_session reads before it creates the project directory and writes after; the helper keeps
// that pairing in one place so each test below exercises the sequence the caller actually runs.
async function copyProjectRules(options: { projectDir: string; rulesFile: string; userHome: string }) {
  const contents = await readProjectRules({ rulesFile: options.rulesFile, transport: "local", userHome: options.userHome });
  return await writeProjectRules({ projectDir: options.projectDir, contents });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qiyan-project-rules-"));
  const userHome = join(root, "home");
  const projectDir = join(root, "project");
  await Promise.all([mkdir(userHome, { recursive: true }), mkdir(projectDir, { recursive: true })]);
  return { root, userHome, projectDir };
}

test("copies the owner's rules into the new project as the file Cursor reads", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "rules.md");
  await writeFile(source, "Use `git commit -S -s` for every commit.\n");

  const result = await copyProjectRules({ projectDir, rulesFile: source, userHome });

  assert.equal(result.copied, true);
  // The name is load-bearing, not cosmetic: Cursor reads `<project>/AGENTS.md`. A copy under any
  // other name is a file the worker never sees.
  assert.equal(PROJECT_RULES_FILENAME, "AGENTS.md");
  assert.equal(await readFile(join(projectDir, "AGENTS.md"), "utf8"), "Use `git commit -S -s` for every commit.\n");
});

test("accepts a ~/ path, because that is how the catalog lets the owner write it", async () => {
  const { userHome, projectDir } = await fixture();
  await mkdir(join(userHome, ".cursor", "rules"), { recursive: true });
  await writeFile(join(userHome, ".cursor", "rules", "AGENTS.md"), "home rules\n");

  await copyProjectRules({ projectDir, rulesFile: "~/.cursor/rules/AGENTS.md", userHome });

  assert.equal(await readFile(join(projectDir, "AGENTS.md"), "utf8"), "home rules\n");
});

test("follows a symlinked source, since the owner's rules usually live in a checkout", async () => {
  const { root, userHome, projectDir } = await fixture();
  const real = join(root, "checkout-AGENTS.md");
  await writeFile(real, "rules from a checkout\n");
  const link = join(userHome, "rules.md");
  await symlink(real, link);

  await copyProjectRules({ projectDir, rulesFile: link, userHome });

  // The COPY must be a real file even when the source is a link: Cursor drops a symlinked rule
  // file, which is the whole reason a copy is made rather than a link.
  const written = await stat(join(projectDir, "AGENTS.md"));
  assert.equal(written.isFile(), true);
  assert.equal(await readFile(join(projectDir, "AGENTS.md"), "utf8"), "rules from a checkout\n");
});

test("never overwrites a rules file the project already has", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "rules.md");
  await writeFile(source, "owner rules\n");
  await writeFile(join(projectDir, "AGENTS.md"), "the project's own rules\n");

  const result = await copyProjectRules({ projectDir, rulesFile: source, userHome });

  assert.equal(result.copied, false);
  assert.equal(await readFile(join(projectDir, "AGENTS.md"), "utf8"), "the project's own rules\n");
});

test("fails the creation when the configured rules file cannot be read", async () => {
  const { userHome, projectDir } = await fixture();

  const error = await copyProjectRules({ projectDir, rulesFile: join(userHome, "absent.md"), userHome })
    .then(() => undefined, (value: unknown) => value);

  // Loud, not silent: a worker that quietly ignores every standing instruction is exactly the
  // failure this change exists to end, and it is indistinguishable from a working one.
  assert.ok(error instanceof AppError);
  assert.equal((error as AppError).code, "CONFIGURATION_ERROR");
  assert.match((error as AppError).message, /rules_file could not be read/u);
  assert.match((error as AppError).message, /absent\.md/u);
});

test("refuses a relative path rather than resolving it against whatever the cwd happens to be", async () => {
  const { userHome, projectDir } = await fixture();

  const error = await copyProjectRules({ projectDir, rulesFile: "rules.md", userHome })
    .then(() => undefined, (value: unknown) => value);

  assert.ok(error instanceof AppError);
  assert.match((error as AppError).message, /must be absolute or begin with ~\//u);
});

test("refuses to copy over a non-local transport, because it writes through node:fs", async () => {
  const { userHome } = await fixture();
  const source = join(userHome, "rules.md");
  await writeFile(source, "owner rules\n");

  const error = await readProjectRules({ rulesFile: source, transport: "ssh", userHome })
    .then(() => undefined, (value: unknown) => value);

  // Cursor endpoints are pinned to transport "local" by the catalog schema; if that ever changes,
  // this fails loudly instead of writing the owner's rules onto the wrong machine.
  assert.ok(error instanceof AppError);
  assert.equal((error as AppError).code, "CONFIGURATION_ERROR");
  assert.match((error as AppError).message, /local-only/u);
});

// The gate that keeps QiYan out of the owner's own repository. It lives in create_session as
// `project.created`, so this pairs the real workspace policy with the real write and checks the two
// cases that matter: the directory QiYan just made, and the directory that was already there.
test("writes only into a project QiYan created, never into a directory the owner already had", async () => {
  const root = await mkdtemp(join(tmpdir(), "qiyan-project-rules-gate-"));
  const userHome = join(root, "home");
  const qiyanHome = join(userHome, ".qiyan-bot");
  const dataDir = join(qiyanHome, "data");
  await mkdir(join(qiyanHome, "qiyan-workdir"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const policy = new ProjectWorkspacePolicy({
    userHome, qiyanHome, assistantWorkdir: join(qiyanHome, "qiyan-workdir"), dataDir,
    registryPath: join(dataDir, "sessions.json"),
  });
  const createThenCopy = async (nickname: string, requested?: string) => {
    const project = await policy.prepareCreate(nickname, requested);
    if (project.created) await writeProjectRules({ projectDir: project.path, contents: "owner rules\n" });
    return project;
  };

  const ownersRepo = join(userHome, "Documents", "repo");
  await mkdir(ownersRepo, { recursive: true });
  const adopted = await createThenCopy("repo", "~/Documents/repo");
  assert.equal(adopted.created, false);
  await assert.rejects(stat(join(adopted.path, PROJECT_RULES_FILENAME)), "QiYan wrote AGENTS.md into the owner's existing directory");

  const fresh = await createThenCopy("fresh");
  assert.equal(fresh.created, true);
  assert.equal(await readFile(join(fresh.path, PROJECT_RULES_FILENAME), "utf8"), "owner rules\n");
});
