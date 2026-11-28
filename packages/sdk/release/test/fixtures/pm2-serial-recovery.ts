import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import {
  type createPm2Supervisor,
  restoreStoppedPm2Predecessors,
} from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
} from '../../src/process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
} from '../../src/process/process-binding.ts';

export async function validateSerialPredecessorRecovery(input: {
  context: ReleaseProcessContext;
  candidateContext: ReleaseProcessContext;
  candidateBindings: Record<string, ReleaseProcessBinding>;
  actions: Record<string, ReleaseProcessAction>;
  names: string[];
  evidence: ProcessActivationEvidence;
  savedMetadata: string;
  oldRoot: string;
  origin: string;
  oldSha: string;
  supervisor: ReturnType<typeof createPm2Supervisor>;
}) {
  const {
    context,
    candidateContext,
    candidateBindings,
    actions,
    names,
    evidence,
    savedMetadata,
    oldRoot,
    origin,
    oldSha,
    supervisor,
  } = input;
  const candidateProject = candidateContext.project;
  // A prior successful wave has already deleted its row when a later wave refuses.
  const serialProject = defineReleaseProject({
    ...candidateProject,
    processes: candidateProject.processes.map((p) =>
      p.name === 'worker' ? { ...p, dependsOn: ['web'] } : p,
    ),
  });
  const serialBefore = await supervisor.inspect(context);
  let serialFailure: ProcessActivationFailure | undefined;
  try {
    await supervisor.activate(
      { ...candidateContext, project: serialProject },
      {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        selectedProcesses: names,
        targetBindingStrategy: 'disruptive',
        bindings: candidateBindings,
        actions,
        before: serialBefore,
        async switchCurrent() {
          throw new Error('Serial refusal switched current');
        },
      },
    );
  } catch (error) {
    if (!(error instanceof ProcessActivationFailure)) throw error;
    serialFailure = error;
  }
  if (!serialFailure) throw new Error('Serial stop negative control accepted');
  const serialStops = serialFailure.result.operations?.flatMap((op) => op.stops ?? []);
  expect(serialStops?.find((stop) => stop.name === 'worker')?.removed).toBeTrue();
  expect(serialStops?.find((stop) => stop.name === 'web')?.observedStopped).toBeTrue();
  const serialEvidence = ProcessActivationEvidenceSchema.parse({
    ...evidence,
    before: serialBefore,
    after: serialFailure.result.after,
    operations: serialFailure.result.operations,
    progress: serialFailure.result.progress,
  });
  await expect(
    restoreStoppedPm2Predecessors({
      context: { ...candidateContext, releaseRoot: oldRoot },
      evidence: serialEvidence,
    }),
  ).rejects.toThrow('context-mismatch');
  await expect(
    restoreStoppedPm2Predecessors({
      context: candidateContext,
      evidence: {
        ...serialEvidence,
        progress: {
          ...serialEvidence.progress,
          activationCompleted: false,
          currentSwitch: 'not-attempted',
          candidateStart: 'attempted',
        },
      },
    }),
  ).rejects.toThrow('boundary-unproven');
  const capturedApi = serialBefore.backend;
  if (!capturedApi) throw new Error('Missing untouched API');
  await expect(
    restoreStoppedPm2Predecessors({
      context: candidateContext,
      evidence: {
        ...serialEvidence,
        before: {
          ...serialBefore,
          backend: { ...capturedApi, pid: capturedApi.pid + 1 },
        },
      },
    }),
  ).rejects.toThrow('untouched-drift');
  const metadataWithoutWorker = JSON.parse(savedMetadata);
  delete metadataWithoutWorker.runtimeGenerations.worker;
  await writeFile(
    path.join(oldRoot, '.release.json'),
    JSON.stringify(metadataWithoutWorker),
  );
  await expect(
    restoreStoppedPm2Predecessors({
      context: candidateContext,
      evidence: serialEvidence,
    }),
  ).rejects.toThrow('predecessor-binding-unproven: worker');
  expect((await supervisor.inspect(context)).worker).toBeUndefined();
  await writeFile(path.join(oldRoot, '.release.json'), savedMetadata);
  const restoredSerial = await restoreStoppedPm2Predecessors({
    context: candidateContext,
    evidence: serialEvidence,
    async assertReady({ name, binding }) {
      if (name !== 'web') return;
      expect(binding.sha).toBe(oldSha);
      expect((await supervisor.inspect(context)).worker).toBeUndefined();
      await until(
        async () => {
          try {
            return (
              (await (await fetch(`${origin}/api/identity`)).json()).sha === binding.sha
            );
          } catch {
            return false;
          }
        },
        15000,
        'Restored Next readiness failed',
      );
    },
  });
  expect(restoredSerial.restoredProcesses).toEqual(['web', 'worker']);
  expect(restoredSerial.after.backend?.pid).toBe(serialBefore.backend?.pid);
  await until(
    async () => {
      try {
        return (await fetch(`${origin}/api/identity`)).ok;
      } catch {
        return false;
      }
    },
    15000,
    'Restored Next did not become ready',
  );
}
