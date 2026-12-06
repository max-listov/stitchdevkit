import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { retireDeployment } from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import {
  DeploymentRootRelocationResultSchema,
  relocateDeploymentRoot,
} from '../src/deployment/root-relocation.ts';
import {
  inspectDeploymentRuntimeRootSafety,
  pathsOverlap,
} from '../src/deployment/root-safety.ts';
import {
  assignDeploymentRoot,
  readDeploymentRootRegistry,
} from '../src/deployment/roots.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { roots as observationJournalRoots } from '../src/node/observation/observation-journal-layout.ts';
import {
  createNodeReleaseObservationExporter,
  registerNodeReleaseObservationSource,
} from '../src/node/observation/release-exporter.ts';
import { identityKey } from '../src/node/observation/release-identity.ts';
import { readState } from '../src/node/observation/release-state.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

const PRIMARY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-app',
  deploymentId: 'primary',
  environment: 'production',
};

const OTHER: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'other-app',
  deploymentId: 'primary',
  environment: 'production',
};

const SHA = 'a'.repeat(40);
const INVOCATION_ID = '10000000-0000-4000-8000-000000000001';

function lifecycleEvent(identity: ReleaseObservationIdentity, suffix: string) {
  return ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${suffix.padStart(64, '0')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: '2026-12-06T08:00:00.000Z',
    observation: identity,
    invocationId: INVOCATION_ID,
    attemptId: null,
    sha: SHA,
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'operator',
      state: 'running',
      operatorStage: 'repository',
      productionStage: null,
      transitionOrdinal: 1,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
    },
  });
}

async function createNodeFixture() {
  const root = await tempRoot('devkit-root-relocation-');
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const observationStateRoot = path.join(stateRoot, 'node-release-observation');
  const profileFile = path.join(root, 'profile.json');
  const oldRoot = path.join(root, 'home', 'example-user', 'example-app');
  const newRoot = path.join(root, 'srv', 'example-app');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(oldRoot, { recursive: true });
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'test',
      stateRoot,
    }),
  );
  await writeFile(
    catalogFile,
    JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 0,
        deployments: [],
      }),
    ),
  );
  return {
    root,
    stateRoot,
    catalogFile,
    observationStateRoot,
    profileFile,
    oldRoot,
    newRoot,
  };
}

