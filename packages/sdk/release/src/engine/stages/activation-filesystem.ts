import {
  type ProcessActivationEvidence,
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
} from '../../process/process-activation.ts';
import type { ProcessActivationProgress } from '../../process/process-activation-stop.ts';
import { createActivationSetIdentity } from '../../process/process-binding.ts';
import { operatorLine } from '../command-output.ts';
import type { ReleaseLayout } from '../layout.ts';
import { type readReleaseMetadata, writeReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { activationCurrent } from './activation-current.ts';
import { captureLogOffsets } from './logs.ts';

export async function activateFilesystemRelease(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  metadata: Awaited<ReturnType<typeof readReleaseMetadata>>;
  activeSha: string | null;
  planDigest: string;
  onEvidence?: (evidence: ProcessActivationEvidence) => void;
}) {
  const { options, layout, metadata, activeSha, planDigest } = input;
  const targetBindingStrategy = options.project.processActivation.targetBindingStrategy;
  const logOffsets =
    metadata.logOffsets ?? (await captureLogOffsets(options.project, layout.stateRoot));
  const current = activationCurrent(layout, options.sha, activeSha);
  const progress: ProcessActivationProgress = {
    predecessorStop: 'not-attempted',
    candidateStart: 'not-attempted',
    currentSwitch: current.isCurrentSwitched() ? 'completed' : 'not-attempted',
    activationCompleted: false,
  };
  const checkpoint = (complete: boolean) =>
    ProcessActivationEvidenceSchema.parse({
      schemaVersion: complete ? 2 : 1,
      planDigest,
      targetBindingStrategy,
      selectedProcesses: [],
      actions: {},
      decisions: {},
      bindings: {},
      activationSet: complete
        ? createActivationSetIdentity({ logicalReleaseSha: options.sha, bindings: {} })
        : null,
      before: {},
      after: {},
      operations: [],
      observation: 'complete',
      progress: { ...progress, activationCompleted: complete },
      activatedAt: new Date().toISOString(),
    });
  try {
    if (activeSha !== options.sha) {
      progress.currentSwitch = 'attempted';
      await current.switchCurrent();
      progress.currentSwitch = 'completed';
    }
    input.onEvidence?.(checkpoint(false));
    const evidence = checkpoint(true);
    await writeReleaseMetadata(layout, {
      ...metadata,
      activatedAt: evidence.activatedAt,
      logOffsets,
      processActivation: evidence,
      activationPlan: options.plan ?? null,
      processActivationIntent: null,
    });
    input.onEvidence?.(evidence);
    operatorLine(`✓ active release: ${options.sha}`);
    return evidence;
  } catch (error) {
    const evidence = checkpoint(false);
    input.onEvidence?.(evidence);
    let cause = error;
    try {
      await writeReleaseMetadata(layout, {
        ...metadata,
        activatedAt: null,
        logOffsets,
        processActivation: evidence,
      });
    } catch (checkpointError) {
      cause = new AggregateError(
        [error, checkpointError],
        'Filesystem activation failed and its durable checkpoint could not be written',
      );
    }
    throw new ProcessActivationFailure(
      'Filesystem activation did not complete',
      {
        actions: {},
        after: {},
        observation: 'complete',
        operations: [],
        progress: evidence.progress,
      },
      { cause },
    );
  }
}
