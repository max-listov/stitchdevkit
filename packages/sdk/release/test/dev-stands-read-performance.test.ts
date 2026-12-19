import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { DevStandLifecycle } from '../src/dev-stand/lifecycle-contract.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import type { NodeDevStandDeclaration } from '../src/node/dev-stands/contract.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import { createDevStandsReadCache } from '../src/node/dev-stands/read-cache.ts';

const tempRoot = temporaryRoots();

async function createSystemctlStub(root: string): Promise<{
  systemctlCommand: string;
}> {
  const systemctlCommand = path.join(root, 'fake-systemctl');
  const pidByUnit: Record<string, number> = {
    'alpha-api.service': 4101,
    'alpha-web.service': 4102,
    'beta-tma.service': 4201,
    'beta-web.service': 4202,
    'beta-api.service': 4203,
    'beta-worker.service': 4204,
  };
  await writeFile(
    systemctlCommand,
    [
      '#!/usr/bin/env bun',
      `const pidByUnit = ${JSON.stringify(pidByUnit)};`,
      'const [cmd, unit] = Bun.argv.slice(2);',
      'if (cmd === "show" && unit && unit in pidByUnit) {',
      '  console.log("LoadState=loaded\\nActiveState=active\\nMainPID=" + pidByUnit[unit] + "\\nTasksCurrent=1");',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'),
  );
  await chmod(systemctlCommand, 0o755);
  return { systemctlCommand };
}

async function writeDevStandUnit(input: {
  unitDir: string;
  unitName: string;
  standId: string;
  roleId: string;
  root: string;
  lifecycle?: DevStandLifecycle;
}): Promise<void> {
  const lines = [
    '[Unit]',
    `Description=${input.standId} ${input.roleId}`,
    '[Service]',
    'Type=simple',
    'ExecStart=/usr/bin/bun run.ts',
    '',
  ];
  const { contents } = ownedByStand(
    lines,
    input.standId,
    input.roleId,
    input.root,
    input.lifecycle,
  );
  await writeFile(path.join(input.unitDir, input.unitName), contents);
}

describe('dev stands resident read performance and shared source scans', () => {
  test('observes 3 systemd stands (6 roles), deduplicates shared projectRoot scans and ignores .next-dev', async () => {
    const root = await tempRoot('dev-stands-shared-census-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    const alphaRoot = path.join(root, 'alpha');
    const betaRoot = path.join(root, 'beta');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(path.join(alphaRoot, 'src'), { recursive: true });
    await mkdir(path.join(alphaRoot, 'packages/frontend/.next-dev'), { recursive: true });
    await mkdir(path.join(alphaRoot, 'packages/frontend/.next'), { recursive: true });
    await mkdir(path.join(betaRoot, 'src'), { recursive: true });

    const alphaSrc = path.join(alphaRoot, 'src/index.ts');
    await writeFile(alphaSrc, 'export const alpha = 1;\n');
    const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000);
    await utimes(alphaSrc, threeHoursAgo, threeHoursAgo);
    // Fresh cache file inside .next-dev must NOT keep an otherwise idle stand looking hot.
    await writeFile(
      path.join(alphaRoot, 'packages/frontend/.next-dev/cache.js'),
      'fresh dev cache\n',
    );
    await writeFile(
      path.join(alphaRoot, 'packages/frontend/.next/build.js'),
      'x'.repeat(2048),
    );
    await writeFile(path.join(betaRoot, 'src/index.ts'), 'export const beta = 1;\n');

    const { systemctlCommand } = await createSystemctlStub(root);

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'census-test-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    await writeFile(
      path.join(etcDir, 'dev-stand-parking.json'),
      `${JSON.stringify({
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
      })}\n`,
    );

    await writeDevStandUnit({
      unitDir,
      unitName: 'alpha-api.service',
      standId: 'alpha-dev',
      roleId: 'api',
      root: alphaRoot,
      lifecycle: { recoverablePaths: ['packages/frontend/.next'] },
    });
    await writeDevStandUnit({
      unitDir,
      unitName: 'alpha-web.service',
      standId: 'alpha-dev',
      roleId: 'web',
      root: alphaRoot,
      lifecycle: { recoverablePaths: ['packages/frontend/.next'] },
    });
    await writeDevStandUnit({
      unitDir,
      unitName: 'beta-tma.service',
      standId: 'beta-frontends-dev',
      roleId: 'tma',
      root: betaRoot,
      lifecycle: { recoverablePaths: [] },
    });
    await writeDevStandUnit({
      unitDir,
      unitName: 'beta-web.service',
      standId: 'beta-frontends-dev',
      roleId: 'web',
      root: betaRoot,
      lifecycle: { recoverablePaths: [] },
    });
    await writeDevStandUnit({
      unitDir,
      unitName: 'beta-api.service',
      standId: 'beta-core-dev',
      roleId: 'api',
      root: betaRoot,
      lifecycle: { permanent: true, recoverablePaths: [] },
    });
    await writeDevStandUnit({
      unitDir,
      unitName: 'beta-worker.service',
      standId: 'beta-core-dev',
      roleId: 'worker',
      root: betaRoot,
      lifecycle: { permanent: true, recoverablePaths: [] },
    });

    const scannedRoots: string[] = [];
    const cache = createDevStandsReadCache({
      scanSources: async (stand) => {
        scannedRoots.push(stand.projectRoot);
        return {
          status: 'measured',
          lastSourceChangeMs:
            stand.projectRoot === alphaRoot ? threeHoursAgo.getTime() : Date.now(),
          sourceFileCount: 1,
        };
      },
    });

    const result = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      cache,
      roleOptions: { systemctlCommand },
    });
    expect(scannedRoots).toEqual([alphaRoot, betaRoot]);
    expect(result.stands.map((s) => `${s.id}:${s.state}`)).toEqual([
      'alpha-dev:idle',
      'beta-core-dev:hot',
      'beta-frontends-dev:hot',
    ]);
    expect(
      result.stands.flatMap((s) => s.roles.map((r) => `${r.unit}:${r.pid}`)),
    ).toEqual([
      'alpha-api.service:4101',
      'alpha-web.service:4102',
      'beta-api.service:4203',
      'beta-worker.service:4204',
      'beta-tma.service:4201',
      'beta-web.service:4202',
    ]);

    // Also verify default uncached scanStandSources ignores .next-dev and still marks alpha-dev idle.
    const direct = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      roleOptions: { systemctlCommand },
    });
    expect(direct.stands[0]?.state).toBe('idle');
    expect(direct.stands[0]?.activity.sourceFileCount).toBe(1);
  });

  test('resident cache reuses a source scan for five minutes and walks again after it', async () => {
    const stand: NodeDevStandDeclaration = {
      id: 'shop-dev',
      projectId: 'shop',
      projectRoot: '/srv/shop',
      permanent: false,
      recoverablePaths: ['node_modules'],
      roles: [],
    };
    let clockMs = 1_000_000;
    let scans = 0;
    const cache = createDevStandsReadCache({
      nowMs: () => clockMs,
      scanSources: async () => {
        scans += 1;
        return { status: 'measured', lastSourceChangeMs: scans, sourceFileCount: 1 };
      },
    });

    await cache.scanSources(stand);
    clockMs += 15_000;
    await cache.scanSources(stand);
    clockMs += 284_999;
    const reused = await cache.scanSources(stand);
    expect(scans).toBe(1);
    expect(reused).toEqual({
      status: 'measured',
      lastSourceChangeMs: 1,
      sourceFileCount: 1,
    });

    clockMs += 1;
    const walked = await cache.scanSources(stand);
    expect(scans).toBe(2);
    expect(walked).toEqual({
      status: 'measured',
      lastSourceChangeMs: 2,
      sourceFileCount: 1,
    });
  });

  test('resident cache staggers initial source-scan expirations across multiple stands without exceeding TTL', async () => {
    const stands: NodeDevStandDeclaration[] = Array.from({ length: 10 }, (_, index) => ({
      id: `stand-${index}`,
      projectId: `project-${index}`,
      projectRoot: `/srv/stand-${index}`,
      permanent: false,
      recoverablePaths: ['node_modules'],
      roles: [],
    }));
    let clockMs = 1_000_000;
    const scansByStand = new Map<string, number>();
    const cache = createDevStandsReadCache({
      nowMs: () => clockMs,
      scanSources: async (stand) => {
        const next = (scansByStand.get(stand.id) ?? 0) + 1;
        scansByStand.set(stand.id, next);
        return { status: 'measured', lastSourceChangeMs: next, sourceFileCount: 1 };
      },
    });

    for (const stand of stands) await cache.scanSources(stand);
    expect([...scansByStand.values()].every((count) => count === 1)).toBe(true);

    // Stepping every 30s across the 5-minute TTL refreshes exactly one stand per slice, never all 10 at once.
    const refreshedPerStep: number[] = [];
    for (let step = 1; step <= 10; step += 1) {
      clockMs += 30_000;
      const before = [...scansByStand.values()].reduce((sum, value) => sum + value, 0);
      for (const stand of stands) await cache.scanSources(stand);
      const after = [...scansByStand.values()].reduce((sum, value) => sum + value, 0);
      refreshedPerStep.push(after - before);
    }
    expect(refreshedPerStep).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect([...scansByStand.values()].every((count) => count === 2)).toBe(true);
  });

  test('resident cache keeps a byte count while the recoverable tree keeps its identity, and walks again when it changes or six hours pass', async () => {
    const root = await tempRoot('dev-stands-cache-identity-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'stand');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(projectRoot, 'node_modules/pkg/a.js'), 'x'.repeat(64));
    const { systemctlCommand } = await createSystemctlStub(root);
    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'cache-identity-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    await writeDevStandUnit({
      unitDir,
      unitName: 'stand-dev-web.service',
      standId: 'stand-dev',
      roleId: 'web',
      root: projectRoot,
      lifecycle: { recoverablePaths: ['node_modules'] },
    });
    let clockMs = 1_770_000_000_000;
    let measureCalls = 0;
    const cache = createDevStandsReadCache({
      nowMs: () => clockMs,
      measureReclaimable: async () => {
        measureCalls += 1;
        return { existingCount: 1, reclaimableBytes: 64 };
      },
    });
    const read = () =>
      readNodeDevStands({
        profileFile,
        stateRoot,
        systemdUnitDir: unitDir,
        roleOptions: { systemctlCommand },
        cache,
        now: () => new Date(clockMs),
      });
    expect((await read()).stands[0]?.reclaimableBytes).toBe(64);
    expect(measureCalls).toBe(1);
    // Two minutes on, past what was once the whole lifetime: the same tree is not walked again.
    clockMs += 120_000;
    expect((await read()).stands[0]?.reclaimableBytes).toBe(64);
    expect(measureCalls).toBe(1);
    // An install changes the directory: it is walked again.
    await mkdir(path.join(projectRoot, 'node_modules/other'));
    await utimes(
      path.join(projectRoot, 'node_modules'),
      new Date(),
      new Date(clockMs + 1_000),
    );
    await read();
    expect(measureCalls).toBe(2);
    // An unchanged tree is not walked again within six hours, and is once they are over.
    clockMs += 60 * 60_000 + 1;
    await read();
    expect(measureCalls).toBe(2);
    clockMs += 5 * 60 * 60_000;
    await read();
    expect(measureCalls).toBe(3);
  });

  test('resident cache bounds slow reclaimable walks, deduplicates refreshes, invalidates on absence and fails closed on symlinks', async () => {
    const root = await tempRoot('dev-stands-cache-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'big-stand');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(path.join(projectRoot, 'src'), { recursive: true });
    await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(projectRoot, 'src/index.ts'), 'export const big = 1;\n');
    await writeFile(path.join(projectRoot, 'node_modules/pkg/a.js'), 'x'.repeat(1024));

    const inactiveSystemctl = path.join(root, 'fake-systemctl-inactive');
    await writeFile(
      inactiveSystemctl,
      [
        '#!/usr/bin/env bun',
        'const [cmd] = Bun.argv.slice(2);',
        'if (cmd === "show") {',
        '  console.log("LoadState=loaded\\nActiveState=inactive\\nMainPID=0\\nTasksCurrent=0");',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join('\n'),
    );
    await chmod(inactiveSystemctl, 0o755);

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'cache-test-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    await writeFile(
      path.join(etcDir, 'dev-stand-parking.json'),
      `${JSON.stringify({
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
      })}\n`,
    );
    await writeDevStandUnit({
      unitDir,
      unitName: 'big-dev-web.service',
      standId: 'big-dev',
      roleId: 'web',
      root: projectRoot,
      lifecycle: { recoverablePaths: ['node_modules'] },
    });

    const clockMs = 1_770_000_000_000;
    let measureCalls = 0;
    const deferred = Promise.withResolvers<{
      existingCount: number;
      reclaimableBytes: number;
    }>();

    const cache = createDevStandsReadCache({
      inlineBudgetMs: 30,
      reclaimableTtlMs: 60_000,
      nowMs: () => clockMs,
      measureReclaimable: () => {
        measureCalls += 1;
        return deferred.promise;
      },
    });

    // 1. Cold slow walk exceeds 30ms inline budget: returns quickly with valid hot state and null bytes.
    const startedAt = performance.now();
    const first = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      roleOptions: { systemctlCommand: inactiveSystemctl },
      cache,
      now: () => new Date(clockMs),
    });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(first.stands[0]?.state).toBe('hot');
    expect(first.stands[0]?.reclaimableBytes).toBeNull();
    expect(measureCalls).toBe(1);

    // 2. Concurrent poll while background walk is still running reuses the single in-flight promise.
    const second = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      roleOptions: { systemctlCommand: inactiveSystemctl },
      cache,
      now: () => new Date(clockMs),
    });
    expect(second.stands[0]?.reclaimableBytes).toBeNull();
    expect(measureCalls).toBe(1);

    // 3. Once the background walk settles, subsequent reads within TTL return the cached bytes in O(1).
    deferred.resolve({ existingCount: 1, reclaimableBytes: 5_872_913_485 });
    await Promise.resolve();
    await Promise.resolve();

    const third = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      roleOptions: { systemctlCommand: inactiveSystemctl },
      cache,
      now: () => new Date(clockMs + 10_000),
    });
    expect(third.stands[0]?.state).toBe('hot');
    expect(third.stands[0]?.reclaimableBytes).toBe(5_872_913_485);
    expect(measureCalls).toBe(1);

    // 4. When recoverable path disappears (e.g. after park), cache invalidates immediately to 0 -> cold.
    await rm(path.join(projectRoot, 'node_modules'), { recursive: true, force: true });
    const afterRemoved = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      roleOptions: { systemctlCommand: inactiveSystemctl },
      cache,
      now: () => new Date(clockMs + 15_000),
    });
    expect(afterRemoved.stands[0]?.state).toBe('cold');
    expect(afterRemoved.stands[0]?.reclaimableBytes).toBe(0);

    // 5. Negative control: symlink at recoverablePath must fail closed -> unknown even with cache.
    const outside = path.join(root, 'outside-target');
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(projectRoot, 'node_modules'));
    const symlinked = await readNodeDevStands({
      profileFile,
      stateRoot,
      systemdUnitDir: unitDir,
      roleOptions: { systemctlCommand: inactiveSystemctl },
      cache,
      now: () => new Date(clockMs + 20_000),
    });
    expect(symlinked.stands[0]?.state).toBe('unknown');
    expect(symlinked.stands[0]?.reclaimableBytes).toBeNull();
  });
});
