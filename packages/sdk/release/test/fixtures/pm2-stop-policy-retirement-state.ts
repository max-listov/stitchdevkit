import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import type {
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import type { PredecessorStopPolicyAdoption } from '../../src/contract/stop-exit-policy.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { ReleaseMetadataSchema } from '../../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { writeReleaseMetadata } from '../../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationEvidenceSchema,
} from '../../src/process/process-activation.ts';
import {
  createActivationSetIdentity,
  type ReleaseProcessBinding,
  type ReleaseProcessSnapshot,
} from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createReleaseFixture } from '../project-fixture.ts';

export const RETIREMENT_PROCESS = 'fixture-api';

export async function retirementIdentity(context: ReleaseProcessContext, pid: number) {
  const runtimeGeneration = createRuntimeGeneration(context, RETIREMENT_PROCESS);
  const binding: ReleaseProcessBinding = {
    sha: context.sha,
    releaseRoot: context.releaseRoot,
    runtimeGeneration,
    outputs: await hashOutputTrees(
      context.releaseRoot,
      runtimeGeneration.process.outputs,
      { project: context.project },
    ),
  };
  const snapshot: ReleaseProcessSnapshot = {
    pid,
    restartCount: 0,
    startedAt: 1,
    startTime: { status: 'known', value: 1, domain: 'unix-epoch', unit: 'milliseconds' },
    status: 'online',
    cwd: context.releaseRoot,
    executable: runtimeGeneration.boot.executable,
    releaseSha: context.sha,
    releaseRoot: context.releaseRoot,
    runtimeGeneration,
    definitionCanonical: true,
  };
  return { binding, snapshot };
}

export function retirementActivation(input: {
  sha: string;
  binding: ReleaseProcessBinding;
  snapshot: ReleaseProcessSnapshot;
  before?: ReleaseProcessSnapshot;
  predecessorBinding?: ReleaseProcessBinding;
}): ProcessActivationEvidence {
  const generation = input.before?.runtimeGeneration;
  const at = new Date().toISOString();
  return ProcessActivationEvidenceSchema.parse({
    schemaVersion: 2,
    planDigest: canonicalDigest({}),
    selectedProcesses: [RETIREMENT_PROCESS],
    actions: { [RETIREMENT_PROCESS]: 'reconcile' },
    bindings: { [RETIREMENT_PROCESS]: input.binding },
    activationSet: createActivationSetIdentity({
      logicalReleaseSha: input.sha,
      bindings: { [RETIREMENT_PROCESS]: input.binding },
    }),
    before: input.before ? { [RETIREMENT_PROCESS]: input.before } : {},
    after: { [RETIREMENT_PROCESS]: input.snapshot },
    predecessorBindings: input.predecessorBinding
      ? { [RETIREMENT_PROCESS]: input.predecessorBinding }
      : {},
    observation: 'complete',
    progress: {
      predecessorStop: 'attempted',
      candidateStart: 'observed',
      currentSwitch: 'completed',
      activationCompleted: true,
    },
    operations: [
      { id: 'inspect', durationMs: 0 },
      {
        id: 'delete',
        durationMs: 0,
        stops: generation
          ? [
              {
                name: RETIREMENT_PROCESS,
                wave: 0,
                pid: input.before?.pid,
                pmId: 0,
                instanceDigest: 'e'.repeat(64),
                startedAt: at,
                completedAt: at,
                exitCode: 130,
                journalExitCode: 130,
                signal: 'SIGINT',
                status: 'clean',
                commandIssued: true,
                observedStopped: true,
                removed: true,
                refusal: null,
                policy: {
                  source: generation.process.stopExitPolicy
                    ? 'generation'
                    : 'predecessor-adoption',
                  generationDigest: generation.digest,
                  contract: { kind: 'signal-exit-code', codes: [130, 143] },
                },
              },
            ]
          : [],
      },
      { id: 'start-reload', durationMs: 0 },
      { id: 'readback', durationMs: 0 },
      { id: 'save', durationMs: 0 },
    ],
    activatedAt: at,
  });
}

export async function retirementMetadata(
  context: ReleaseProcessContext,
  activation: ProcessActivationEvidence,
) {
  const options = ReleaseOptionsSchema.parse({
    command: 'verify',
    sha: context.sha,
    project: context.project,
  });
  const metadata = ReleaseMetadataSchema.parse({
    sha: context.sha,
    subject: 'retirement fixture',
    runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
    runtimeGenerations: Object.fromEntries(
      Object.entries(activation.bindings).map(([name, binding]) => [
        name,
        binding.runtimeGeneration,
      ]),
    ),
    preparedAt: activation.activatedAt,
    previousSha: activation.before[RETIREMENT_PROCESS]?.releaseSha ?? null,
    activatedAt: activation.activatedAt,
    processActivation: activation,
    logOffsets: { [RETIREMENT_PROCESS]: { error: 0, combined: 0 } },
    preflightProbes: {},
    gateEvidence: { mode: 'executed', reason: 'unit fixture metadata', gates: [] },
  });
  await writeReleaseMetadata(createReleaseLayout(options), metadata);
  return metadata;
}

