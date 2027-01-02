import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppError } from "../../src/core/errors.ts";
import { excludeLocally, PROJECT_RULES_DIR, readEndpointProjectRules, readProjectRules, writeProjectRules } from "../../src/sessions/project-rules.ts";

// Restores permissions a test had to take away, whatever that test did.
const t_cleanup: Array<() => Promise<unknown>> = [];
test.after(async () => { for (const restore of t_cleanup) await restore().catch(() => undefined); });

const RULE = "---\ndescription: the owner's standing rules\nalwaysApply: true\n---\nUse `git commit -S -s` for every commit.\n";

// create_session reads before it prepares the project directory and writes after; the helper keeps
// that pairing in one place so each test below exercises the sequence the caller actually runs.
async function copyProjectRules(options: { projectDir: string; rulesFile: string; userHome: string }) {
  const rules = await readProjectRules({ rulesFile: options.rulesFile, transport: "local", userHome: options.userHome });
  return await writeProjectRules({ projectDir: options.projectDir, rules });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qiyan-project-rules-"));
  const userHome = join(root, "home");
  const projectDir = join(root, "project");
  await Promise.all([mkdir(userHome, { recursive: true }), mkdir(projectDir, { recursive: true })]);
  return { root, userHome, projectDir };
}

test("copies the owner's rules into .cursor/rules, where Cursor reads them", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);

  const result = await copyProjectRules({ projectDir, rulesFile: source, userHome });

  assert.equal(result.outcome, "copied");
  // The directory is load-bearing, not cosmetic: Cursor reads `<project>/.cursor/rules/*.mdc`.
  // A copy anywhere else is a file the worker never sees.
  assert.equal(PROJECT_RULES_DIR, join(".cursor", "rules"));
  assert.equal(result.path, join(projectDir, ".cursor", "rules", "global.mdc"));
  assert.equal(await readFile(result.path, "utf8"), RULE);
});

test("leaves a project's own AGENTS.md alone, which is why the copy goes to .cursor/rules", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  await writeFile(join(projectDir, "AGENTS.md"), "the project's own rules\n");

  await copyProjectRules({ projectDir, rulesFile: source, userHome });

  // Both layers reach the model: measured against @cursor/sdk with a project AGENTS.md and two
  // alwaysApply rules, all three of which arrived in one tool-free answer.
  assert.equal(await readFile(join(projectDir, "AGENTS.md"), "utf8"), "the project's own rules\n");
  assert.equal(await readFile(join(projectDir, ".cursor", "rules", "global.mdc"), "utf8"), RULE);
});

test("creates .cursor/rules in a project that has never had one", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const checkout = join(root, "someones-repo");
  await mkdir(checkout);

  const result = await copyProjectRules({ projectDir: checkout, rulesFile: source, userHome });

  assert.equal(result.outcome, "copied");
  assert.equal((await stat(join(checkout, ".cursor", "rules"))).isDirectory(), true);
});

test("accepts a ~/ path, because that is how the catalog lets the owner write it", async () => {
  const { userHome, projectDir } = await fixture();
  await mkdir(join(userHome, ".cursor", "rules"), { recursive: true });
  await writeFile(join(userHome, ".cursor", "rules", "global.mdc"), RULE);

  await copyProjectRules({ projectDir, rulesFile: "~/.cursor/rules/global.mdc", userHome });

  assert.equal(await readFile(join(projectDir, ".cursor", "rules", "global.mdc"), "utf8"), RULE);
});

test("follows a symlinked source, since the owner's rules usually live in a checkout", async () => {
  const { root, userHome, projectDir } = await fixture();
  const real = join(root, "checkout-rules.mdc");
  await writeFile(real, RULE);
  const link = join(userHome, "global.mdc");
  await symlink(real, link);

  const result = await copyProjectRules({ projectDir, rulesFile: link, userHome });

  // The COPY must be a real file even when the source is a link: Cursor drops a symlinked rule
  // file, which is the whole reason a copy is made rather than a link.
  assert.equal((await stat(result.path)).isFile(), true);
  assert.equal(await readFile(result.path, "utf8"), RULE);
});

test("never overwrites a rule the project already has under that name", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  await mkdir(join(projectDir, ".cursor", "rules"), { recursive: true });
  await writeFile(join(projectDir, ".cursor", "rules", "global.mdc"), "the project's own rule\n");

  const result = await copyProjectRules({ projectDir, rulesFile: source, userHome });

  assert.equal(result.outcome, "project-rule-wins");
  assert.equal(await readFile(result.path, "utf8"), "the project's own rule\n");
});

