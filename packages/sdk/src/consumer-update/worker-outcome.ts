import { z } from 'zod';
import type { FollowThrough } from './follow-through.ts';
import type { ConsumerUpdateApplyOutcome } from './schemas.ts';
import { ConsumerUpdateApplyOutcomeSchema } from './schemas.ts';

/** Shared producer/reader contract; older workers can omit follow-through metadata. */
export const ConsumerUpdateWorkerOutputSchema = z.looseObject({
  result: ConsumerUpdateApplyOutcomeSchema,
  followThrough: z
    .looseObject({
      status: z.enum(['completed', 'failed']),
      steps: z.array(
        z.looseObject({
          command: z.string(),
          exitCode: z.number().int(),
          outputTail: z.string().optional(),
        }),
      ),
      skipped: z.array(z.string()),
    })
    .nullable()
    .optional(),
});

/**
 * The consumer has an action left: pins that still name the replaced suite. After an apply the
 * suite is in; from a preview it is what applying would leave. Neither is a failed command.
 */
export const ACTION_REQUIRED_EXIT = 3;

/**
 * The owner worker's exit code. 0: applied and verified. 1: not done — adoption is required or a
 * follow-through command failed. 3: applied, with pins in the consumer that still name the replaced
 * suite; the result lists them with their replacements and the commands to run once they are edited.
 */
export function ownerWorkerExitCode(input: {
  mode: ConsumerUpdateApplyOutcome['mode'];
  staleReferences: number;
  followThrough: Pick<FollowThrough, 'status'> | null;
}): 0 | 1 | typeof ACTION_REQUIRED_EXIT {
  if (input.mode === 'adoption-required' || input.followThrough?.status === 'failed')
    return 1;
  return input.mode === 'applied' && input.staleReferences > 0 ? ACTION_REQUIRED_EXIT : 0;
}
