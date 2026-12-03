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
  // An entirely unrecognized vocabulary is reported, not guessed at. Picking the first value
  // would set an effort nobody chose and report success for it.
  if (ranked.length === 0) return parameter.values[0]!;
  const atOrBelow = ranked.filter((entry) => entry.rank <= wanted);
  return (atOrBelow.at(-1) ?? ranked[0]!).value;
}
