import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runDesktopDevBundle } from '../src/desktop-dev/bundle-runner.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import {
  createDesktopDevControl,
  formatDesktopDevStatus,
} from '../src/desktop-dev/control.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import {
  openLogFifo,
  openLogFifoWriter,
  probeLogFifoReader,
} from '../src/desktop-dev/log-fifo.ts';
import type { ManagerStatus } from '../src/desktop-dev/manager.ts';
import { startDesktopDevOwner } from '../src/desktop-dev/owner.ts';
import { diagnoseOwnerFailure } from '../src/desktop-dev/owner-failure.ts';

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
    appCommand: ['bash', '-c', 'echo owner-ready; sleep 30 & wait'],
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

describe('Fix 1: FIFO write-only reader probe and open -g', () => {
  test('openLogFifoWriter and runDesktopDevBundle refuse orphaned FIFO before stopping/open, re-check reader right before open, never keep FIFO readable, and invoke open -g', async () => {
    const root = await tempRoot('desktop-dev-fix1-');
    const debugDir = path.join(root, 'debug');
    const appDir = path.join(debugDir, 'Studio Dev.app');
    const macosDir = path.join(appDir, 'Contents', 'MacOS');
    await mkdir(macosDir, { recursive: true });
    const binPath = path.join(debugDir, 'studio-bin');
    await writeFile(binPath, 'binary-v1');
    const stack = makeStack(root);

    // 1. Missing or non-FIFO path refuses with DEV_LOG_FIFO_FAILED.
    const regularFile = path.join(root, 'not-a-fifo.log');
    await writeFile(regularFile, 'plain');
    let notFifoErr: unknown = null;
    try {
      await openLogFifoWriter(regularFile);
    } catch (error) {
      notFifoErr = error;
    }
    expect(isDesktopDevError(notFifoErr, 'DEV_LOG_FIFO_FAILED')).toBe(true);

    // 2. Real POSIX FIFO with NO reader fails probe and runner BEFORE stopping running app or calling openBundle.
    const fifoPath = path.join(root, 'native.pipe');
    const mkfifo = await runProcess(['mkfifo', '-m', '600', fifoPath], root);
    expect(mkfifo.exitCode).toBe(0);

    let probeNoReaderErr: unknown = null;
    try {
      await probeLogFifoReader(fifoPath);
    } catch (error) {
      probeNoReaderErr = error;
    }
    expect(isDesktopDevError(probeNoReaderErr, 'DEV_LOG_FIFO_NO_READER')).toBe(true);

    let openCalled = false;
    let signaled = false;
    let runnerNoReaderErr: unknown = null;
    try {
      await runDesktopDevBundle(stack, {
        binaryPath: binPath,
        env: { [stack.nativeLogEnvVar]: fifoPath },
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [
            { pid: 4101, executable: path.join(macosDir, 'Studio Dev') },
          ],
          signalPid: () => {
            signaled = true;
          },
          openBundle: async () => {
            openCalled = true;
          },
          log: () => undefined,
        },
      });
    } catch (error) {
      runnerNoReaderErr = error;
    }
    expect(isDesktopDevError(runnerNoReaderErr, 'DEV_LOG_FIFO_NO_READER')).toBe(true);
    expect(openCalled).toBe(false);
    expect(signaled).toBe(false);

    // 3. Mutation control: reader dies DURING staging (after openLogFifoWriter, before openBundle) ->
    // assertReaderAlive right before openBundle still refuses with DEV_LOG_FIFO_NO_READER and skips openBundle!
    const midReader = await openLogFifo(
      fifoPath,
      () => undefined,
      () => undefined,
    );
    let midOpenCalled = false;
    let midErr: unknown = null;
    try {
      await runDesktopDevBundle(stack, {
        binaryPath: binPath,
        env: { [stack.nativeLogEnvVar]: fifoPath },
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [],
          extractEmbeddedPlist: async () => {
            midReader.stop();
            await until(async () => {
              try {
                await probeLogFifoReader(fifoPath);
                return false;
              } catch (error) {
                return isDesktopDevError(error, 'DEV_LOG_FIFO_NO_READER');
              }
            });
            throw new Error('reuse existing app');
          },
          openBundle: async () => {
            midOpenCalled = true;
          },
          log: () => undefined,
        },
      });
    } catch (error) {
      midErr = error;
    } finally {
      midReader.stop();
    }
    expect(isDesktopDevError(midErr, 'DEV_LOG_FIFO_NO_READER')).toBe(true);
    expect(midOpenCalled).toBe(false);

    // 4. Write-only handle writes while reader is alive, never keeps FIFO readable after reader exits,
    // and fails fast (false) instead of blocking when writing after reader dies.
    const received: string[] = [];
    const reader = await openLogFifo(
      fifoPath,
      (bytes) => received.push(Buffer.from(bytes).toString('utf8')),
      () => undefined,
    );
    const writer = await openLogFifoWriter(fifoPath);
    try {
      expect(writer.writeLine('hello-from-writer')).toBe(true);
      await until(() => received.join('').includes('hello-from-writer'));
      reader.stop();
      await until(async () => {
        try {
          await probeLogFifoReader(fifoPath);
          return false;
        } catch (error) {
          return isDesktopDevError(error, 'DEV_LOG_FIFO_NO_READER');
        }
      });
      expect(writer.writeLine('after-reader-died')).toBe(false);
    } finally {
      reader.stop();
      writer.close();
    }

    // 5. Default openBundle without FIFO passes `open -g <appPath>`.
    const binDir = path.join(root, 'fake-bin');
    const callsLog = path.join(root, 'open-calls.log');
    await mkdir(binDir, { recursive: true });
    const openShim = path.join(binDir, 'open');
    await writeFile(
      openShim,
      `#!/bin/bash\necho "open $*" >> ${JSON.stringify(callsLog)}\n`,
    );
    await chmod(openShim, 0o755);
    let timeoutErr: unknown = null;
    try {
      await runDesktopDevBundle(stack, {
        binaryPath: binPath,
        env: { PATH: `${binDir}:${Bun.env.PATH ?? ''}` },
        startTimeoutMs: 80,
        installSignalHandlers: false,
        ports: {
          listBundleApps: async () => [],
          extractEmbeddedPlist: async () => {
            throw new Error('reuse existing app');
          },
          log: () => undefined,
        },
      });
    } catch (error) {
      timeoutErr = error;
    }
    expect(isDesktopDevError(timeoutErr, 'DEV_BUNDLE_START_TIMEOUT')).toBe(true);
    expect(await readFile(callsLog, 'utf8')).toContain(`open -g ${appDir}`);
  });
});

