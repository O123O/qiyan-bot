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

// What a turn actually runs, chosen from the provider's own catalogue and never assembled by
// QiYan parameter by parameter.
//
// `Cursor.models.list()` marks exactly one variant `isDefault` on every model the account has
// (51 of 51, measured), and each variant names a value for every parameter. That is the
// provider's statement of its own default, and it is the only source used here: no model is
// named in this file, and no level or context size is spelled out in it.
//
// A WHOLE VARIANT is picked rather than merged, because max mode is a property of the
// combination and not of any one value. The SDK's own resolver, read from the installed build:
// variants matching EVERY sent parameter, then `maxMode` when all of those are `isMaxMode`. So
// attaching a default effort to an owner's ordinary-tier context can narrow the match down to a
// max-mode variant and buy the dearer tier with neither of them asking for it. Choosing among
// declared variants cannot: whatever is sent is a combination the catalogue describes, and its
// tier is the one the catalogue puts on it.
//
// The one judgement QiYan makes is to prefer an ordinary variant over a max-mode one when the
// owner has not asked for max mode -- a pricing tier is not something to buy on their behalf --
// and it says so through `downgraded`. When a model offers no ordinary variant at all,
// nothing is sent: the bill stays what it was before QiYan sent anything, and the panel says
// why rather than claiming a value.
export interface CursorSelectionChoice {
  // Exactly one declared variant's parameters, or the owner's own when no variant admits them.
  // Empty means send nothing at all.
  readonly params: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  // True when `params` are a variant the catalogue declares, so its tier is known.
  readonly declared: boolean;
  readonly maxMode: boolean;
  // Every parameter on which the chosen variant differs from the provider's declared default,
  // set only when that default was a max-mode variant. A LIST, not one entry: the nearest
  // ordinary variant can differ on more than one dial, and taking "the first difference" meant
  // the reported downgrade was whichever parameter Cursor happened to list first -- an effort
  // level printed as a context length. The caller picks the parameter it is reporting, by id.
  readonly downgraded?: ReadonlyArray<{ readonly id: string; readonly from: string; readonly to: string }>;
  // Set when the model declares no ordinary variant AT ALL -- there is no tier to fall back to,
  // whatever anyone picks. This is the one the panel speaks for.
  readonly everyVariantMaxMode?: true;
  // Set when the model HAS ordinary variants but none admits what the owner asked for. A
  // different statement, kept separate: "this model has no ordinary tier" and "your choice has
  // none" are not the same sentence, and the panel must not print the first for the second.
  readonly noOrdinaryVariantForChoice?: true;
}

export function resolveSelection(
  parameters: unknown,
  variants: unknown,
  wanted: ReadonlyArray<{ readonly id: string; readonly value: string }> = [],
): CursorSelectionChoice | undefined {
  const known = declaredParameterIds(parameters);
  const asked = wanted.filter((param) => known.has(param.id));
  const rows = Array.isArray(variants)
    ? (variants as ReadonlyArray<{ params?: unknown; isDefault?: unknown; isMaxMode?: unknown }>)
      .flatMap((variant) => {
        const params = variantParams(variant, known);
        return params === undefined ? [] : [{ params, isDefault: variant.isDefault === true, isMaxMode: variant.isMaxMode === true }];
      })
    : [];
  const ownOnly = asked.length === 0
    ? undefined
    : { params: asked, declared: false, maxMode: isMaxModeFor(asked, rows) };
  if (rows.length === 0) return ownOnly;
  const matching = rows.filter((variant) =>
    asked.every((param) => variant.params.some((other) => other.id === param.id && other.value === param.value)));
  if (matching.length === 0) return ownOnly;
  const ordinary = matching.filter((variant) => !variant.isMaxMode);
  if (ordinary.length === 0) {
    // Nothing to pick that does not cost more. The owner's own values still go out -- that is
    // their choice, already made with the tier marked beside it -- but QiYan adds nothing to it.
    return {
      ...(ownOnly ?? { params: [], declared: false, maxMode: false }),
      ...(asked.length === 0 ? { everyVariantMaxMode: true as const } : { noOrdinaryVariantForChoice: true as const }),
    };
  }
  const declaredDefault = rows.find((variant) => variant.isDefault);
  // Closest to the provider's default among the ordinary ones, so an owner who sets one dial
  // gets the provider's own values on the others rather than whichever variant came first.
  const chosen = ordinary.find((variant) => variant.isDefault)
    ?? [...ordinary].sort((left, right) => distance(left.params, declaredDefault) - distance(right.params, declaredDefault))[0]!;
  const moved = declaredDefault !== undefined && declaredDefault.isMaxMode
    ? differing(chosen.params, declaredDefault.params)
    : [];
  return {
    params: chosen.params,
    declared: true,
    maxMode: false,
    ...(moved.length === 0 ? {} : { downgraded: moved }),
  };
}

// The provider's default for a model nobody has set anything on.
export function defaultSelection(parameters: unknown, variants: unknown): CursorSelectionChoice | undefined {
  return resolveSelection(parameters, variants);
}

// The SDK's own rule, read from the installed build rather than guessed at: with no parameters it
// is false outright, and otherwise it is max mode only when EVERY variant matching all of them is
// `isMaxMode`.
function isMaxModeFor(
  params: ReadonlyArray<{ id: string; value: string }>,
  rows: ReadonlyArray<{ params: ReadonlyArray<{ id: string; value: string }>; isMaxMode: boolean }>,
): boolean {
  if (params.length === 0) return false;
  const matching = rows.filter((variant) =>
    params.every((param) => variant.params.some((other) => other.id === param.id && other.value === param.value)));
  return matching.length > 0 && matching.every((variant) => variant.isMaxMode);
}

function differing(
  params: ReadonlyArray<{ id: string; value: string }>,
  against: ReadonlyArray<{ id: string; value: string }>,
): Array<{ id: string; from: string; to: string }> {
  return params.flatMap((param) => {
    const was = against.find((other) => other.id === param.id)?.value;
    return was === undefined || was === param.value ? [] : [{ id: param.id, from: was, to: param.value }];
  });
}

function distance(
  params: ReadonlyArray<{ id: string; value: string }>,
  against: { params: ReadonlyArray<{ id: string; value: string }> } | undefined,
): number {
  return against === undefined ? 0 : differing(params, against.params).length;
}

// A variant's parameters, kept to the ones the model declares. A default variant can carry a
// parameter the model's own `parameters` list does not mention (measured on one model), and
// sending a parameter the catalogue does not declare is not something to do on its behalf.
function variantParams(
  variant: { params?: unknown },
  known: ReadonlySet<string>,
): Array<{ id: string; value: string }> | undefined {
  if (!Array.isArray(variant.params)) return undefined;
  return (variant.params as ReadonlyArray<{ id?: unknown; value?: unknown }>).flatMap((param) =>
    typeof param?.id === "string" && typeof param.value === "string" && known.has(param.id)
      ? [{ id: param.id, value: param.value }]
      : []);
}

function declaredParameterIds(parameters: unknown): ReadonlySet<string> {
  if (!Array.isArray(parameters)) return new Set();
  return new Set((parameters as ReadonlyArray<{ id?: unknown }>).flatMap((parameter) =>
    typeof parameter?.id === "string" ? [parameter.id] : []));
}
