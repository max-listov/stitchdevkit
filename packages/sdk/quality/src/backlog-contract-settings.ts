import path from 'node:path';
import {
  type BacklogContractInput,
  BacklogContractInputSchema,
  type BacklogContractSettings,
} from './backlog-contract-schema.ts';
import { identityRefinementProblem } from './participant-identity-refinements.ts';
import { readPassport } from './passport.ts';
import { backlogSettingsFromPassport } from './passport-content.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

/** Task classification is suite policy; a declaration replaces a default by field. */
const REQUIRED_TASK_FIELDS: NonNullable<BacklogContractSettings['requiredFields']> = [
  { field: 'category', since: '2026-11-04 00:00 +07:00', basis: 'updated' },
  { field: 'priority', since: '2026-11-04 00:00 +07:00', basis: 'updated' },
];

/**
 * The settings one inspection runs with: the repository's declaration, then the
 * arguments the caller gave.
 */
export async function resolveBacklogContractSettings(
  input: BacklogContractInput,
): Promise<BacklogContractSettings> {
  /*
   * The repository's own declaration is the floor; an explicit argument is the
   * caller overriding it for a one-off, which is why it wins.
   */
  const declared = await readPassport(input.root);
  /*
   * The declaration is sectioned and these settings are flat, so the mapping is
   * named rather than spread. It used to be a spread, and the two schemas then
   * disagreed in the worst possible direction: the declaration declared keys the
   * strict settings schema refused, and the merge went through the second. A
   * file written exactly to the published shape killed the gate with a raw list
   * of Zod issues — no file name, no word that a declaration was being read.
   * A named mapping cannot carry a key these settings do not have.
   */
  const inspection = declared === null ? {} : backlogSettingsFromPassport(declared);
  /*
   * Refused with an address. The merge used to throw Zod's issue list
   * unwrapped, so a consumer met a bare JSON array naming neither the file nor
   * the fact that a declaration had been read, and went looking for a fault in
   * their own tree. The declaration parses on its own three lines above and
   * has a message that says so; this is the second place a settings error can
   * surface, and it had no words at all.
   */
  /*
   * An argument the caller did not give is not an argument. A spread carries an
   * explicitly-undefined key as a PRESENT key, so `{ root, requiredFields:
   * config.requiredFields }` with an absent config wiped the repository's own
   * rules and reported green — through public API, silently, which is the shape
   * this whole contract exists to refuse.
   */
  const given = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
  const merged = BacklogContractInputSchema.safeParse({ ...inspection, ...given });
  if (!merged.success) {
    throw new Error(
      `these backlog contract settings are not usable${
        declared === null
          ? ''
          : ` — ${PASSPORT_FILE} in ${path.resolve(input.root)} was read and merged with the arguments given`
      }: ${merged.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  const parsed = merged.data;
  if (
    parsed.participantIdentitySince !== undefined &&
    parsed.participantPolicy === undefined
  )
    throw new Error(
      'participant-policy-required: identity enforcement requires a declared repository policy',
    );
  const refinement = identityRefinementProblem(parsed);
  if (refinement !== null) throw new Error(refinement.message);
  const fields = parsed.requiredFields ?? [];
  return {
    ...parsed,
    requiredFields: [
      ...fields,
      ...REQUIRED_TASK_FIELDS.filter(
        (required) => !fields.some((field) => field.field === required.field),
      ),
    ],
  };
}
