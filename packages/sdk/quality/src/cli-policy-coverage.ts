import type { CliContext } from './cli-context.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

/** The refusal both policy commands end on when the passport defers a rule the suite does not ship. */
export const COVERAGE_REFUSAL = `\n❌ ${PASSPORT_FILE} defers a rule this suite does not ship.`;

/** One indented line per deferred name that is not a shipped rule. */
export function reportRuleCoverage(
  context: CliContext,
  problems: readonly string[],
): void {
  for (const problem of problems) context.err(`  ${problem}`);
}