test("refuses a rule Cursor would silently ignore: no alwaysApply in the frontmatter", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, "---\ndescription: inert\n---\nUse `git commit -S -s`.\n");

  const error = await copyProjectRules({ projectDir, rulesFile: source, userHome })
    .then(() => undefined, (value: unknown) => value);

  // Measured: such a file is loaded by Cursor's rules service and never reaches the model. A copy
  // of it is indistinguishable from a working one and produces a worker that ignores everything.
  assert.ok(error instanceof AppError);
  assert.equal((error as AppError).code, "CONFIGURATION_ERROR");
  assert.match((error as AppError).message, /alwaysApply/u);
});

test("does not mistake alwaysApply in the body for frontmatter", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, "---\ndescription: inert\n---\nNote: alwaysApply: true is what this file lacks.\n");

  await assert.rejects(copyProjectRules({ projectDir, rulesFile: source, userHome }), /alwaysApply/u);
});

test("refuses a file Cursor will not read at all: anything but .mdc", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "AGENTS.md");
  await writeFile(source, RULE);

  const error = await copyProjectRules({ projectDir, rulesFile: source, userHome })
    .then(() => undefined, (value: unknown) => value);

  // Measured: a plain `.md` in `.cursor/rules` is never applied, the same as a `.mdc` without
  // `alwaysApply`. Refused at configuration time rather than at the first worker.
  assert.ok(error instanceof AppError);
  assert.match((error as AppError).message, /must be a \.mdc file/u);
});

test("fails the creation when the configured rules file cannot be read", async () => {
  const { userHome, projectDir } = await fixture();

  const error = await copyProjectRules({ projectDir, rulesFile: join(userHome, "absent.mdc"), userHome })
    .then(() => undefined, (value: unknown) => value);

  // Loud, not silent: a worker that quietly ignores every standing instruction is exactly the
  // failure this change exists to end, and it is indistinguishable from a working one.
  assert.ok(error instanceof AppError);
  assert.equal((error as AppError).code, "CONFIGURATION_ERROR");
  assert.match((error as AppError).message, /rules_file could not be read/u);
  assert.match((error as AppError).message, /absent\.mdc/u);
});

test("refuses a relative path rather than resolving it against whatever the cwd happens to be", async () => {
  const { userHome, projectDir } = await fixture();

  const error = await copyProjectRules({ projectDir, rulesFile: "global.mdc", userHome })
    .then(() => undefined, (value: unknown) => value);

  assert.ok(error instanceof AppError);
  assert.match((error as AppError).message, /must be absolute or begin with ~\//u);
});

test("refuses to copy over a non-local transport, because it writes through node:fs", async () => {
  const { userHome } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);

  const error = await readProjectRules({ rulesFile: source, transport: "ssh", userHome })
    .then(() => undefined, (value: unknown) => value);

  // Cursor endpoints are pinned to transport "local" by the catalog schema; if that ever changes,
  // this fails loudly instead of writing the owner's rules onto the wrong machine.
  assert.ok(error instanceof AppError);
  assert.equal((error as AppError).code, "CONFIGURATION_ERROR");
  assert.match((error as AppError).message, /local-only/u);
});

test("ignores the copied rule locally, so it never shows as untracked or gets pushed", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const repo = join(root, "checkout");
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  await writeFile(join(repo, ".git", "info", "exclude"), "# git ls-files --others --exclude-from=.git/info/exclude\n");

  const result = await copyProjectRules({ projectDir: repo, rulesFile: source, userHome });

  assert.equal(result.exclude, "added");
  const exclude = await readFile(join(repo, ".git", "info", "exclude"), "utf8");
  // ONE file, anchored at the work-tree root -- not `.cursor/`, which would also hide the owner's
  // own mcp.json and their own project rules from `git status` and from `git add`.
  assert.match(exclude, /^\/\.cursor\/rules\/global\.mdc$/mu);
  assert.doesNotMatch(exclude, /^\.cursor\/?$/mu);
  // info/exclude is this checkout's own file: never committed, never pushed. The repository's
  // .gitignore is the owner's and is not touched.
  await assert.rejects(stat(join(repo, ".gitignore")));
});

