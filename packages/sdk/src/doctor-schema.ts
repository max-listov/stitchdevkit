import { access } from 'node:fs/promises';
import { z } from 'zod';
import { type Presence, presenceOf } from './fs-presence.ts';

const ConsumerDoctorStateSchema = z.enum([
  'not-adopted',
  'adopted-unverified',
  'verified',
  'stale',
  'ready-for-update',
]);

export const ConsumerDoctorResultSchema = z.object({
  schemaVersion: z.literal(1),
  state: ConsumerDoctorStateSchema,
  ready: z.boolean(),
  currentVersion: z.string().nullable(),
  targetVersion: z.string().nullable(),
  checks: z.array(
    z.object({
      id: z.string().min(1),
      status: z.enum(['passed', 'warning', 'failed']),
      blocking: z.boolean(),
      detail: z.string().min(1),
    }),
  ),
  nextCommand: z.string().min(1).nullable(),
});
export type ConsumerDoctorResult = z.infer<typeof ConsumerDoctorResultSchema>;

/** One finding of the doctor. */
export type DoctorCheck = ConsumerDoctorResult['checks'][number];

/** Whether a path is there, in the three answers a readiness check must not merge. */
export function fileState(file: string): Promise<Presence<void>> {
  return presenceOf(() => access(file));
}

/** Why a path could not be judged, for the line a person reads. */
export function unreadableReason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
