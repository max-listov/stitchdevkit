import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import { createDevStandsReadCache } from '../src/node/dev-stands/read-cache.ts';

const tempRoot = temporaryRoots();

async function createPm2CounterStub(root: string): Promise<{
  pm2Command: string;
  counterFile: string;
}> {
  const counterFile = path.join(root, 'pm2-jlist.count');
  const pm2Command = path.join(root, 'fake-pm2.sh');
  const payload = JSON.stringify([
    { name: 'alpha-api', pid: 4101, pm2_env: { status: 'online' } },
    { name: 'alpha-web', pid: 4102, pm2_env: { status: 'online' } },
    { name: 'beta-tma', pid: 4201, pm2_env: { status: 'online' } },
    { name: 'beta-web', pid: 4202, pm2_env: { status: 'online' } },
    { name: 'beta-api', pid: 4203, pm2_env: { status: 'online' } },
    { name: 'beta-worker', pid: 4204, pm2_env: { status: 'online' } },
  ]);
  await writeFile(
    pm2Command,
    ['#!/bin/sh', `echo 1 >> "${counterFile}"`, `printf '%s\\n' '${payload}'`].join('\n'),
  );
  await chmod(pm2Command, 0o755);
  return { pm2Command, counterFile };
}

async function countLines(file: string): Promise<number> {
  const text = await readFile(file, 'utf8');
  return text.split('\n').filter(Boolean).length;
}

describe('dev stands resident read performance and shared census', () => {
  test('shares one pm2 jlist across 3 stands (6 roles), deduplicates shared projectRoot scans and ignores .next-dev', async () => {
    const root = await tempRoot('dev-stands-shared-census-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const alphaRoot = path.join(root, 'alpha');
    const betaRoot = path.join(root, 'beta');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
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

    const { pm2Command, counterFile } = await createPm2CounterStub(root);
    const pm2Home = path.join(root, 'pm2-home');
    await mkdir(pm2Home, { recursive: true });

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'census-test-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      `${JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
        stands: [
          {
            id: 'alpha-dev',
            projectId: 'alpha',
            projectRoot: alphaRoot,
            permanent: false,
            recoverablePaths: ['packages/frontend/.next'],
            roles: [
              { kind: 'pm2', id: 'api', processName: 'alpha-api', pm2Home, pm2Command },
              { kind: 'pm2', id: 'web', processName: 'alpha-web', pm2Home, pm2Command },
            ],
          },
          {
            id: 'beta-frontends-dev',
            projectId: 'beta',
            projectRoot: betaRoot,
            permanent: false,
            recoverablePaths: [],
            roles: [
              { kind: 'pm2', id: 'tma', processName: 'beta-tma', pm2Home, pm2Command },
              { kind: 'pm2', id: 'web', processName: 'beta-web', pm2Home, pm2Command },
            ],
          },
          {
            id: 'beta-core-dev',
            projectId: 'beta',
            projectRoot: betaRoot,
            permanent: true,
            recoverablePaths: [],
            roles: [
              { kind: 'pm2', id: 'api', processName: 'beta-api', pm2Home, pm2Command },
              {
                kind: 'pm2',
                id: 'worker',
                processName: 'beta-worker',
                pm2Home,
                pm2Command,
              },
            ],
          },
        ],
      })}\n`,
    );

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

    const result = await readNodeDevStands({ profileFile, stateRoot, cache });
    expect(await countLines(counterFile)).toBe(1);
    expect(scannedRoots).toEqual([alphaRoot, betaRoot]);
    expect(result.stands.map((s) => `${s.id}:${s.state}`)).toEqual([
      'alpha-dev:idle',
      'beta-frontends-dev:hot',
      'beta-core-dev:hot',
    ]);
    expect(
      result.stands.flatMap((s) => s.roles.map((r) => `${r.processName}:${r.pid}`)),
    ).toEqual([
      'alpha-api:4101',
      'alpha-web:4102',
      'beta-tma:4201',
      'beta-web:4202',
      'beta-api:4203',
      'beta-worker:4204',
    ]);

    // Also verify default uncached scanStandSources ignores .next-dev and still marks alpha-dev idle.
    const direct = await readNodeDevStands({ profileFile, stateRoot });
    expect(direct.stands[0]?.state).toBe('idle');
    expect(direct.stands[0]?.activity.sourceFileCount).toBe(1);
    expect(await countLines(counterFile)).toBe(2);
  });

  test('resident cache bounds slow reclaimable walks, deduplicates refreshes, invalidates on absence and fails closed on symlinks', async () => {
    const root = await tempRoot('dev-stands-cache-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const projectRoot = path.join(root, 'big-stand');
    await mkdir(etcDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(path.join(projectRoot, 'src'), { recursive: true });
    await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(projectRoot, 'src/index.ts'), 'export const big = 1;\n');
    await writeFile(path.join(projectRoot, 'node_modules/pkg/a.js'), 'x'.repeat(1024));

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
      path.join(etcDir, 'dev-stands.json'),
      `${JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
        stands: [
          {
            id: 'big-dev',
            projectId: 'big-project',
            projectRoot,
            permanent: false,
            recoverablePaths: ['node_modules'],
            roles: [],
          },
        ],
      })}\n`,
    );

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
      cache,
      now: () => new Date(clockMs + 20_000),
    });
    expect(symlinked.stands[0]?.state).toBe('unknown');
    expect(symlinked.stands[0]?.reclaimableBytes).toBeNull();
  });
});
