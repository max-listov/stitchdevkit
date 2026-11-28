import path from 'node:path';
import { validateSuccessfulProcessActivation } from '../process/process-activation.ts';
import type { ReleaseRetentionMetadata } from './evidence-schema.ts';
import type { ReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { readVerificationProcessContract } from './verification-process-contract.ts';

/** Validate settled historical evidence before retention can remove any release. */
export async function validateRetainedProcessActivation(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  metadata: ReleaseRetentionMetadata;
}): Promise<void> {
  const evidence = input.metadata.processActivation;
  if (
    !evidence ||
    input.metadata.processActivationIntent ||
    Object.keys(evidence.actions).length === 0
  )
    return;
  const { layout } = input;
  if (input.metadata.sha !== path.basename(layout.releaseRoot))
    throw new Error('Retained process activation generation SHA differs');
  if (
    evidence.activationSet &&
    evidence.activationSet.logicalReleaseSha !== input.metadata.sha
  )
    throw new Error('Retained process activation logical SHA differs');
  const { processOutputs } = await readVerificationProcessContract(
    { ...input.options, sha: input.metadata.sha },
    evidence,
    null,
  );
  validateSuccessfulProcessActivation({
    processOutputs,
    expectedSelectedProcesses: evidence.selectedProcesses,
    evidence,
  });
}
