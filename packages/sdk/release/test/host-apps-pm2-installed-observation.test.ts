import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { pm2DaemonState } from '../src/host-apps/pm2/inventory.ts';
import { createBoundedPm2Observer } from '../src/host-apps/pm2/observer.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { nativePm2RpcFixture } from './fixtures/pm2-rpc.ts';

const roots = temporaryRoots();
const SHA = 'b'.repeat(40);
const PROCESS_NAME = 'installed-bound-api';

async function installedNode(input: { managerScope: string; executable: string }) {
  const targetRoot = await roots('pm2-installed-owner-');
  const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
  const runtimeRoot = path.join(targetRoot, 'srv/application');
  const releaseRoot = path.join(runtimeRoot, 'releases', SHA);
  const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    adapters: ['systemd', 'pm2'],
    nodeId: 'pm2-observation-node',
    environment: 'production',
    stateRoot,
    pm2Command: input.executable,
    observedScopes: {
      pm2: [{ managerScope: input.managerScope, osUid: process.getuid?.() ?? 0 }],
    },
  });
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'pm2-observation-fixture',
      deploymentId: 'primary',
      environment: 'production',
    },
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
        id: 'api',
        kind: 'pm2',
        processName: PROCESS_NAME,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 16, cpuPercent: 50 },
      },
    ],
  });
  await mkdir(path.dirname(profileFile), { recursive: true });
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await writeFile(profileFile, JSON.stringify(profile));
  await writeFile(
    path.join(releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify(manifest),
  );
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({
      processActivation: {
        bindings: { [PROCESS_NAME]: { sha: SHA, releaseRoot, outputs: {} } },
      },
    }),
  );
  await writeFile(
    path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: manifest.identity,
          releaseSha: SHA,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(manifest))
            .digest('hex'),
          activatedAt: new Date().toISOString(),
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile: path.join(stateRoot, 'catalog.json'),
    runtimeRoot,
    manifest,
    registeredAt: new Date().toISOString(),
  });
  return { targetRoot, profileFile, profile, releaseRoot };
}

async function installedSnapshot(
  node: Awaited<ReturnType<typeof installedNode>>,
  environment: Record<string, string>,
) {
  const command = await runProcess(
    [
      process.execPath,
      '--no-install',
      path.join(import.meta.dir, 'fixtures/host-apps-pm2-installed-snapshot.ts'),
      JSON.stringify({ profileFile: node.profileFile, targetRoot: node.targetRoot }),
    ],
    node.targetRoot,
    { environment, timeoutMs: 10_000 },
  );
  expect(command.exitCode).toBe(0);
  return HostAppsSnapshotSchema.parse(JSON.parse(command.stdout));
}

test('installed catalog observer reads the declared PM2 home with absent or misleading ambient environment', async () => {
  const executable = Bun.which('pm2');
  if (!executable) throw new Error('PM2 required by native observation acceptance');
  const managerScope = await roots.shortRoot('pm2-native-owner-');
  const node = await installedNode({ managerScope, executable });
  const environmentWith = {
    PM2_HOME: managerScope,
    DEVKIT_RELEASE_SHA: SHA,
    DEVKIT_RELEASE_ROOT: node.releaseRoot,
  };
  try {
    const started = await runProcess(
      [executable, 'start', '/bin/sleep', '--name', PROCESS_NAME, '--', '600'],
      node.targetRoot,
      { environmentWith },
    );
    expect(started.exitCode).toBe(0);
    const daemonPid = await readFile(path.join(managerScope, 'pm2.pid'), 'utf8');
    const absentEnvironment = { PATH: '/usr/local/bin:/usr/bin:/bin' };
    const observed = await installedSnapshot(node, absentEnvironment);
    expect(observed.rows).toHaveLength(1);
    expect(observed.rows[0]).toMatchObject({
      state: 'running',
      activeReleaseSha: SHA,
      binding: { status: 'verified', releaseSha: SHA, releaseRoot: node.releaseRoot },
    });
    expect(observed.rows[0]?.incident).not.toBe('process-binding-drift');
    expect(observed.rows[0]?.pid).toBeGreaterThan(0);
    expect(observed.rows[0]?.observation?.failure).toBeUndefined();
    const emptyHome = await roots.shortRoot('pm2-unselected-home-');
    const misleading = await installedSnapshot(node, {
      ...absentEnvironment,
      HOME: emptyHome,
      PM2_HOME: emptyHome,
    });
    expect(misleading.rows[0]?.pid).toBe(observed.rows[0]?.pid);
    expect(misleading.rows[0]?.binding?.status).toBe('verified');
    expect(await readFile(path.join(managerScope, 'pm2.pid'), 'utf8')).toBe(daemonPid);
    expect(await Bun.file(path.join(emptyHome, 'pm2.pid')).exists()).toBe(false);
    await writeFile(
      node.profileFile,
      JSON.stringify({
        ...node.profile,
        observedScopes: {
          pm2: [{ managerScope: emptyHome, osUid: process.getuid?.() ?? 0 }],
        },
      }),
    );
    const missing = await installedSnapshot(node, absentEnvironment);
    expect(missing.rows[0]?.state).toBe('missing');
    expect(missing.rows[0]?.pid).toBeNull();
    expect(missing.rows[0]?.binding?.status).not.toBe('verified');
    expect(await Bun.file(path.join(emptyHome, 'pm2.pid')).exists()).toBe(false);
  } finally {
    const stopped = await runProcess([executable, 'kill'], node.targetRoot, {
      environmentWith,
    });
    expect(stopped.exitCode).toBe(0);
    expect(await pm2DaemonState({ PM2_HOME: managerScope })).toBe('absent');
  }
}, 30_000);

