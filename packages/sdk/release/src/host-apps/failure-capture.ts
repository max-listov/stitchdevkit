import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { createActiveRuntimeManifestInventoryReader } from '../read-only/active-runtime-manifest-inventory.ts';
import type { HostAppIdentity, HostAppsCatalog } from './contract.ts';
import { HostAppFailureEventSchema } from './contract-events.ts';
import { digest } from './failure-journal.ts';
import { selector } from './row-projection.ts';

export const CaptureEnvironmentSchema = z.strictObject({
  invocationId: z.string().regex(/^[0-9a-f]{32}$/),
  releaseSha: GitShaSchema,
  serviceResult: z.string().min(1).max(128).optional(),
  exitCode: z.enum(['exited', 'killed', 'dumped']).optional(),
  exitStatus: z.string().max(128).optional(),
});

export type HostAppCaptureEnvironment = z.infer<typeof CaptureEnvironmentSchema>;

export const HostAppFailureCaptureResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('captured'), event: HostAppFailureEventSchema }),
  z.strictObject({ status: z.literal('ignored'), reason: z.literal('clean-stop') }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum([
      'target-unavailable',
      'inventory-unavailable',
      'release-lineage-changed',
      'binding-changed',
    ]),
  }),
]);

export type HostAppFailureCaptureResult = z.infer<
  typeof HostAppFailureCaptureResultSchema
>;

export async function resolveTarget(input: {
  catalog: HostAppsCatalog;
  target: string;
}): Promise<
  | {
      status: 'ok';
      identity: HostAppIdentity;
      releaseSha: string;
      unit: string;
      catalogRevisionSha256: string;
    }
  | {
      status: 'unavailable';
      reason:
        | 'target-unavailable'
        | 'ambiguous-target'
        | 'unsupported-contract'
        | 'inventory-unavailable';
    }
> {
  const matches: Array<{ identity: HostAppIdentity; releaseSha: string; unit: string }> =
    [];
  let inventoryUnavailable = false;
  for (const deployment of input.catalog.deployments) {
    const inventory = await createActiveRuntimeManifestInventoryReader({
      runtimeRoot: deployment.runtimeRoot,
    })();
    if (inventory.status !== 'ok') {
      inventoryUnavailable = true;
      continue;
    }
    const active = inventory.deployments.find(
      (entry) =>
        canonicalJson(entry.manifest.identity) === canonicalJson(deployment.identity),
    );
    if (!active) continue;
    for (const target of active.manifest.targets) {
      if (target.kind !== 'systemd' || !target.operator) continue;
      const identity = { ...deployment.identity, targetId: target.id };
      if (
        selector(identity) === input.target ||
        target.operator.app === input.target ||
        `${target.operator.app}/${target.operator.process ?? target.id}` === input.target
      )
        matches.push({
          identity,
          releaseSha: active.manifest.releaseSha,
          unit: target.unit,
        });
    }
  }
  if (matches.length === 0) {
    return {
      status: 'unavailable',
      reason: inventoryUnavailable ? 'inventory-unavailable' : 'target-unavailable',
    };
  }
  if (matches.length > 1) return { status: 'unavailable', reason: 'ambiguous-target' };
  const match = matches[0];
  if (!match) return { status: 'unavailable', reason: 'target-unavailable' };
  return { status: 'ok', ...match, catalogRevisionSha256: digest(input.catalog) };
}

export async function resolveCaptureTarget(input: {
  catalog: HostAppsCatalog;
  target: string;
  releaseSha: string;
}): Promise<
  | {
      status: 'ok';
      identity: HostAppIdentity;
      unit: string;
      catalogRevisionSha256: string;
    }
  | {
      status: 'unavailable';
      reason: 'target-unavailable' | 'inventory-unavailable' | 'binding-changed';
    }
> {
  const parts = input.target.split('/');
  if (parts.length !== 4) return { status: 'unavailable', reason: 'target-unavailable' };
  const [projectId, deploymentId, environment, targetId] = parts;
  const deployment = input.catalog.deployments.find(
    (entry) =>
      entry.identity.projectId === projectId &&
      entry.identity.deploymentId === deploymentId &&
      entry.identity.environment === environment,
  );
  if (!deployment || !targetId)
    return { status: 'unavailable', reason: 'target-unavailable' };
  const artifact = path.join(
    deployment.runtimeRoot,
    'releases',
    input.releaseSha,
    '.release/runtime-manifest.json',
  );
  /* A manifest that is not there and one that cannot be read are both `unavailable` in this answer, which says so. */
  const read = await presenceOf(() => readFile(artifact, 'utf8'));
  const bytes = read.status === 'ok' ? read.value : null;
  if (!bytes || Buffer.byteLength(bytes) > 1_048_576) {
    return { status: 'unavailable', reason: 'inventory-unavailable' };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes);
  } catch {
    return { status: 'unavailable', reason: 'inventory-unavailable' };
  }
  const parsed = ProductionRuntimeManifestSchema.safeParse(decoded);
  if (
    !parsed.success ||
    canonicalJson(parsed.data.identity) !== canonicalJson(deployment.identity) ||
    parsed.data.releaseSha !== input.releaseSha
  )
    return { status: 'unavailable', reason: 'inventory-unavailable' };
  const target = parsed.data.targets.find((entry) => entry.id === targetId);
  if (target?.kind !== 'systemd' || !target.operator) {
    return { status: 'unavailable', reason: 'binding-changed' };
  }
  const historicallyOwned = deployment.ownedSystemdTargets.some(
    (entry) => entry.id === target.id && entry.unit === target.unit,
  );
  if (!historicallyOwned) return { status: 'unavailable', reason: 'binding-changed' };
  return {
    status: 'ok',
    identity: { ...deployment.identity, targetId },
    unit: target.unit,
    catalogRevisionSha256: digest(input.catalog),
  };
}
