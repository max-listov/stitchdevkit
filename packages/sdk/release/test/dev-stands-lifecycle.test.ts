import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { fileSha256, readTextOrNull } from '../../src/index.ts';
import type { NodeDevStandDeclaration } from '../src/node/dev-stands/contract.ts';
import {
  parkDevStand,
  sweepIdleDevStands,
  wakeDevStand,
} from '../src/node/dev-stands/park-wake.ts';
import { pinDevStand } from '../src/node/dev-stands/policy-store.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import {
  startStandRoles,
  stopStandRoles,
  verifyStandReadinessAndRoutes,
} from '../src/node/dev-stands/role-control.ts';
import { admitRun } from '../src/run/admission.ts';
import { procStatExited } from '../src/system/proc-fs.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

async function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('ephemeral-port-unavailable')));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function isProcessRunning(pid: number): Promise<boolean> {
  if (process.platform === 'linux') {
    const stat = await readTextOrNull(`/proc/${pid}/stat`);
    return stat !== null && !procStatExited(stat);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('dev stands end-to-end lifecycle (park, idle sweep, wake)', () => {
  test('idle sweep respects pin/active-run/expiry, reclaims real df blocks, preserves protected files, and wake enforces headroom and restores routes', async () => {
    const root = await tempRoot('dev-stands-lifecycle-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const localPkgRoot = path.join(root, 'local-pkg');
    const projectRoot = path.join(root, 'demo-stand');
    const runDir = path.join(root, 'run');
    await Promise.all(
      [
        etcDir,
        stateRoot,
        localPkgRoot,
        path.join(projectRoot, 'src'),
        path.join(projectRoot, 'scripts'),
        path.join(projectRoot, 'data'),
        runDir,
      ].map((dir) => mkdir(dir, { recursive: true })),
    );
    await writeFile(
      path.join(localPkgRoot, 'package.json'),
      '{"name":"local-asset","version":"1.0.0","main":"index.js"}\n',
    );
    await writeFile(path.join(localPkgRoot, 'index.js'), 'export const v = "1";\n');

    const port = await reserveEphemeralPort();
    const pidFile = path.join(runDir, 'server.pid');
    const childPidFile = path.join(runDir, 'worker.pid');
    const distPayloadBytes = 12 * 1024 * 1024;

    await writeFile(
      path.join(projectRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'demo-stand',
          private: true,
          type: 'module',
          dependencies: { 'local-asset': `file:${localPkgRoot}` },
          scripts: { build: 'bun scripts/build.ts' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(projectRoot, 'src/app.ts'),
      'export const banner = "example-service-ready";\n',
    );
    // Build writes a real non-sparse 12 MiB file into dist/ so removal always frees real OS blocks.
    // The stand's own source is named through a URL: the installed lane rebinds every quoted relative
    // import in a test file to the package archive, and this one belongs to the stand, not the package.
    await writeFile(
      path.join(projectRoot, 'scripts/build.ts'),
      [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "const { banner } = await import(new URL('../src/app.ts', import.meta.url).href);",
        "mkdirSync('dist', { recursive: true });",
        "writeFileSync('dist/banner.json', JSON.stringify({ banner }) + '\\n');",
        `const buf = Buffer.allocUnsafe(${distPayloadBytes});`,
        'for (let o = 0; o < buf.length; o += 4) buf.writeUInt32LE(((o * 2654435761) ^ 0xa5a55a5a) >>> 0, o);',
        "writeFileSync('dist/asset.bin', buf);",
      ].join('\n'),
    );
    await writeFile(
      path.join(projectRoot, 'scripts/server.ts'),
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const banner = JSON.parse(readFileSync('dist/banner.json', 'utf8')).banner;",
        "const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000);'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });",
        `writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid) + '\\n');`,
        'const server = Bun.serve({',
        `  hostname: '127.0.0.1', port: ${port},`,
        '  fetch(req) {',
        '    const { pathname } = new URL(req.url);',
        "    if (pathname === '/health') return new Response('ok', { status: 200 });",
        '    return new Response(banner, { status: 200 });',
        '  },',
        '});',
        "const shutdown = () => { server.stop(true); try { child.kill('SIGTERM'); } catch {} process.exit(0); };",
        "process.on('SIGTERM', shutdown);",
        "process.on('SIGINT', shutdown);",
      ].join('\n'),
    );
    await writeFile(
      path.join(projectRoot, 'scripts/start.ts'),
      [
        "import { writeFileSync } from 'node:fs';",
        "import { spawn } from 'node:child_process';",
        `const proc = spawn(process.execPath, ['scripts/server.ts'], { cwd: ${JSON.stringify(projectRoot)}, detached: true, stdio: 'ignore' });`,
        'proc.unref();',
        `writeFileSync(${JSON.stringify(pidFile)}, String(proc.pid) + '\\n');`,
      ].join('\n'),
    );

    await requireProcess(['git', 'init', '-b', 'main'], projectRoot);
    await requireProcess(
      ['git', 'config', 'user.email', 'stand-test@example.com'],
      projectRoot,
    );
    await requireProcess(['git', 'config', 'user.name', 'Stand Test'], projectRoot);
    await requireProcess(['bun', 'install'], projectRoot);
    await requireProcess(['bun', 'run', 'build'], projectRoot);
    await requireProcess(
      ['git', 'add', 'package.json', 'bun.lock', 'src', 'scripts'],
      projectRoot,
    );
    await requireProcess(['git', 'commit', '-m', 'initial demo stand'], projectRoot);

    await writeFile(
      path.join(projectRoot, 'src/dirty.ts'),
      'export const uncommittedWork = "keep-me";\n',
    );
    await writeFile(path.join(projectRoot, '.env'), 'API_KEY=do-not-delete\n');
    await writeFile(
      path.join(projectRoot, 'data/app.sqlite'),
      'SQLite format 3\0fixture-db-bytes',
    );

    const protectedFiles = [
      'src/dirty.ts',
      'src/app.ts',
      '.env',
      'data/app.sqlite',
      'package.json',
      'bun.lock',
      '.git/HEAD',
    ];
    const beforeHashes = Object.fromEntries(
      await Promise.all(
        protectedFiles.map(async (rel) => [
          rel,
          await fileSha256(path.join(projectRoot, rel)),
        ]),
      ),
    );

    const profileFile = path.join(etcDir, 'apps-profile.json');
    const policyFile = path.join(etcDir, 'dev-stands.json');
    const profileJson = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'dev-node-1',
      environment: 'development',
      stateRoot,
    };
    await writeFile(profileFile, `${JSON.stringify(profileJson)}\n`);
    const standDecl: NodeDevStandDeclaration = {
      id: 'demo-stand',
      projectId: 'example-service',
      projectRoot,
      permanent: false,
      recoverablePaths: ['node_modules', 'dist'],
      roles: [
        {
          kind: 'pidfile',
          id: 'web',
          pidFile,
          startArgv: [process.execPath, 'scripts/start.ts'],
          cwd: projectRoot,
          stopTimeoutMs: 5_000,
          startTimeoutMs: 10_000,
          forceKillOnTimeout: true,
        },
      ],
      wake: {
        lockfile: 'bun.lock',
        install: ['bun', 'install', '--frozen-lockfile'],
        build: ['bun', 'run', 'build'],
        requiredDiskBytes: 64 * 1024 * 1024,
        requiredMemoryBytes: 64 * 1024 * 1024,
        commandTimeoutMs: 120_000,
        readinessUrls: [`http://127.0.0.1:${port}/health`],
        externalUrls: [`http://127.0.0.1:${port}/`],
        probeTimeoutMs: 10_000,
        probeIntervalMs: 100,
      },
      activity: { idleAfterSeconds: 1800, ignoredPaths: [] },
    };
    const policyJson = {
      schema: 'node-dev-stands-policy/v1',
      autoPark: { enabled: true, defaultIdleAfterSeconds: 1800 },
      stands: [standDecl],
    };
    await writeFile(policyFile, `${JSON.stringify(policyJson)}\n`);

    try {
      await startStandRoles(standDecl);
      await verifyStandReadinessAndRoutes({
        readinessUrls: standDecl.wake?.readinessUrls ?? [],
        externalUrls: standDecl.wake?.externalUrls ?? [],
        timeoutMs: 10_000,
        intervalMs: 50,
      });
      const serverPid = Number((await readTextOrNull(pidFile))?.trim());
      const workerPid = Number((await readTextOrNull(childPidFile))?.trim());
      expect(serverPid).toBeGreaterThan(0);
      expect(workerPid).toBeGreaterThan(0);

      // Backdate source files, write runtime noise & ping /health: must STILL be idle.
      const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000);
      for (const rel of [
        'package.json',
        'bun.lock',
        'src/app.ts',
        'src/dirty.ts',
        'scripts/build.ts',
        'scripts/server.ts',
        'scripts/start.ts',
        '.env',
        'data/app.sqlite',
      ]) {
        await utimes(path.join(projectRoot, rel), threeHoursAgo, threeHoursAgo);
      }
      await mkdir(path.join(projectRoot, 'logs'), { recursive: true });
      await mkdir(path.join(projectRoot, '.next'), { recursive: true });
      await writeFile(path.join(projectRoot, 'logs/app.log'), 'fresh runtime noise\n');
      await writeFile(path.join(projectRoot, '.next/trace'), 'fresh next noise\n');
      await writeFile(path.join(projectRoot, 'node_modules/.stamp'), 'noise\n');
      for (let i = 0; i < 3; i += 1) {
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      }
      const beforeSweep = await readNodeDevStands({ profileFile });
      expect(beforeSweep.stands[0]?.state).toBe('idle');
      expect(beforeSweep.stands[0]?.reclaimableBytes ?? 0).toBeGreaterThanOrEqual(
        distPayloadBytes,
      );

      // 1) Active admitRun blocks idle sweep (role & files untouched).
      const admitted = await admitRun({
        stateRoot,
        concurrentRuns: 2,
        label: 'active-build-gate',
      });
      expect(admitted.status).toBe('admitted');
      if (admitted.status !== 'admitted') throw new Error('expected admitted run');
      try {
        const busySweep = await sweepIdleDevStands({ profileFile });
        expect(busySweep.actions[0]?.action).toBe('hot');
        expect(await isProcessRunning(serverPid)).toBe(true);
        expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
          true,
        );
      } finally {
        await admitted.release();
      }

      // 2) Active pin skips idle sweep (role & files untouched); expired pin allows sweep to park!
      const pinExpiryMs = Date.now() + 600_000;
      const pinned = await pinDevStand({
        standId: 'demo-stand',
        until: new Date(pinExpiryMs).toISOString(),
        reason: 'active review',
        setBy: 'observer-agent',
        profileFile,
      });
      expect(pinned.status).toBe('pinned');
      const pinnedSweep = await sweepIdleDevStands({ profileFile });
      expect(pinnedSweep.actions[0]?.action).toBe('skipped-pinned');
      expect(await isProcessRunning(serverPid)).toBe(true);
      expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
        true,
      );

      // Past pin expiry: read reports pin: null & idle, and sweep parks & frees real OS blocks.
      const afterExpiry = () => new Date(pinExpiryMs + 60_000);
      const expiredRead = await readNodeDevStands({ profileFile, now: afterExpiry });
      expect(expiredRead.stands[0]?.pin).toBeNull();
      expect(expiredRead.stands[0]?.state).toBe('idle');

      /*
       * Real blocks, proven by the file itself: what the disk has free before and after depends on
       * every other writer of a shared disk (the gates run many), so it is recorded, not compared.
       */
      const allocatedBytes =
        (await stat(path.join(projectRoot, 'dist/asset.bin'))).blocks * 512;
      expect(allocatedBytes).toBeGreaterThanOrEqual(distPayloadBytes);
      const swept = await sweepIdleDevStands({ profileFile, now: afterExpiry });

      expect(swept.actions).toHaveLength(1);
      expect(swept.actions[0]?.action).toBe('parked');
      const parkRecord = swept.actions[0]?.park;
      expect(parkRecord).toBeDefined();
      expect(parkRecord?.removedDirectoryBytes ?? 0).toBeGreaterThanOrEqual(
        distPayloadBytes,
      );
      expect(parkRecord?.freedBytes).toBe(
        Math.max(
          0,
          (parkRecord?.dfAfterFreeBytes ?? 0) - (parkRecord?.dfBeforeFreeBytes ?? 0),
        ),
      );

      expect(await isProcessRunning(serverPid)).toBe(false);
      expect(await isProcessRunning(workerPid)).toBe(false);
      expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(
          path.join(projectRoot, 'node_modules/local-asset/index.js'),
        ).exists(),
      ).toBe(false);

      const afterPark = await readNodeDevStands({ profileFile, now: afterExpiry });
      expect(afterPark.stands[0]?.state).toBe('cold');
      expect(afterPark.stands[0]?.reclaimableBytes).toBe(0);
      expect(afterPark.stands[0]?.lastFreedBytes).toBe(parkRecord?.freedBytes ?? -1);
      expect(afterPark.stands[0]?.lastPark).toEqual(parkRecord ?? null);

      for (const rel of protectedFiles) {
        expect(await fileSha256(path.join(projectRoot, rel))).toBe(beforeHashes[rel]);
      }

      // 3) Wake headroom negative control refuses BEFORE bun install.
      await expect(
        wakeDevStand({
          standId: 'demo-stand',
          profileFile,
          measureHeadroom: async () => ({
            freeDiskBytes: 1_024,
            availableMemoryBytes: 1_024,
          }),
        }),
      ).rejects.toMatchObject({ code: 'insufficient-headroom' });
      expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
        false,
      );

      // 4) Wake positive control restores install, build, role, /health & / route.
      const woken = await wakeDevStand({
        standId: 'demo-stand',
        profileFile,
        now: afterExpiry,
      });
      expect(woken.state).toBe('hot');
      expect(woken.wake.verifiedUrls).toEqual([
        `http://127.0.0.1:${port}/health`,
        `http://127.0.0.1:${port}/`,
      ]);
      const routeResp = await fetch(`http://127.0.0.1:${port}/`);
      expect(routeResp.status).toBe(200);
      expect(await routeResp.text()).toBe('example-service-ready');

      const afterWake = await readNodeDevStands({ profileFile, now: afterExpiry });
      expect(afterWake.stands[0]?.state).toBe('hot');
      expect(afterWake.stands[0]?.roles[0]?.status).toBe('running');

      const parkedAgain = await parkDevStand({
        standId: 'demo-stand',
        profileFile,
        now: afterExpiry,
      });
      expect(parkedAgain.state).toBe('cold');
    } finally {
      await stopStandRoles(standDecl).catch(() => undefined);
    }
  }, 120_000);

  test('missing source files or unreadable directory yields unknown state and blocks auto-park', async () => {
    const root = await tempRoot('dev-stands-unknown-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const emptyProject = path.join(root, 'empty-stand');
    const unreadableProject = path.join(root, 'unreadable-stand');
    for (const dir of [
      etcDir,
      stateRoot,
      path.join(emptyProject, 'node_modules'),
      path.join(unreadableProject, 'src/locked'),
      path.join(unreadableProject, 'node_modules'),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(path.join(emptyProject, 'node_modules/a.js'), '1\n');
    await writeFile(
      path.join(unreadableProject, 'src/locked/a.ts'),
      'export const a = 1;\n',
    );
    await writeFile(path.join(unreadableProject, 'node_modules/a.js'), '1\n');

    const mkDecl = (id: string, projectId: string, projectRoot: string) => ({
      id,
      projectId,
      projectRoot,
      permanent: false,
      recoverablePaths: ['node_modules'],
      roles: [],
    });
    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({ schema: 'host-apps-profile/v1', mode: 'systemd', nodeId: 'dev-node-2', environment: 'development', stateRoot })}\n`,
    );
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      `${JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: true, defaultIdleAfterSeconds: 1 },
        stands: [
          mkDecl('empty-stand', 'example-empty', emptyProject),
          mkDecl('unreadable-stand', 'example-locked', unreadableProject),
        ],
      })}\n`,
    );

    const lockedDir = path.join(unreadableProject, 'src/locked');
    await chmod(lockedDir, 0o000);
    try {
      const read = await readNodeDevStands({ profileFile });
      const emptyView = read.stands.find((entry) => entry.id === 'empty-stand');
      expect(emptyView?.state).toBe('unknown');
      expect(emptyView?.activity.status).toBe('unavailable');
      expect(emptyView?.activity.reason).toBe('no-source-files-observed');

      const swept = await sweepIdleDevStands({
        profileFile,
        now: () => new Date(Date.now() + 3_600_000),
      });
      expect(swept.actions.find((entry) => entry.standId === 'empty-stand')?.action).toBe(
        'skipped-unknown',
      );
      expect(await Bun.file(path.join(emptyProject, 'node_modules/a.js')).exists()).toBe(
        true,
      );

      if (process.getuid?.() !== 0) {
        const lockedView = read.stands.find((entry) => entry.id === 'unreadable-stand');
        expect(lockedView?.state).toBe('unknown');
        expect(lockedView?.activity.status).toBe('unavailable');
        expect(
          swept.actions.find((entry) => entry.standId === 'unreadable-stand')?.action,
        ).toBe('skipped-unknown');
      }
    } finally {
      await chmod(lockedDir, 0o755);
    }
  });
});