describe('deployment runtime root relocation', () => {
  test('relocates a declared root end-to-end across retire -> relocate -> redeploy without observation conflicts', async () => {
    const f = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      declaredRoot: f.oldRoot,
    });
    await mkdir(path.join(f.oldRoot, 'releases'), { recursive: true });
    await appendObservationEvent(f.oldRoot, lifecycleEvent(PRIMARY, '1'));
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: f.oldRoot,
    });
    const exporter = createNodeReleaseObservationExporter({
      stateRoot: f.observationStateRoot,
      catalogFile: f.catalogFile,
    });
    await exporter.reconcile();

    // Retire at old root with data removal.
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
    });
    const retired = await retireDeployment({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      reason: 'Relocating to /srv/example-app',
      driver,
      removeData: true,
    });
    expect(retired.stoppedAt).toBeNull();
    expect(retired.dataRemoved).toBe(true);

    // Relocate declared root to newRoot.
    const relocated = await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: f.newRoot,
    });
    expect(relocated).toMatchObject({
      schema: 'deployment-root-relocation/v1',
      status: 'relocated',
      previousRuntimeRoot: f.oldRoot,
      runtimeRoot: f.newRoot,
      origin: 'declared',
      rootRevision: 2,
      observationCheckpointUpdated: true,
      observationOwnerCursor: null,
    });

    // Repeat is idempotent and does not bump revision.
    const repeated = await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: f.newRoot,
    });
    expect(repeated).toMatchObject({
      status: 'unchanged',
      runtimeRoot: f.newRoot,
      rootRevision: 2,
      observationCheckpointUpdated: false,
    });

    // Redeploy at newRoot: observation registration, catalog registration, and reconcile all succeed cleanly.
    await mkdir(f.newRoot, { recursive: true });
    await appendObservationEvent(f.newRoot, lifecycleEvent(PRIMARY, '2'));
    const registration = await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: f.newRoot,
    });
    expect(registration).toBe('registered');
    await registerHostAppsDeployment({
      catalogFile: f.catalogFile,
      runtimeRoot: f.newRoot,
      manifest: {
        schema: 'runtime-manifest/v1',
        identity: PRIMARY,
        releaseSha: SHA,
        rollbackIdentity: null,
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            kind: 'static',
            id: 'site',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
          },
        ],
        routes: [],
      },
    });
    await exporter.reconcile();
    const page = await exporter.read({ limit: 50 });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('expected ok observation page');
    expect(page.records.map((entry) => entry.event.eventId)).toEqual([
      lifecycleEvent(PRIMARY, '1').eventId,
      lifecycleEvent(PRIMARY, '2').eventId,
    ]);
  });

  test('retains observationRetirementResolution after retire and relocate', async () => {
    const f = await createNodeFixture();
    const missingOldRoot = path.join(f.root, 'home', 'example-user', 'gone-app');
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      declaredRoot: missingOldRoot,
    });
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: missingOldRoot,
    });
    const exporter = createNodeReleaseObservationExporter({
      stateRoot: f.observationStateRoot,
      catalogFile: f.catalogFile,
    });
    await exporter.reconcile();
    expect((await exporter.read()).status).toBe('unavailable');

    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
    });
    await retireDeployment({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      reason: 'Retired before relocate',
      driver,
    });
    const relocated = await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: f.newRoot,
    });
    expect(relocated.status).toBe('relocated');

    const resolved = await exporter.read();
    expect(resolved).toMatchObject({
      status: 'resolved-control',
      identity: PRIMARY,
      resolution: { kind: 'deployment-retired' },
    });
  });

  test('preserves ownerCursor when migrated journal matches, and resets on compacted or diverged journals', async () => {
    // 1. Migrated intact journal preserves ownerCursor.
    const intact = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: intact.stateRoot,
      identity: PRIMARY,
      declaredRoot: intact.oldRoot,
    });
    const ev1 = lifecycleEvent(PRIMARY, '11');
    const ev2 = lifecycleEvent(PRIMARY, '12');
    await appendObservationEvent(intact.oldRoot, ev1);
    await appendObservationEvent(intact.oldRoot, ev2);
    await registerNodeReleaseObservationSource({
      stateRoot: intact.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: intact.oldRoot,
    });
    const exporter = createNodeReleaseObservationExporter({
      stateRoot: intact.observationStateRoot,
      catalogFile: intact.catalogFile,
    });
    await exporter.reconcile();
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: intact.profileFile,
      stateRoot: intact.stateRoot,
      catalogFile: intact.catalogFile,
    });
    await retireDeployment({
      stateRoot: intact.stateRoot,
      identity: PRIMARY,
      reason: 'Move intact journal',
      driver,
    });
    await mkdir(intact.newRoot, { recursive: true });
    await appendObservationEvent(intact.newRoot, ev1);
    await appendObservationEvent(intact.newRoot, ev2);

    const movedIntact = await relocateDeploymentRoot({
      stateRoot: intact.stateRoot,
      catalogFile: intact.catalogFile,
      observationStateRoot: intact.observationStateRoot,
      profileFile: intact.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: intact.newRoot,
    });
    expect(movedIntact).toMatchObject({
      status: 'relocated',
      observationCheckpointUpdated: true,
      observationOwnerCursor: 'v1-00000000000000000002',
    });

    // 2. Compacted journal where discardedThrough >= ownerCursor resets ownerCursor to null.
    const compacted = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: compacted.stateRoot,
      identity: PRIMARY,
      declaredRoot: compacted.oldRoot,
    });
    await appendObservationEvent(compacted.oldRoot, ev1);
    await registerNodeReleaseObservationSource({
      stateRoot: compacted.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: compacted.oldRoot,
    });
    await createNodeReleaseObservationExporter({
      stateRoot: compacted.observationStateRoot,
      catalogFile: compacted.catalogFile,
    }).reconcile();
    const compactedDriver = await createInstalledDeploymentRetirementDriver({
      profileFile: compacted.profileFile,
      stateRoot: compacted.stateRoot,
      catalogFile: compacted.catalogFile,
    });
    await retireDeployment({
      stateRoot: compacted.stateRoot,
      identity: PRIMARY,
      reason: 'Move compacted journal',
      driver: compactedDriver,
    });
    await mkdir(compacted.newRoot, { recursive: true });
    await appendObservationEvent(compacted.newRoot, ev1);
    await appendObservationEvent(compacted.newRoot, ev2);
    await compactObservationJournal({ runtimeRoot: compacted.newRoot, retain: 1 });

    const movedCompacted = await relocateDeploymentRoot({
      stateRoot: compacted.stateRoot,
      catalogFile: compacted.catalogFile,
      observationStateRoot: compacted.observationStateRoot,
      profileFile: compacted.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: compacted.newRoot,
    });
    expect(movedCompacted).toMatchObject({
      status: 'relocated',
      observationOwnerCursor: null,
    });

    // 3. Diverged eventId at ownerCursor resets ownerCursor to null.
    const diverged = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: diverged.stateRoot,
      identity: PRIMARY,
      declaredRoot: diverged.oldRoot,
    });
    await appendObservationEvent(diverged.oldRoot, ev1);
    await registerNodeReleaseObservationSource({
      stateRoot: diverged.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: diverged.oldRoot,
    });
    await createNodeReleaseObservationExporter({
      stateRoot: diverged.observationStateRoot,
      catalogFile: diverged.catalogFile,
    }).reconcile();
    const divergedDriver = await createInstalledDeploymentRetirementDriver({
      profileFile: diverged.profileFile,
      stateRoot: diverged.stateRoot,
      catalogFile: diverged.catalogFile,
    });
    await retireDeployment({
      stateRoot: diverged.stateRoot,
      identity: PRIMARY,
      reason: 'Move diverged journal',
      driver: divergedDriver,
    });
    await mkdir(diverged.newRoot, { recursive: true });
    await appendObservationEvent(diverged.newRoot, lifecycleEvent(PRIMARY, '99'));

    const movedDiverged = await relocateDeploymentRoot({
      stateRoot: diverged.stateRoot,
      catalogFile: diverged.catalogFile,
      observationStateRoot: diverged.observationStateRoot,
      profileFile: diverged.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: diverged.newRoot,
    });
    expect(movedDiverged).toMatchObject({
      status: 'relocated',
      observationOwnerCursor: null,
    });
  });

  test('completes crash-recovered observation checkpoint alignment and rolls back roots on index write failure', async () => {
    const f = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      declaredRoot: f.oldRoot,
    });
    await appendObservationEvent(f.oldRoot, lifecycleEvent(PRIMARY, '1'));
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: f.oldRoot,
    });
    await createNodeReleaseObservationExporter({
      stateRoot: f.observationStateRoot,
      catalogFile: f.catalogFile,
    }).reconcile();
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
    });
    await retireDeployment({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      reason: 'Rollback test',
      driver,
    });

    // Failure after roots write restores deployment-roots.json verbatim.
    await expect(
      relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: f.newRoot,
        afterRootsWrite: async () => {
          throw new Error('simulated-index-write-failure');
        },
      }),
    ).rejects.toThrow('simulated-index-write-failure');

    const rolledBack = await readDeploymentRootRegistry(f.stateRoot);
    expect(rolledBack.revision).toBe(1);
    expect(rolledBack.deployments[0]?.runtimeRoot).toBe(f.oldRoot);

    // Crash recovery: roots already updated on disk, observation checkpoint still on oldRoot.
    const rootsPath = path.join(f.stateRoot, 'deployment-roots.json');
    await writeFile(
      rootsPath,
      `${JSON.stringify(
        {
          ...rolledBack,
          revision: 5,
          deployments: [
            {
              identity: PRIMARY,
              runtimeRoot: f.newRoot,
              origin: 'declared',
              assignedAt: '2026-12-06T08:00:00.000Z',
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const recovered = await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: f.newRoot,
    });
    expect(recovered).toMatchObject({
      status: 'relocated',
      rootRevision: 5,
      observationCheckpointUpdated: true,
    });
    const state = (await readState(f.observationStateRoot)).state;
    expect(state.checkpoints[identityKey(PRIMARY)]?.runtimeRoot).toBe(f.newRoot);
  });

  test('refuses conflicts, active deployments, protected paths, broken symlinks, .git, corrupt/foreign journals and newer index state', async () => {
    const f = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      declaredRoot: f.oldRoot,
    });

    // Missing identity -> deployment-root-not-found.
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: OTHER,
        targetRuntimeRoot: f.newRoot,
      }),
    ).toMatchObject({ status: 'refused', reason: 'deployment-root-not-found' });

    // Foreign root exact match + ancestor/descendant overlap in deployment-roots.json.
    const foreignParent = path.join(f.root, 'srv', 'other-app');
    const foreignChild = path.join(foreignParent, 'nested');
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: OTHER,
      declaredRoot: foreignParent,
    });
    for (const candidate of [foreignParent, foreignChild, path.join(f.root, 'srv')]) {
      expect(
        await relocateDeploymentRoot({
          stateRoot: f.stateRoot,
          catalogFile: f.catalogFile,
          observationStateRoot: f.observationStateRoot,
          profileFile: f.profileFile,
          identity: PRIMARY,
          targetRuntimeRoot: candidate,
        }),
      ).toMatchObject({
        status: 'refused',
        reason: 'root-owned-by-another-deployment',
        owner: OTHER,
      });
    }

    // Active catalog entry refuses EVEN when target equals existing root (checked before unchanged).
    await writeFile(
      f.catalogFile,
      JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity: PRIMARY,
              runtimeRoot: f.oldRoot,
              targets: [],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-12-06T08:00:00.000Z',
            },
          ],
        }),
      ),
    );
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: f.oldRoot,
      }),
    ).toMatchObject({ status: 'refused', reason: 'deployment-active-in-catalog' });
    await writeFile(
      f.catalogFile,
      JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 2,
          deployments: [],
        }),
      ),
    );

    // Active/accepted observation checkpoint refuses.
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: f.oldRoot,
    });
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: f.newRoot,
      }),
    ).toMatchObject({ status: 'refused', reason: 'deployment-observation-active' });

    // Protected paths: /, /srv, /home/example-user, /Users/example-user, /tmp, /var/lib, stateRoot (+ ancestor + descendant), observationStateRoot.
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
    });
    await retireDeployment({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      reason: 'Retire before safety tests',
      driver,
    });
    for (const badRoot of [
      '/',
      '/srv',
      '/home/example-user',
      '/Users/example-user',
      '/tmp',
      '/var/lib',
      f.stateRoot,
      path.dirname(f.stateRoot),
      path.join(f.stateRoot, 'retirements'),
      f.observationStateRoot,
    ]) {
      expect(
        await relocateDeploymentRoot({
          stateRoot: f.stateRoot,
          catalogFile: f.catalogFile,
          observationStateRoot: f.observationStateRoot,
          profileFile: f.profileFile,
          identity: PRIMARY,
          targetRuntimeRoot: badRoot,
        }),
      ).toMatchObject({ status: 'refused', reason: 'target-runtime-root-unsafe' });
    }

    // Live symlink and dangling symlink ancestor -> target-runtime-root-not-canonical.
    const realDir = path.join(f.root, 'real-dir');
    await mkdir(realDir, { recursive: true });
    const liveLink = path.join(f.root, 'live-link');
    await symlink(realDir, liveLink);
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: liveLink,
      }),
    ).toMatchObject({ status: 'refused', reason: 'target-runtime-root-not-canonical' });

    const brokenLink = path.join(f.root, 'broken-link');
    await symlink(path.join(f.root, 'does-not-exist'), brokenLink);
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: path.join(brokenLink, 'nested-app'),
      }),
    ).toMatchObject({ status: 'refused', reason: 'target-runtime-root-not-canonical' });

    // File at target -> target-runtime-root-not-a-directory.
    const fileTarget = path.join(f.root, 'regular-file');
    await writeFile(fileTarget, 'not a dir');
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: fileTarget,
      }),
    ).toMatchObject({ status: 'refused', reason: 'target-runtime-root-not-a-directory' });

    // Source checkout (.git) -> target-runtime-root-source-checkout.
    const gitTarget = path.join(f.root, 'git-checkout');
    await mkdir(path.join(gitTarget, '.git'), { recursive: true });
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: gitTarget,
      }),
    ).toMatchObject({ status: 'refused', reason: 'target-runtime-root-source-checkout' });

    // Corrupt journal in target -> target-runtime-root-journal-corrupt.
    const corruptTarget = path.join(f.root, 'corrupt-journal-app');
    const corruptEntries = path.join(corruptTarget, 'state/runtime/observation/entries');
    await mkdir(corruptEntries, { recursive: true });
    await writeFile(path.join(corruptEntries, 'v1-00000000000000000001.json'), '{bad');
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: corruptTarget,
      }),
    ).toMatchObject({ status: 'refused', reason: 'target-runtime-root-journal-corrupt' });

    // Foreign journal record beyond 500 entries proves full pagination.
    const pagedTarget = path.join(f.root, 'paged-foreign-app');
    const pagedEntries = path.join(pagedTarget, 'state/runtime/observation/entries');
    await mkdir(pagedEntries, { recursive: true });
    for (let index = 1; index <= 505; index += 1) {
      const cursor = `v1-${String(index).padStart(20, '0')}`;
      const recordIdentity = index === 505 ? OTHER : PRIMARY;
      const ev = lifecycleEvent(recordIdentity, String(index));
      await writeFile(
        path.join(pagedEntries, `${cursor}.json`),
        `${canonicalJson({ ...ev, schemaVersion: 1, cursor })}\n`,
      );
    }
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: pagedTarget,
      }),
    ).toMatchObject({
      status: 'refused',
      reason: 'target-runtime-root-foreign-journal',
      owner: OTHER,
    });

    // Observation index with unknown keys -> observation-state-newer-than-reader.
    const indexFile = path.join(f.observationStateRoot, 'index.json');
    const currentIndex = JSON.parse(await readFile(indexFile, 'utf8'));
    await writeFile(
      indexFile,
      `${JSON.stringify({ ...currentIndex, futureIndexKey: 'v-next' })}\n`,
    );
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: f.newRoot,
      }),
    ).toMatchObject({ status: 'refused', reason: 'observation-state-newer-than-reader' });
  });

  test('apps deployment-root-relocate CLI handles json, human output, refusal exit 1 and invalid args exit 2', async () => {
    const f = await createNodeFixture();
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      declaredRoot: f.oldRoot,
    });
    const location = {
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
    };

    const jsonOut: string[] = [];
    const codeJson = await runHostAppsCli({
      args: [
        'deployment-root-relocate',
        PRIMARY.projectId,
        PRIMARY.deploymentId,
        PRIMARY.environment,
        '--to',
        f.newRoot,
        '--json',
      ],
      deploymentRootLocation: location,
      write: (text) => jsonOut.push(text),
      stderr: () => {},
    });
    expect(codeJson).toBe(0);
    const parsed = DeploymentRootRelocationResultSchema.parse(
      JSON.parse(jsonOut.join('')),
    );
    expect(parsed).toMatchObject({ status: 'relocated', runtimeRoot: f.newRoot });

    const humanOut: string[] = [];
    const codeUnchanged = await runHostAppsCli({
      args: [
        'deployment-root-relocate',
        PRIMARY.projectId,
        PRIMARY.deploymentId,
        PRIMARY.environment,
        '--to',
        f.newRoot,
      ],
      deploymentRootLocation: location,
      write: (text) => humanOut.push(text),
      stderr: () => {},
    });
    expect(codeUnchanged).toBe(0);
    expect(humanOut.join('')).toContain('unchanged');

    const refusedOut: string[] = [];
    const codeRefused = await runHostAppsCli({
      args: [
        'deployment-root-relocate',
        OTHER.projectId,
        OTHER.deploymentId,
        OTHER.environment,
        '--to',
        f.newRoot,
      ],
      deploymentRootLocation: location,
      write: (text) => refusedOut.push(text),
      stderr: () => {},
    });
    expect(codeRefused).toBe(1);
    expect(refusedOut.join('')).toContain('deployment-root-not-found');

    const refusedJsonOut: string[] = [];
    const codeRefusedJson = await runHostAppsCli({
      args: [
        'deployment-root-relocate',
        OTHER.projectId,
        OTHER.deploymentId,
        OTHER.environment,
        '--to',
        f.newRoot,
        '--json',
      ],
      deploymentRootLocation: location,
      write: (text) => refusedJsonOut.push(text),
      stderr: () => {},
    });
    expect(codeRefusedJson).toBe(1);
    expect(
      DeploymentRootRelocationResultSchema.parse(JSON.parse(refusedJsonOut.join(''))),
    ).toMatchObject({ status: 'refused', reason: 'deployment-root-not-found' });

    const errOut: string[] = [];
    const codeBadArgs = await runHostAppsCli({
      args: [
        'deployment-root-relocate',
        PRIMARY.projectId,
        PRIMARY.deploymentId,
        PRIMARY.environment,
        '--to',
        'relative/path',
      ],
      deploymentRootLocation: location,
      write: () => {},
      stderr: (text) => errOut.push(text),
    });
    expect(codeBadArgs).toBe(2);
    expect(errOut.join('')).toContain('absolute');
  });

  test('relocates issued roots, preserves issued origin on checkpoint-only recovery, resets missing cursor entries, and catches foreign catalog/checkpoint, ..-prefixed, symlinked stateRoot and durable temporary paths', async () => {
    const f = await createNodeFixture();
    // 1. Relocate an issued root: origin becomes declared when runtimeRoot moves.
    const issued = await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: PRIMARY,
      issuedBase: path.join(f.root, 'issued-base'),
    });
    expect(issued.status).toBe('assigned');
    if (issued.status !== 'assigned') throw new Error('expected assigned');
    expect(issued.origin).toBe('issued');
    const movedIssued = await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: f.newRoot,
    });
    expect(movedIssued).toMatchObject({
      status: 'relocated',
      previousRuntimeRoot: issued.runtimeRoot,
      runtimeRoot: f.newRoot,
      origin: 'declared',
    });

    // 2. Checkpoint-only recovery on an issued root keeps origin: 'issued' consistently across calls.
    const issuedRecovery = await createNodeFixture();
    const recIssued = await assignDeploymentRoot({
      stateRoot: issuedRecovery.stateRoot,
      identity: PRIMARY,
      issuedBase: path.join(issuedRecovery.root, 'issued-keep-base'),
    });
    expect(recIssued.status).toBe('assigned');
    if (recIssued.status !== 'assigned') throw new Error('expected assigned');
    expect(recIssued.origin).toBe('issued');
    await registerNodeReleaseObservationSource({
      stateRoot: issuedRecovery.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: issuedRecovery.oldRoot,
    });
    const expRec = createNodeReleaseObservationExporter({
      stateRoot: issuedRecovery.observationStateRoot,
      catalogFile: issuedRecovery.catalogFile,
    });
    await appendObservationEvent(issuedRecovery.oldRoot, lifecycleEvent(PRIMARY, '31'));
    await appendObservationEvent(issuedRecovery.oldRoot, lifecycleEvent(PRIMARY, '32'));
    await expRec.reconcile();
    const recDriver = await createInstalledDeploymentRetirementDriver({
      stateRoot: issuedRecovery.stateRoot,
      catalogFile: issuedRecovery.catalogFile,
      profileFile: issuedRecovery.profileFile,
    });
    await retireDeployment({
      stateRoot: issuedRecovery.stateRoot,
      identity: PRIMARY,
      reason: 'Retire before checkpoint recovery',
      driver: recDriver,
    });
    // Target journal has sequence 32 at cursor 2, but entry 1 is intact while entry 2 (ownerCursor) is deleted -> must reset cursor to null.
    await appendObservationEvent(recIssued.runtimeRoot, lifecycleEvent(PRIMARY, '31'));
    await appendObservationEvent(recIssued.runtimeRoot, lifecycleEvent(PRIMARY, '32'));
    await appendObservationEvent(recIssued.runtimeRoot, lifecycleEvent(PRIMARY, '33'));
    await rm(
      path.join(
        observationJournalRoots(recIssued.runtimeRoot).entries,
        'v1-00000000000000000002.json',
      ),
    );
    const recovered = await relocateDeploymentRoot({
      stateRoot: issuedRecovery.stateRoot,
      catalogFile: issuedRecovery.catalogFile,
      observationStateRoot: issuedRecovery.observationStateRoot,
      profileFile: issuedRecovery.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: recIssued.runtimeRoot,
    });
    expect(recovered).toMatchObject({
      status: 'relocated',
      origin: 'issued',
      observationCheckpointUpdated: true,
      observationOwnerCursor: null,
    });
    const repeatRecovered = await relocateDeploymentRoot({
      stateRoot: issuedRecovery.stateRoot,
      catalogFile: issuedRecovery.catalogFile,
      observationStateRoot: issuedRecovery.observationStateRoot,
      profileFile: issuedRecovery.profileFile,
      identity: PRIMARY,
      targetRuntimeRoot: recIssued.runtimeRoot,
    });
    expect(repeatRecovered).toMatchObject({ status: 'unchanged', origin: 'issued' });

    // 3. Foreign catalog-only and foreign active observation-checkpoint overlaps refuse cleanly.
    const foreignCatalogRoot = path.join(f.root, 'foreign-catalog-only');
    await mkdir(foreignCatalogRoot, { recursive: true });
    await writeFile(
      f.catalogFile,
      JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [
            {
              identity: OTHER,
              runtimeRoot: foreignCatalogRoot,
              targets: [],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-12-06T08:00:00.000Z',
            },
          ],
        }),
      ),
    );
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: path.join(foreignCatalogRoot, '..dotdot-child'),
      }),
    ).toMatchObject({
      status: 'refused',
      reason: 'root-owned-by-another-deployment',
      owner: OTHER,
    });
    expect(
      pathsOverlap(foreignCatalogRoot, path.join(foreignCatalogRoot, '..dotdot-child')),
    ).toBe(true);

    const foreignObsRoot = path.join(f.root, 'foreign-obs-only');
    await mkdir(foreignObsRoot, { recursive: true });
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: OTHER,
      runtimeRoot: foreignObsRoot,
    });
    expect(
      await relocateDeploymentRoot({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
        identity: PRIMARY,
        targetRuntimeRoot: foreignObsRoot,
      }),
    ).toMatchObject({
      status: 'refused',
      reason: 'root-owned-by-another-deployment',
      owner: OTHER,
    });

    // 4. Symlinked stateRoot alias + profileFile overlap + durable catalog rejecting temporary targetRoot.
    const realState = path.join(f.root, 'real-state-alias');
    const symState = path.join(f.root, 'sym-state-alias');
    await mkdir(realState, { recursive: true });
    await symlink(realState, symState);
    expect(
      await inspectDeploymentRuntimeRootSafety({
        targetRoot: path.join(realState, 'sub'),
        stateRoot: symState,
        catalogFile: path.join(symState, 'catalog.json'),
        profileFile: f.profileFile,
      }),
    ).toMatchObject({ kind: 'unsafe' });
    expect(
      await inspectDeploymentRuntimeRootSafety({
        targetRoot: f.profileFile,
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        profileFile: f.profileFile,
      }),
    ).toMatchObject({ kind: 'unsafe' });
    const durableCatalogPath = '/var/lib/stitchdevkit/apps/catalog.json';
    expect(
      await inspectDeploymentRuntimeRootSafety({
        targetRoot: f.newRoot,
        stateRoot: f.stateRoot,
        catalogFile: durableCatalogPath,
        rejectTemporaryForDurableCatalog: true,
      }),
    ).toMatchObject({ kind: 'temporary' });
    expect(
      await inspectDeploymentRuntimeRootSafety({
        targetRoot: f.newRoot,
        stateRoot: f.stateRoot,
        catalogFile: durableCatalogPath,
        rejectTemporaryForDurableCatalog: false,
      }),
    ).toMatchObject({ kind: 'ok', runtimeRoot: f.newRoot });
  });
});
