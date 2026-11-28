import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from 'stitchdevkit';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';

export const MirrorAttemptSchema = z.strictObject({
  attempt: z.number().int().positive(),
  status: z.enum(['mirror-pending', 'mirrored']),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  message: z.string().max(2_000).nullable(),
});

export const MirrorStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.enum(['mirror-pending', 'mirrored']),
  version: ReleaseVersionSchema,
  receiptDigest: Sha256HexSchema.nullable(),
  tagObject: GitShaSchema.nullable(),
  nextRetryAt: UtcInstantSchema.nullable(),
  verifiedAt: UtcInstantSchema.nullable(),
  attempts: z.array(MirrorAttemptSchema).min(1).max(100),
});
export type MirrorState = z.infer<typeof MirrorStateSchema>;

export function mirrorRetryAt(attempt: number, failedAt: Date): string {
  const delaySeconds = Math.min(3_600, 30 * 2 ** Math.min(attempt - 1, 7));
  return new Date(failedAt.getTime() + delaySeconds * 1_000).toISOString();
}

export function appendMirrorAttempt(input: {
  previous: MirrorState | null;
  status: 'mirror-pending' | 'mirrored';
  version: string;
  receiptDigest: string | null;
  tagObject: string | null;
  startedAt: string;
  finishedAt: string;
  message?: string;
}): MirrorState {
  if (
    input.previous &&
    (input.previous.version !== input.version ||
      (input.previous.receiptDigest !== null &&
        input.previous.receiptDigest !== input.receiptDigest) ||
      (input.previous.tagObject !== null && input.previous.tagObject !== input.tagObject))
  ) {
    throw new Error('Mirror retry identity disagrees with durable prior attempts');
  }
  const attempt = (input.previous?.attempts.at(-1)?.attempt ?? 0) + 1;
  const attempts = [
    ...(input.previous?.attempts ?? []),
    {
      attempt,
      status: input.status,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      message: input.message ?? null,
    },
  ].slice(-100);
  return MirrorStateSchema.parse({
    schemaVersion: 1,
    status: input.status,
    version: input.version,
    receiptDigest: input.receiptDigest,
    tagObject: input.tagObject,
    nextRetryAt:
      input.status === 'mirror-pending'
        ? mirrorRetryAt(attempt, new Date(input.finishedAt))
        : null,
    verifiedAt: input.status === 'mirrored' ? input.finishedAt : null,
    attempts,
  });
}
