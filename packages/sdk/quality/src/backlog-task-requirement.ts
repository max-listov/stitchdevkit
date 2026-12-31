import { fieldOf, precedes } from './backlog-contract-corpus.ts';
import type { RequirementBasis } from './passport-rules-schema.ts';

type DatedRequirement = { readonly since: string; readonly basis?: RequirementBasis };

/**
 * Whether a task owes a dated requirement, and the sentence that says why.
 *
 * `created` asks it of work written from the threshold; `updated` asks it of every unclosed task
 * edited from the threshold, and a closed record — never edited again — is not asked. A task
 * without the date the basis reads falls under the requirement, because nothing places it before.
 */
export function owes(
  text: string,
  requirement: DatedRequirement,
  closedRecord: boolean,
): { owed: false } | { owed: true; dated: string } {
  const basis = requirement.basis ?? 'created';
  if (basis === 'updated' && closedRecord) return { owed: false };
  const date = fieldOf(text, basis);
  if (date !== null && precedes(date, requirement.since)) return { owed: false };
  return {
    owed: true,
    dated:
      date === null
        ? `has no ${basis} date, and an undated task falls under every requirement because nothing places it before one`
        : `${basis} ${date}`,
  };
}
