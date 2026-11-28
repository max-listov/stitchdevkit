import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { createPm2HostAppsOperator } from '../src/host-apps/pm2/adapter.ts';
import { bindPm2ProcessScope } from '../src/host-apps/pm2/scope.ts';
import {
  createPm2InventoryReader,
  type Pm2InventoryReader,
} from '../src/host-apps/pm2/scoped-inventory.ts';
import {
  type HostAppProcessInstance,
  HostAppProcessInstanceSchema,
} from '../src/host-apps/process-instance.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { parsePm2HostProcesses } from './fixtures/pm2-monitor-data.ts';
import {
  PM2_SCOPE_FIXTURE_SHA,
  writePm2ScopeFixtureManifest,
} from './fixtures/pm2-scope-catalog.ts';
import { fixturePm2Scope } from './fixtures/pm2-scoped-capture.ts';

const roots = temporaryRoots();
function rawProcess(releaseRoot = '/fixture/releases/a') {
  return {
    name: 'scope-api',
    pm_id: 7,
    pid: 404,
    monit: {},
    pm2_env: {
      status: 'online',
      restart_time: 2,
      pm_uptime: 100,
      DEVKIT_RELEASE_SHA: PM2_SCOPE_FIXTURE_SHA,
      DEVKIT_RELEASE_ROOT: releaseRoot,
    },
  };
}
function inventory(
  process: ReturnType<typeof rawProcess>,
  scope = fixturePm2Scope(),
): Extract<Awaited<ReturnType<Pm2InventoryReader>>, { status: 'ok' }> {
  return {
    status: 'ok',
    processes: parsePm2HostProcesses([process]).map((row) =>
      bindPm2ProcessScope(row, scope),
    ),
    rejected: [],
    scopes: [scope],
  };
}

