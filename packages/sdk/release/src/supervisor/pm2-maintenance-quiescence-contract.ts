import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import {
  canonicalDigest,
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/index.ts';
import { Pm2ManagerIdentitySchema } from '../adapters/pm2-manager-identity.ts';
import {
  Pm2PredecessorResourcesSchema,
  Pm2ResourceClosureSchema,
} from '../adapters/pm2-resource-contract.ts';
import { Pm2StopRowSchema, stopInstanceDigest } from '../adapters/pm2-stop-instance.ts';
import {
  ProjectIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { permitsStopExit } from '../contract/stop-exit-policy.ts';
import { ReleaseActivationAttemptSchema } from '../managed-application/application-activation-attempt.ts';
import { ProcessStopEvidenceSchema } from '../process/process-activation-stop.ts';
import { ProcessPredecessorStopTimeoutSchema } from '../process/process-activation-stop-timeout.ts';
import {
  ReleaseProcessBindingSchema,
  ReleaseProcessSnapshotSchema,
} from '../process/process-binding.ts';

const EntrySchema = z.strictObject({
  snapshot: ReleaseProcessSnapshotSchema,
  binding: ReleaseProcessBindingSchema,
  row: Pm2StopRowSchema,
  resources: Pm2PredecessorResourcesSchema,
  released: Pm2ResourceClosureSchema,
  stop: ProcessStopEvidenceSchema,
});
const ContentSchema = z.strictObject({
  schema: z.literal('pm2-maintenance-quiescence/v2'),
  sha: GitShaSchema,
  projectId: ProjectIdSchema,
  deploymentIdentity: ReleaseObservationIdentitySchema.nullable(),
  stateRoot: AbsolutePathSchema,
  currentLink: AbsolutePathSchema,
  capabilityId: z.string().min(1),
  scope: Pm2ManagerIdentitySchema,
  activation: ReleaseActivationAttemptSchema.nullable(),
  selectedProcesses: z.array(z.string().min(1)).min(1).max(256),
  candidateBindingsDigest: Sha256HexSchema,
  candidateBindings: z.record(z.string().min(1), ReleaseProcessBindingSchema),
  entries: z.record(z.string().min(1), EntrySchema),
  predecessorStopTimeouts: z.array(ProcessPredecessorStopTimeoutSchema).max(256),
  applicationActivationContext: z.string().max(65536).optional(),
  completedAt: UtcInstantSchema,
});

/** A completed observation of an exact live-to-stopped transition; stopped alone proves nothing. */
export const Pm2MaintenanceQuiescenceSchema = ContentSchema.extend({
  digest: Sha256HexSchema,
}).superRefine((proof, context) => {
  const { digest, ...content } = proof;
  const refuse = (message: string) => context.addIssue({ code: 'custom', message });
  if (canonicalDigest(content) !== digest) refuse('Quiescence checksum differs');
  if (
    quiescenceCandidateBindingsDigest(
      proof.candidateBindings,
      proof.selectedProcesses,
    ) !== proof.candidateBindingsDigest
  )
    refuse('Quiescence candidate bindings differ');
  if (proof.activation && proof.activation.sha !== proof.sha)
    refuse('Quiescence activation SHA differs');
  if (new Set(proof.selectedProcesses).size !== proof.selectedProcesses.length)
    refuse('Quiescence selection is not unique');
  if (
    canonicalDigest(Object.keys(proof.candidateBindings).sort()) !==
    canonicalDigest([...proof.selectedProcesses].sort())
  )
    refuse('Quiescence candidate inventory differs');
  if (!Object.keys(proof.entries).length)
    refuse('Quiescence predecessor inventory is empty');
  for (const [name, entry] of Object.entries(proof.entries)) {
    const { snapshot, binding, row, resources, released, stop } = entry;
    const generation = snapshot.runtimeGeneration;
    if (
      !proof.selectedProcesses.includes(name) ||
      row.name !== name ||
      row.pid <= 0 ||
      row.pm2_env.status !== 'online' ||
      snapshot.pid !== row.pid ||
      snapshot.status !== 'online' ||
      !snapshot.definitionCanonical ||
      !generation ||
      generation.digest !== binding.runtimeGeneration?.digest ||
      generation.sha !== binding.sha ||
      snapshot.releaseSha !== binding.sha ||
      snapshot.releaseRoot !== binding.releaseRoot ||
      generation.stateRoot !== proof.stateRoot ||
      generation.process.name !== name ||
      resources.leader.pid !== row.pid
    )
      refuse(`Quiescence predecessor identity differs: ${name}`);
    if (released.admittedSuccessors.length !== 0)
      refuse(`Quiescence closure cannot admit a successor: ${name}`);
    if (
      released.proofDigest !== resources.digest ||
      released.ownerDigest !==
        canonicalDigest({
          projectId: proof.projectId,
          stateRoot: proof.stateRoot,
          sha: proof.sha,
          activation: proof.activation,
        }) ||
      released.observedAt < resources.capturedAt ||
      released.observedAt > proof.completedAt
    )
      refuse(`Quiescence resource closure differs: ${name}`);
    if (
      stop.name !== name ||
      stop.pid !== row.pid ||
      stop.pmId !== row.pm_id ||
      stop.instanceDigest !== stopInstanceDigest(row) ||
      stop.status !== 'clean' ||
      stop.commandIssued !== true ||
      stop.observedStopped !== true ||
      !stop.completedAt ||
      stop.refusal !== null ||
      stop.removed === true ||
      stop.replacement ||
      stop.exitCode === null ||
      stop.journalExitCode == null ||
      stop.signal === null ||
      !permitsStopExit({
        policy: stop.policy?.contract,
        journalCode: stop.journalExitCode,
        readbackCode: stop.exitCode,
        journalSignal: stop.signal,
      })
    )
      refuse(`Quiescence stop outcome is unproven: ${name}`);
    if (stop.policy && stop.policy.generationDigest !== generation?.digest)
      refuse(`Quiescence policy identity differs: ${name}`);
  }
});
export type Pm2MaintenanceQuiescence = z.infer<typeof Pm2MaintenanceQuiescenceSchema>;

export function quiescenceCandidateBindingsDigest(
  bindings: Readonly<Record<string, z.infer<typeof ReleaseProcessBindingSchema>>>,
  names: readonly string[],
) {
  return canonicalDigest(
    Object.fromEntries(
      [...names].sort().map((name) => {
        const binding = bindings[name];
        if (!binding) throw new Error(`Quiescence candidate binding is missing: ${name}`);
        return [
          name,
          {
            sha: binding.sha,
            releaseRoot: binding.releaseRoot,
            outputs: binding.outputs,
            generationDigest: binding.runtimeGeneration?.digest,
          },
        ];
      }),
    ),
  );
}
