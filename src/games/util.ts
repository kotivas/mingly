// Small helpers shared by the game modules.

/**
 * The item at `i`, which must exist. Under noUncheckedIndexedAccess this turns "possibly undefined"
 * into one explicit invariant check instead of `!` all over a game's code; `game` names the module in
 * the error.
 */
export function at<T>(items: readonly T[], i: number, game: string): T {
  const item = items[i];
  if (item === undefined) throw new Error(`${game}: no seat ${i}`);
  return item;
}

/** True for an integer in [min, max]. */
export const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
