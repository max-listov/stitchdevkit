import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isMissing } from '../../../src/index.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationEvidenceSchema,
} from '../process/process-activation.ts';
import {
  createActivationSetIdentity,
  type ReleaseProcessBinding,
  type ReleaseProcessSnapshot,
} from '../process/process-binding.ts';
import { createReleaseLayout, getActiveReleaseSha } from './layout.ts';
import {
  activationIsSettled,
  readReleaseMetadata,
  writeReleaseMetadata,
} from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import {
  deriveObservedBindings,
  processOutputsForActivation,
} from './stages/activation-bindings.ts';
import { captureLogOffsets } from './stages/logs.ts';

export type UnsettledActivationRecoveryResult =
  | {
      status: 'already-settled';
      sha: string;
    }
  | {
      status: 'settled';
      sha: string;
      recoveredAt: string;
      auditFile: string;
      observedProcesses: string[];
    }
  | {
      status: 'refused';
      sha: string;
      reason: 'not-serving';
      detail: string;
    }
  | {
      status: 'refused-unhealthy';
      sha: string;
      reasons: string[];
      auditFile: string;
      nextStep: string;
    };

async function appendRecoveryAudit(
  auditFile: string,
  entry: Record<string, unknown>,
): Promise<void> {
  await mkdir(path.dirname(auditFile), { recursive: true });
  const prior = await readFile(auditFile, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return '';
    throw error;
  });
  await writeFileAtomic(auditFile, `${prior}${JSON.stringify(entry)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

function liveProcessMismatches(input: {
  expectedProcesses: readonly string[];
  snapshots: Record<string, ReleaseProcessSnapshot>;
  expectedSha: string;
  expectedReleaseRoot: string;
}): string[] {
  const reasons: string[] = [];
  for (const name of input.expectedProcesses) {
    const snapshot = input.snapshots[name];
    if (!snapshot) {
      reasons.push(`${name}: process is absent from supervisor`);
      continue;
    }
    if (snapshot.status !== 'online') {
      reasons.push(`${name}: process status is ${snapshot.status}, expected online`);
      continue;
    }
    if (
      snapshot.releaseSha !== input.expectedSha ||
      snapshot.releaseRoot !== input.expectedReleaseRoot
    ) {
      reasons.push(
        `${name}: bound to ${snapshot.releaseSha} (${snapshot.releaseRoot}), expected ${input.expectedSha} (${input.expectedReleaseRoot})`,
      );
      continue;
    }
    if (!snapshot.definitionCanonical) {
      reasons.push(`${name}: supervisor definition is not canonical`);
    }
  }
  return reasons;
}

/**
 * Reconcile a serving release left in `serving-composition-unsettled` / `rollback-incomplete`.
 *
 * Inspects live supervisor processes first: only when every declared process is online,
 * canonical and bound to the serving release root does it clear `processActivationIntent`,
 * record `activatedAt` and write an audit trail. Dead or drifted processes are refused
 * without mutating metadata so the operator never gets a false healthy verdict.
 */
export async function recoverUnsettledActivation(
  options: ReleaseOptions,
): Promise<UnsettledActivationRecoveryResult> {
  const layout = createReleaseLayout(options);
  const activeSha = await getActiveReleaseSha(layout);
  if (activeSha !== options.sha) {
    return {
      status: 'refused',
      sha: options.sha,
      reason: 'not-serving',
      detail: `Active release is ${activeSha ?? 'none'}, cannot settle ${options.sha}`,
    };
  }
  const metadata = await readReleaseMetadata(layout);
  if (activationIsSettled(metadata)) {
    return { status: 'already-settled', sha: options.sha };
  }

  const processContext = {
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    currentLink: layout.currentLink,
    stateRoot: layout.stateRoot,
    nodeProfileFile: options.nodeProfileFile,
  };
  const snapshots = await options.project.processSupervisor.inspect(processContext);
  const declaredProcesses = options.project.processes.map((entry) => entry.name);
  const intentSelected = metadata.processActivationIntent?.selectedProcesses;
  const expectedProcesses = (
    intentSelected && intentSelected.length > 0 ? intentSelected : declaredProcesses
  ).toSorted();
  const reasons = liveProcessMismatches({
    expectedProcesses,
    snapshots,
    expectedSha: options.sha,
    expectedReleaseRoot: layout.releaseRoot,
  });
  const auditFile = path.join(
    layout.runtimeRoot,
    'state/runtime/unsettled-recovery-audit.jsonl',
  );
  const recoveredAt = new Date().toISOString();
  const hadIntent = metadata.processActivationIntent !== null;
  const hadActivatedAt = metadata.activatedAt !== null;

  if (reasons.length > 0) {
    await appendRecoveryAudit(auditFile, {
      at: recoveredAt,
      sha: options.sha,
      status: 'refused-unhealthy',
      hadIntent,
      hadActivatedAt,
      reasons,
    });
    return {
      status: 'refused-unhealthy',
      sha: options.sha,
      reasons,
      auditFile,
      nextStep:
        'Restore the processes via `deploy --rollback <sha>` or repair the supervisor, then re-run `recover-unsettled-activation`.',
    };
  }

  const intent = metadata.processActivationIntent;
  const processOutputs = processOutputsForActivation(options, metadata);
  const intendedBindings = intent?.intendedBindings;
  const canUseIntended =
    intendedBindings !== undefined &&
    expectedProcesses.every(
      (name) =>
        intendedBindings[name]?.sha === options.sha &&
        intendedBindings[name]?.releaseRoot === layout.releaseRoot,
    );
  const bindings: Record<string, ReleaseProcessBinding> = canUseIntended
    ? intendedBindings
    : await deriveObservedBindings({ options, snapshots, processOutputs });

  const actions: ProcessActivationEvidence['actions'] =
    intent?.actions ??
    metadata.processActivation?.actions ??
    Object.fromEntries(expectedProcesses.map((name) => [name, 'reconcile']));
  const decisions =
    intent?.decisions ??
    metadata.processActivation?.decisions ??
    Object.fromEntries(
      expectedProcesses.map((name) => [
        name,
        {
          action: actions[name] ?? 'reconcile',
          reason: 'operator-unsettled-recovery',
        },
      ]),
    );
  const activatedAt = metadata.activatedAt ?? recoveredAt;
  const settledEvidence: ProcessActivationEvidence =
    ProcessActivationEvidenceSchema.parse({
      schemaVersion: 2,
      planDigest: intent?.planDigest ?? metadata.processActivation?.planDigest ?? null,
      targetBindingStrategy:
        intent?.targetBindingStrategy ??
        metadata.processActivation?.targetBindingStrategy ??
        options.project.processActivation.targetBindingStrategy,
      selectedProcesses: expectedProcesses,
      actions,
      decisions,
      bindings,
      activationSet: createActivationSetIdentity({
        logicalReleaseSha: options.sha,
        bindings,
      }),
      before: intent?.before ?? metadata.processActivation?.before ?? {},
      predecessorBindings:
        intent?.previousBindings ?? metadata.processActivation?.predecessorBindings,
      observation: 'complete',
      after: snapshots,
      operations: metadata.processActivation?.operations ?? [],
      handoff: metadata.processActivation?.handoff ?? null,
      timeline: metadata.processActivation?.timeline ?? null,
      servingGeneration: metadata.processActivation?.servingGeneration ?? null,
      interruptionMs: metadata.processActivation?.interruptionMs ?? null,
      progress: {
        candidateStart: expectedProcesses.length > 0 ? 'observed' : 'not-attempted',
        currentSwitch: 'completed',
        activationCompleted: true,
      },
      activatedAt,
    });
  const logOffsets =
    metadata.logOffsets ??
    (await captureLogOffsets(options.project, layout.stateRoot, processContext));
  await writeReleaseMetadata(layout, {
    ...metadata,
    activatedAt,
    logOffsets,
    processActivation: settledEvidence,
    processActivationIntent: null,
  });
  await appendRecoveryAudit(auditFile, {
    at: recoveredAt,
    sha: options.sha,
    status: 'settled',
    hadIntent,
    hadActivatedAt,
    observedProcesses: expectedProcesses,
  });
  return {
    status: 'settled',
    sha: options.sha,
    recoveredAt,
    auditFile,
    observedProcesses: expectedProcesses,
  };
}
