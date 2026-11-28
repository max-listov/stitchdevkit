import { z } from 'zod';
import { GitShaSchema } from '../../../../src/index.ts';
import { HostAppProcessInstanceSchema } from '../process-instance.ts';
import {
  Pm2ObservationFailureSchema,
  pm2ObservationFailure,
  pm2ObservationFailureCause,
} from './observation-failure.ts';

/** One observation from a bounded PM2 reader; absent metadata remains unmeasured. */
const HostAppsPm2ObservationBaseSchema = z.strictObject({
  status: z.enum(['running', 'stopped', 'missing', 'unavailable']),
  pid: z.number().int().nonnegative().nullable(),
  restarts: z.number().int().nonnegative().nullable(),
  uptimeMs: z.number().nonnegative().nullable().optional(),
  /** PM2 `monit` CPU of the process; absent when PM2 answered without it. */
  cpuPercent: z.number().nonnegative().nullable().optional(),
  /** PM2 `monit` resident memory of the process; absent when PM2 answered without it. */
  memoryCurrentBytes: z.number().nonnegative().nullable().optional(),
  releaseSha: GitShaSchema.nullable().optional(),
  releaseRoot: z.string().startsWith('/').nullable().optional(),
  instance: HostAppProcessInstanceSchema.optional(),
  failure: Pm2ObservationFailureSchema.optional(),
});
export const HostAppsPm2ObservationSummarySchema = HostAppsPm2ObservationBaseSchema.pick({
  status: true,
  failure: true,
});
export const HostAppsPm2ObservationSchema = HostAppsPm2ObservationBaseSchema.superRefine(
  (observation, context) => {
    if (observation.status === 'running' && !(observation.pid && observation.pid > 0)) {
      context.addIssue({
        code: 'custom',
        path: ['pid'],
        message: 'A running process requires an observed positive PID',
      });
    }
    if (
      (observation.status === 'missing' || observation.status === 'unavailable') &&
      observation.pid !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['pid'],
        message: 'An unobserved process cannot report a PID',
      });
    }
  },
);
export type HostAppsPm2Observation = z.infer<typeof HostAppsPm2ObservationSchema>;

export function unavailableHostAppsPm2Observation(
  failure: HostAppsPm2Observation['failure'],
): HostAppsPm2Observation {
  return {
    status: 'unavailable',
    pid: null,
    restarts: null,
    releaseSha: null,
    releaseRoot: null,
    ...(failure ? { failure } : {}),
  };
}

/** Validate injected adapters without exposing their invalid values or exception text. */
export function normalizeHostAppsPm2Observation(input: unknown): HostAppsPm2Observation {
  const parsed = HostAppsPm2ObservationSchema.safeParse(input);
  if (!parsed.success)
    return unavailableHostAppsPm2Observation(
      pm2ObservationFailure({ reason: 'invalid-row', cause: parsed.error }),
    );
  const originalFailure =
    typeof input === 'object' && input !== null && 'failure' in input
      ? input.failure
      : undefined;
  const cause = pm2ObservationFailureCause(originalFailure);
  return {
    ...parsed.data,
    ...(parsed.data.failure && cause !== undefined
      ? { failure: pm2ObservationFailure({ ...parsed.data.failure, cause }) }
      : {}),
  };
}