test("anchors the entry at the work tree root when the project is a subdirectory of a checkout", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const repo = join(root, "checkout");
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  const projectDir = join(repo, "packages", "web");
  await mkdir(projectDir, { recursive: true });

  const result = await copyProjectRules({ projectDir, rulesFile: source, userHome });

  // `project_dir` pointing at one package of a repository is ordinary. Without the walk up to the
  // work-tree root nothing is excluded at all and the copy shows as untracked.
  assert.equal(result.exclude, "added");
  assert.match(await readFile(join(repo, ".git", "info", "exclude"), "utf8"),
    /^\/packages\/web\/\.cursor\/rules\/global\.mdc$/mu);
});

test("adds the local exclude only once, however many workers open the same checkout", async () => {
  const { root } = await fixture();
  const repo = join(root, "checkout");
  await mkdir(join(repo, ".cursor", "rules"), { recursive: true });
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  const target = join(repo, ".cursor", "rules", "global.mdc");

  assert.equal(await excludeLocally(target), "added");
  assert.equal(await excludeLocally(target), "already-ignored");
  const exclude = await readFile(join(repo, ".git", "info", "exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((line) => line.trim() === "/.cursor/rules/global.mdc").length, 1);
});

test("respects a broad .cursor exclude the owner already wrote, in any of its spellings", async () => {
  const { root } = await fixture();
  for (const spelling of [".cursor", "/.cursor/", "  .cursor/  "]) {
    const repo = join(root, `checkout-${spelling.trim().replace(/\W/gu, "")}`);
    await mkdir(join(repo, ".git", "info"), { recursive: true });
    await writeFile(join(repo, ".git", "info", "exclude"), `${spelling}\n`);

    assert.equal(await excludeLocally(join(repo, ".cursor", "rules", "global.mdc")), "already-ignored", spelling);
    assert.equal(await readFile(join(repo, ".git", "info", "exclude"), "utf8"), `${spelling}\n`);
  }
});

test("uses the main checkout's excludes from inside a linked worktree", async () => {
  const { root } = await fixture();
  const main = join(root, "main");
  await mkdir(join(main, ".git", "info"), { recursive: true });
  const worktree = join(root, "wt");
  const gitDir = join(main, ".git", "worktrees", "wt");
  await mkdir(gitDir, { recursive: true });
  await writeFile(join(gitDir, "commondir"), "../..\n");
  await mkdir(worktree, { recursive: true });
  await writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\n`);

  assert.equal(await excludeLocally(join(worktree, ".cursor", "rules", "global.mdc")), "added");

  // `git status` in a worktree reads the main checkout's info/exclude, so that is where the entry
  // has to land; writing into the worktree's own gitdir would be ignored.
  assert.match(await readFile(join(main, ".git", "info", "exclude"), "utf8"), /^\/\.cursor\/rules\/global\.mdc$/mu);
});

test("finds the checkout through a symlinked .git", async () => {
  const { root } = await fixture();
  const real = join(root, "real-git");
  await mkdir(join(real, "info"), { recursive: true });
  const repo = join(root, "linked");
  await mkdir(repo, { recursive: true });
  await symlink(real, join(repo, ".git"));

  assert.equal(await excludeLocally(join(repo, ".cursor", "rules", "global.mdc")), "added");
  assert.match(await readFile(join(real, "info", "exclude"), "utf8"), /^\/\.cursor\/rules\/global\.mdc$/mu);
});

test("still copies the rules when the checkout's git metadata cannot be written", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const repo = join(root, "readonly-git");
  await mkdir(join(repo, ".git"), { recursive: true });
  await chmod(join(repo, ".git"), 0o500);
  t_cleanup.push(() => chmod(join(repo, ".git"), 0o700));

  const result = await copyProjectRules({ projectDir: repo, rulesFile: source, userHome });

  // Copying the rules is the feature; the ignore is politeness. A read-only `.git` costs the
  // worker its ignore, not its rules -- and says so rather than failing the session.
  assert.equal(result.outcome, "copied");
  assert.equal(result.exclude, "failed");
  assert.equal(await readFile(result.path, "utf8"), RULE);
});

test("leaves a project that is not a git checkout alone", async () => {
  const { userHome, projectDir } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);

  const result = await copyProjectRules({ projectDir, rulesFile: source, userHome });

  assert.equal(result.outcome, "copied");
  assert.equal(result.exclude, "not-a-git-checkout");
  await assert.rejects(stat(join(projectDir, ".git")));
});

test("touches no git metadata when the project already has a rule under that name", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const repo = join(root, "checkout");
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  await mkdir(join(repo, ".cursor", "rules"), { recursive: true });
  await writeFile(join(repo, ".cursor", "rules", "global.mdc"), "the project's own rule\n");

  const result = await copyProjectRules({ projectDir: repo, rulesFile: source, userHome });

  // QiYan wrote nothing, so it changes nothing about how git reads the owner's repository -- and
  // says it did not look, rather than claiming the file is ignored.
  assert.equal(result.outcome, "project-rule-wins");
  assert.equal(result.exclude, "not-attempted");
  await assert.rejects(stat(join(repo, ".git", "info", "exclude")));
});

test("accepts the alwaysApply spellings a YAML reader treats as true", async () => {
  const { userHome, projectDir } = await fixture();
  for (const [index, line] of ["alwaysApply: True", "alwaysApply: TRUE", "alwaysApply: true # always"].entries()) {
    const source = join(userHome, `spelling-${index}.mdc`);
    await writeFile(source, `---\ndescription: d\n${line}\n---\nbody\n`);
    const result = await writeProjectRules({
      projectDir,
      rules: await readProjectRules({ rulesFile: source, transport: "local", userHome }),
    });
    assert.equal(result.outcome, "copied", line);
  }
});

test("reads frontmatter through a byte order mark", async () => {
  const { userHome } = await fixture();
  const source = join(userHome, "bom.mdc");
  await writeFile(source, `\uFEFF${RULE}`);

  const rules = await readProjectRules({ rulesFile: source, transport: "local", userHome });

  assert.equal(rules.filename, "bom.mdc");
});

test("a second worker in a project the first one furnished is not a failure to report", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const repo = join(root, "checkout");
  await mkdir(join(repo, ".git", "info"), { recursive: true });

  const first = await copyProjectRules({ projectDir: repo, rulesFile: source, userHome });
  const second = await copyProjectRules({ projectDir: repo, rulesFile: source, userHome });

  // Two workers on one repository is ordinary. The second finds QiYan's own identical file, which
  // means it has exactly the right rules -- warning about it would train the operator to ignore
  // the warning that matters.
  assert.equal(first.outcome, "copied");
  assert.equal(second.outcome, "already-identical");
  // The ignore is still checked, so a first run that could not write it gets another go.
  assert.equal(second.exclude, "already-ignored");
});

test("retries the local ignore for a project whose rule was copied before git existed", async () => {
  const { userHome, root } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  const dir = join(root, "later-a-checkout");
  await mkdir(dir, { recursive: true });

  const before = await copyProjectRules({ projectDir: dir, rulesFile: source, userHome });
  assert.equal(before.exclude, "not-a-git-checkout");
  await mkdir(join(dir, ".git", "info"), { recursive: true });

  const after = await copyProjectRules({ projectDir: dir, rulesFile: source, userHome });

  assert.equal(after.outcome, "already-identical");
  assert.equal(after.exclude, "added");
  assert.match(await readFile(join(dir, ".git", "info", "exclude"), "utf8"), /^\/\.cursor\/rules\/global\.mdc$/mu);
});

test("only a Cursor endpoint's rules_file is copied into the project", async () => {
  const { userHome } = await fixture();
  const source = join(userHome, "global.mdc");
  await writeFile(source, RULE);
  assert.equal((await readEndpointProjectRules({ provider: "cursor", transport: "local", rulesFile: source }, userHome))?.filename, "global.mdc");
  // Pi passes its rules_file to the process itself, in any format.
  await writeFile(join(userHome, "rules.md"), "Be brief.\n");
  assert.equal(await readEndpointProjectRules({ provider: "pi", transport: "local", rulesFile: "~/rules.md" }, userHome), undefined);
  assert.equal(await readEndpointProjectRules({ provider: "cursor", transport: "local" }, userHome), undefined);
  assert.equal(await readEndpointProjectRules(undefined, userHome), undefined);
});

test("a Pi rules_file that cannot be read fails creation", async () => {
  const { userHome } = await fixture();
  for (const rulesFile of [join(userHome, "missing.md"), userHome]) {
    await assert.rejects(readEndpointProjectRules({ provider: "pi", transport: "local", rulesFile }, userHome), /pi rules_file could not be read/u);
  }
});
