import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import {
  canonicalDigest,
  canonicalJson,
  durableFiles,
  mkdirExactMode,
} from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import type { PredecessorStopPolicyAdoption } from '../contract/stop-exit-policy.ts';
import {
  type Pm2StopPolicyRetirement,
  Pm2StopPolicyRetirementSchema,
  Pm2StopPolicyRetirementScopeSchema,
} from './pm2-stop-policy-retirement-contract.ts';

const RECEIPTS_DIRECTORY = 'runtime/pm2-stop-policy-adoption-retirements';
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;

async function ensureRetirementDirectory(stateRoot: string): Promise<void> {
  const root = path.join(stateRoot, RECEIPTS_DIRECTORY);
  await mkdirExactMode(root, { mode: 0o750, recursive: true });
  // A directory-durable file also requires its newly created directory entries to survive.
  for (const parent of [stateRoot, path.dirname(root)]) {
    const handle = await open(
      parent,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

export function pm2StopPolicyRetirementScope(
  context: ReleaseProcessContext,
  adoption: PredecessorStopPolicyAdoption,
) {
  return Pm2StopPolicyRetirementScopeSchema.parse({
    schema: 'pm2-stop-policy-retirement-scope/v1',
    projectId: context.project.id,
    // Owning identity survives normal changes to build mode, profile and run commands.
    deploymentIdentity: resolveReleaseObservationIdentity(context.project),
    supervisor: context.project.processSupervisor.id,
    runtimeRoot: path.resolve(releaseRuntimeRoot(context.project)),
    stateRoot: path.resolve(context.stateRoot),
    currentLink: path.resolve(context.currentLink),
    adoption,
  });
}

export function pm2StopPolicyRetirementFile(
  context: ReleaseProcessContext,
  adoption: PredecessorStopPolicyAdoption,
): string {
  return `${RECEIPTS_DIRECTORY}/${canonicalDigest(pm2StopPolicyRetirementScope(context, adoption))}.json`;
}

/** Absence leaves the exact adoption active; malformed or unsafe owner state refuses it. */
export async function readPm2StopPolicyRetirement(
  context: ReleaseProcessContext,
  adoption: PredecessorStopPolicyAdoption,
): Promise<Pm2StopPolicyRetirement | null> {
  try {
    const boundary = await createManagedFileBoundary({
      root: context.stateRoot,
      maxReadBytes: MAX_RECEIPT_BYTES,
    });
    const source = await boundary.read(pm2StopPolicyRetirementFile(context, adoption), {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
    });
    const receipt = Pm2StopPolicyRetirementSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes)),
    );
    if (
      canonicalJson(receipt.scope) !==
      canonicalJson(pm2StopPolicyRetirementScope(context, adoption))
    )
      throw new Error('Retirement receipt belongs to another declaration or deployment');
    // A prior atomic publication may have succeeded before its directory sync refused.
    // Re-establish both barriers before the retained proof authorizes a later transition.
    await durableFiles.sync(
      path.join(context.stateRoot, pm2StopPolicyRetirementFile(context, adoption)),
    );
    return receipt;
  } catch (cause) {
    if (cause instanceof ManagedFileError && cause.code === 'FILE_NOT_FOUND') return null;
    throw new Error(`pm2-stop-policy-retirement-unproven: ${adoption.processName}`, {
      cause,
    });
  }
}

/** The immutable local receipt lives outside retained release bytes and is directory-durable. */
export async function writePm2StopPolicyRetirement(
  context: ReleaseProcessContext,
  receipt: Pm2StopPolicyRetirement,
): Promise<void> {
  const validated = Pm2StopPolicyRetirementSchema.parse(receipt);
  if (
    canonicalJson(validated.scope) !==
    canonicalJson(pm2StopPolicyRetirementScope(context, validated.scope.adoption))
  )
    throw new Error('Retirement publication scope differs');
  const relative = pm2StopPolicyRetirementFile(context, validated.scope.adoption);
  await ensureRetirementDirectory(context.stateRoot);
  const boundary = await createManagedFileBoundary({
    root: context.stateRoot,
    maxWriteBytes: MAX_RECEIPT_BYTES,
  });
  await boundary.write(
    relative,
    new TextEncoder().encode(`${JSON.stringify(validated, null, 2)}\n`),
    { replace: false, durable: true },
  );
}