test('historical PM2 instances stay byte-equivalent and half a scope never validates', () => {
  const old: HostAppProcessInstance = {
    kind: 'pm2',
    managerId: 7,
    pid: 404,
    startedAt: 100,
    restarts: 2,
  };
  expect(HostAppProcessInstanceSchema.parse(old)).toEqual(old);
  expect('scope' in HostAppProcessInstanceSchema.parse(old)).toBe(false);
  expect(
    HostAppProcessInstanceSchema.safeParse({
      ...old,
      scope: { managerScope: '/fixture' },
    }).success,
  ).toBe(false);
  expect(
    HostAppProcessInstanceSchema.safeParse({ ...old, scope: { osUid: 0 } }).success,
  ).toBe(false);
});
test('foreign process metadata cannot forge manager ownership or authorize legacy mutation', async () => {
  const calls: string[] = [];
  const root = await roots('pm2-unscoped-');
  const operator = createPm2HostAppsOperator({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'pm2',
      nodeId: 'fixture',
      environment: 'test',
      stateRoot: root,
    }),
    capture: async ({ args }) => {
      calls.push(args[0] ?? '');
      return {
        exitCode: 0,
        stdout: JSON.stringify([{ ...rawProcess(), scope: fixturePm2Scope() }]),
        stderr: '',
      };
    },
  });
  const row = (await operator.snapshot()).rows[0];
  expect(row?.instance?.kind === 'pm2' && row.instance.scope).toBeUndefined();
  expect((await operator.restart('scope-api')).status).toBe('unsupported-contract');
  expect(calls.every((call) => call === 'jlist')).toBe(true);
});
test('an empty scope declaration refuses before any inventory capture', async () => {
  let calls = 0;
  const read = await createPm2InventoryReader({
    scopes: [],
    capture: async () => {
      calls++;
      return { exitCode: 0, stdout: '[]', stderr: '' };
    },
  })();
  expect(read).toMatchObject({ status: 'unavailable', reason: 'daemon-unknown' });
  expect(calls).toBe(0);
});
for (const drift of ['pid', 'epoch', 'restarts', 'scope', 'uid'])
  test(`bootstrap fences ${drift} before restart`, async () => {
    const root = await roots('scope-restart-');
    let reads = 0;
    let mutations = 0;
    const scope = fixturePm2Scope();
    const operator = createPm2HostAppsOperator({
      profile: HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'fixture',
        environment: 'test',
        stateRoot: root,
      }),
      inventory: async () => {
        const row = rawProcess();
        let owner = scope;
        if (++reads > 1) {
          if (drift === 'pid') row.pid++;
          if (drift === 'epoch') row.pm2_env.pm_uptime++;
          if (drift === 'restarts') row.pm2_env.restart_time++;
          if (drift === 'scope') owner = { ...scope, managerScope: '/another/manager' };
          if (drift === 'uid') owner = { ...scope, osUid: scope.osUid + 1 };
        }
        return inventory(row, owner);
      },
      capture: async () => {
        mutations++;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect((await operator.restart('scope-api')).status).toBe('stale-revision');
    expect(mutations).toBe(0);
  });

async function retirementFixture() {
  const root = await roots('scope-retirement-');
  const stateRoot = path.join(root, 'node');
  await mkdir(stateRoot);
  const runtimeRoot = path.join(root, 'runtime');
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'scope-fixture',
    deploymentId: 'primary',
    environment: 'production',
  };
  const declared = await writePm2ScopeFixtureManifest({
    runtimeRoot,
    identity,
    targets: [
      {
        kind: 'pm2',
        id: 'api',
        processName: 'scope-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 16, cpuPercent: 25 },
      },
    ],
  });
  const catalogFile = path.join(stateRoot, 'catalog.json');
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot,
    manifest: declared.manifest,
  });
  const profileFile = path.join(root, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      adapters: ['systemd', 'pm2'],
      nodeId: 'fixture',
      environment: 'production',
      stateRoot,
    }),
  );
  return {
    root,
    identity,
    profileFile,
    catalogFile,
    releaseRoot: declared.releaseRoot,
    runtimeRoot,
  };
}
for (const drift of [
  'pid',
  'epoch',
  'restarts',
  'scope',
  'binding',
  'catalog',
  'manifest',
  'uid',
])
  test(`retirement refuses ${drift} drift before delete`, async () => {
    const f = await retirementFixture();
    let reads = 0;
    let mutations = 0;
    const scope = fixturePm2Scope();
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      pm2Inventory: async () => {
        const row = rawProcess(f.releaseRoot);
        let owner = scope;
        if (drift === 'uid') owner = { ...scope, osUid: scope.osUid + 1 };
        if (++reads > 1) {
          if (drift === 'pid') row.pid++;
          if (drift === 'epoch') row.pm2_env.pm_uptime++;
          if (drift === 'restarts') row.pm2_env.restart_time++;
          if (drift === 'scope') owner = { ...scope, managerScope: '/other/manager' };
          if (drift === 'binding') row.pm2_env.DEVKIT_RELEASE_ROOT = '/foreign/release';
          if (drift === 'catalog') {
            const catalog = JSON.parse(await readFile(f.catalogFile, 'utf8'));
            catalog.revision++;
            await writeFile(f.catalogFile, JSON.stringify(catalog));
          }
          if (drift === 'manifest')
            await writeFile(
              path.join(f.runtimeRoot, 'state/runtime/manifests/active.json'),
              JSON.stringify({
                schema: 'active-runtime-manifest-set/v1',
                manifests: [],
                transitions: [],
              }),
            );
        }
        return inventory(row, owner);
      },
      capture: async () => {
        mutations++;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await expect(driver.stopProcesses(f.identity)).rejects.toThrow(
      `deployment-retire-stop-${drift === 'uid' ? 'scope-unproven' : drift === 'catalog' || drift === 'manifest' ? 'stale-catalog' : 'instance-changed'}`,
    );
    expect(mutations).toBe(0);
  });
test('retirement never calls replacement at the deleted slot a successful stop', async () => {
  const f = await retirementFixture();
  let deleted = false;
  const calls: string[][] = [];
  const driver = await createInstalledDeploymentRetirementDriver({
    profileFile: f.profileFile,
    pm2Inventory: async () => {
      const row = rawProcess(f.releaseRoot);
      if (deleted) row.pid++;
      return inventory(row);
    },
    capture: async ({ args }) => {
      calls.push(args);
      deleted = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  await expect(driver.stopProcesses(f.identity)).rejects.toThrow(
    'deployment-retire-stop-unverified',
  );
  expect(calls).toEqual([['delete', '7']]);
});
test('retirement refuses incomplete inventory before deleting any target', async () => {
  const f = await retirementFixture();
  let mutations = 0;
  const driver = await createInstalledDeploymentRetirementDriver({
    profileFile: f.profileFile,
    pm2Inventory: async () => ({ status: 'unavailable', reason: 'daemon-unknown' }),
    capture: async () => {
      mutations++;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  await expect(driver.stopProcesses(f.identity)).rejects.toThrow(
    'deployment-retire-stop-inventory-unavailable',
  );
  expect(mutations).toBe(0);
});
