import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import {
  isCompletedDeploymentRetirement,
  readDeploymentRetirement,
} from '../../deployment/retirement.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { NodeReleaseObservationRetirementResolution } from './release-contract.ts';
import { digest, identityKey } from './release-identity.ts';
import type { ControlRecordSchema, IndexState } from './release-state-schema.ts';

/** The `deployment-retire` invocation for one deployment, runnable on the node as written. */
export function deploymentRetireCommand(
  identity: ReleaseObservationIdentity,
  reason: string,
): string {
  return `deployment-retire --project ${identity.projectId} --deployment ${identity.deploymentId} --environment ${identity.environment} --reason ${reason}`;
}

/**
 * Whether a deployment left the node without being retired: the node has read its journal, the
 * catalog no longer holds it and its runtime root is gone, so the journal can never be followed
 * again. A first attempt whose root was never made has nothing read and is not called removed, and
 * neither is a root that cannot be read.
 */
export async function removedOutsideRetirement(input: {
  catalogFile: string;
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  ownerCursor: string | null;
}): Promise<boolean> {
  if (input.ownerCursor === null) return false;
  const key = identityKey(input.identity);
  const catalog = await readHostAppsCatalog(input.catalogFile);
  if (catalog.deployments.some((entry) => identityKey(entry.identity) === key))
    return false;
  try {
    await lstat(input.runtimeRoot);
    return false;
  } catch (error) {
    if (isMissing(error)) return true;
    // tolerates: a root the reader cannot stat; it is not called removed on a guess.
    return false;
  }
}

/**
 * The command that retires a source the reader stands on, so its refusal resolves.
 *
 * Two shapes reach it. A source that is no longer followed, is no longer in the catalog and has no
 * complete receipt is a retirement that stopped half way, or was made by calling the step
 * directly. A source still followed whose deployment is gone from the catalog and whose root is
 * gone from the disk was removed by hand: its journal will not come back, so the repair is to
 * retire it, never to reseal a journal that no longer exists. Either way the reader who is waiting
 * is told the command that completes it, with its reason filled in.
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
  const identity = ReleaseObservationIdentitySchema.parse(record.identity);
  const key = identityKey(identity);
  const checkpoint = state.checkpoints[key];
  if (!checkpoint) return null;
  if (checkpoint.active || checkpoint.accepted)
    return (await removedOutsideRetirement({
      catalogFile,
      identity,
      runtimeRoot: checkpoint.runtimeRoot,
      ownerCursor: checkpoint.ownerCursor,
    }))
      ? deploymentRetireCommand(identity, 'runtime-root-removed')
      : null;
  const catalog = await readHostAppsCatalog(catalogFile);
  if (catalog.deployments.some((entry) => identityKey(entry.identity) === key))
    return null;
  return deploymentRetireCommand(identity, 'retirement-not-completed');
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
  if (!isCompletedDeploymentRetirement(receipt, record.identity)) return null;
  return {
    kind: 'deployment-retired',
    receiptDigest: digest(receipt),
    completedAt: receipt.completedAt,
    revision: receipt.revision,
  };
}
