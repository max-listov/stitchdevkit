import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../host-apps/catalog.ts';
import { identityKey } from '../node/observation/release-identity.ts';
import {
  readState,
  withObservationIndexLock,
} from '../node/observation/release-state.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { followDeploymentReleases } from '../release-history/follow.ts';
import { releaseHistoryRootOf } from '../release-history/store.ts';
import {
  formatDeploymentIdentity,
  inspectDeploymentRuntimeRootSafety,
  pathsOverlap,
} from './root-safety.ts';
import { readDeploymentRootRegistry } from './roots.ts';

function hasDevkitRuntimeRootMarker(
  entries: readonly {
    name: string;
    isDirectory: () => boolean;
    isSymbolicLink: () => boolean;
    isFile: () => boolean;
  }[],
): boolean {
  return entries.some(
    (entry) =>
      ((entry.name === 'releases' ||
        entry.name === 'state' ||
        entry.name === 'repo.git') &&
        entry.isDirectory()) ||
      (entry.name === 'current' && entry.isSymbolicLink()) ||
      (entry.name === '.deploy.lock' && entry.isFile()),
  );
}

interface RetiredDeploymentDataContext {
  stateRoot: string;
  catalogFile: string;
  profileFile?: string | undefined;
  observationStateRoot?: string | undefined;
  identity: ReleaseObservationIdentity;
  capturedCatalogRoot?: string | undefined;
}

