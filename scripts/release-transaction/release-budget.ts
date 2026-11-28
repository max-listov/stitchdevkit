import type { GateBudgetMode } from '../gate-budget-line.ts';

/**
 * The longest a release may take from the start of its transaction to `release-verified`, by the
 * run its gates owed: five minutes for a patch, ten for a release proven whole. A release that
 * takes longer is released less often and repaired more slowly, so one that outlives the number
 * is not published: it stops with its gates green and says which part took the time.
 */
export const RELEASE_BUDGET_SECONDS: Readonly<Record<GateBudgetMode, number>> = {
  selective: 300,
  full: 600,
};

/**
 * What the stages after the gates take up to the verdict: the second command of the release,
 * the tag, the pack, the signed origin and its read-back measured 33 to 41 s. A release is
 * judged when its gates end, the last moment it can stop with nothing published, so it must
 * reach that moment with this much left; what follows is not judged again. The clock starts
 * when the transaction's process has the node's place, before it pauses a stand or clones, so a gate run that is
 * green inside its own budget and leaves less than this is refused as a release.
 */
export const AFTER_GATES_SECONDS = 45;

/** One gate command of the transaction and what it took. */
export interface TimedGateCommand {
  name: string;
  seconds: number;
  /** Started with the gates instead of after them. */
  beside: boolean;
}

/** What the gate commands of a transaction took, each and from the first start to the last end. */
export interface TimedGates {
  /** The budget the gates said judged them; null when their output named none. */
  budgetMode: GateBudgetMode | null;
  commands: readonly TimedGateCommand[];
  wallSeconds: number;
}

const named = (mode: GateBudgetMode) => (mode === 'full' ? 'whole' : 'selective');

/** The line a release inside its budget prints when its gates end. */
export function describeReleaseBudget(
  mode: GateBudgetMode,
  elapsedSeconds: number,
): string {
  const budget = RELEASE_BUDGET_SECONDS[mode];
  return `→ release budget: the gates passed ${elapsedSeconds.toFixed(1)} s after the release began, of ${budget - AFTER_GATES_SECONDS} s (${named(mode)} run, ${budget} s to the verdict)`;
}

/**
 * The refusal of a release whose gates passed too late, or null inside the budget.
 *
 * Gates that passed and named no budget are refused too: the only other reading is the longer
 * budget, and a patch held to ten minutes because a line went missing would look like any
 * other green release.
 */
export function releaseBudgetRefusal(
  gates: TimedGates,
  elapsedSeconds: number,
): string | null {
  if (gates.budgetMode === null)
    return 'release-budget-unnamed: the gates passed and their output names no budget (`→ gate budget: …` is the last line of a green gate run), so the release cannot be held to one. Nothing is published; gate again.';
  const budget = RELEASE_BUDGET_SECONDS[gates.budgetMode];
  const allowed = budget - AFTER_GATES_SECONDS;
  if (elapsedSeconds <= allowed) return null;
  const parts = [
    `${Math.max(0, elapsedSeconds - gates.wallSeconds).toFixed(1)} s before the first gate command`,
    `${gates.wallSeconds.toFixed(1)} s from the first gate command to the last`,
    ...gates.commands.map(
      (command) =>
        `${command.name} ${command.seconds.toFixed(1)} s${command.beside ? ' beside the gates' : ''}`,
    ),
  ];
  return `release-budget-exceeded: the gates passed ${elapsedSeconds.toFixed(1)} s after the release began, against ${allowed} s (a ${named(gates.budgetMode)} run: ${budget} s to the verdict, less the ${AFTER_GATES_SECONDS} s the stages after the gates take). It took: ${parts.join(', ')}. Nothing is published; shorten the longest part and gate again, and a run on a node busy with other work is run again.`;
}
