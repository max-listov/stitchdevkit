import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../host-apps/catalog.ts';
import {
  captureIdentityCutoverFile,
  restoreIdentityCutoverFile,
} from '../host-apps/identity-cutover-storage.ts';
import { identityKey } from '../node/observation/release-identity.ts';
import {
  readState,
  withObservationIndexLock,
  writeState,
} from '../node/observation/release-state.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { deploymentRootRegistryFile } from './root-registry-file.ts';
import {
  inspectTargetObservationJournal,
  nextCheckpointOwnerCursor,
} from './root-relocation-journal.ts';
import {
  formatDeploymentIdentity,
  inspectDeploymentRuntimeRootSafety,
  pathsOverlap,
} from './root-safety.ts';
import {
  DeploymentRootRegistrySchema,
  readDeploymentRootRegistry,
  writeDeploymentRootRegistryUnderLock,
} from './roots.ts';

const DeploymentRootRelocationRefusalReasonSchema = z.enum([
  'deployment-root-not-found',
  'deployment-active-in-catalog',
  'deployment-observation-active',
  'root-owned-by-another-deployment',
  'target-runtime-root-invalid',
  'target-runtime-root-unsafe',
  'target-runtime-root-temporary',
  'target-runtime-root-not-canonical',
  'target-runtime-root-not-a-directory',
  'target-runtime-root-source-checkout',
  'target-runtime-root-foreign-journal',
  'target-runtime-root-journal-corrupt',
  'observation-state-newer-than-reader',
]);
type DeploymentRootRelocationRefusalReason = z.infer<
  typeof DeploymentRootRelocationRefusalReasonSchema
>;

export const DeploymentRootRelocationResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('deployment-root-relocation/v1'),
    status: z.literal('relocated'),
    identity: ReleaseObservationIdentitySchema,
    previousRuntimeRoot: AbsolutePathSchema,
    runtimeRoot: AbsolutePathSchema,
    origin: z.enum(['declared', 'issued']),
    rootRevision: z.number().int().nonnegative(),
    observationCheckpointUpdated: z.boolean(),
    observationOwnerCursor: z
      .string()
      .regex(/^v1-[0-9]{20}$/)
      .nullable(),
  }),
  z.strictObject({
    schema: z.literal('deployment-root-relocation/v1'),
    status: z.literal('unchanged'),
    identity: ReleaseObservationIdentitySchema,
    previousRuntimeRoot: AbsolutePathSchema,
    runtimeRoot: AbsolutePathSchema,
    origin: z.enum(['declared', 'issued']),
    rootRevision: z.number().int().nonnegative(),
    observationCheckpointUpdated: z.literal(false),
    observationOwnerCursor: z
      .string()
      .regex(/^v1-[0-9]{20}$/)
      .nullable(),
  }),
  z.strictObject({
    schema: z.literal('deployment-root-relocation/v1'),
    status: z.literal('refused'),
    identity: ReleaseObservationIdentitySchema,
    reason: DeploymentRootRelocationRefusalReasonSchema,
    detail: z.string().min(1),
    owner: ReleaseObservationIdentitySchema.optional(),
  }),
]);
type DeploymentRootRelocationResult = z.infer<
  typeof DeploymentRootRelocationResultSchema
>;

function refused(input: {
  identity: ReleaseObservationIdentity;
  reason: DeploymentRootRelocationRefusalReason;
  detail: string;
  owner?: ReleaseObservationIdentity;
}): DeploymentRootRelocationResult {
  return DeploymentRootRelocationResultSchema.parse({
    schema: 'deployment-root-relocation/v1',
    status: 'refused',
    identity: input.identity,
    reason: input.reason,
    detail: input.detail,
    ...(input.owner ? { owner: input.owner } : {}),
  });
}

const SAFETY_REASON_MAP = {
  invalid: 'target-runtime-root-invalid',
  unsafe: 'target-runtime-root-unsafe',
  temporary: 'target-runtime-root-temporary',
  'not-canonical': 'target-runtime-root-not-canonical',
  'not-a-directory': 'target-runtime-root-not-a-directory',
  'source-checkout': 'target-runtime-root-source-checkout',
} satisfies Record<
  Exclude<Awaited<ReturnType<typeof inspectDeploymentRuntimeRootSafety>>['kind'], 'ok'>,
  DeploymentRootRelocationRefusalReason
>;

/**
 * Relocate a retired deployment's runtime root ownership (`deployment-roots.json`) and align its
 * inactive release-observation checkpoint (`observation/index.json`).
 *
 * Serialized under the canonical lock order `catalog` -> `deployment-roots` -> `observation-index`,
 * rolling back `deployment-roots.json` if aligning the observation index fails and supporting
 * idempotent crash recovery on rerun.
 */
