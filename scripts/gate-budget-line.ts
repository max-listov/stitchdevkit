/** Which budget judged a gate run: the one of a run that selects, or the one of a whole run. */
export type GateBudgetMode = 'selective' | 'full';

const NAMES: Readonly<Record<GateBudgetMode, string>> = {
  selective: 'selective',
  full: 'whole',
};

/**
 * The last line of a green gate run: which budget judged it and what it took of it. The release
 * transaction reads the budget back from the output of the gates it ran, so the release is held
 * to the budget the gates were, and the two cannot disagree about which run it was.
 */
export function gateBudgetLine(
  mode: GateBudgetMode,
  wallSeconds: number,
  budgetSeconds: number,
): string {
  return `→ gate budget: the ${NAMES[mode]} run took ${wallSeconds.toFixed(1)} s of its ${budgetSeconds} s`;
}

/** The budget a gate run says judged it, from its output; null when the output names none. */
export function readGateBudgetMode(output: string): GateBudgetMode | null {
  const named = [
    ...output.matchAll(/^→ gate budget: the (selective|whole) run took /gm),
  ].at(-1)?.[1];
  return named === 'selective' ? 'selective' : named === 'whole' ? 'full' : null;
}