describe('Fix 2: owner load-failure diagnosis in status and owner startup', () => {
  test('diagnoseOwnerFailure handles starting/failed precedence, ANSI escapes, code-frame exclusion, manager error log, and nothing written', async () => {
    const root = await tempRoot('desktop-dev-fix2-');
    const logsDir = path.join(root, 'logs');
    await mkdir(logsDir, { recursive: true });
    const ownerLog = path.join(logsDir, 'desktop-dev.log');
    const configErrLog = absentPath(logsDir, 'mac-dev-manager.log');
    const actualManagerErrLog = path.join(logsDir, 'mac-dev-manager-stderr.log');

    // 1. Last `owner failed` after last `owner pid N starting` wins.
    await writeFile(
      ownerLog,
      [
        '[dev-owner] 2026-12-05T00:00:01Z owner pid 100 starting',
        '[dev-owner] 2026-12-05T00:00:02Z owner failed: older boot error',
        '[dev-owner] 2026-12-05T00:01:01Z owner pid 200 starting',
        '[dev-owner] 2026-12-05T00:01:02Z owner failed: lockfile root missing',
      ].join('\n'),
    );
    const fromOwner = await diagnoseOwnerFailure({
      ownerLogFile: ownerLog,
      managerErrLogFile: actualManagerErrLog,
    });
    expect(fromOwner.kind).toBe('owner-log');
    expect(fromOwner.summary).toBe('owner failed: lockfile root missing');

    // 2. Newer `starting` without failure ignores stale earlier `owner failed` and reads
    // `managerErrLogFile`, stripping ANSI escapes and skipping code-frame lines like `12 | onError:`.
    await writeFile(
      ownerLog,
      [
        '[dev-owner] 2026-12-05T00:00:01Z owner pid 100 starting',
        '[dev-owner] 2026-12-05T00:00:02Z owner failed: stale error that must not leak',
        '[dev-owner] 2026-12-05T00:01:01Z owner pid 300 starting',
        '[dev-owner] 2026-12-05T00:01:02Z started group=301',
      ].join('\n'),
    );
    const esc = String.fromCharCode(27);
    await writeFile(
      actualManagerErrLog,
      [
        '1 | await Bun.sleep(3000);',
        `${esc}[31mTypeError: require() async module "/app/owner.ts" is unsupported${esc}[0m`,
        '12 | onError: (err) => console.error(err),',
        '    at Object.<anonymous> (/runtime/loader.js:12:5)',
      ].join('\n'),
    );
    // Negative control: absent config path yields nothing written naming both files.
    const wrongPath = await diagnoseOwnerFailure({
      ownerLogFile: ownerLog,
      managerErrLogFile: configErrLog,
    });
    expect(wrongPath.kind).toBe('nothing-written');
    expect(wrongPath.summary).toContain(ownerLog);
    expect(wrongPath.summary).toContain(configErrLog);

    const fromManagerErr = await diagnoseOwnerFailure({
      ownerLogFile: ownerLog,
      managerErrLogFile: actualManagerErrLog,
    });
    expect(fromManagerErr.kind).toBe('manager-err-log');
    expect(fromManagerErr.summary).toBe(
      'at load: TypeError: require() async module "/app/owner.ts" is unsupported',
    );

    // Positive control through launchd driver + control.status() + formatDesktopDevStatus().
    const stack = makeStack(root);
    const control = createDesktopDevControl(stack, {
      ports: {
        manager: {
          kind: 'launchd',
          name: 'com.example.studio.dev',
          status: async () => ({
            kind: 'launchd',
            online: false,
            pid: null,
            summary: 'gui/501/com.example.studio.dev loaded (not running)',
            errLogPath: actualManagerErrLog,
            entryPresent: true,
          }),
          restart: async () => 'restarted',
          stop: async () => undefined,
          persist: async () => undefined,
        },
        appPids: async () => [],
        probeServer: async () => ({ status: 'refused', elapsedMs: 1 }),
        singleInstance: async () => ({
          path: stack.singleInstanceSocketPath,
          exists: false,
          listener: null,
        }),
        listBundleApps: async () => [],
      },
    });
    const status = await control.status();
    expect(status.manager.errLogPath).toBe(actualManagerErrLog);
    expect(status.ownerFailure).toBe(
      'at load: TypeError: require() async module "/app/owner.ts" is unsupported',
    );
    expect(formatDesktopDevStatus(status, stack.productName)).toContain(
      'failing:  at load: TypeError: require() async module "/app/owner.ts" is unsupported',
    );

    // 3. Negative controls: unloaded and online emit ownerFailure: null and no `failing:`.
    const nonFailingStates: readonly ManagerStatus[] = [
      {
        kind: 'launchd',
        online: false,
        pid: null,
        summary: 'gui/501/com.example.studio.dev unloaded',
      },
      {
        kind: 'launchd',
        online: true,
        pid: 500,
        summary: 'gui/501/com.example.studio.dev online (pid 500)',
        errLogPath: actualManagerErrLog,
        entryPresent: true,
      },
    ];
    for (const managerState of nonFailingStates) {
      const checkControl = createDesktopDevControl(stack, {
        ports: {
          manager: {
            kind: 'launchd',
            name: 'com.example.studio.dev',
            status: async () => managerState,
            restart: async () => 'restarted',
            stop: async () => undefined,
            persist: async () => undefined,
          },
          appPids: async () => (managerState.online ? [501] : []),
          probeServer: async () => ({
            status: 'answered',
            httpStatus: 200,
            elapsedMs: 5,
          }),
          singleInstance: async () => ({
            path: stack.singleInstanceSocketPath,
            exists: false,
            listener: null,
          }),
          listBundleApps: async () => [],
        },
      });
      const checked = await checkControl.status();
      expect(checked.ownerFailure).toBeNull();
      expect(formatDesktopDevStatus(checked, stack.productName)).not.toContain(
        'failing:',
      );
    }

    // 4. Live startDesktopDevOwner writes `owner pid <pid> starting` first and `owner failed:` on error.
    const failRoot = await tempRoot('desktop-dev-owner-fail-log-');
    const failStack = makeStack(failRoot);
    let startErr: unknown = null;
    try {
      await startDesktopDevOwner(failStack, {
        installSignalHandlers: false,
        createFifo: async () => {
          throw new Error('simulated fifo creation failure');
        },
      });
    } catch (error) {
      startErr = error;
    }
    expect(startErr).toBeInstanceOf(Error);
    const liveDiagnosis = await diagnoseOwnerFailure({
      ownerLogFile: failStack.logFile,
      managerErrLogFile: absentPath(failRoot, 'manager-err.log'),
    });
    expect(liveDiagnosis.kind).toBe('owner-log');
    expect(liveDiagnosis.summary).toBe('owner failed: simulated fifo creation failure');
    expect(await readFile(failStack.logFile, 'utf8')).toContain(
      `owner pid ${process.pid} starting`,
    );
  });
});