export async function relocateDeploymentRoot(input: {
  stateRoot: string;
  catalogFile: string;
  observationStateRoot?: string | undefined;
  profileFile?: string | undefined;
  identity: ReleaseObservationIdentity;
  targetRuntimeRoot: string;
  now?: (() => Date) | undefined;
  /** Test seam invoked after writing `deployment-roots.json` and before writing `observation/index.json`. */
  afterRootsWrite?: (() => Promise<void>) | undefined;
}): Promise<DeploymentRootRelocationResult> {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const stateRoot = path.resolve(input.stateRoot);
  const catalogFile = path.resolve(input.catalogFile);
  const observationStateRoot = input.observationStateRoot
    ? path.resolve(input.observationStateRoot)
    : undefined;
  const runBody = async (): Promise<DeploymentRootRelocationResult> => {
    const safety = await inspectDeploymentRuntimeRootSafety({
      targetRoot: input.targetRuntimeRoot,
      stateRoot,
      catalogFile,
      profileFile: input.profileFile,
      observationStateRoot,
      rejectTemporaryForDurableCatalog: true,
    });
    if (safety.kind !== 'ok') {
      return refused({
        identity,
        reason: SAFETY_REASON_MAP[safety.kind],
        detail: safety.detail,
      });
    }
    const targetRuntimeRoot = safety.runtimeRoot;
    const key = canonicalJson(identity);
    const obsKey = identityKey(identity);
    const [catalog, registry, observation] = await Promise.all([
      readHostAppsCatalog(catalogFile),
      readDeploymentRootRegistry(stateRoot),
      observationStateRoot ? readState(observationStateRoot) : Promise.resolve(null),
    ]);
    if (observation && observation.unknownKeys.length > 0) {
      return refused({
        identity,
        reason: 'observation-state-newer-than-reader',
        detail: `observation index carries unknown keys (${observation.unknownKeys.join(', ')}); upgrade this node before relocating`,
      });
    }
    const activeCatalogRow = catalog.deployments.find(
      (entry) => canonicalJson(entry.identity) === key,
    );
    if (activeCatalogRow) {
      return refused({
        identity,
        reason: 'deployment-active-in-catalog',
        detail: `${formatDeploymentIdentity(identity)} is still active in the host catalog at ${activeCatalogRow.runtimeRoot}; retire it first with deployment-retire before relocating`,
      });
    }
    const checkpoint = observation?.state.checkpoints[obsKey];
    if (checkpoint && (checkpoint.active || checkpoint.accepted)) {
      return refused({
        identity,
        reason: 'deployment-observation-active',
        detail: `${formatDeploymentIdentity(identity)} still has an active observation checkpoint at ${checkpoint.runtimeRoot}; retire it first with deployment-retire before relocating`,
      });
    }
    const existing = registry.deployments.find(
      (entry) => canonicalJson(entry.identity) === key,
    );
    if (!existing) {
      return refused({
        identity,
        reason: 'deployment-root-not-found',
        detail: `${formatDeploymentIdentity(identity)} has no recorded runtime root in ${deploymentRootRegistryFile(stateRoot)}`,
      });
    }

    const foreignRoot = registry.deployments.find(
      (entry) =>
        canonicalJson(entry.identity) !== key &&
        pathsOverlap(entry.runtimeRoot, targetRuntimeRoot),
    );
    if (foreignRoot) {
      return refused({
        identity,
        reason: 'root-owned-by-another-deployment',
        owner: foreignRoot.identity,
        detail: `${targetRuntimeRoot} overlaps ${foreignRoot.runtimeRoot}, which belongs to ${formatDeploymentIdentity(foreignRoot.identity)}`,
      });
    }
    const foreignCatalog = catalog.deployments.find(
      (entry) =>
        canonicalJson(entry.identity) !== key &&
        pathsOverlap(entry.runtimeRoot, targetRuntimeRoot),
    );
    if (foreignCatalog) {
      return refused({
        identity,
        reason: 'root-owned-by-another-deployment',
        owner: foreignCatalog.identity,
        detail: `${targetRuntimeRoot} overlaps ${foreignCatalog.runtimeRoot}, which is registered in catalog for ${formatDeploymentIdentity(foreignCatalog.identity)}`,
      });
    }
    if (observation) {
      const foreignCheckpoint = Object.values(observation.state.checkpoints).find(
        (entry) =>
          (entry.active || entry.accepted) &&
          canonicalJson(entry.identity) !== key &&
          pathsOverlap(entry.runtimeRoot, targetRuntimeRoot),
      );
      if (foreignCheckpoint) {
        return refused({
          identity,
          reason: 'root-owned-by-another-deployment',
          owner: foreignCheckpoint.identity,
          detail: `${targetRuntimeRoot} overlaps ${foreignCheckpoint.runtimeRoot}, which is observed for ${formatDeploymentIdentity(foreignCheckpoint.identity)}`,
        });
      }
    }

    const rootsNeedsUpdate = existing.runtimeRoot !== targetRuntimeRoot;
    const checkpointNeedsUpdate =
      checkpoint !== undefined && checkpoint.runtimeRoot !== targetRuntimeRoot;
    if (!rootsNeedsUpdate && !checkpointNeedsUpdate) {
      return DeploymentRootRelocationResultSchema.parse({
        schema: 'deployment-root-relocation/v1',
        status: 'unchanged',
        identity,
        previousRuntimeRoot: existing.runtimeRoot,
        runtimeRoot: targetRuntimeRoot,
        origin: existing.origin,
        rootRevision: registry.revision,
        observationCheckpointUpdated: false,
        observationOwnerCursor: checkpoint?.ownerCursor ?? null,
      });
    }

    let nextOwnerCursor: string | null = checkpoint?.ownerCursor ?? null;
    if (safety.exists) {
      const journal = await inspectTargetObservationJournal({
        targetRuntimeRoot,
        identity,
        expectedCursor: checkpoint?.ownerCursor ?? null,
      });
      if (journal.status === 'foreign') {
        return refused({
          identity,
          reason: 'target-runtime-root-foreign-journal',
          ...(journal.owner ? { owner: journal.owner } : {}),
          detail: journal.detail,
        });
      }
      if (journal.status === 'corrupt') {
        return refused({
          identity,
          reason: 'target-runtime-root-journal-corrupt',
          detail: journal.detail,
        });
      }
      if (checkpointNeedsUpdate && observation && checkpoint) {
        nextOwnerCursor = nextCheckpointOwnerCursor({
          state: observation.state,
          identity,
          previousCursor: checkpoint.ownerCursor,
          journal,
        });
      }
    } else if (checkpointNeedsUpdate) {
      nextOwnerCursor = null;
    }

    const nowIso = (input.now ?? (() => new Date()))().toISOString();
    const rootsFile = deploymentRootRegistryFile(stateRoot);
    const rootsSnapshot = rootsNeedsUpdate
      ? await captureIdentityCutoverFile(rootsFile, 0o644)
      : null;
    const nextRevision = rootsNeedsUpdate ? registry.revision + 1 : registry.revision;
    if (rootsNeedsUpdate) {
      const nextRegistry = DeploymentRootRegistrySchema.parse({
        schema: 'deployment-roots/v1',
        revision: nextRevision,
        deployments: [
          ...registry.deployments.filter(
            (entry) => canonicalJson(entry.identity) !== key,
          ),
          {
            identity,
            runtimeRoot: targetRuntimeRoot,
            origin: 'declared',
            assignedAt: nowIso,
          },
        ].sort((left, right) =>
          canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
        ),
      });
      await writeDeploymentRootRegistryUnderLock(stateRoot, nextRegistry);
    }

    if (checkpointNeedsUpdate && observationStateRoot && observation && checkpoint) {
      try {
        await input.afterRootsWrite?.();
        checkpoint.runtimeRoot = targetRuntimeRoot;
        checkpoint.ownerCursor = nextOwnerCursor;
        await writeState(observationStateRoot, observation.state);
      } catch (writeError) {
        if (rootsSnapshot !== null) {
          try {
            await restoreIdentityCutoverFile(rootsSnapshot);
          } catch (rollbackError) {
            throw new Error('deployment-root-relocation-rollback-failed', {
              cause: rollbackError,
            });
          }
        }
        throw writeError;
      }
    }

    return DeploymentRootRelocationResultSchema.parse({
      schema: 'deployment-root-relocation/v1',
      status: 'relocated',
      identity,
      previousRuntimeRoot: existing.runtimeRoot,
      runtimeRoot: targetRuntimeRoot,
      origin: rootsNeedsUpdate ? 'declared' : existing.origin,
      rootRevision: nextRevision,
      observationCheckpointUpdated: checkpointNeedsUpdate,
      observationOwnerCursor: checkpoint ? nextOwnerCursor : null,
    });
  };

  return withHostAppsCatalogLock(catalogFile, () =>
    withNodeStateLock({ stateRoot, name: 'deployment-roots' }, () =>
      observationStateRoot
        ? withObservationIndexLock(observationStateRoot, runBody)
        : runBody(),
    ),
  );
}

export function describeDeploymentRootRelocation(
  result: DeploymentRootRelocationResult,
): string {
  const who = formatDeploymentIdentity(result.identity);
  if (result.status === 'refused') {
    return `refused: ${who} (${result.reason}) — ${result.detail}`;
  }
  if (result.status === 'unchanged') {
    return `${who} · ${result.runtimeRoot} · unchanged (revision ${result.rootRevision})`;
  }
  return `${who} · ${result.previousRuntimeRoot} → ${result.runtimeRoot} · relocated (revision ${result.rootRevision}${
    result.observationCheckpointUpdated ? ', observation checkpoint aligned' : ''
  })`;
}
