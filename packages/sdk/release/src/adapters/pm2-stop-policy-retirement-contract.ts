import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import {
  canonicalDigest,
  canonicalJson,
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  PredecessorStopPolicyAdoptionSchema,
  permitsStopExit,
} from '../contract/stop-exit-policy.ts';
import { ReleaseVerificationSchema } from '../engine/evidence-schema.ts';
import { ProcessStopEvidenceSchema } from '../process/process-activation-stop.ts';
import {
  ReleaseProcessBindingSchema,
  ReleaseProcessSnapshotSchema,
} from '../process/process-binding.ts';

export const Pm2StopPolicyRetirementScopeSchema = z.strictObject({
  schema: z.literal('pm2-stop-policy-retirement-scope/v1'),
  projectId: z.string().min(1),
  deploymentIdentity: ReleaseObservationIdentitySchema.nullable(),
  supervisor: z.literal('pm2'),
  runtimeRoot: AbsolutePathSchema,
  stateRoot: AbsolutePathSchema,
  currentLink: AbsolutePathSchema,
  adoption: PredecessorStopPolicyAdoptionSchema,
});

const ProcessIdentitySchema = z.strictObject({
  snapshot: ReleaseProcessSnapshotSchema,
  binding: ReleaseProcessBindingSchema,
});
export const Pm2StopPolicyRetirementContentSchema = z.strictObject({
  schema: z.literal('pm2-stop-policy-adoption-retirement/v1'),
  scope: Pm2StopPolicyRetirementScopeSchema,
  scopeDigest: Sha256HexSchema,
  predecessor: ProcessIdentitySchema.extend({ stop: ProcessStopEvidenceSchema }),
  successor: ProcessIdentitySchema,
  verification: z.strictObject({
    boundary: z.literal('runtime-and-public-verification'),
    command: z.enum(['auto', 'deploy', 'bootstrap', 'verify']),
    report: ReleaseVerificationSchema,
    reportDigest: Sha256HexSchema,
  }),
  serving: z.strictObject({
    currentSha: GitShaSchema,
    observedAt: UtcInstantSchema,
    snapshot: ReleaseProcessSnapshotSchema,
  }),
});

