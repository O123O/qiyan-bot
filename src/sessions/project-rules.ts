import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { AppError } from "../core/errors.ts";

// Cursor's rules are PROJECT-scoped: it reads `<project>/AGENTS.md` and `<project>/.cursor/rules/*.mdc`,
// walking up only through the project's own ancestors. A QiYan worker's project lives under the
// projects root, not under the owner's home, so `~/.cursor/rules` is never on that path and a worker
// starts with none of the owner's standing instructions. Measured against @cursor/sdk 1.5.3/1.5.4 and
// against `cursor-agent` itself, which behaves the same way.
//
// The copy goes to `.cursor/rules/`, never to `AGENTS.md`. That directory is ADDITIVE: a project with
// its own `AGENTS.md` keeps it and both layers reach the model (measured: a project AGENTS.md and two
// `.mdc` rules all arrived in one tool-free answer). Writing `AGENTS.md` instead would mean either
// clobbering the project's own rules or silently skipping the owner's.
//
// Split into a read and a write on purpose. The read runs BEFORE the project directory exists, so an
// unusable `rules_file` fails creation while there is nothing to clean up: no orphaned directory
// holding the nickname hostage, and a retry that behaves exactly like the first attempt instead of
// silently producing an unruled worker.
export const PROJECT_RULES_DIR = join(".cursor", "rules");

// Measured, not assumed: a `.mdc` whose frontmatter omits `alwaysApply: true` is loaded by Cursor's
// rules service and never reaches the model, and so is a plain `.md` in the same directory. Both
// produce a worker that looks configured and ignores every standing instruction, so both are refused
// here rather than copied into a silently inert file.
//
// Accepts every spelling a YAML parser reads as true-with-a-capital plus a trailing `#` comment,
// because refusing one of those would reject a rule Cursor does apply. `"true"` quoted stays
// refused: that is a string, and the refusal names the fix.
const ALWAYS_APPLY = /^alwaysApply:[ \t]*(?:true|True|TRUE)[ \t]*(?:#.*)?$/mu;

export interface ProjectRules {
  readonly filename: string;
  readonly contents: string;
}

// Both halves go straight at node:fs, which is only correct for a local workspace. The read is the
// chokepoint for that invariant: nothing can reach the write without first obtaining contents here.
// Cursor is the sole provider whose `rules_file` is copied and the catalog pins cursor endpoints to
// `transport: "local"`, but that is one schema edit away from being untrue, so it is checked anyway.
export async function readProjectRules(options: {
  readonly rulesFile: string;
  readonly transport: string;
  readonly userHome: string;
}): Promise<ProjectRules> {
  if (options.transport !== "local") {
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file is local-only and cannot be copied over transport ${options.transport}`);
  }
  const source = expandHome(options.rulesFile, options.userHome);
  const filename = basename(source);
  if (!filename.endsWith(".mdc")) {
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file must be a .mdc file, because Cursor reads only .mdc from .cursor/rules: ${source}`);
  }
  // Fail the creation outright when the source is unusable. The alternative -- carrying on without
  // the rules -- produces a worker that looks fine and quietly ignores every standing instruction,
  // which is the failure this whole change exists to end.
  let contents: string;
  try {
    contents = await readFile(source, "utf8");
  } catch (error) {
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file could not be read: ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!ALWAYS_APPLY.test(frontmatter(contents))) {
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file needs \`alwaysApply: true\` in its frontmatter or Cursor never applies it: ${source}`);
  }
  return { filename, contents };
}

