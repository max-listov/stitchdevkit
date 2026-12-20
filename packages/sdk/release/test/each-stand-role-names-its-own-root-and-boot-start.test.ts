import { expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { buildInspectorRows } from '../src/apps/tui-inspector.ts';
import { auditedAppsControl } from '../src/apps-control/journal.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { systemdObservation } from '../src/host-apps/systemd-observation.ts';
import type { NodeDevStandsReadResult } from '../src/node/dev-stands/contract.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import { assembleNodeSnapshot } from '../src/node/snapshot/assemble.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';

const tempRoot = temporaryRoots();
const NOW = '2026-12-12T14:00:00.000Z';

function stand(
  id: string,
  role: string,
  projectRoot: string,
): NodeDevStandsReadResult['stands'][number] {
  return {
    id,
    projectId: id.replace(/-dev$/, ''),
    projectRoot,
    state: 'hot',
    since: NOW,
    permanent: false,
    pin: null,
    reclaimableBytes: 0,
    lastFreedBytes: null,
    lastPark: null,
    lastWake: null,
    roles: [
      {
        id: role,
        kind: 'systemd',
        status: 'running',
        pid: 4500,
        unit: `${id}-${role}.service`,
        processName: null,
      },
    ],
    activity: {
      status: 'measured',
      lastSourceChangeAt: NOW,
      sourceFileCount: 1,
      activeRuns: 0,
      activeRunsSince: null,
      reason: null,
    },
  };
}

/*
 * A consumer runs `devkit dev` where the snapshot says a stand lives, so each role names the root
 * its own stand is declared in, never one root for all and never `/`; and it says whether the role
 * comes back after a reboot, which `devkit dev down --persist` turns off.
 */
/* What `systemctl show` prints for the shop's running web role. */
const RUNNING_WEB = new Map<string, string[]>([
  ['Id', ['shop-dev-web.service']],
  ['LoadState', ['loaded']],
  ['ActiveState', ['active']],
  ['SubState', ['running']],
  ['Result', ['success']],
  ['MainPID', ['4500']],
  ['InvocationID', ['0123456789abcdef0123456789abcdef']],
  ['WorkingDirectory', ['/srv/dev/shop/apps/web']],
]);

function shopWebRow() {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    node: { nodeId: 'node-alpha', assignedAt: NOW },
    catalogRevision: 1,
    revisionSha256: 'a'.repeat(64),
    capturedAt: NOW,
    outcome: 'ok',
    rows: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'shop',
          deploymentId: 'shop-dev',
          environment: 'development',
          targetId: 'web',
        },
        management: 'declared',
        repositoryId: 'example/shop',
        selector: 'shop/shop-dev/development/web',
        alias: 'shop-dev',
        process: 'web',
        state: 'running',
        incident: null,
        releaseSha: '0'.repeat(40),
        unit: 'shop-dev-web.service',
        pid: 4500,
        uptimeMs: null,
        restarts: null,
        nextRestartDelayMs: null,
        cpuUsageNSec: null,
        cpuUsageNSecExact: null,
        memoryCurrentBytes: null,
        memoryPeakBytes: null,
        memoryHighBytes: null,
        memoryLimitBytes: null,
        tasksCurrent: null,
        contract: 'operator-v1',
      },
    ],
    errors: [],
  });
}

const unused = (): never => {
  throw new Error('a read of the node never acts on a unit');
};
const driver: HostAppsDriver = {
  async observe(unit: string) {
    return systemdObservation(unit, RUNNING_WEB);
  },
  async observeMany(units: readonly string[]) {
    return new Map(units.map((unit) => [unit, systemdObservation(unit, RUNNING_WEB)]));
  },
  restart: unused,
  journal: unused,
  proveBoot: unused,
  start: unused,
  probe: unused,
};

