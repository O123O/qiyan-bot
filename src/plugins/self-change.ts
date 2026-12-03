import { AppError } from "../core/errors.ts";

// The mechanical half of the self-change loop (design §7).
//
// §7's steps that a procedure can carry out — branch, edit, review, open a PR — stay a
// procedure. The two that must not depend on anyone following a procedure are here, because
// they are the ones whose failure is silent: whether a change is in scope at all, and whether a
// canary actually exercised the plugin it claims to have validated.

// Paths a plugin change may touch. A `/**` suffix matches everything beneath a directory; any
// other entry is an exact file.
//
// Deliberately a literal list rather than a rule. Revision 1 of the design had a prose guardrail
// ("only plugin code"), which the proposing agent would itself have had to adjudicate — and an
// agent deciding whether its own diff counts as plugin code is not a check.
export const DEFAULT_PLUGIN_SCOPE: readonly string[] = [
  "src/cursor-host/**",
  "src/chat-apps/telegram/**",
  "src/chat-apps/slack/**",
  "src/chat-apps/weixin/**",
];

// Paths that are never in scope, whatever the allowlist says.
//
// The allowlist cannot be the only check, because a change that widens the allowlist is itself a
// change — and an agent that may edit this file may grant itself anything. These two entries are
// what stop the loop from editing its own limits. `src/chat-apps/shared/**` is excluded for a
// different reason: it is the contract every adapter implements, so a change there is a change
// to all of them at once, which is core work by any honest reading.
export const NEVER_IN_SCOPE: readonly string[] = [
  "src/plugins/**",
  "src/chat-apps/shared/**",
  "src/endpoints/**",
  "src/storage/**",
  "src/production-app.ts",
];

export interface ScopeVerdict {
  readonly inScope: boolean;
  readonly allowed: readonly string[];
  // Every path that put the change out of scope, so one message names them all rather than the
  // loop discovering them one failed run at a time.
  readonly violations: readonly string[];
}

export function checkChangeScope(
  changedPaths: readonly string[],
  scope: readonly string[] = DEFAULT_PLUGIN_SCOPE,
  forbidden: readonly string[] = NEVER_IN_SCOPE,
): ScopeVerdict {
  const allowed: string[] = [];
  const violations: string[] = [];
  for (const path of changedPaths) {
    const normalized = normalize(path);
    // Checked first: a forbidden path is out of scope even when an allowlist entry would admit
    // it, which is what makes the allowlist safe to read from the repo at all.
    if (forbidden.some((pattern) => matches(normalized, pattern))) { violations.push(path); continue; }
    if (scope.some((pattern) => matches(normalized, pattern))) { allowed.push(path); continue; }
    violations.push(path);
  }
  return { inScope: violations.length === 0 && allowed.length > 0, allowed, violations };
}

// What a canary has to produce before a change is allowed to merge (§7 step 6). Three named
// artifacts, because "the canary passed" with nothing to point at is the kind of claim this
// project does not accept: a turn that ran, a steer that was acknowledged, and a cancel that
// reached a terminal state.
export interface CanaryArtifacts {
  readonly endpointId: string;
  readonly digest: string;
  readonly turnId?: string;
  readonly steerAck?: string;
  readonly cancelTerminal?: string;
}

export interface CanaryVerdict {
  readonly validated: boolean;
  readonly missing: readonly string[];
}

export function checkCanary(artifacts: CanaryArtifacts): CanaryVerdict {
  const missing: string[] = [];
  if (!artifacts.turnId) missing.push("turnId");
  if (!artifacts.steerAck) missing.push("steerAck");
  if (!artifacts.cancelTerminal) missing.push("cancelTerminal");
  return { validated: missing.length === 0, missing };
}

export function assertMergeable(scope: ScopeVerdict, canary: CanaryVerdict, checkPassed: boolean): void {
  if (!scope.inScope) {
    throw new AppError("PERMISSION_BLOCKED", `change touches paths outside plugin scope: ${scope.violations.join(", ")}`);
  }
  if (!checkPassed) throw new AppError("PERMISSION_BLOCKED", "npm run check did not pass");
  if (!canary.validated) {
    throw new AppError("PERMISSION_BLOCKED", `canary produced no ${canary.missing.join(", ")}`);
  }
}

function normalize(path: string): string {
  return path.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function matches(path: string, pattern: string): boolean {
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -2);
    return path.startsWith(prefix);
  }
  return path === pattern;
}
