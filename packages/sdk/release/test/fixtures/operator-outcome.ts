import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { finishReleaseProgress } from '../../src/progress/attempt-finished.ts';
import type { ReleaseAttemptFinishedEvent } from '../../src/progress/progress-contract.ts';
import { ReleaseProgress } from '../../src/progress/progress-stream.ts';
import { failedReleaseResult } from '../../src/release/result.ts';
import type { ReleaseCommandResult } from '../../src/release/result-schema.ts';

/** The refusal the consumer's release met: the operator's disk could not hold its gate workspace. */
export const GATE_WORKSPACE_REFUSAL =
  'gate-workspace-would-not-fit: 2.01 GiB free under /tmp/devkit-direct-gates, and a gate run needs 1.11 GiB for the checkout plus 2.00 GiB reserve. Nothing was written; free space and run again.';

/**
 * A release refused on the operator's machine, as `deploy` ends it: the result the operator is
 * shown and the terminal event its progress stream closed with. The stream is a real one in
 * `root`, entered into the operator's own gates and never into the node, so the outcome is the
 * one the stream itself decides — `refused-before-production` — not one a test wrote down.
 */
export async function refusedOperatorOutcome(input: {
  root: string;
  observation: ReleaseObservationIdentity | null;
  transport?: ReleaseCommandResult['transport'];
  invocationId?: string;
  sha?: string;
  detail?: string;
  startedAt?: Date;
}): Promise<{ result: ReleaseCommandResult; finished: ReleaseAttemptFinishedEvent }> {
  const invocationId = input.invocationId ?? randomUUID();
  const progress = new ReleaseProgress(
    path.join(input.root, `${invocationId}.ndjson`),
    invocationId,
    { write: () => {} },
  );
  progress.enter('local');
  const result = failedReleaseResult({
    command: 'deploy',
    sha: input.sha ?? 'c'.repeat(40),
    transport: input.transport ?? 'direct',
    startedAt: input.startedAt ?? new Date(Date.now() - 49_000),
    error: new Error(input.detail ?? GATE_WORKSPACE_REFUSAL),
    invocationId,
    observation: input.observation,
  });
  const finished = finishReleaseProgress(progress, result);
  progress.dispose();
  if (!finished) throw new Error('the stream was already closed');
  return { result, finished };
}
