import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { listProcessTable } from '../src/desktop-dev/app-process.ts';
import { runDesktopDevBundle } from '../src/desktop-dev/bundle-runner.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import { readActiveRestartSeals } from '../src/desktop-dev/restart-seal.ts';

const tempRoot = temporaryRoots();

function makeStack(
  root: string,
  overrides: Partial<Parameters<typeof defineDesktopDevStack>[0]> = {},
) {
  return defineDesktopDevStack({
    repositoryRoot: root,
    logDirectory: path.join(root, 'logs'),
    appDataDirectory: path.join(root, 'data'),
    viteUrl: 'http://127.0.0.1:5173',
    viteCommand: ['bun', 'vite'],
    appCommand: [
      'bash',
      '-c',
      'echo owner-child-stdout; echo owner-child-stderr >&2; sleep 30 & wait',
    ],
    bundleId: 'com.example.studio.dev',
    binaryName: 'studio-bin',
    productName: 'Studio Dev',
    ownerCommandMatcher: /\/owner\.ts$/u,
    restartGate: { sealDirectory: path.join(root, 'data', 'restart-seals') },
    manager: {
      kind: 'launchd',
      label: 'com.example.studio.dev',
      plistPath: path.join(root, 'com.example.studio.dev.plist'),
    },
    ...overrides,
  });
}

