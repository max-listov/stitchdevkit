import path from 'node:path';
import type { z } from 'zod';
import {
  DEPLOYMENT_RETIREMENT_STEPS,
  readDeploymentRetirement,
} from '../../deployment/retirement.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { NodeReleaseObservationRetirementResolution } from './release-contract.ts';
import { digest, identityKey } from './release-identity.ts';
import type { ControlRecordSchema, IndexState } from './release-state-schema.ts';

/**
 * The command that finishes the retirement of a source this node no longer follows.
 *
 * A source is dropped from the journal by a step of the retirement; only the whole retirement leaves
 * the receipt that resolves a reader standing on its refusal. A source that is no longer followed,
 * is no longer in the catalog and has no complete receipt is a retirement that stopped half way, or
 * was made by calling the step directly. The reader who is waiting is told what completes it.
 */
export async function observationRetirementCommand(input: {
  catalogFile: string;
  state: IndexState;
  record: z.infer<typeof ControlRecordSchema>;
}): Promise<string | null> {
  const { record, state, catalogFile } = input;
  if (
    record.status !== 'unavailable' ||
    record.reason !== 'source-unavailable' ||
    !record.identity
  )
    return null;
  if (await observationRetirementResolution(input)) return null;
  const key = identityKey(record.identity);
  const checkpoint = state.checkpoints[key];
  if (!checkpoint || checkpoint.active || checkpoint.accepted) return null;
  const catalog = await readHostAppsCatalog(catalogFile);
  if (catalog.deployments.some((entry) => identityKey(entry.identity) === key))
    return null;
  const { projectId, deploymentId, environment } = record.identity;
  return `deployment-retire --project ${projectId} --deployment ${deploymentId} --environment ${environment} --reason <why>`;
}

/**
 * Called under catalog → index locks. Absence is not retirement: only a complete
 * owner receipt can resolve this historical refusal. Current membership wins over
 * an old receipt, so a newly accepted deployment cannot lose recoverable events.
 * The journal is never edited; the caller must retain this evidence before advancing.
 */
export async function observationRetirementResolution(input: {
  catalogFile: string;
  state: IndexState;
  record: z.infer<typeof ControlRecordSchema>;
}): Promise<NodeReleaseObservationRetirementResolution | null> {
  const { record, state, catalogFile } = input;
  if (
    record.status !== 'unavailable' ||
    record.reason !== 'source-unavailable' ||
    !record.identity
  )
    return null;
  const key = identityKey(record.identity);
  const checkpoint = state.checkpoints[key];
  if (!checkpoint || checkpoint.active || checkpoint.accepted) return null;
  const catalog = await readHostAppsCatalog(catalogFile);
  if (catalog.deployments.some((entry) => identityKey(entry.identity) === key))
    return null;
  const receipt = await readDeploymentRetirement(
    path.dirname(catalogFile),
    record.identity,
  );
  if (
    !receipt ||
    identityKey(receipt.identity) !== key ||
    receipt.stoppedAt !== null ||
    !receipt.completedAt
  )
    return null;
  if (
    receipt.completed.length !== DEPLOYMENT_RETIREMENT_STEPS.length ||
    receipt.completed.some((step, index) => step !== DEPLOYMENT_RETIREMENT_STEPS[index])
  )
    return null;
  return {
    kind: 'deployment-retired',
    receiptDigest: digest(receipt),
    completedAt: receipt.completedAt,
    revision: receipt.revision,
  };
}