// Pi takes an unreadable `--append-system-prompt` path as literal text, so a missing rules file
// would start a worker without its rules and say nothing.
export async function assertPiRulesReadable(path: string): Promise<void> {
  try {
    if (!(await stat(path)).isFile()) throw new Error("not a regular file");
    await readFile(path);
  } catch (error) {
    throw new AppError("CONFIGURATION_ERROR",
      `pi rules_file could not be read: ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The rules `create_session` copies for an endpoint. A Pi endpoint's `rules_file` is not one of
// them: its runtime hands that file to each `pi` process, and it need not be a Cursor rule.
export async function readEndpointProjectRules(
  definition: { readonly provider: string; readonly transport: string; readonly rulesFile?: string } | undefined,
  userHome: string,
): Promise<ProjectRules | undefined> {
  if (definition?.rulesFile === undefined) return undefined;
  if (definition.provider === "pi") await assertPiRulesReadable(expandHome(definition.rulesFile, userHome));
  if (definition.provider !== "cursor") return undefined;
  return await readProjectRules({ rulesFile: definition.rulesFile, transport: definition.transport, userHome });
}

// What happened to the local git exclude, reported rather than inferred: the caller cannot tell
// "this is not a checkout" from "I could not write" without being told, and only one of those is
// worth a warning.
export type ProjectRulesExclude = "added" | "already-ignored" | "not-a-git-checkout" | "failed" | "not-attempted";

// Three outcomes, not two. `already-identical` is a second worker in a project a previous one
// already furnished -- the right rules, nothing to say about it. `project-rule-wins` is a file
// QiYan did not write and will not replace, which means a worker running on someone else's rules
// and IS worth saying. Collapsing them into one boolean made the warning fire on a normal path.
export type ProjectRulesOutcome = "copied" | "already-identical" | "project-rule-wins";

export interface ProjectRulesWritten {
  readonly outcome: ProjectRulesOutcome;
  readonly path: string;
  readonly exclude: ProjectRulesExclude;
}

// Local-only, like the read: writes through node:fs. Reachable only with contents from
// `readProjectRules`, which is where the transport is checked -- keep it that way.
export async function writeProjectRules(options: {
  readonly projectDir: string;
  readonly rules: ProjectRules;
}): Promise<ProjectRulesWritten> {
  const target = join(options.projectDir, PROJECT_RULES_DIR, options.rules.filename);
  try {
    // The project may be the owner's own checkout, which will not have `.cursor/rules` already.
    // No explicit mode: an existing directory keeps its own, and a new one gets the owner's umask
    // rather than a 0700 surprise inside a repository they share with their own tools.
    await mkdir(dirname(target), { recursive: true });
    // `wx`: never clobber. A rule already under this name is the project's own, and replacing it
    // is not QiYan's call -- so that file wins and we say we wrote nothing.
    await writeFile(target, options.rules.contents, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new AppError("CONFIGURATION_ERROR",
        `cursor rules_file could not be written to ${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Ours already, byte for byte? Then this is the second worker in a project the first one
    // furnished: nothing to warn about, and the ignore is still checked so a previous run that
    // could not write it gets another go.
    const existing = await readFile(target, "utf8").catch(() => undefined);
    if (existing === options.rules.contents) return { outcome: "already-identical", path: target, exclude: await excludeLocally(target) };
    // Someone else's file. QiYan wrote nothing, so it asserts nothing about this repository's
    // git config either -- it never looked.
    return { outcome: "project-rule-wins", path: target, exclude: "not-attempted" };
  }
  return { outcome: "copied", path: target, exclude: await excludeLocally(target) };
}

// Hides ONE file -- the one just written -- from this checkout's git, in `.git/info/exclude` rather
// than `.gitignore`: the ignore is this clone's business and must never be committed or pushed.
//
// Deliberately not `.cursor/`: that would suppress the owner's own `.cursor/mcp.json` and their own
// project rules as well, in a file they would never think to look in, and `git add` would refuse
// them with a hint pointing at `.gitignore` files that say nothing about it. QiYan hides what QiYan
// wrote and nothing else.
//
// Never fatal. Copying the rules is the feature; the ignore is politeness, and a checkout on a
// read-only mount should still get a worker.
export async function excludeLocally(target: string): Promise<ProjectRulesExclude> {
  const repo = await resolveGitRepo(dirname(target));
  if (repo === undefined) return "not-a-git-checkout";
  const entry = excludeEntryFor(repo.workTree, target);
  const exclude = join(repo.commonDir, "info", "exclude");
  let current = "";
  try { current = await readFile(exclude, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "failed"; }
  const lines = current.split("\n").map((line) => line.trim());
  // Already ours, or already covered by an ignore the owner wrote across the whole directory.
  if (lines.includes(entry) || lines.some((line) => BROAD_CURSOR_IGNORES.includes(line))) return "already-ignored";
  try {
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude,
      `${current === "" || current.endsWith("\n") ? "" : "\n"}# QiYan: Cursor rules copied in for a worker; not this repository's file\n${entry}\n`,
      "utf8");
  } catch { return "failed"; }
  return "added";
}

const BROAD_CURSOR_IGNORES = [".cursor/", ".cursor", "/.cursor/", "/.cursor"];

// Anchored at the work-tree root, so it matches the copy and nothing else that happens to share its
// name deeper in the tree. Backslash-escapes the characters git reads as pattern syntax.
function excludeEntryFor(workTree: string, target: string): string {
  const posix = relative(workTree, target).split(sep).join("/");
  return `/${posix.replace(/[*?[\]\\ #!]/gu, (character) => `\\${character}`)}`;
}

// `.git` is a directory in an ordinary checkout and a file in a worktree or submodule, and the
// project directory is often NOT the work-tree root -- `project_dir` pointing at one package of a
// repository is ordinary -- so this walks up until it finds one. A linked worktree has its own
// gitdir but shares the main checkout's `info/exclude`, which `commondir` points at, so excludes
// added here apply the way `git status` in that worktree reads them.
async function resolveGitRepo(from: string): Promise<{ workTree: string; commonDir: string } | undefined> {
  let workTree = resolve(from);
  for (;;) {
    const commonDir = await gitDirAt(workTree);
    if (commonDir !== undefined) return { workTree, commonDir };
    const parent = dirname(workTree);
    if (parent === workTree || parent === parse(workTree).root) return undefined;
    workTree = parent;
  }
}

async function gitDirAt(workTree: string): Promise<string | undefined> {
  const dotGit = join(workTree, ".git");
  // `stat`, not `lstat`: a symlinked `.git` is a real checkout and must not be skipped.
  let kind;
  try { kind = await stat(dotGit); } catch { return undefined; }
  if (kind.isDirectory()) return dotGit;
  if (!kind.isFile()) return undefined;
  let pointer: string;
  try { pointer = await readFile(dotGit, "utf8"); } catch { return undefined; }
  const match = /^gitdir:[ \t]*(.+?)[ \t]*$/mu.exec(pointer);
  if (!match?.[1]) return undefined;
  const gitDir = resolve(workTree, match[1]);
  try {
    const common = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
    if (common) return resolve(gitDir, common);
  } catch { /* not a linked worktree: its own gitdir holds info/exclude */ }
  return gitDir;
}

// Only the leading `---` block counts: `alwaysApply: true` in the body is prose, not frontmatter.
function frontmatter(contents: string): string {
  // A BOM before `---` is still frontmatter to every YAML reader, so it must not change the answer.
  if (contents.startsWith("\uFEFF")) contents = contents.slice(1);
  if (!contents.startsWith("---")) return "";
  const end = contents.indexOf("\n---", 3);
  return end === -1 ? "" : contents.slice(0, end);
}

function expandHome(path: string, userHome: string): string {
  if (path.startsWith("~/")) return resolve(userHome, path.slice(2));
  if (!isAbsolute(path)) throw new AppError("CONFIGURATION_ERROR", `cursor rules_file must be absolute or begin with ~/: ${path}`);
  return resolve(path);
}
