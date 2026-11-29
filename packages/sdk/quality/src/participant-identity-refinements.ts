import { z } from 'zod';

/** The limit of active `in-progress/` tasks per executor, as a passport and a direct caller declare it. */
export const WipLimitSchema = z.number().int().min(1).max(100);

/**
 * The rules that sharpen `participantIdentitySince` and mean nothing without it. One list read by
 * the passport and by a direct caller of the backlog contract, so the two refuse the same
 * declaration with the same words.
 */
type IdentityRefinementField =
  | 'participantSessionNameSince'
  | 'participantModelRequiredSince'
  | 'participantProjectSince';

const IDENTITY_REFINEMENTS: readonly { field: IdentityRefinementField; code: string }[] =
  [
    {
      field: 'participantSessionNameSince',
      code: 'participant-session-name-requires-identity',
    },
    {
      field: 'participantModelRequiredSince',
      code: 'participant-model-required-requires-identity',
    },
    {
      field: 'participantProjectSince',
      code: 'participant-project-requires-identity',
    },
  ];

/** The first refinement declared without the identity rule it refines, with its refusal. */
export function identityRefinementProblem(rules: {
  participantIdentitySince?: string | undefined;
  participantSessionNameSince?: string | undefined;
  participantModelRequiredSince?: string | undefined;
  participantProjectSince?: string | undefined;
}): { field: IdentityRefinementField; message: string } | null {
  if (rules.participantIdentitySince !== undefined) return null;
  for (const { field, code } of IDENTITY_REFINEMENTS)
    if (rules[field] !== undefined)
      return {
        field,
        message: `${code}: ${field} refines participantIdentitySince, which is not declared`,
      };
  return null;
}
