import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { AppError } from "../core/errors.ts";

// Cursor's rules are PROJECT-scoped: it reads `<project>/AGENTS.md` and `<project>/.cursor/rules/*.mdc`,
// walking up only through the project's own ancestors. A QiYan worker's project lives under the
// projects root, not under the owner's home, so `~/.cursor/rules` is never on that path and a worker
// starts with none of the owner's standing instructions. Measured against @cursor/sdk 1.5.3/1.5.4 and
// against `cursor-agent` itself, which behaves the same way.
//
// The fix is a plain copy, made once, into a directory QiYan has just created. Deliberately NOT a
// managed file: no digest, no rewrite on resume, no QiYan-specific name. After this runs the file is
// the project's own, and editing or deleting it is the owner's business -- which is also why it is
// never written into a directory that already existed.
//
// Split into a read and a write on purpose. The read runs BEFORE the project directory exists, so an
// unreadable `rules_file` fails creation while there is nothing to clean up: no orphaned directory
// holding the nickname hostage, and a retry that behaves exactly like the first attempt instead of
// silently producing an unruled worker.
export const PROJECT_RULES_FILENAME = "AGENTS.md";

// Both halves go straight at node:fs, which is only correct for a local workspace. The read is the
// chokepoint for that invariant: nothing can reach the write without first obtaining contents here.
// Cursor is the sole provider that can carry `rules_file` and the catalog pins cursor endpoints to
// `transport: "local"`, but that is one schema edit away from being untrue, so it is checked anyway.
export async function readProjectRules(options: {
  readonly rulesFile: string;
  readonly transport: string;
  readonly userHome: string;
}): Promise<string> {
  if (options.transport !== "local") {
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file is local-only and cannot be copied over transport ${options.transport}`);
  }
  const source = expandHome(options.rulesFile, options.userHome);
  // Fail the creation outright when the source is unreadable. The alternative -- carrying on without
  // the rules -- produces a worker that looks fine and quietly ignores every standing instruction,
  // which is the failure this whole change exists to end.
  try {
    return await readFile(source, "utf8");
  } catch (error) {
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file could not be read: ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Local-only, like the read: writes through node:fs. Reachable only with contents from
// `readProjectRules`, which is where the transport is checked -- keep it that way.
export async function writeProjectRules(options: {
  readonly projectDir: string;
  readonly contents: string;
}): Promise<{ readonly copied: boolean }> {
  const target = join(options.projectDir, PROJECT_RULES_FILENAME);
  try {
    // `wx`: never clobber. A directory QiYan just created cannot hold one, so this only fires if
    // something else wrote it first -- in which case that file wins and we say we wrote nothing.
    await writeFile(target, options.contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { copied: false };
    throw new AppError("CONFIGURATION_ERROR",
      `cursor rules_file could not be written to ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { copied: true };
}

function expandHome(path: string, userHome: string): string {
  if (path.startsWith("~/")) return resolve(userHome, path.slice(2));
  if (!isAbsolute(path)) throw new AppError("CONFIGURATION_ERROR", `cursor rules_file must be absolute or begin with ~/: ${path}`);
  return resolve(path);
}