async function snapshotOf(
  declared: readonly { id: string; projectRoot: string }[],
  withApps = false,
  prepare: (stateRoot: string) => Promise<void> = async () => {},
) {
  const stateRoot = await tempRoot('devkit-stand-roots-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await prepare(stateRoot);
  const rootById = new Map(declared.map((entry) => [entry.id, entry.projectRoot]));
  const read: NodeDevStandsReadResult = {
    schema: 'node-dev-stands-read/v1',
    policyConfigured: true,
    autoParkEnabled: false,
    observedAt: NOW,
    stands: [
      stand('shop-dev', 'web', rootById.get('shop-dev') ?? '/srv/dev/shop'),
      stand('lab-dev', 'worker', rootById.get('lab-dev') ?? '/srv/dev/lab'),
    ],
  };
  const snapshot = await assembleNodeSnapshot(
    { sections: withApps ? ['apps', 'stands'] : ['stands'] },
    {
      driver,
      stateRoot,
      profileFile,
      catalogFile: path.join(stateRoot, 'catalog.json'),
      devkitVersion: '0.313.0',
      now: () => new Date(NOW),
      readHostAppsSnapshot: async () => {
        if (withApps) return shopWebRow();
        throw new Error('the stands section alone does not read applications');
      },
      readDevStands: async () => read,
      readUnitBootStarts: async () =>
        new Map([
          ['shop-dev-web.service', true],
          ['lab-dev-worker.service', false],
        ]),
    },
  );
  return snapshot;
}

async function standsOf(
  declared: readonly { id: string; projectRoot: string }[],
  withApps = false,
) {
  return (await snapshotOf(declared, withApps)).sections.stands;
}

test('each stand role names its own root and whether it starts at boot', async () => {
  const stands = await standsOf([
    { id: 'shop-dev', projectRoot: '/srv/dev/shop' },
    { id: 'lab-dev', projectRoot: '/srv/dev/lab' },
  ]);
  if (stands?.status !== 'ok') throw new Error(`stands ${JSON.stringify(stands)}`);
  expect(
    stands.data.items.map((item) => [item.unit, item.projectRoot, item.startsAtBoot]),
  ).toEqual([
    ['lab-dev-worker.service', '/srv/dev/lab', false],
    ['shop-dev-web.service', '/srv/dev/shop', true],
  ]);
  expect(stands.data.items.some((item) => item.projectRoot === '/')).toBe(false);
});

test('stands/v1 discovers [X-StitchDevKit-DevStand] units without dev-stands.json and excludes foreign and quick-run units', async () => {
  const root = await tempRoot('devkit-stands-no-json-');
  const stateRoot = path.join(root, 'state');
  const unitDir = path.join(root, 'systemd');
  const shopRoot = path.join(root, 'projects', 'shop');
  const labRoot = path.join(root, 'projects', 'lab');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(unitDir, { recursive: true });
  await mkdir(shopRoot, { recursive: true });
  await mkdir(labRoot, { recursive: true });
  await writeFile(
    path.join(shopRoot, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/shop',
        project: 'shop-app',
        productName: 'Shop',
        policy: 'own-private',
      },
    }),
  );
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(unitDir, 'shop-api-dev.service'),
    ownedByStand(
      ['[Unit]', 'Description=Shop API', '[Service]', 'ExecStart=/usr/bin/true'],
      'shop',
      'api',
      shopRoot,
    ).contents,
  );
  await writeFile(
    path.join(unitDir, 'shop-nightly-dev.service'),
    ownedByStand(
      [
        '[Unit]',
        'Description=Shop Nightly',
        '[Service]',
        'Type=oneshot',
        'ExecStart=/usr/bin/true',
      ],
      'shop',
      'nightly',
      shopRoot,
    ).contents,
  );
  await writeFile(
    path.join(unitDir, 'shop-nightly-dev.timer'),
    ownedByStand(
      ['[Unit]', 'Description=Shop Nightly Timer', '[Timer]', 'OnUnitActiveSec=1h'],
      'shop',
      'nightly',
      shopRoot,
    ).contents,
  );
  await writeFile(
    path.join(unitDir, 'lab-web-dev.service'),
    ownedByStand(
      ['[Unit]', 'Description=Lab Web', '[Service]', 'ExecStart=/usr/bin/true'],
      'lab-dev',
      'web',
      labRoot,
    ).contents,
  );
  // Negative control 1: foreign systemd service without [X-StitchDevKit-DevStand].
  await writeFile(
    path.join(unitDir, 'foreign-daemon.service'),
    '[Unit]\nDescription=Foreign\n[Service]\nExecStart=/usr/bin/true\n',
  );
  // Negative control 2: quick-run unit carrying [X-StitchDevKit-QuickRun], not [X-StitchDevKit-DevStand].
  await writeFile(
    path.join(unitDir, 'devkit-quick-demo.service'),
    [
      '[Unit]',
      'Description=Quick run',
      '[Service]',
      'ExecStart=/usr/bin/true',
      '[X-StitchDevKit-QuickRun]',
      'Name="devkit-quick-demo"',
      `Cwd="${shopRoot}"`,
      `Digest=${'a'.repeat(64)}`,
      '',
    ].join('\n'),
  );

  const fakeSystemctl = path.join(root, 'fake-systemctl');
  await writeFile(
    fakeSystemctl,
    [
      '#!/usr/bin/env bun',
      'const [cmd] = Bun.argv.slice(2);',
      'if (cmd === "show") {',
      '  console.log("LoadState=loaded\\nActiveState=active\\nSubState=running\\nMainPID=4242\\nTasksCurrent=1");',
      '  process.exit(0);',
      '}',
      'process.exit(0);',
    ].join('\n'),
  );
  await chmod(fakeSystemctl, 0o755);

  const snapshot = await assembleNodeSnapshot(
    { sections: ['stands'] },
    {
      driver,
      stateRoot,
      profileFile,
      catalogFile: path.join(stateRoot, 'catalog.json'),
      devkitVersion: '0.314.0',
      now: () => new Date(NOW),
      readHostAppsSnapshot: async () => {
        throw new Error('the stands section alone does not read applications');
      },
      readDevStands: () =>
        readNodeDevStands({
          profileFile,
          stateRoot,
          systemdUnitDir: unitDir,
          now: () => new Date(NOW),
          roleOptions: { systemctlCommand: fakeSystemctl },
        }),
      readUnitBootStarts: async () =>
        new Map([
          ['shop-api-dev.service', true],
          ['shop-nightly-dev.timer', true],
          ['lab-web-dev.service', false],
        ]),
    },
  );
  const stands = snapshot.sections.stands;
  if (stands?.status !== 'ok') throw new Error(`stands ${JSON.stringify(stands)}`);
  expect(stands.data.policyConfigured).toBe(true);
  expect(stands.data.autoParkEnabled).toBe(false);
  expect(stands.data.stands.map((entry) => [entry.standId, entry.projectId])).toEqual([
    ['lab-dev', 'lab-dev'],
    ['shop', 'shop-app'],
  ]);
  expect(
    stands.data.items.map((item) => [
      item.standId,
      item.projectId,
      item.projectRoot,
      item.roleId,
      item.unit,
      item.state,
    ]),
  ).toEqual([
    ['lab-dev', 'lab-dev', labRoot, 'web', 'lab-web-dev.service', 'running'],
    ['shop', 'shop-app', shopRoot, 'api', 'shop-api-dev.service', 'running'],
    ['shop', 'shop-app', shopRoot, 'nightly', 'shop-nightly-dev.timer', 'scheduled'],
  ]);
});

