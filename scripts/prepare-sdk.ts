import path from 'node:path';
import { requireProcess } from '../test/fixtures/run-process.ts';
import { isolatedTestEnvironment } from './coverage-test-run.ts';
import { GATE_SCRATCH_ENVIRONMENT } from './gate-scratch-environment.ts';

const REPOSITORY = path.resolve(import.meta.dir, '..');
const PREPARE_TIMEOUT_MS = 120_000;

/** The scratch root of the gate run that prepares for every stage of it. */

/**
 * One SDK archive for the whole run: packed once from the author tree, then copied by every case
 * that needs one. Returns the descriptor the cases read; `assertPreparedSdkCurrent` proves at the
 * end of the run that the tree and the archive are still what the descriptor records.
 */
export async function prepareGateSdk(input: {
  scratchRoot: string;
  environment: Record<string, string | undefined>;
  signal?: AbortSignal;
}): Promise<string> {
  const outputRoot = path.join(input.scratchRoot, 'prepared-sdk');
  await requireProcess(
    [
      'bun',
      path.join(REPOSITORY, 'test/fixtures/pack-sdk-artifact.ts'),
      path.join(REPOSITORY, 'packages/sdk'),
      outputRoot,
    ],
    REPOSITORY,
    {
      ...(input.signal ? { signal: input.signal } : {}),
      environmentWith: input.environment,
      timeoutMs: PREPARE_TIMEOUT_MS,
    },
  );
  return path.join(outputRoot, 'prepared-sdk.json');
}

/** The gate's `prepare:sdk` stage: the same preparation, into the scratch the gate run owns. */
if (import.meta.main) {
  const scratchRoot = Bun.env[GATE_SCRATCH_ENVIRONMENT];
  if (!scratchRoot)
    throw new Error(`prepare-sdk-needs-a-run: ${GATE_SCRATCH_ENVIRONMENT} is unset`);
  console.log(
    await prepareGateSdk({
      scratchRoot,
      environment: isolatedTestEnvironment(Bun.env, scratchRoot),
    }),
  );
}
