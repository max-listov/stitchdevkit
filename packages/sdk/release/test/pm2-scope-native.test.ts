import { expect, test } from 'bun:test';
import { appendFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import {
  HostAppsLogSliceSchema,
  HostAppsRestartResultSchema,
} from '../src/host-apps/contract-events.ts';
import { pm2DaemonState } from '../src/host-apps/pm2/inventory.ts';
import { createPm2InventoryReader } from '../src/host-apps/pm2/scoped-inventory.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { observeHostAppsRestart } from '../src/host-apps/restart-observation.ts';
import {
  PM2_SCOPE_FIXTURE_SHA,
  writePm2ScopeFixtureManifest,
} from './fixtures/pm2-scope-catalog.ts';

const roots = temporaryRoots({
  beforeRemoval: async (root) => {
    const executable = Bun.which('pm2');
    if (!executable) return;
    const base = path.basename(root);
    if (!base.startsWith('scope-a-') && !base.startsWith('scope-b-')) return;
    if ((await pm2DaemonState({ PM2_HOME: root })) === 'absent') return;
    await runProcess([executable, 'kill'], path.dirname(root), {
      environmentWith: commandEnvironment(root),
    });
  },
});
const NAME = 'scope-native-api';
function commandEnvironment(home: string) {
  return {
    PM2_HOME: home,
    PM2_DAEMON_RPC_PORT: path.join(home, 'rpc.sock'),
    PM2_DAEMON_PUB_PORT: path.join(home, 'pub.sock'),
    PM2_PID_FILE_PATH: path.join(home, 'pm2.pid'),
  };
}

test('installed PM2 scope fences isolate equal names and ids across bootstrap, logs, restart and retirement', async () => {
  const executable = Bun.which('pm2');
  const osUid = process.getuid?.();
  if (!executable || osUid === undefined) throw new Error('Native PM2 and UID required');
  const root = await roots.shortRoot('scope-node-');
  const alpha = await roots.shortRoot('scope-a-');
  const beta = await roots.shortRoot('scope-b-');
  const empty = await roots.shortRoot('scope-empty-');
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'scope-fixture',
    deploymentId: 'primary',
    environment: 'production',
  };
  const runtimeRoot = path.join(root, 'runtime');
  const stateRoot = path.join(root, 'catalog-state');
  await mkdir(stateRoot);
  const declared = await writePm2ScopeFixtureManifest({
    runtimeRoot,
    identity,
    targets: [
      {
        kind: 'pm2',
        id: 'api',
        processName: NAME,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 16, cpuPercent: 25 },
      },
    ],
  });
  await registerHostAppsDeployment({
    catalogFile: path.join(stateRoot, 'catalog.json'),
    runtimeRoot,
    manifest: declared.manifest,
  });
  const bootstrapState = path.join(root, 'bootstrap-state');
  await mkdir(bootstrapState);
  const profileFile = path.join(root, 'bootstrap.json');
  const catalogProfile = path.join(root, 'catalog.json');
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'scope-fixture-node',
    environment: 'production',
    stateRoot: bootstrapState,
    pm2Command: executable,
    observedScopes: {
      pm2: [
        { managerScope: alpha, osUid },
        { managerScope: beta, osUid },
      ],
    },
  });
  const scopes = profile.observedScopes?.pm2;
  if (!scopes) throw new Error('Fixture scopes absent');
  await writeFile(profileFile, JSON.stringify(profile));
  await writeFile(
    catalogProfile,
    JSON.stringify({
      ...profile,
      mode: 'systemd',
      adapters: ['systemd', 'pm2'],
      stateRoot,
      observedScopes: { pm2: [{ managerScope: alpha, osUid }] },
    }),
  );
  const child = async (
    request: Record<string, unknown>,
    selectedProfile = profileFile,
  ) => {
    const result = await runProcess(
      [
        process.execPath,
        '--no-install',
        path.join(import.meta.dir, 'fixtures/pm2-scope-installed-operation.ts'),
        JSON.stringify({ profileFile: selectedProfile, targetRoot: root, ...request }),
      ],
      root,
      { timeoutMs: 15000, environmentWith: { ...commandEnvironment(beta), HOME: beta } },
    );
    if (result.exitCode !== 0)
      throw new Error(
        `Installed operation refused (${result.exitCode}): ${result.stderr}`,
      );
    return JSON.parse(result.stdout);
  };
  const snapshot = async () =>
    HostAppsSnapshotSchema.parse(await child({ action: 'snapshot' }));
  const rowIn = (value: Awaited<ReturnType<typeof snapshot>>, home: string) => {
    const row = value.rows.find(
      (r) => r.instance?.kind === 'pm2' && r.instance.scope?.managerScope === home,
    );
    if (row?.instance?.kind !== 'pm2' || !row.instance.scope)
      throw new Error('Scoped native row absent');
    return row;
  };
  const started: string[] = [];
  const failures: unknown[] = [];
  try {
    for (const home of [alpha, beta]) {
      started.push(home);
      const result = await runProcess(
        [executable, 'start', '/bin/sleep', '--name', NAME, '--', '600'],
        root,
        {
          environmentWith: {
            ...commandEnvironment(home),
            DEVKIT_RELEASE_SHA: PM2_SCOPE_FIXTURE_SHA,
            DEVKIT_RELEASE_ROOT:
              home === alpha ? declared.releaseRoot : path.join(root, 'neighbour'),
          },
        },
      );
      expect(result.exitCode).toBe(0);
    }
    const first = await snapshot();
    expect(first.outcome).toBe('ok');
    expect(first.rows).toHaveLength(2);
    const a = rowIn(first, alpha);
    const b = rowIn(first, beta);
    expect(a.selector).not.toBe(b.selector);
    expect(a.instance?.kind === 'pm2' && a.instance.managerId).toBe(0);
    expect(b.instance?.kind === 'pm2' && b.instance.managerId).toBe(0);
    const neighbourPid = b.pid;
    const daemons = await Promise.all(
      [alpha, beta].map((home) => readFile(path.join(home, 'pm2.pid'), 'utf8')),
    );
    const [alphaDaemon, betaDaemon] = daemons;
    if (!alphaDaemon || !betaDaemon) throw new Error('Owned daemon PID evidence absent');
    await writeFile(
      profileFile,
      JSON.stringify({
        ...profile,
        observedScopes: { pm2: [...scopes].reverse() },
      }),
    );
    const reordered = await snapshot();
    expect(reordered.revisionSha256).toBe(first.revisionSha256);
    expect(rowIn(reordered, alpha).selector).toBe(a.selector);
    expect(
      HostAppsRestartResultSchema.parse(await child({ action: 'restart', target: NAME }))
        .status,
    ).toBe('ambiguous-target');
    const read = await createPm2InventoryReader({
      pm2Command: executable,
      scopes: scopes,
    })();
    if (read.status !== 'ok') throw new Error('Native inventory unavailable');
    for (const process of read.processes) {
      const file = process.pm2_env.pm_out_log_path;
      if (!file) throw new Error('PM2 stdout source absent');
      expect(file.startsWith(`${alpha}/`) || file.startsWith(`${beta}/`)).toBe(true);
      await appendFile(
        file,
        file.startsWith(`${alpha}/`) ? 'ALPHA-OWNED\n' : 'BETA-OWNED\n',
      );
    }
    const logs = HostAppsLogSliceSchema.parse(
      await child({ action: 'logs', target: a.selector }),
    );
    if (logs.status !== 'ok') throw new Error('Alpha logs unavailable');
    expect(logs.lines.join('\n')).toContain('ALPHA-OWNED');
    expect(logs.lines.join('\n')).not.toContain('BETA-OWNED');
    expect(
      HostAppsLogSliceSchema.parse(
        await child({ action: 'logs', target: b.selector, cursor: logs.cursor }),
      ).status,
    ).toBe('gap');
    const observed = observeHostAppsRestart(first, a);
    if (observed?.instance.kind !== 'pm2')
      throw new Error('Native restart observation absent');
    const scope = observed.instance.scope;
    if (!scope) throw new Error('Native scope absent');
    for (const invalid of [
      { ...observed, instance: { ...observed.instance, scope: undefined } },
      {
        ...observed,
        instance: { ...observed.instance, scope: { ...scope, osUid: osUid + 1 } },
      },
      { ...observed, instance: { ...observed.instance, pid: (a.pid ?? 0) + 1 } },
      {
        ...observed,
        instance: { ...observed.instance, restarts: observed.instance.restarts + 1 },
      },
    ])
      expect(
        HostAppsRestartResultSchema.parse(
          await child({ action: 'restart', target: a.selector, observed: invalid }),
        ).status,
      ).toBe('stale-revision');
    expect(rowIn(await snapshot(), alpha).pid).toBe(a.pid);
    const restarted = HostAppsRestartResultSchema.parse(
      await child({ action: 'restart', target: a.selector, observed }),
    );
    expect(restarted.status).toBe('restarted');
    const after = await snapshot();
    expect(rowIn(after, alpha).pid).not.toBe(a.pid);
    expect(rowIn(after, beta).pid).toBe(neighbourPid);
    expect(
      HostAppsLogSliceSchema.parse(
        await child({ action: 'logs', target: a.selector, cursor: logs.cursor }),
      ).status,
    ).toBe('gap');
    const catalog = HostAppsSnapshotSchema.parse(
      await child({ action: 'snapshot' }, catalogProfile),
    );
    const catalogRow = catalog.rows[0];
    if (!catalogRow) throw new Error('Catalog row absent');
    expect(catalogRow.binding?.status).toBe('verified');
    expect(catalogRow.instance).toMatchObject({
      kind: 'pm2',
      scope: { managerScope: alpha, osUid },
    });
    expect(
      HostAppsRestartResultSchema.parse(
        await child({ action: 'restart', target: catalogRow.selector }, catalogProfile),
      ).status,
    ).toBe('restarted');
    expect(rowIn(await snapshot(), beta).pid).toBe(neighbourPid);
    const unreadable = await roots.shortRoot('scope-unreadable-');
    await writeFile(path.join(unreadable, 'rpc.sock'), 'not a socket');
    await writeFile(
      profileFile,
      JSON.stringify({
        ...profile,
        observedScopes: {
          pm2: [
            { managerScope: alpha, osUid },
            { managerScope: unreadable, osUid },
          ],
        },
      }),
    );
    const partial = await snapshot();
    expect(partial.outcome).toBe('degraded');
    expect(partial.rows).toEqual([]);
    expect(
      HostAppsRestartResultSchema.parse(
        await child({ action: 'restart', target: a.selector }),
      ).status,
    ).not.toBe('restarted');
    await writeFile(
      profileFile,
      JSON.stringify({
        ...profile,
        observedScopes: { pm2: [{ managerScope: alpha, osUid: osUid + 1 }] },
      }),
    );
    expect((await snapshot()).outcome).toBe('degraded');
    const alias = path.join(root, 'scope-symlink');
    await symlink(alpha, alias);
    await writeFile(
      profileFile,
      JSON.stringify({
        ...profile,
        observedScopes: { pm2: [{ managerScope: alias, osUid }] },
      }),
    );
    expect((await snapshot()).outcome).toBe('degraded');
    await writeFile(
      profileFile,
      JSON.stringify({
        ...profile,
        observedScopes: { pm2: [{ managerScope: empty, osUid }] },
      }),
    );
    expect((await snapshot()).rows).toEqual([]);
    expect(await Bun.file(path.join(empty, 'pm2.pid')).exists()).toBe(false);
    expect(await child({ action: 'retire', identity }, catalogProfile)).toEqual({
      status: 'stopped',
    });
    await writeFile(profileFile, JSON.stringify(profile));
    const retired = await snapshot();
    expect(retired.rows).toHaveLength(1);
    expect(rowIn(retired, beta).pid).toBe(neighbourPid);
    expect(await readFile(path.join(beta, 'pm2.pid'), 'utf8')).toBe(betaDaemon);
    expect(await readFile(path.join(alpha, 'pm2.pid'), 'utf8')).toBe(alphaDaemon);
  } catch (error) {
    failures.push(error);
  } finally {
    const cleanup = [];
    for (const home of started) {
      const stopped = await runProcess([executable, 'kill'], root, {
        environmentWith: commandEnvironment(home),
      });
      if (
        stopped.exitCode !== 0 ||
        (await pm2DaemonState({ PM2_HOME: home })) !== 'absent'
      )
        cleanup.push(new Error(`Owned PM2 cleanup failed: ${home}`));
    }
    failures.push(...cleanup);
  }
  if (failures.length)
    throw new AggregateError(failures, 'Native scope acceptance failed');
}, 90000);