test('one unreadable declared scope prevents partial success and foreign owner scopes refuse before RPC', async () => {
  const managerScope = await roots.shortRoot('pm2-owner-scope-');
  const osUid = process.getuid?.() ?? 0;
  const native = await nativePm2RpcFixture({
    managerScope,
    osUid,
    readRows: async () => [
      {
        name: PROCESS_NAME,
        pid: 4242,
        pm_id: 1,
        monit: {},
        pm2_env: {
          status: 'online',
          restart_time: 0,
          pm_uptime: 1,
          DEVKIT_RELEASE_SHA: SHA,
          DEVKIT_RELEASE_ROOT: '/srv/fixture/release',
        },
      },
    ],
  });
  let captures = 0;
  const capture = async () => {
    captures++;
    return { exitCode: 0, stdout: '[]', stderr: '' };
  };
  try {
    const foreign = await createBoundedPm2Observer({
      pm2Command: native.executable,
      scopes: [{ managerScope, osUid: osUid + 1 }],
      capture,
    }).observe(PROCESS_NAME);
    expect(foreign).toMatchObject({
      status: 'unavailable',
      failure: {
        reason: 'rpc-failed',
        causes: [{ code: 'pm2-read-scope-owner-mismatch' }],
      },
    });
    const partial = await createBoundedPm2Observer({
      pm2Command: native.executable,
      scopes: [
        { managerScope, osUid },
        { managerScope, osUid: osUid + 1 },
      ],
      capture,
    }).observe(PROCESS_NAME);
    expect(partial.status).toBe('unavailable');
    expect(partial.failure?.reason).toBe('rpc-failed');
    expect(native.calls()).toBe(1);
    expect(captures).toBe(0);
    const alias = path.join(await roots.shortRoot('pm2-scope-alias-'), 'manager');
    await symlink(managerScope, alias);
    const aliased = await createBoundedPm2Observer({
      pm2Command: native.executable,
      scopes: [{ managerScope: alias, osUid }],
      capture,
    }).observe(PROCESS_NAME);
    expect(aliased.failure).toMatchObject({
      reason: 'rpc-failed',
      causes: [{ code: 'pm2-read-scope-symlink' }],
    });
    expect(native.calls()).toBe(1);
  } finally {
    native.close();
  }
});

test('the same process name in two declared PM2 scopes remains ambiguous', async () => {
  const osUid = process.getuid?.() ?? 0;
  const scopes = await Promise.all([
    roots.shortRoot('pm2-observer-left-'),
    roots.shortRoot('pm2-observer-right-'),
  ]);
  const readRows = async () => [
    {
      name: PROCESS_NAME,
      pid: 4242,
      pm_id: 1,
      monit: {},
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 1,
        DEVKIT_RELEASE_SHA: SHA,
        DEVKIT_RELEASE_ROOT: '/srv/fixture/release',
      },
    },
  ];
  const natives: Awaited<ReturnType<typeof nativePm2RpcFixture>>[] = [];
  try {
    for (const managerScope of scopes)
      natives.push(await nativePm2RpcFixture({ managerScope, osUid, readRows }));
    const executable = natives[0]?.executable;
    if (!executable) throw new Error('Two manager fixtures required');
    const observed = await createBoundedPm2Observer({
      pm2Command: executable,
      scopes: scopes.map((managerScope) => ({ managerScope, osUid })),
      capture: async () => {
        throw new Error('A declared scope cannot invoke PM2');
      },
    }).observe(PROCESS_NAME);
    expect(observed).toMatchObject({
      status: 'unavailable',
      failure: { reason: 'ambiguous' },
    });
    expect(natives.map((native) => native.calls())).toEqual([1, 1]);
  } finally {
    for (const native of natives) native.close();
  }
});