async function validateAndOptionallyRemoveData(
  input: RetiredDeploymentDataContext & { mode: 'preflight' | 'execute' },
): Promise<void> {
  const stateRoot = path.resolve(input.stateRoot);
  const catalogFile = path.resolve(input.catalogFile);
  const observationStateRoot = input.observationStateRoot
    ? path.resolve(input.observationStateRoot)
    : undefined;
  const who = formatDeploymentIdentity(input.identity);
  const key = canonicalJson(input.identity);
  const obsKey = identityKey(input.identity);

  const runUnderLocks = async (): Promise<void> => {
    const [catalog, rootsRegistry, observation] = await Promise.all([
      readHostAppsCatalog(catalogFile),
      readDeploymentRootRegistry(stateRoot),
      observationStateRoot ? readState(observationStateRoot) : Promise.resolve(null),
    ]);

    const liveCatalogRow = catalog.deployments.find(
      (entry) => canonicalJson(entry.identity) === key,
    );
    if (input.mode === 'execute' && liveCatalogRow) {
      throw new Error(
        `deployment-retire-remove-data-catalog-active: ${who} is still registered in ${catalogFile}`,
      );
    }
    const checkpoint = observation?.state.checkpoints[obsKey];
    if (
      input.mode === 'execute' &&
      checkpoint &&
      (checkpoint.active || checkpoint.accepted)
    ) {
      throw new Error(
        `deployment-retire-remove-data-observation-active: ${who} still has an active observation checkpoint`,
      );
    }

    const ownedEntry = rootsRegistry.deployments.find(
      (entry) => canonicalJson(entry.identity) === key,
    );
    const ownedRoot = ownedEntry ? path.resolve(ownedEntry.runtimeRoot) : null;
    const catalogRoot =
      input.mode === 'preflight'
        ? liveCatalogRow
          ? path.resolve(liveCatalogRow.runtimeRoot)
          : null
        : input.capturedCatalogRoot
          ? path.resolve(input.capturedCatalogRoot)
          : null;

    if (ownedRoot !== null && catalogRoot !== null && ownedRoot !== catalogRoot) {
      throw new Error(
        `deployment-retire-remove-data-root-conflict: catalog named ${catalogRoot} while deployment-roots named ${ownedRoot} for ${who}`,
      );
    }
    const targetRoot = ownedRoot ?? catalogRoot;
    if (targetRoot === null) {
      throw new Error(
        `deployment-retire-remove-data-root-unknown: no recorded runtime root for ${who}`,
      );
    }

    const foreignRoot = rootsRegistry.deployments.find(
      (entry) =>
        canonicalJson(entry.identity) !== key &&
        pathsOverlap(entry.runtimeRoot, targetRoot),
    );
    if (foreignRoot) {
      throw new Error(
        `deployment-retire-remove-data-shared-root: ${targetRoot} overlaps ${foreignRoot.runtimeRoot} owned by ${formatDeploymentIdentity(foreignRoot.identity)}`,
      );
    }
    const foreignCatalog = catalog.deployments.find(
      (entry) =>
        canonicalJson(entry.identity) !== key &&
        pathsOverlap(entry.runtimeRoot, targetRoot),
    );
    if (foreignCatalog) {
      throw new Error(
        `deployment-retire-remove-data-shared-root: ${targetRoot} overlaps ${foreignCatalog.runtimeRoot} registered in catalog for ${formatDeploymentIdentity(foreignCatalog.identity)}`,
      );
    }
    if (observation) {
      const foreignCheckpoint = Object.values(observation.state.checkpoints).find(
        (entry) =>
          (entry.active || entry.accepted) &&
          canonicalJson(entry.identity) !== key &&
          pathsOverlap(entry.runtimeRoot, targetRoot),
      );
      if (foreignCheckpoint) {
        throw new Error(
          `deployment-retire-remove-data-shared-root: ${targetRoot} overlaps ${foreignCheckpoint.runtimeRoot} observed for ${formatDeploymentIdentity(foreignCheckpoint.identity)}`,
        );
      }
    }

    /* Structural, boundary and canonical/symlink checks run before any idempotent absence return. */
    const safety = await inspectDeploymentRuntimeRootSafety({
      targetRoot,
      stateRoot,
      catalogFile,
      profileFile: input.profileFile,
      observationStateRoot,
      checkCwd: true,
    });
    if (safety.kind === 'source-checkout') {
      throw new Error(`deployment-retire-remove-data-source-checkout: ${safety.detail}`);
    }
    if (safety.kind !== 'ok') {
      throw new Error(`deployment-retire-remove-data-unsafe-path: ${safety.detail}`);
    }
    if (!safety.exists) {
      return;
    }

    const entries = await readdir(safety.runtimeRoot, { withFileTypes: true });
    if (entries.some((entry) => entry.name === '.git')) {
      throw new Error(
        `deployment-retire-remove-data-source-checkout: ${safety.runtimeRoot} contains .git`,
      );
    }
    if (entries.length > 0 && !hasDevkitRuntimeRootMarker(entries)) {
      throw new Error(
        `deployment-retire-remove-data-unrecognized-layout: ${safety.runtimeRoot} does not contain any DevKit runtime root markers (releases, state, current, repo.git, .deploy.lock)`,
      );
    }

    if (input.mode === 'preflight') {
      return;
    }
    if (observationStateRoot)
      await followDeploymentReleases(releaseHistoryRootOf(observationStateRoot), {
        identity: input.identity,
        runtimeRoot: safety.runtimeRoot,
      });
    await rm(safety.runtimeRoot, { recursive: true, force: true });
    if ((await lstatOrNull(safety.runtimeRoot)) !== null) {
      throw new Error(
        `deployment-retire-remove-data-incomplete: ${safety.runtimeRoot} still exists after removal`,
      );
    }
  };

  await withHostAppsCatalogLock(catalogFile, () =>
    withNodeStateLock({ stateRoot, name: 'deployment-roots' }, () =>
      observationStateRoot
        ? withObservationIndexLock(observationStateRoot, runUnderLocks)
        : runUnderLocks(),
    ),
  );
}

/** Validate safety and root ownership before tearing down routes, processes or catalog rows. */
export async function preflightRetiredDeploymentData(
  input: Omit<RetiredDeploymentDataContext, 'capturedCatalogRoot'>,
): Promise<void> {
  await validateAndOptionallyRemoveData({ ...input, mode: 'preflight' });
}

/** Re-validate under locks after retirement unregisters the deployment, then remove its runtime root. */
export async function removeRetiredDeploymentData(
  input: RetiredDeploymentDataContext,
): Promise<void> {
  await validateAndOptionallyRemoveData({ ...input, mode: 'execute' });
}