/** A checksum protects owner-managed local state; this is not signed external authority. */
export const Pm2StopPolicyRetirementSchema = Pm2StopPolicyRetirementContentSchema.extend({
  digest: Sha256HexSchema,
})
  .strict()
  .superRefine((receipt, context) => {
    const { digest, ...content } = receipt;
    const refuse = (message: string) => context.addIssue({ code: 'custom', message });
    if (canonicalDigest(content) !== digest) refuse('Retirement checksum differs');
    if (canonicalDigest(receipt.scope) !== receipt.scopeDigest)
      refuse('Retirement scope checksum differs');
    const { scope, predecessor, successor, verification, serving } = receipt;
    const adoption = scope.adoption;
    const report = verification.report;
    const activation = report.processActivation;
    if (
      canonicalDigest(report) !== verification.reportDigest ||
      Object.values(report.capabilities).includes('not-checked') ||
      activation?.observation !== 'complete' ||
      activation.progress?.activationCompleted !== true ||
      activation.progress.predecessorStop !== 'attempted' ||
      activation.progress.candidateStart !== 'observed' ||
      activation.progress.currentSwitch !== 'completed' ||
      activation.servingGeneration === 'previous' ||
      activation.servingGeneration === 'unknown' ||
      activation.actions[adoption.processName] !== 'reconcile' ||
      !activation.selectedProcesses.includes(adoption.processName) ||
      canonicalJson(activation.before[adoption.processName]) !==
        canonicalJson(predecessor.snapshot) ||
      canonicalJson(activation.predecessorBindings?.[adoption.processName]) !==
        canonicalJson(predecessor.binding) ||
      canonicalJson(activation.after[adoption.processName]) !==
        canonicalJson(successor.snapshot) ||
      canonicalJson(activation.bindings[adoption.processName]) !==
        canonicalJson(successor.binding) ||
      canonicalJson(report.processBindings) !== canonicalJson(activation.bindings) ||
      canonicalJson(report.processActions) !== canonicalJson(activation.actions) ||
      report.processes[adoption.processName] !== 'online'
    )
      refuse('Retirement verified report differs from its complete activation evidence');
    const stops =
      activation?.operations
        .filter((operation) => operation.id === 'delete')
        .flatMap((operation) => operation.stops ?? [])
        .filter((stop) => stop.name === adoption.processName) ?? [];
    if (stops.length !== 1 || canonicalJson(stops[0]) !== canonicalJson(predecessor.stop))
      refuse('Retirement stop differs from its verified report');
    if (
      serving.currentSha !== report.sha ||
      canonicalJson(serving.snapshot) !== canonicalJson(successor.snapshot) ||
      Date.parse(serving.observedAt) < Date.parse(report.verifiedAt)
    )
      refuse('Retirement serving fence differs from the verified successor');
    if (
      scope.deploymentIdentity &&
      scope.deploymentIdentity.projectId !== scope.projectId
    )
      refuse('Retirement deployment identity differs');
    for (const identity of [predecessor, successor]) {
      const { snapshot, binding } = identity;
      const generation = snapshot.runtimeGeneration;
      if (
        !generation ||
        !binding.runtimeGeneration ||
        canonicalJson(generation) !== canonicalJson(binding.runtimeGeneration) ||
        !snapshot.definitionCanonical ||
        snapshot.status !== 'online' ||
        snapshot.pid <= 0 ||
        snapshot.releaseSha !== binding.sha ||
        snapshot.releaseRoot !== binding.releaseRoot ||
        generation.sha !== binding.sha ||
        generation.releaseRoot !== binding.releaseRoot ||
        generation.process.name !== adoption.processName ||
        generation.stateRoot !== scope.stateRoot ||
        generation.releaseRoot !==
          path.join(scope.runtimeRoot, 'releases', generation.sha)
      )
        refuse('Retirement process identity differs from its runtime scope');
    }
    const oldGeneration = predecessor.snapshot.runtimeGeneration;
    const newGeneration = successor.snapshot.runtimeGeneration;
    if (
      oldGeneration?.sha !== adoption.sha ||
      oldGeneration.digest !== adoption.generationDigest ||
      oldGeneration.process.stopExitPolicy !== undefined
    )
      refuse('Retirement predecessor differs from the adopted generation');
    if (
      !newGeneration?.process.stopExitPolicy ||
      !(adoption.adoptedRuntimeStatePaths ?? []).every((entry) =>
        newGeneration.process.runtimeStatePaths.includes(entry),
      ) ||
      newGeneration.sha === adoption.sha ||
      newGeneration.digest === adoption.generationDigest ||
      newGeneration.sha !== report.sha
    )
      refuse(
        'Retirement requires a successor with its own stop policy and adopted runtime state paths',
      );
    const stop = predecessor.stop;
    if (
      stop.name !== adoption.processName ||
      stop.pid !== predecessor.snapshot.pid ||
      stop.pmId === null ||
      stop.pmId === undefined ||
      stop.instanceDigest === undefined ||
      stop.status !== 'clean' ||
      stop.commandIssued !== true ||
      stop.observedStopped !== true ||
      stop.removed !== true ||
      stop.refusal !== null ||
      stop.completedAt === null ||
      stop.policy?.source !== 'predecessor-adoption' ||
      stop.policy.generationDigest !== adoption.generationDigest ||
      canonicalJson(stop.policy.contract) !== canonicalJson(adoption.policy) ||
      stop.journalExitCode === null ||
      stop.journalExitCode === undefined ||
      stop.signal === null ||
      !permitsStopExit({
        policy: adoption.policy,
        journalCode: stop.journalExitCode,
        readbackCode: stop.exitCode,
        journalSignal: stop.signal,
      })
    )
      refuse('Retirement requires the exact observed clean adoption stop');
    if (
      stop.completedAt &&
      (Date.parse(stop.startedAt) > Date.parse(stop.completedAt) ||
        (activation &&
          Date.parse(stop.completedAt) > Date.parse(activation.activatedAt)) ||
        (activation &&
          Date.parse(activation.activatedAt) > Date.parse(report.verifiedAt)))
    )
      refuse('Retirement verification does not follow its predecessor stop');
  });
export type Pm2StopPolicyRetirement = z.infer<typeof Pm2StopPolicyRetirementSchema>;
