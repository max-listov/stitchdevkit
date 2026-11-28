import { UtcInstantSchema } from 'stitchdevkit';
import { z } from 'zod';
import {
  TaskResultIdentitySchema,
  TaskResultIncludedFileSchema,
} from '../../packages/sdk/quality/src/task-result-contract.ts';
import { readCandidatePrivateNote } from './publication-intent.ts';

/** Private owner acceptances travel with the candidate, never in product source. */
export const TASK_RESULTS_NOTES_REF = 'refs/notes/devkit/task-results';
export const AcceptedPackageResultsSchema = z
  .array(
    z.strictObject({
      result: TaskResultIdentitySchema,
      acceptedAt: UtcInstantSchema,
      packages: z
        .array(
          z.strictObject({
            name: z.literal('stitchdevkit'),
            includedFiles: z.array(TaskResultIncludedFileSchema).min(1).max(256),
          }),
        )
        .min(1)
        .max(1)
        .refine(
          (entries) =>
            new Set(entries.map((entry) => entry.name)).size === entries.length,
          'accepted packages must be unique',
        ),
    }),
  )
  .max(64)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => JSON.stringify(entry.result))).size ===
      entries.length,
    'accepted results must be unique',
  );

export async function candidateTaskResults(input: {
  repositoryRoot: string;
  candidateSha: string;
}) {
  const noted = await readCandidatePrivateNote({ ...input, ref: TASK_RESULTS_NOTES_REF });
  const accepted = AcceptedPackageResultsSchema.safeParse(noted ?? []);
  if (!accepted.success)
    throw new Error('task-result-accepted-composition-invalid', {
      cause: accepted.error,
    });
  return accepted.data;
}
