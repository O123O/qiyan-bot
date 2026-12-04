// Resolving QiYan's reasoning-effort ladder against one Cursor model's declared parameter.
//
// Cursor has no single reasoning-effort setting. Each model declares its own parameter in the
// catalogue, and three things vary between models: the parameter's ID (`effort`, `reasoning`,
// `reasoning_effort`), which levels it offers, and what the top level is called (`xhigh` on one
// model, `extra-high` on another). Some models declare no effort parameter at all.
//
// So a request has to be resolved per model, and the resolution is LOSSY by design -- the
// alternative is refusing an effort the owner set on a previous model, which would make the
// setting unusable the moment they switch.

import { AppError } from "../core/errors.ts";

/** QiYan's ladder, lowest first. The owner always speaks in these terms. */
export const CANONICAL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type CanonicalEffort = (typeof CANONICAL_EFFORTS)[number];

// The parameter IDs observed to carry effort across the catalogue. A model's parameter list also
// holds unrelated dials (`context`, `thinking`, `fast`), so this is a whitelist rather than a
// "first parameter" guess.
const EFFORT_PARAMETER_IDS = new Set(["effort", "reasoning", "reasoning_effort"]);

// One ordered vocabulary across every model. `xhigh` and `extra-high` are the SAME rank spelled
// two ways, which is why this is a rank table and not an array index.
const RANKS = new Map<string, number>([
  ["none", 0], ["low", 1], ["medium", 2], ["high", 3],
  ["xhigh", 4], ["extra-high", 4], ["max", 5],
]);

export interface CursorModelParameter {
  readonly id?: unknown;
  readonly values?: unknown;
}

export interface EffortParameter {
  readonly id: string;
  readonly values: readonly string[];
}

export function isCanonicalEffort(value: string): value is CanonicalEffort {
  return (CANONICAL_EFFORTS as readonly string[]).includes(value);
}

// The ONE place that knows how a provider spells a declared effort.
//
// Cursor's catalogue carries plain strings; Claude and Codex carry objects --
// `supportedReasoningEfforts: Array<{ reasoningEffort: string }>` (`endpoints/claude-models.ts`),
// and Codex's `ReasoningEffortOption` adds a `description`. Handing the object shape to the
// string ranker below makes every rank `undefined`, which -- now that the silent fallback is
// gone -- would REFUSE EVERY EFFORT on both of those providers. One extractor, used by the
// resolver and by the option projection, so the two can never disagree about the shape.
export function declaredEffortValues(declared: unknown): string[] {
  if (!Array.isArray(declared)) return [];
  return declared.flatMap((entry) => {
    if (typeof entry === "string" && entry.length > 0) return [entry];
    const named = (entry as { reasoningEffort?: unknown } | null)?.reasoningEffort;
    return typeof named === "string" && named.length > 0 ? [named] : [];
  });
}

/** The model's effort dial, or undefined when it has none and no effort can be set on it. */
export function effortParameter(parameters: unknown): EffortParameter | undefined {
  if (!Array.isArray(parameters)) return undefined;
  for (const raw of parameters as CursorModelParameter[]) {
    const id = typeof raw?.id === "string" ? raw.id : undefined;
    if (id === undefined || !EFFORT_PARAMETER_IDS.has(id)) continue;
    const values = Array.isArray(raw.values)
      ? (raw.values as Array<{ value?: unknown }>).flatMap((entry) =>
        typeof entry?.value === "string" && entry.value.length > 0 ? [entry.value] : [])
      : [];
    // A declared dial with no usable values is the same as no dial: there is nothing to set.
    if (values.length === 0) return undefined;
    return { id, values };
  }
  return undefined;
}

