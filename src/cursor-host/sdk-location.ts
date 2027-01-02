import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WRAPPER_ENTRY = join("cursor-sdk-subagents", "dist", "index.js");

// The `lib/node_modules` of the global npm prefix QiYan itself is installed in, if it is.
function ownGlobalModules(packageRoot: string): string | undefined {
  const modules = dirname(packageRoot);
  return basename(packageRoot) === "qiyan-bot" && basename(modules) === "node_modules"
    && basename(dirname(modules)) === "lib" ? modules : undefined;
}

export interface CursorSdkChoice {
  path: string;
  source: "override" | "wrapper" | "stock";
  // An installed wrapper that CURSOR_SDK_PATH keeps from loading.
  ignoredWrapper?: string;
}

const defaultPackageRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "..");

function installedWrapper(env: NodeJS.ProcessEnv, packageRoot: string): string | undefined {
  const candidates = [
    ownGlobalModules(resolve(packageRoot)),
    join(env.HOME || homedir(), ".local", "lib", "node_modules"),
  ];
  for (const modules of candidates) {
    if (modules === undefined) continue;
    const entry = join(modules, WRAPPER_ENTRY);
    if (existsSync(entry)) return entry;
  }
  return undefined;
}

// Which @cursor/sdk QiYan loads: an explicit CURSOR_SDK_PATH, else the cursor-sdk-subagents
// wrapper installed globally beside QiYan or under ~/.local, else the bare specifier.
//
// The wrapper is looked up by path because a bare specifier resolves only from the directories
// above the bundle, which misses a wrapper under ~/.local when QiYan is installed elsewhere.
export function cursorSdkChoice(env: NodeJS.ProcessEnv = process.env, packageRoot: string = defaultPackageRoot()): CursorSdkChoice {
  const wrapper = installedWrapper(env, packageRoot);
  const override = env.CURSOR_SDK_PATH;
  if (override) {
    return { path: override, source: "override", ...(wrapper === undefined || resolve(override) === wrapper ? {} : { ignoredWrapper: wrapper }) };
  }
  return wrapper === undefined ? { path: "@cursor/sdk", source: "stock" } : { path: wrapper, source: "wrapper" };
}

export function cursorSdkPath(env: NodeJS.ProcessEnv = process.env, packageRoot: string = defaultPackageRoot()): string {
  return cursorSdkChoice(env, packageRoot).path;
}

// Whether the loaded SDK is a wrapper that makes HTTP/2 safe for agent streams.
export function cursorRoutesAgentStreams(module: unknown): boolean {
  try {
    return (module as { agentTransport?: { active?: unknown } | null } | null | undefined)?.agentTransport?.active === true;
  } catch {
    return false;
  }
}

// One line saying which SDK is in use. With the loaded module it also says whether the wrapper
// is active, since the wrapper falls back to stock behavior on its own.
export function describeCursorSdk(choice: CursorSdkChoice, module?: unknown): string {
  let kind: string = choice.source === "override" ? "set by CURSOR_SDK_PATH" : choice.source === "wrapper" ? "cursor-sdk-subagents" : "stock @cursor/sdk";
  if (module !== undefined) {
    const control = (module as { subagents?: { active?: unknown } } | null)?.subagents;
    kind = control === undefined
      ? `stock @cursor/sdk${choice.source === "override" ? ", set by CURSOR_SDK_PATH" : ""}`
      : `cursor-sdk-subagents, subagent control ${control.active === true ? "on" : "off"}, HTTP/2 routing ${cursorRoutesAgentStreams(module) ? "on" : "off"}`;
  }
  const ignored = choice.ignoredWrapper === undefined ? "" : `; CURSOR_SDK_PATH overrides the installed wrapper at ${choice.ignoredWrapper}`;
  return `Cursor SDK: ${choice.path} (${kind})${ignored}`;
}
