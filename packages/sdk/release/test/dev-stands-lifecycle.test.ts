import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  requireProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { fileSha256, readTextOrNull } from '../../src/index.ts';
import { appsControlJournal } from '../src/apps-control/journal.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import {
  parkDevStand,
  sweepIdleDevStands,
  wakeDevStand,
} from '../src/node/dev-stands/park-wake.ts';
import {
  discoverNodeDevStands,
  pinDevStand,
} from '../src/node/dev-stands/policy-store.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import {
  startStandRoles,
  stopStandRoles,
  verifyStandReadinessAndRoutes,
} from '../src/node/dev-stands/role-control.ts';
import { admitRun } from '../src/run/admission.ts';
import { NO_PROCESSES } from './fixtures/no-processes.ts';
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
    const statText = await readTextOrNull(`/proc/${pid}/stat`);
    if (statText === null) return false;
    const state = statText.slice(
      statText.lastIndexOf(')') + 2,
      statText.lastIndexOf(')') + 3,
    );
    return state !== 'Z' && state !== 'X';
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function createFakeSystemctl(input: {
  root: string;
  projectRoot: string;
  unitName: string;
  stateFile: string;
  stderrLogFile: string;
}): Promise<string> {
  const scriptPath = path.join(input.root, 'fake-systemctl');
  await writeFile(input.stateFile, JSON.stringify({ pid: 0, activeState: 'inactive' }));
  await writeFile(
    scriptPath,
    [
      '#!/usr/bin/env bun',
      "import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      `const stateFile = ${JSON.stringify(input.stateFile)};`,
      `const stderrLogFile = ${JSON.stringify(input.stderrLogFile)};`,
      `const expectedUnit = ${JSON.stringify(input.unitName)};`,
      `const projectRoot = ${JSON.stringify(input.projectRoot)};`,
      'const [cmd, ...rest] = Bun.argv.slice(2);',
      'const unit = rest.filter((arg) => !arg.startsWith("-")).at(-1);',
      'const state = JSON.parse(readFileSync(stateFile, "utf8"));',
      'function alive(pid) {',
      '  if (!pid || pid <= 0) return false;',
      '  try { process.kill(pid, 0); return true; } catch { return false; }',
      '}',
      'if (unit !== expectedUnit) {',
      '  if (cmd === "show") { console.log("LoadState=not-found\\nActiveState=inactive\\nMainPID=0\\nTasksCurrent=0"); process.exit(0); }',
      '  process.exit(1);',
      '}',
      'if (cmd === "show") {',
      '  const running = state.activeState === "active" && alive(state.pid);',
      '  if (!running && state.activeState === "active") {',
      '    state.activeState = "inactive"; state.pid = 0; writeFileSync(stateFile, JSON.stringify(state));',
      '  }',
      '  console.log("LoadState=loaded\\nActiveState=" + (running ? "active" : "inactive") + "\\nMainPID=" + (running ? state.pid : 0) + "\\nTasksCurrent=" + (running ? 1 : 0));',
      '  process.exit(0);',
      '}',
      'if (cmd === "start") {',
      '  if (!(state.activeState === "active" && alive(state.pid))) {',
      '    const stderrFd = openSync(stderrLogFile, "a");',
      '    try {',
      '      const child = spawn(process.execPath, ["scripts/server.ts"], { cwd: projectRoot, detached: true, stdio: ["ignore", "ignore", stderrFd] });',
      '      child.unref();',
      '      state.pid = child.pid ?? 0;',
      '    } finally {',
      '      closeSync(stderrFd);',
      '    }',
      '    state.activeState = "active";',
      '    writeFileSync(stateFile, JSON.stringify(state));',
      '  }',
      '  process.exit(0);',
      '}',
      'if (cmd === "stop") {',
      '  if (state.pid > 0) {',
      '    try { process.kill(-state.pid, "SIGTERM"); } catch {}',
      '    try { process.kill(state.pid, "SIGTERM"); } catch {}',
      '    const killAt = Date.now() + 5000;',
      '    const deadline = Date.now() + 10000;',
      '    let killed = false;',
      '    while (alive(state.pid) && Date.now() < deadline) {',
      '      if (!killed && Date.now() >= killAt) {',
      '        try { process.kill(-state.pid, "SIGKILL"); } catch {}',
      '        try { process.kill(state.pid, "SIGKILL"); } catch {}',
      '        killed = true;',
      '      }',
      '      Bun.sleepSync(20);',
      '    }',
      '  }',
      '  state.pid = 0;',
      '  state.activeState = "inactive";',
      '  writeFileSync(stateFile, JSON.stringify(state));',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'),
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe('dev stands end-to-end lifecycle (devkit-dev unit derivation, park, idle sweep, wake)', () => {
  test('idle sweep respects pin/active-run/expiry, derives roles from devkit-dev units, reclaims real df blocks, preserves protected files, and wake restores routes', async () => {
    const root = await tempRoot('dev-stands-lifecycle-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    const localPkgRoot = path.join(root, 'local-pkg');
    const projectRoot = path.join(root, 'demo-stand');
    const runDir = path.join(root, 'run');
    await Promise.all(
      [
        etcDir,
        stateRoot,
        unitDir,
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
    const childPidFile = path.join(runDir, 'worker.pid');
    const unitStateFile = path.join(runDir, 'systemd-state.json');
    const serverStderrLog = path.join(runDir, 'server.stderr.log');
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
        "const child = Bun.spawn(['sleep', '300'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });",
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

    await writeFile(
      path.join(projectRoot, '.passport.json'),
      `${JSON.stringify({
        identity: {
          repositoryId: 'example-org/example-service',
          project: 'example-service',
        },
      })}\n`,
    );

    // Render devkit-dev unit with lifecycle metadata into unitDir — zero manual dev-stands.json!
    const devStandDecl = defineDevStand({
      id: 'demo-stand',
      permanent: false,
      recoverablePaths: ['node_modules', 'dist'],
      wake: {
        lockfile: 'bun.lock',
        install: ['bun', 'install', '--frozen-lockfile'],
        build: ['bun', 'run', 'build'],
        requiredDiskBytes: 64 * 1024 * 1024,
        requiredMemoryBytes: 64 * 1024 * 1024,
        commandTimeoutMs: 120_000,
        readinessUrls: [`http://127.0.0.1:${port}/health`],
        externalUrls: [`http://127.0.0.1:${port}/`],
        probeTimeoutMs: 30_000,
        probeIntervalMs: 100,
      },
      activity: { idleAfterSeconds: 1800, ignoredPaths: [] },
      roles: [
        {
          id: 'web',
          command: { executable: 'bun', args: ['scripts/server.ts'] },
          memoryPause: { mode: 'pausable', reason: 'demo web' },
        },
      ],
    });
    const plan = renderDevStandPlan({
      declaration: devStandDecl,
      repoRoot: projectRoot,
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { web: process.execPath },
    });
    const renderedUnit = plan.units[0];
    if (!renderedUnit) throw new Error('expected rendered unit');
    await writeFile(path.join(unitDir, renderedUnit.unit), renderedUnit.contents);

    const fakeSystemctl = await createFakeSystemctl({
      root,
      projectRoot,
      unitName: renderedUnit.unit,
      stateFile: unitStateFile,
      stderrLogFile: serverStderrLog,
    });
    const roleOptions = { systemctlCommand: fakeSystemctl };
    const withServerStderr = async <T>(action: () => Promise<T>): Promise<T> => {
      try {
        return await action();
      } catch (error) {
        const stderr = (await readTextOrNull(serverStderrLog))?.trim() ?? '';
        if (!stderr) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${detail}\nserver.stderr.log:\n${stderr}`, { cause: error });
      }
    };

    const profileFile = path.join(etcDir, 'apps-profile.json');
    const parkingFile = path.join(etcDir, 'dev-stand-parking.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'dev-node-1',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    await writeFile(
      parkingFile,
      `${JSON.stringify({
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: true, defaultIdleAfterSeconds: 1800 },
      })}\n`,
    );

    const resolvedConfig = await discoverNodeDevStands(profileFile, {
      systemdUnitDir: unitDir,
    });
    const standDecl = resolvedConfig.stands[0];
    if (!standDecl) throw new Error('expected resolved stand');
    expect(standDecl.projectId).toBe('example-service');
    expect(standDecl.roles).toEqual([
      {
        kind: 'systemd',
        id: 'web',
        unit: renderedUnit.unit,
        workingDirectory: projectRoot,
        stopTimeoutMs: 15_000,
        startTimeoutMs: 30_000,
      },
    ]);

    try {
      await startStandRoles(standDecl, roleOptions);
      await withServerStderr(() =>
        verifyStandReadinessAndRoutes({
          readinessUrls: standDecl.wake?.readinessUrls ?? [],
          externalUrls: standDecl.wake?.externalUrls ?? [],
          timeoutMs: 30_000,
          intervalMs: 50,
        }),
      );
      const rawState: unknown = JSON.parse((await readTextOrNull(unitStateFile)) ?? '{}');
      const serverPid =
        typeof rawState === 'object' &&
        rawState !== null &&
        typeof Reflect.get(rawState, 'pid') === 'number'
          ? Number(Reflect.get(rawState, 'pid'))
          : 0;
      const workerPid = Number((await readTextOrNull(childPidFile))?.trim());
      expect(serverPid).toBeGreaterThan(0);
      expect(workerPid).toBeGreaterThan(0);

      // Backdate source files, write runtime noise & ping /health: must STILL be idle.
      const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000);
      for (const rel of [
        '.passport.json',
        'package.json',
        'bun.lock',
        'src/app.ts',
        'src/dirty.ts',
        'scripts/build.ts',
        'scripts/server.ts',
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
      const beforeSweep = await readNodeDevStands({
        profileFile,
        systemdUnitDir: unitDir,
        roleOptions,
      });
      expect(beforeSweep.stands[0]?.state).toBe('idle');
      expect(beforeSweep.stands[0]?.reclaimableBytes ?? 0).toBeGreaterThanOrEqual(
        distPayloadBytes,
      );

      // 1) A run admitted in the stand's tree blocks idle sweep (role & files untouched).
      const standWork = spawnUnderTest(['sleep', '300'], {
        cwd: projectRoot,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      const admitted = await admitRun({
        stateRoot,
        concurrentRuns: 2,
        label: 'active-build-gate',
        pid: standWork.pid,
      });
      expect(admitted.status).toBe('admitted');
      if (admitted.status !== 'admitted') throw new Error('expected admitted run');
      try {
        const busySweep = await sweepIdleDevStands({
          procRoot: NO_PROCESSES,
          profileFile,
          systemdUnitDir: unitDir,
          roleOptions,
        });
        expect(busySweep.actions[0]?.action).toBe('hot');
        expect(await isProcessRunning(serverPid)).toBe(true);
        expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
          true,
        );
      } finally {
        await admitted.release();
        await stopProcessGroup(standWork);
      }

      // 2) Active pin skips idle sweep; expired pin allows sweep to park.
      const pinExpiryMs = Date.now() + 600_000;
      const pinned = await pinDevStand({
        standId: 'demo-stand',
        until: new Date(pinExpiryMs).toISOString(),
        reason: 'active review',
        setBy: 'observer-agent',
        profileFile,
        systemdUnitDir: unitDir,
      });
      expect(pinned.status).toBe('pinned');
      const pinnedSweep = await sweepIdleDevStands({
        procRoot: NO_PROCESSES,
        profileFile,
        systemdUnitDir: unitDir,
        roleOptions,
      });
      expect(pinnedSweep.actions[0]?.action).toBe('skipped-pinned');
      expect(await isProcessRunning(serverPid)).toBe(true);
      expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
        true,
      );

      const afterExpiry = () => new Date(pinExpiryMs + 60_000);
      const expiredRead = await readNodeDevStands({
        profileFile,
        now: afterExpiry,
        systemdUnitDir: unitDir,
        roleOptions,
      });
      expect(expiredRead.stands[0]?.pin).toBeNull();
      expect(expiredRead.stands[0]?.state).toBe('idle');

      const allocatedBytes =
        (await stat(path.join(projectRoot, 'dist/asset.bin'))).blocks * 512;
      expect(allocatedBytes).toBeGreaterThanOrEqual(distPayloadBytes);
      const swept = await sweepIdleDevStands({
        procRoot: NO_PROCESSES,
        profileFile,
        now: afterExpiry,
        systemdUnitDir: unitDir,
        roleOptions,
      });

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

      const afterPark = await readNodeDevStands({
        profileFile,
        now: afterExpiry,
        systemdUnitDir: unitDir,
        roleOptions,
      });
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
          systemdUnitDir: unitDir,
          roleOptions,
          measureHeadroom: async () => ({
            freeDiskBytes: 1_024,
            availableMemoryBytes: 1_024,
          }),
        }),
      ).rejects.toMatchObject({ code: 'insufficient-headroom' });
      expect(await Bun.file(path.join(projectRoot, 'dist/asset.bin')).exists()).toBe(
        false,
      );

      // 4) Wake positive control restores install, build, systemd role, /health & / route.
      const woken = await withServerStderr(() =>
        wakeDevStand({
          standId: 'demo-stand',
          profileFile,
          now: afterExpiry,
          systemdUnitDir: unitDir,
          roleOptions,
        }),
      );
      expect(woken.state).toBe('hot');
      expect(woken.wake.verifiedUrls).toEqual([
        `http://127.0.0.1:${port}/health`,
        `http://127.0.0.1:${port}/`,
      ]);
      const routeResp = await fetch(`http://127.0.0.1:${port}/`);
      expect(routeResp.status).toBe(200);
      expect(await routeResp.text()).toBe('example-service-ready');

      const afterWake = await readNodeDevStands({
        profileFile,
        now: afterExpiry,
        systemdUnitDir: unitDir,
        roleOptions,
      });
      expect(afterWake.stands[0]?.state).toBe('hot');
      expect(afterWake.stands[0]?.roles[0]?.status).toBe('running');

      const parkedAgain = await parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile,
        now: afterExpiry,
        systemdUnitDir: unitDir,
        roleOptions,
      });
      expect(parkedAgain.state).toBe('cold');

      /* Every park and wake is in the node's control journal, DevKit's own park among them. */
      const journal = await appsControlJournal(stateRoot).read();
      if (journal.status !== 'ok') throw new Error(`journal ${journal.status}`);
      expect(
        journal.records
          .filter((record) => record.phase === 'finished')
          .map((record) => [
            record.surface,
            record.action,
            record.target.id,
            record.outcome,
            record.surface === 'auto-park' ? record.actor : null,
          ]),
      ).toEqual([
        ['auto-park', 'stop', 'demo-stand', 'ok', { kind: 'unknown' }],
        ['node-dev-stand', 'start', 'demo-stand', 'refused', null],
        ['node-dev-stand', 'start', 'demo-stand', 'ok', null],
        ['node-dev-stand', 'stop', 'demo-stand', 'ok', null],
      ]);
    } finally {
      await stopStandRoles(standDecl, roleOptions).catch(() => undefined);
    }
  }, 120_000);

  test('missing source files or unreadable directory yields unknown state and blocks auto-park', async () => {
    // Outside the run scratch: the run measures it, and a directory it cannot read stops the run.
    const root = await tempRoot.under('/tmp', 'devkit-unreadable-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    const emptyProject = path.join(root, 'empty-stand');
    const unreadableProject = path.join(root, 'unreadable-stand');
    for (const dir of [
      etcDir,
      stateRoot,
      unitDir,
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

    const standTargets: ReadonlyArray<readonly [string, string]> = [
      ['empty-stand', emptyProject],
      ['unreadable-stand', unreadableProject],
    ];
    for (const [id, projectRoot] of standTargets) {
      const rendered = renderDevStandPlan({
        declaration: defineDevStand({
          id,
          recoverablePaths: ['node_modules'],
          roles: [
            {
              id: 'web',
              command: { executable: 'bun', args: ['index.ts'] },
              memoryPause: { mode: 'pausable', reason: 'test' },
            },
          ],
        }),
        repoRoot: projectRoot,
        user: 'devuser',
        group: 'devgroup',
        resolvedExecutables: { web: process.execPath },
      });
      for (const unit of rendered.units) {
        await writeFile(path.join(unitDir, unit.unit), unit.contents);
      }
    }

    const fakeSystemctl = path.join(root, 'fake-systemctl-inactive');
    await writeFile(
      fakeSystemctl,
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
    await chmod(fakeSystemctl, 0o755);

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({ schema: 'host-apps-profile/v1', mode: 'systemd', nodeId: 'dev-node-2', environment: 'development', stateRoot })}\n`,
    );
    await writeFile(
      path.join(etcDir, 'dev-stand-parking.json'),
      `${JSON.stringify({
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: true, defaultIdleAfterSeconds: 1 },
      })}\n`,
    );

    const lockedDir = path.join(unreadableProject, 'src/locked');
    await chmod(lockedDir, 0o000);
    try {
      const read = await readNodeDevStands({
        profileFile,
        systemdUnitDir: unitDir,
        roleOptions: { systemctlCommand: fakeSystemctl },
      });
      const emptyView = read.stands.find((entry) => entry.id === 'empty-stand');
      expect(emptyView?.state).toBe('unknown');
      expect(emptyView?.activity.status).toBe('unavailable');
      expect(emptyView?.activity.reason).toBe('no-source-files-observed');

      const swept = await sweepIdleDevStands({
        procRoot: NO_PROCESSES,
        profileFile,
        systemdUnitDir: unitDir,
        roleOptions: { systemctlCommand: fakeSystemctl },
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