test('a role takes its repository and working directory from its unit', async () => {
  const stands = await standsOf(
    [
      { id: 'shop-dev', projectRoot: '/srv/dev/shop' },
      { id: 'lab-dev', projectRoot: '/srv/dev/lab' },
    ],
    true,
  );
  if (stands?.status !== 'ok') throw new Error(`stands ${JSON.stringify(stands)}`);
  expect(
    stands.data.items.map((item) => [
      item.unit,
      item.repositoryId,
      item.workingDirectory,
    ]),
  ).toEqual([
    /* No unit answered for the lab: nothing is invented for it. */
    ['lab-dev-worker.service', null, null],
    ['shop-dev-web.service', 'example/shop', '/srv/dev/shop/apps/web'],
  ]);
});

test('the last action on an application is in its snapshot and in the console inspector', async () => {
  const snapshot = await snapshotOf(
    [
      { id: 'shop-dev', projectRoot: '/srv/dev/shop' },
      { id: 'lab-dev', projectRoot: '/srv/dev/lab' },
    ],
    true,
    async (stateRoot) => {
      await auditedAppsControl(
        {
          stateRoot,
          action: 'stop',
          surface: 'typed-call',
          caller: 'ops-panel',
          actor: { kind: 'human', name: 'operator' },
          env: {},
          now: () => new Date(NOW),
          target: {
            kind: 'dev-stand',
            id: 'shop-dev',
            roles: ['web'],
            units: ['shop-dev-web.service'],
          },
        },
        async () => ({ status: 'ok' }),
        () => ({ outcome: 'ok' }),
      );
    },
  );
  const apps = snapshot.sections.apps;
  if (apps?.status !== 'ok') throw new Error(`apps ${JSON.stringify(apps)}`);
  const lastControl = apps.data.items[0]?.lastControl;
  expect(lastControl).toEqual({
    at: NOW,
    action: 'stop',
    surface: 'typed-call',
    outcome: 'ok',
    actorKind: 'human',
    actor: 'operator',
    caller: 'ops-panel',
    detail: null,
  });
  const row = shopWebRow().rows[0];
  if (!row || !lastControl) throw new Error('the shop row and its last action are there');
  const lines = buildInspectorRows({
    row,
    fact: {
      source: 'dev-stand',
      productRelease: null,
      releaseSha: null,
      runtime: null,
      activeEnteredAt: null,
      lastDeployAt: null,
      lastFailureAt: null,
      lastFailureKind: null,
      ports: [],
      routes: [],
      lastControl,
    },
    completedOneshot: false,
    nowMs: Date.parse(NOW) + 5 * 60_000,
    innerWidth: 120,
  });
  expect(
    lines.map((line) => Bun.stripANSI(line)).find((line) => line.includes('Last action')),
  ).toContain('stop · ok · 5m ago · operator via ops-panel (typed-call)');
});
