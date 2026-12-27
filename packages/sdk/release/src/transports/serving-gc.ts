import { z } from 'zod';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { childFailureText } from './child-failure-text.ts';
import { runServingRunner } from './serving-runner.ts';

const ServingGarbageCollectionSchema = z.strictObject({
  schema: z.literal('release-serving-gc/v1'),
  status: z.enum(['collected', 'failed']),
  sha: GitShaSchema,
  /** The cleanup summaries the node printed, one per intent it ran. */
  cleanups: z.array(z.unknown()),
  failureDetail: z.string().nullable(),
});
const CleanupLineSchema = z.object({ releaseCleanup: z.unknown() });

type ServingGarbageCollection = z.infer<typeof ServingGarbageCollectionSchema>;

/**
 * Reclaim what the node holds beyond its retention — from the operator.
 *
 * Collection used to run only as the deferred step of a release, with the
 * runner of the release that scheduled it. A node whose collection had failed
 * kept the bytes until it released again, and the release it needed was the one
 * those bytes stopped from starting; a fix in the engine reached it only through
 * that same release. This runs `gc --schedule` against the serving release with
 * a runner built from this checkout, without the production lock: collection
 * yields to a release on its own, and would take the lock for a competitor.
 */
export async function collectServingGarbage(input: {
  config: ReleaseDeployConfig;
  executables?: { ssh?: string; scp?: string };
}): Promise<ServingGarbageCollection> {
  const run = await runServingRunner({
    config: input.config,
    command: 'gc --schedule',
    lock: false,
    purpose: 'collection',
    timeoutMs: 30 * 60_000,
    ...(input.executables ? { executables: input.executables } : {}),
  });
  const cleanups = run.stdout
    .split('\n')
    .filter((line) => line.startsWith('{"releaseCleanup"'))
    .flatMap((line) => {
      const summary = CleanupLineSchema.safeParse(parseJsonOrNull(line));
      return summary.success ? [summary.data.releaseCleanup] : [];
    });
  return ServingGarbageCollectionSchema.parse({
    schema: 'release-serving-gc/v1',
    status: run.exitCode === 0 ? 'collected' : 'failed',
    sha: run.sha,
    cleanups,
    failureDetail: run.exitCode === 0 ? null : childFailureText(run.stderr, ''),
  });
}