describe('bundle-runner lifecycle, rollback, signal guard, and SIGKILL survival', () => {
  test('passes through cargo test binaries, refuses foreign copies, enforces gate, unseals strictly after APP_PID, and recovers on staging failure', async () => {
    const root = await tempRoot('desktop-dev-runner-');
    const debugDir = path.join(root, 'debug');
    await mkdir(debugDir, { recursive: true });
    const binaryPath = path.join(debugDir, 'studio-bin');
    const testBinary = path.join(debugDir, 'studio_tests-1234abcd');
    await writeFile(binaryPath, 'gen-1');
    await writeFile(testBinary, 'test-bin');

    const stack = makeStack(root);
    const appPath = path.join(debugDir, 'Studio Dev.app');
    const executablePath = path.join(appPath, 'Contents/MacOS/Studio Dev');

    // 1. cargo test pass-through when basename !== stack.binaryName.
    const passthroughArgs: string[] = [];
    const pt = await runDesktopDevBundle(stack, {
      binaryPath: testBinary,
      args: ['--nocapture'],
      installSignalHandlers: false,
      ports: {
        runPassthrough: async (_bin, args) => {
          passthroughArgs.push(...args);
          return 0;
        },
      },
    });
    expect(pt).toEqual({
      mode: 'passthrough',
      exitCode: 0,
      appPid: null,
      staged: false,
      swapped: false,
    });
    expect(passthroughArgs).toEqual(['--nocapture']);

    // 2. Foreign copy running outside dev bundle refuses immediately before stopping anything!
    let foreignErr: unknown = null;
    try {
      await runDesktopDevBundle(stack, {
        binaryPath,
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [
            {
              pid: 999,
              executable: '/Applications/Studio Dev.app/Contents/MacOS/Studio Dev',
            },
          ],
        },
      });
    } catch (caught) {
      foreignErr = caught;
    }
    expect(isDesktopDevError(foreignErr, 'DEV_BUNDLE_FOREIGN_COPY')).toBe(true);

    // 3. Full stage + swap + open + unseal strictly AFTER new APP_PID + re-entrant shutdown guard.
    const order: string[] = [];
    let runningPid: number | null = 4001;
    const abort = new AbortController();
    const runnerResult = await runDesktopDevBundle(stack, {
      binaryPath,
      runnerPid: process.pid,
      gateWaitMs: 500,
      startTimeoutMs: 2_000,
      installSignalHandlers: false,
      signal: abort.signal,
      ports: {
        listBundleApps: async () =>
          runningPid === null ? [] : [{ pid: runningPid, executable: executablePath }],
        extractEmbeddedPlist: async (_b, plist) => {
          await writeFile(plist, '<plist/>');
        },
        convertPlistToXml: async () => undefined,
        setPlistString: async () => undefined,
        setPlistBool: async () => undefined,
        codesignBundle: async () => undefined,
        openBundle: async () => {
          order.push('open');
          // Verify seal is STILL held when open runs, before APP_PID appears!
          expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toHaveLength(1);
          runningPid = 4002;
        },
        signalPid: (pid) => {
          order.push(`signal:${pid}`);
          if (pid === 4001) runningPid = null;
          if (pid === 4002) runningPid = null;
        },
        isPidAlive: (pid) => runningPid === pid,
        isPidGone: async (pid) => runningPid !== pid,
        spawnParentExitWatcher: () => {
          // Verify seal was lifted BEFORE watcher loop starts!
          expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toEqual([]);
          order.push('watcher-started');
          // Trigger abort so runner exits cleanly through gate.
          abort.abort();
          return { stop: () => order.push('watcher-stopped') };
        },
        sleep: async () => undefined,
        log: () => undefined,
      },
    });
    expect(runnerResult).toEqual({
      mode: 'bundle',
      exitCode: 0,
      appPid: 4002,
      staged: true,
      swapped: true,
    });
    expect(order).toEqual([
      'signal:4001',
      'open',
      'watcher-started',
      'signal:4002',
      'watcher-stopped',
    ]);
    expect(await readFile(executablePath, 'utf8')).toBe('gen-1');

    // 4. Staging failure keeps previous bundle alive and opens it cleanly!
    let prevRunning: number | null = null;
    const fallbackAbort = new AbortController();
    const fallbackResult = await runDesktopDevBundle(stack, {
      binaryPath,
      runnerPid: process.pid,
      startTimeoutMs: 2_000,
      installSignalHandlers: false,
      signal: fallbackAbort.signal,
      ports: {
        listBundleApps: async () =>
          prevRunning === null ? [] : [{ pid: prevRunning, executable: executablePath }],
        extractEmbeddedPlist: async () => {
          throw new Error('simulated codesign/segedit failure');
        },
        openBundle: async () => {
          prevRunning = 4003;
        },
        signalPid: () => {
          prevRunning = null;
        },
        isPidAlive: (pid) => prevRunning === pid,
        isPidGone: async (pid) => prevRunning !== pid,
        spawnParentExitWatcher: () => {
          fallbackAbort.abort();
          return { stop: () => undefined };
        },
        sleep: async () => undefined,
        log: () => undefined,
      },
    });
    expect(fallbackResult.staged).toBe(false);
    expect(fallbackResult.swapped).toBe(false);
    expect(fallbackResult.appPid).toBe(4003);
    expect(await readFile(executablePath, 'utf8')).toBe('gen-1');
    // Shutdown lifted the runner's seal cleanly too!
    expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toEqual([]);

    // 5. openBundle failure after stopping old app lifts the restart seal instead of leaking it!
    let oldPidForThrow: number | null = 4010;
    await expect(
      runDesktopDevBundle(stack, {
        binaryPath,
        runnerPid: process.pid,
        gateWaitMs: 200,
        startTimeoutMs: 500,
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () =>
            oldPidForThrow === null
              ? []
              : [{ pid: oldPidForThrow, executable: executablePath }],
          extractEmbeddedPlist: async () => {
            throw new Error('reuse existing bundle');
          },
          openBundle: async () => {
            expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toHaveLength(
              1,
            );
            throw new Error('LaunchServices open failed');
          },
          signalPid: () => {
            oldPidForThrow = null;
          },
          isPidAlive: (pid) => oldPidForThrow === pid,
          isPidGone: async (pid) => oldPidForThrow !== pid,
          sleep: async () => undefined,
          log: () => undefined,
        },
      }),
    ).rejects.toThrow('LaunchServices open failed');
    expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toEqual([]);

    // 6. Shutdown gate refusal returns exitCode 1 (not 0) and leaves no leaked seal!
    let refusedPid: number | null = null;
    const refusedAbort = new AbortController();
    const refusedStack = makeStack(root, {
      restartGate: {
        sealDirectory: stack.restartGate.sealDirectory,
        activeWork: () => (refusedPid === 4020 ? ['active-recording'] : []),
      },
    });
    const refusedResult = await runDesktopDevBundle(refusedStack, {
      binaryPath,
      runnerPid: process.pid,
      gateWaitMs: 0,
      startTimeoutMs: 500,
      installSignalHandlers: false,
      signal: refusedAbort.signal,
      ports: {
        listBundleApps: async () =>
          refusedPid === null ? [] : [{ pid: refusedPid, executable: executablePath }],
        extractEmbeddedPlist: async () => {
          throw new Error('reuse existing bundle');
        },
        openBundle: async () => {
          refusedPid = 4020;
        },
        signalPid: () => {
          refusedPid = null;
        },
        isPidAlive: (pid) => refusedPid === pid,
        isPidGone: async (pid) => refusedPid !== pid,
        spawnParentExitWatcher: () => {
          refusedAbort.abort();
          return { stop: () => undefined };
        },
        sleep: async () => undefined,
        log: () => undefined,
      },
    });
    expect(refusedResult.exitCode).toBe(1);
    expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toEqual([]);

    // 7. signalPid throwing inside stopPidGracefully after gate placed the seal still lifts the seal!
    await expect(
      runDesktopDevBundle(stack, {
        binaryPath,
        runnerPid: process.pid,
        gateWaitMs: 200,
        startTimeoutMs: 500,
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [{ pid: 4030, executable: executablePath }],
          extractEmbeddedPlist: async () => {
            throw new Error('reuse existing bundle');
          },
          signalPid: () => {
            expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toHaveLength(
              1,
            );
            throw new Error('EPERM killing old app');
          },
          isPidAlive: () => true,
          sleep: async () => undefined,
          log: () => undefined,
        },
      }),
    ).rejects.toThrow('EPERM killing old app');
    expect(readActiveRestartSeals(stack.restartGate.sealDirectory)).toEqual([]);
  });

  test('detached parent-exit watcher stops app PID even when runner is killed with SIGKILL', async () => {
    const root = await tempRoot('desktop-dev-sigkill-');
    const debugDir = path.join(root, 'debug');
    const appPath = path.join(debugDir, 'Studio Dev.app');
    const macosDir = path.join(appPath, 'Contents', 'MacOS');
    await mkdir(macosDir, { recursive: true });
    const binaryPath = path.join(debugDir, 'studio-bin');
    await writeFile(binaryPath, 'bin');

    // Real fake app process that will be tracked by the detached watcher.
    const fakeApp = spawnUnderTest(['sleep', '60']);
    const readyFile = path.join(root, 'runner-ready.txt');
    const runnerScript = path.join(root, 'run-sigkill-probe.ts');
    const desktopDevIndex = path.resolve(import.meta.dir, '../src/desktop-dev/index.ts');
    await writeFile(
      runnerScript,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { defineDesktopDevStack, runDesktopDevBundle } from ${JSON.stringify(desktopDevIndex)};`,
        'const stack = defineDesktopDevStack({',
        `  repositoryRoot: ${JSON.stringify(root)},`,
        `  logDirectory: ${JSON.stringify(path.join(root, 'logs'))},`,
        `  appDataDirectory: ${JSON.stringify(path.join(root, 'data'))},`,
        `  viteCommand: ['bun', 'vite'],`,
        `  appCommand: ['bun', 'dev'],`,
        `  bundleId: 'com.example.sigkill.dev',`,
        `  binaryName: 'studio-bin',`,
        `  productName: 'Studio Dev',`,
        '  ownerCommandMatcher: /owner/,',
        `  restartGate: { sealDirectory: ${JSON.stringify(path.join(root, 'seals'))} },`,
        `  manager: { kind: 'launchd', label: 'com.example.sigkill.dev', plistPath: ${JSON.stringify(path.join(root, 'com.example.sigkill.dev.plist'))} },`,
        '});',
        `const appPid = ${fakeApp.pid};`,
        `const executable = ${JSON.stringify(path.join(macosDir, 'Studio Dev'))};`,
        'let launched = false;',
        'await runDesktopDevBundle(stack, {',
        `  binaryPath: ${JSON.stringify(binaryPath)},`,
        '  startTimeoutMs: 5000,',
        '  ports: {',
        '    listBundleApps: async () => (launched ? [{ pid: appPid, executable }] : []),',
        `    extractEmbeddedPlist: async () => { throw new Error('use existing bundle'); },`,
        `    openBundle: async () => { launched = true; writeFileSync(${JSON.stringify(readyFile)}, 'ready'); },`,
        '    log: () => undefined,',
        '  },',
        '});',
      ].join('\n'),
    );

    const runnerProc = spawnUnderTest([process.execPath, runnerScript]);
    try {
      await until(() => Bun.file(readyFile).exists());
      await until(async () => {
        const rows = await listProcessTable();
        return rows.some(
          (row) =>
            row.command.includes('process.kill(app, "SIGTERM")') &&
            row.command.includes(` ${runnerProc.pid} ${fakeApp.pid}`),
        );
      }, 5_000);
      expect(isProcessRunning(fakeApp.pid)).toBe(true);
      // Abruptly SIGKILL the runner — JS traps cannot fire, only the detached watcher can stop fakeApp!
      process.kill(runnerProc.pid, 'SIGKILL');
      await runnerProc.exited;
      await until(() => !isProcessRunning(fakeApp.pid), 10_000);
      expect(isProcessRunning(fakeApp.pid)).toBe(false);
    } finally {
      await stopProcessGroup(runnerProc);
      await stopProcessGroup(fakeApp);
    }
  });

  test('runDesktopDevBundle never calls gateProbes.lift when no seal was placed on startup or shutdown', async () => {
    const root = await tempRoot('desktop-dev-runner-unsealed-');
    const debugDir = path.join(root, 'debug');
    const appPath = path.join(debugDir, 'Studio Dev.app');
    const executablePath = path.join(appPath, 'Contents/MacOS/Studio Dev');
    await mkdir(path.dirname(executablePath), { recursive: true });
    const binaryPath = path.join(debugDir, 'studio-bin');
    await writeFile(binaryPath, 'bin');

    const stack = makeStack(root);
    const gateEvents: string[] = [];
    let runningPid: number | null = null;
    const abort = new AbortController();
    const result = await runDesktopDevBundle(stack, {
      binaryPath,
      runnerPid: 5555,
      gateWaitMs: 0,
      startTimeoutMs: 1_000,
      installSignalHandlers: false,
      signal: abort.signal,
      ports: {
        listBundleApps: async () =>
          runningPid === null ? [] : [{ pid: runningPid, executable: executablePath }],
        extractEmbeddedPlist: async () => {
          throw new Error('reuse existing bundle');
        },
        openBundle: async () => {
          runningPid = 6001;
        },
        signalPid: () => {
          runningPid = null;
        },
        isPidAlive: (pid) => runningPid === pid,
        isPidGone: async (pid) => runningPid !== pid,
        gateProbes: {
          appRunning: () => false,
          activeWork: () => [],
          seal: (holder) => {
            gateEvents.push(`seal:${holder}`);
          },
          lift: (holder) => {
            gateEvents.push(`lift:${holder}`);
          },
        },
        spawnParentExitWatcher: () => {
          abort.abort();
          return { stop: () => undefined };
        },
        sleep: async () => undefined,
        log: () => undefined,
      },
    });
    expect(result.exitCode).toBe(0);
    expect(gateEvents).toEqual([]);
  });
});