export async function pm2StopPolicyRetirementFixture(
  supervisor?: ReleaseProcessSupervisor,
) {
  const f = await createReleaseFixture();
  let servingSnapshots: Record<string, ReleaseProcessSnapshot> = {};
  const project = defineReleaseProject({
    ...f.project,
    processSupervisor: supervisor ?? {
      ...f.project.processSupervisor,
      id: 'pm2',
      inspect: async () => servingSnapshots,
    },
    deployment: { deploymentId: 'retirement', environment: 'test' },
    processes: f.project.processes.map((process) => ({
      ...process,
      executable: 'worker.js',
      outputs: ['worker.js'],
      interpreter: globalThis.process.execPath,
      stopTimeoutMs: 1000,
    })),
  });
  const base = {
    project,
    stateRoot: path.join(f.runtimeRoot, 'state'),
    currentLink: path.join(f.runtimeRoot, 'current'),
  };
  const contextFor = (sha: string): ReleaseProcessContext => ({
    ...base,
    sha,
    releaseRoot: path.join(f.runtimeRoot, 'releases', sha),
  });
  const oldContext = contextFor(f.sha);
  const fixedRoot = contextFor('b'.repeat(40));
  const nextRoot = contextFor('c'.repeat(40));
  await mkdir(path.join(base.stateRoot, 'runtime'), { recursive: true });
  await mkdir(path.join(base.stateRoot, 'logs'), { recursive: true });
  for (const context of [oldContext, fixedRoot, nextRoot]) {
    await mkdir(context.releaseRoot, { recursive: true });
    await writeFile(
      path.join(context.releaseRoot, 'worker.js'),
      `const fs = require('node:fs');\nprocess.on('SIGINT', () => process.exit(130));\nprocess.on('SIGTERM', () => process.exit(143));\nfs.writeFileSync(process.env.RUNTIME_DATA_ROOT + '/ready-' + process.env.DEVKIT_RELEASE_SHA, process.env.DEVKIT_RELEASE_SHA);\nsetInterval(() => {}, 1000);\n`,
    );
  }
  const old = await retirementIdentity(oldContext, 101);
  const oldGeneration = old.binding.runtimeGeneration;
  if (!oldGeneration) throw new Error('Fixture predecessor generation missing');
  const adoption: PredecessorStopPolicyAdoption = {
    processName: RETIREMENT_PROCESS,
    sha: oldContext.sha,
    generationDigest: oldGeneration.digest,
    policy: { kind: 'signal-exit-code', codes: [130, 143] },
  };
  const fixedProject = defineReleaseProject({
    ...project,
    processes: project.processes.map((process) => ({
      ...process,
      stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] },
    })),
    processActivation: {
      ...project.processActivation,
      predecessorStopPolicyAdoptions: [adoption],
    },
  });
  const fixedContext = { ...fixedRoot, project: fixedProject };
  const nextContext = { ...nextRoot, project: fixedProject };
  const fixed = await retirementIdentity(fixedContext, 102);
  servingSnapshots = { [RETIREMENT_PROCESS]: fixed.snapshot };
  const next = await retirementIdentity(nextContext, 103);
  await retirementMetadata(
    oldContext,
    retirementActivation({ sha: oldContext.sha, ...old }),
  );
  const activation = retirementActivation({
    sha: fixedContext.sha,
    ...fixed,
    before: old.snapshot,
    predecessorBinding: old.binding,
  });
  await retirementMetadata(fixedContext, activation);
  await retirementMetadata(
    nextContext,
    retirementActivation({ sha: nextContext.sha, ...next }),
  );
  await symlink(fixedContext.releaseRoot, base.currentLink);
  const options = ReleaseOptionsSchema.parse({
    ...f.options,
    command: 'verify',
    sha: fixedContext.sha,
    project: fixedProject,
    processMode: 'supervisor',
    plan: undefined,
  });
  const [declaredAdoption] =
    fixedProject.processActivation.predecessorStopPolicyAdoptions ?? [];
  if (!declaredAdoption) throw new Error('Fixture adoption missing');
  return {
    ...f,
    options,
    oldContext,
    fixedContext,
    nextContext,
    old,
    fixed,
    next,
    activation,
    adoption: declaredAdoption,
  };
}