// Round DOWN, then clamp at both ends:
//   * exact rank match            -> that value
//   * nothing at that rank        -> the highest declared value BELOW it
//   * below the model's floor     -> the floor (glm-5.2 declares only high|max, so `low` is
//                                    unreachable and the floor is the least it can do)
//   * above the model's ceiling   -> the ceiling (gemini-4-carbon tops out at `high`, so `max`
//                                    means `high` there)
//
// Down rather than up, because the owner asking for `medium` and silently being charged for
// `high` is a cost they did not agree to, while being given `low` is visible in the answer.
export function resolveEffort(parameter: EffortParameter, requested: CanonicalEffort): string {
  const wanted = RANKS.get(requested)!;
  const ranked = parameter.values
    .flatMap((value) => {
      const rank = RANKS.get(value);
      return rank === undefined ? [] : [{ value, rank }];
    })
    .sort((left, right) => left.rank - right.rank);
  // An entirely unrecognized vocabulary is REFUSED, not guessed at. Returning the first declared
  // value would set an effort nobody chose and report success for it. The rank table is a closed
  // vocabulary over an open provider enum -- Codex's `ReasoningEffort` is `string`, so a
  // provider-side addition lands here -- and QiYan must not rank a level it has never heard of.
  if (ranked.length === 0) {
    throw new AppError("UNSUPPORTED_CAPABILITY",
      `none of this model's reasoning efforts are ones QiYan can rank: ${parameter.values.join(", ")}`);
  }
  const atOrBelow = ranked.filter((entry) => entry.rank <= wanted);
  return (atOrBelow.at(-1) ?? ranked[0]!).value;
}

// What the SEND path does with a stored effort: a declared value passes through, anything else
// is resolved through the ladder, and anything that is neither is refused by name.
//
// Storage holds declared values because resolution happens at set time. This function exists for
// the values that predate that rule -- see `LocalCursorHost.selection` for why tolerating them
// is permanent rather than transitional.
export function resolveStoredEffort(parameter: EffortParameter, stored: string): string {
  if (parameter.values.includes(stored)) return stored;
  if (!isCanonicalEffort(stored)) {
    throw new AppError("UNSUPPORTED_CAPABILITY",
      `unknown reasoning effort ${stored}; this model offers ${parameter.values.join(", ")}`);
  }
  return resolveEffort(parameter, stored);
}

// Cursor's other settable dial. Separate from effort because it is a different question with a
// different vocabulary (`300k`, `1m`) and no cross-provider ladder: QiYan reports the declared
// values and sets one of them, and never ranks them.
//
// Values differ per model -- `300k|1m` on one, `256k|500k` on grok-4.7 -- so nothing here may
// assume a pair. NOTE for the owner, not for the code: every `1m` variant the catalogue declares
// is `isMaxMode: true`, which is a PRICING change, not only a size one.
// One id, because one id is what the catalogue declares. Verified against the live catalogue on
// 2026-12-03: the complete parameter set across 53 models is `context`, `effort`, `fast`,
// `optimize_for`, `reasoning`, `reasoning_effort`, `thinking`. Listing spellings Cursor does not
// use would be inventing a contract rather than reading one.
const CONTEXT_PARAMETER_IDS = new Set(["context"]);

export function contextParameter(parameters: unknown): EffortParameter | undefined {
  if (!Array.isArray(parameters)) return undefined;
  for (const raw of parameters as CursorModelParameter[]) {
    const id = typeof raw?.id === "string" ? raw.id : undefined;
    if (id === undefined || !CONTEXT_PARAMETER_IDS.has(id)) continue;
    const values = Array.isArray(raw.values)
      ? (raw.values as Array<{ value?: unknown }>).flatMap((entry) =>
        typeof entry?.value === "string" && entry.value.length > 0 ? [entry.value] : [])
      : [];
    if (values.length === 0) return undefined;
    return { id, values };
  }
  return undefined;
}

// Which of a model's context values put it into MAX MODE, which is a pricing tier and not only
// a size.
//
// This is the SDK's own rule, read from its resolver rather than guessed at: with no params it
// returns false outright (`if (0 === e.length) return false`), and with params it is max mode
// only when EVERY variant matching those params is `isMaxMode`. Applied to one value at a time,
// that is: the value is max mode when it matches at least one variant and every variant it
// matches is a max-mode one.
//
// So QiYan sends no params and gets the model's ordinary tier, and the owner who sets
// `context_len` to a value in this list is changing what their turns cost. The panel and the
// tool say so instead of listing it beside the ordinary value as if the two were alike.
export function maxModeContextValues(parameters: unknown, variants: unknown): string[] {
  const parameter = contextParameter(parameters);
  if (parameter === undefined || !Array.isArray(variants)) return [];
  const rows = variants as ReadonlyArray<{ params?: unknown; isMaxMode?: unknown }>;
  return parameter.values.filter((value) => {
    const matching = rows.filter((variant) => Array.isArray(variant?.params)
      && (variant.params as ReadonlyArray<{ id?: unknown; value?: unknown }>)
        .some((param) => param?.id === parameter.id && param?.value === value));
    return matching.length > 0 && matching.every((variant) => variant.isMaxMode === true);
  });
}
