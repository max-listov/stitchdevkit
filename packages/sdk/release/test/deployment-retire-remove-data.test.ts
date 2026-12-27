import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { runDeploymentRetireCli } from '../src/deployment/retire-cli.ts';
import {
  type DeploymentRetirementDriver,
  readDeploymentRetirement,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { removeRetiredDeploymentData } from '../src/deployment/retirement-data.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { readHostAppsCatalog } from '../src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { readNodeRelease } from '../src/release-history/read.ts';
import { releaseHistoryRootOf } from '../src/release-history/store.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { makeLifecycleEvent } from './fixtures/observation-index-cache-fixture.ts';

const tempRoot = temporaryRoots();

const PRIMARY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-bot',
  deploymentId: 'primary',
  environment: 'production',
};

const OTHER: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'neighbour-app',
  deploymentId: 'primary',
  environment: 'production',
};

async function createInstalledFixture(
  runtimeRelativePath = 'home/example-user/example-bot',
) {
  const root = await tempRoot('devkit-retire-remove-data-');
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const observationStateRoot = path.join(stateRoot, 'node-release-observation');
  const profileFile = path.join(root, 'profile.json');
  const runtimeRoot = path.join(root, runtimeRelativePath);
  await mkdir(stateRoot, { recursive: true });
  await mkdir(path.join(runtimeRoot, 'releases'), { recursive: true });
  await writeFile(path.join(runtimeRoot, 'releases', 'keep.txt'), 'release-bytes');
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
        revision: 1,
        deployments: [
          {
            identity: PRIMARY,
            runtimeRoot,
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
  await assignDeploymentRoot({
    stateRoot,
    identity: PRIMARY,
    declaredRoot: runtimeRoot,
  });
  const driver = await createInstalledDeploymentRetirementDriver({
    profileFile,
    stateRoot,
    catalogFile,
  });
  return {
    root,
    stateRoot,
    catalogFile,
    observationStateRoot,
    profileFile,
    runtimeRoot,
    driver,
  };
}

/** The catalog after the deployment was taken out of it, as a retirement leaves it. */
async function unregisterFromCatalog(catalogFile: string): Promise<void> {
  const catalog = await readHostAppsCatalog(catalogFile);
  await writeFile(catalogFile, JSON.stringify({ ...catalog, deployments: [] }));
}

describe('deployment-retire --remove-data yes', () => {
  test('removes a DevKit runtime root cleanly under home/example-user/<app> and srv/<app> and is idempotent on repeat', async () => {
    for (const rel of ['home/example-user/example-bot', 'srv/example-bot']) {
      const f = await createInstalledFixture(rel);
      const output: string[] = [];
      const code = await runDeploymentRetireCli({
        args: [
          '--project',
          PRIMARY.projectId,
          '--deployment',
          PRIMARY.deploymentId,
          '--environment',
          PRIMARY.environment,
          '--reason',
          'Retiring old placement',
          '--remove-data',
          'yes',
        ],
        stateRoot: f.stateRoot,
        driver: f.driver,
        write: (line) => output.push(line),
      });
      expect(code).toBe(0);
      expect(output.join('')).toContain('data removed');
      expect(await lstatOrNull(f.runtimeRoot)).toBeNull();
      const receipt = await readDeploymentRetirement(f.stateRoot, PRIMARY);
      expect(receipt).toMatchObject({
        stoppedAt: null,
        dataRemoved: true,
      });

      // Repeat after removal succeeds idempotently with dataRemoved: true.
      const repeatCode = await runDeploymentRetireCli({
        args: [
          '--project',
          PRIMARY.projectId,
          '--deployment',
          PRIMARY.deploymentId,
          '--environment',
          PRIMARY.environment,
          '--reason',
          'Repeat retire',
          '--remove-data',
          'yes',
        ],
        stateRoot: f.stateRoot,
        driver: f.driver,
        write: () => {},
      });
      expect(repeatCode).toBe(0);
    }
  });

  test('the last releases are kept before the data goes, and the data stays when they cannot be', async () => {
    const f = await createInstalledFixture();
    const event = makeLifecycleEvent(PRIMARY, 1);
    await appendObservationEvent(f.runtimeRoot, event);
    const remove = () =>
      removeRetiredDeploymentData({
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        identity: PRIMARY,
        capturedCatalogRoot: f.runtimeRoot,
      });
    await unregisterFromCatalog(f.catalogFile);
    const historyRoot = releaseHistoryRootOf(f.observationStateRoot);
    await writeFile(historyRoot, 'not a folder');
    await expect(remove()).rejects.toThrow();
    expect(await lstatOrNull(f.runtimeRoot)).not.toBeNull();

    await rm(historyRoot);
    await remove();
    expect(await lstatOrNull(f.runtimeRoot)).toBeNull();
    expect(await readNodeRelease(event.invocationId, historyRoot)).toMatchObject([
      { outcome: 'verified', identity: PRIMARY },
    ]);
  });

  test('fails closed before any mutation when driver lacks removeData', async () => {
    const root = await tempRoot('devkit-retire-no-removedata-');
    const calls: string[] = [];
    const driverWithoutRemoveData: DeploymentRetirementDriver = {
      removeRoute: async () => {
        calls.push('route');
      },
      stopProcesses: async () => {
        calls.push('processes');
      },
      removeUnits: async () => {
        calls.push('units');
      },
      unregister: async () => {
        calls.push('catalog');
      },
    };
    await expect(
      retireDeployment({
        stateRoot: root,
        identity: PRIMARY,
        reason: 'Must refuse before mutating',
        driver: driverWithoutRemoveData,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-unsupported');
    expect(calls).toEqual([]);
    expect(await readDeploymentRetirement(root, PRIMARY)).toBeNull();
  });

  test('refuses root-conflict before teardown so retrying cannot bypass conflict and delete data', async () => {
    const f = await createInstalledFixture();
    const otherRoot = path.join(f.root, 'srv', 'different-root');
    await mkdir(path.join(otherRoot, 'releases'), { recursive: true });
    await writeFile(path.join(otherRoot, 'releases', 'precious.txt'), 'keep');
    await writeFile(
      path.join(f.stateRoot, 'deployment-roots.json'),
      JSON.stringify({
        schema: 'deployment-roots/v1',
        revision: 2,
        deployments: [
          {
            identity: PRIMARY,
            runtimeRoot: otherRoot,
            origin: 'declared',
            assignedAt: '2026-12-06T08:00:00.000Z',
          },
        ],
      }),
    );

    const attempt = () =>
      retireDeployment({
        stateRoot: f.stateRoot,
        identity: PRIMARY,
        reason: 'Conflict must stop before unregister',
        driver: f.driver,
        removeData: true,
      });

    await expect(attempt()).rejects.toThrow(
      'deployment-retire-remove-data-root-conflict',
    );
    // Catalog was NOT unregistered by the failed preflight, so a retry hits the exact same refusal.
    expect((await readHostAppsCatalog(f.catalogFile)).deployments).toHaveLength(1);
    await expect(attempt()).rejects.toThrow(
      'deployment-retire-remove-data-root-conflict',
    );
    expect(await readFile(path.join(f.runtimeRoot, 'releases', 'keep.txt'), 'utf8')).toBe(
      'release-bytes',
    );
    expect(await readFile(path.join(otherRoot, 'releases', 'precious.txt'), 'utf8')).toBe(
      'keep',
    );
  });

  test('refuses source checkout (.git even beside state/), unrecognized layout, unknown root, shared/overlapping roots and active catalog/observation', async () => {
    // 1. .git takes priority over DevKit markers.
    const gitFixture = await createInstalledFixture();
    await mkdir(path.join(gitFixture.runtimeRoot, 'state'), { recursive: true });
    await mkdir(path.join(gitFixture.runtimeRoot, '.git'), { recursive: true });
    await expect(
      retireDeployment({
        stateRoot: gitFixture.stateRoot,
        identity: PRIMARY,
        reason: 'Must refuse git checkout',
        driver: gitFixture.driver,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-source-checkout');
    expect(await lstatOrNull(gitFixture.runtimeRoot)).not.toBeNull();
    expect((await readHostAppsCatalog(gitFixture.catalogFile)).deployments).toHaveLength(
      1,
    );

    // 2. Non-empty directory without DevKit markers -> unrecognized-layout.
    const plainRoot = await tempRoot('devkit-retire-plain-');
    const plainState = path.join(plainRoot, 'node-state');
    const plainCatalog = path.join(plainState, 'catalog.json');
    const plainProfile = path.join(plainRoot, 'profile.json');
    const plainApp = path.join(plainRoot, 'srv', 'plain-app');
    await mkdir(plainState, { recursive: true });
    await mkdir(plainApp, { recursive: true });
    await writeFile(path.join(plainApp, 'notes.txt'), 'user file');
    await writeFile(
      plainProfile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'test',
        stateRoot: plainState,
      }),
    );
    await assignDeploymentRoot({
      stateRoot: plainState,
      identity: PRIMARY,
      declaredRoot: plainApp,
    });
    const plainDriver = await createInstalledDeploymentRetirementDriver({
      profileFile: plainProfile,
      stateRoot: plainState,
      catalogFile: plainCatalog,
    });
    await expect(
      retireDeployment({
        stateRoot: plainState,
        identity: PRIMARY,
        reason: 'Must refuse plain dir',
        driver: plainDriver,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-unrecognized-layout');
    expect(await readFile(path.join(plainApp, 'notes.txt'), 'utf8')).toBe('user file');

    // 3. Unknown root -> root-unknown.
    await expect(
      retireDeployment({
        stateRoot: plainState,
        identity: OTHER,
        reason: 'Unknown root',
        driver: plainDriver,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-root-unknown');

    // 4. Shared/overlapping root with another deployment (ancestor/descendant and active observation checkpoint).
    const shared = await createInstalledFixture('srv/shared-parent');
    await assignDeploymentRoot({
      stateRoot: shared.stateRoot,
      identity: OTHER,
      declaredRoot: path.join(shared.runtimeRoot, 'child-app'),
    });
    await expect(
      retireDeployment({
        stateRoot: shared.stateRoot,
        identity: PRIMARY,
        reason: 'Must refuse overlapping root',
        driver: shared.driver,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-shared-root');
    expect(await lstatOrNull(shared.runtimeRoot)).not.toBeNull();

    const obsShared = await createInstalledFixture('srv/obs-shared');
    await registerNodeReleaseObservationSource({
      stateRoot: obsShared.observationStateRoot,
      identity: OTHER,
      runtimeRoot: obsShared.runtimeRoot,
    });
    await expect(
      retireDeployment({
        stateRoot: obsShared.stateRoot,
        identity: PRIMARY,
        reason: 'Must refuse observation overlap',
        driver: obsShared.driver,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-shared-root');

    // 5. Direct removeData call while still active in catalog or observation refuses.
    const active = await createInstalledFixture();
    await expect(active.driver.removeData?.(PRIMARY)).rejects.toThrow(
      'deployment-retire-remove-data-catalog-active',
    );
    await active.driver.unregister(PRIMARY);
    await registerNodeReleaseObservationSource({
      stateRoot: active.observationStateRoot,
      identity: PRIMARY,
      runtimeRoot: active.runtimeRoot,
    });
    await expect(active.driver.removeData?.(PRIMARY)).rejects.toThrow(
      'deployment-retire-remove-data-observation-active',
    );
  });

  test('refuses protected system, home, state, and cwd paths and symlinks before absence check without touching targets', async () => {
    const f = await createInstalledFixture();
    const realTarget = path.join(f.root, 'real-target');
    await mkdir(path.join(realTarget, 'releases'), { recursive: true });
    await writeFile(path.join(realTarget, 'releases', 'keep.txt'), 'intact');
    const symTarget = path.join(f.root, 'sym-app');
    await symlink(realTarget, symTarget);
    const brokenSym = path.join(f.root, 'broken-sym');
    await symlink(path.join(f.root, 'nonexistent'), brokenSym);

    // Clear catalog so only deployment-roots supplies each dangerous path.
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
    const dangerousPaths = [
      '/',
      '/srv',
      '/home/example-user',
      '/Users/example-user',
      '/var/lib',
      f.stateRoot,
      path.dirname(f.stateRoot),
      path.join(f.stateRoot, 'retirements'),
      path.join(f.stateRoot, '..dotdot-sub'),
      f.observationStateRoot,
      f.profileFile,
      process.cwd(),
      symTarget,
      brokenSym,
      path.join(brokenSym, 'nested'),
    ];
    for (const unsafeRoot of dangerousPaths) {
      await writeFile(
        path.join(f.stateRoot, 'deployment-roots.json'),
        JSON.stringify({
          schema: 'deployment-roots/v1',
          revision: 3,
          deployments: [
            {
              identity: PRIMARY,
              runtimeRoot: unsafeRoot,
              origin: 'declared',
              assignedAt: '2026-12-06T08:00:00.000Z',
            },
          ],
        }),
      );
      await expect(
        retireDeployment({
          stateRoot: f.stateRoot,
          identity: PRIMARY,
          reason: 'Safety check',
          driver: f.driver,
          removeData: true,
        }),
      ).rejects.toThrow('deployment-retire-remove-data-unsafe-path');
    }
    expect(await readFile(path.join(realTarget, 'releases', 'keep.txt'), 'utf8')).toBe(
      'intact',
    );
  });

  test('removes a catalog-only deployment root (absent from deployment-roots.json) and refuses symlinked stateRoot aliases', async () => {
    // 1. Catalog-only deploy (no entry in deployment-roots.json): relies on removedRuntimeRoot + capturedCatalogRoots.
    const catalogOnly = await createInstalledFixture('srv/catalog-only-app');
    await rm(path.join(catalogOnly.stateRoot, 'deployment-roots.json'));
    const outcome = await retireDeployment({
      stateRoot: catalogOnly.stateRoot,
      identity: PRIMARY,
      reason: 'Remove catalog-only retired deployment',
      driver: catalogOnly.driver,
      removeData: true,
    });
    expect(outcome.dataRemoved).toBe(true);
    expect(await lstatOrNull(catalogOnly.runtimeRoot)).toBeNull();

    // 2. Symlinked stateRoot alias: targetRoot equals the real directory behind the symlinked stateRoot.
    const aliasRoot = await tempRoot('devkit-retire-state-alias-');
    const realState = path.join(aliasRoot, 'real-state');
    const symlinkState = path.join(aliasRoot, 'link-state');
    await mkdir(path.join(realState, 'releases'), { recursive: true });
    await writeFile(path.join(realState, 'releases', 'sentinel.txt'), 'must-stay');
    await symlink(realState, symlinkState);
    const catalogFile = path.join(symlinkState, 'catalog.json');
    const profileFile = path.join(aliasRoot, 'profile.json');
    await writeFile(
      catalogFile,
      JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 1,
          deployments: [],
        }),
      ),
    );
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'test',
        stateRoot: symlinkState,
      }),
    );
    await writeFile(
      path.join(realState, 'deployment-roots.json'),
      JSON.stringify({
        schema: 'deployment-roots/v1',
        revision: 1,
        deployments: [
          {
            identity: PRIMARY,
            runtimeRoot: realState,
            origin: 'declared',
            assignedAt: '2026-12-06T08:00:00.000Z',
          },
        ],
      }),
    );
    const aliasDriver = await createInstalledDeploymentRetirementDriver({
      stateRoot: symlinkState,
      catalogFile,
      profileFile,
    });
    await expect(
      retireDeployment({
        stateRoot: symlinkState,
        identity: PRIMARY,
        reason: 'Must not delete canonical stateRoot behind symlink alias',
        driver: aliasDriver,
        removeData: true,
      }),
    ).rejects.toThrow('deployment-retire-remove-data-unsafe-path');
    expect(await readFile(path.join(realState, 'releases', 'sentinel.txt'), 'utf8')).toBe(
      'must-stay',
    );
  });

  test('persists the completed five-step tombstone with dataRemoved: false and releasedPorts when removeData fails after unregister', async () => {
    const root = await tempRoot('devkit-retire-late-fail-');
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: PRIMARY,
      variable: 'PORT',
      range: { from: 42_100, to: 42_110 },
    });
    const driver: DeploymentRetirementDriver = {
      removeRoute: async () => {},
      stopProcesses: async () => {},
      removeUnits: async () => {},
      unregister: async () => {},
      removeData: async () => {
        throw new Error('simulated-late-rm-eacces');
      },
    };
    await expect(
      retireDeployment({
        stateRoot: root,
        identity: PRIMARY,
        reason: 'Late removeData failure',
        driver,
        removeData: true,
      }),
    ).rejects.toThrow('simulated-late-rm-eacces');

    const tombstone = await readDeploymentRetirement(root, PRIMARY);
    expect(tombstone).toMatchObject({
      stoppedAt: null,
      completed: ['route', 'processes', 'units', 'reservation', 'catalog'],
      releasedPorts: [42_100],
      dataRemoved: false,
      detail: 'simulated-late-rm-eacces',
    });
    expect(tombstone?.completedAt).not.toBeNull();
  });
});
