import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { settleSurvivingBundleApps } from '../src/desktop-dev/app-survivor.ts';
import { runDesktopDevBundle } from '../src/desktop-dev/bundle-runner.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import { createDevEventJournal, readDevFacts } from '../src/desktop-dev/events.ts';
import { openLogFifo } from '../src/desktop-dev/log-fifo.ts';
import { startDesktopDevOwner } from '../src/desktop-dev/owner.ts';
import {
  createViteMissedEventsPlugin,
  describeFsEventDropFlags,
  FSEVENT_FLAG_KERNEL_DROPPED,
  FSEVENT_FLAG_MUST_SCAN_SUBDIRS,
  FSEVENT_FLAG_USER_DROPPED,
  type ViteMissedEventsModuleNode,
  type ViteMissedEventsServer,
} from '../src/desktop-dev/vite-missed-events.ts';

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

describe('Fix 3: surviving app settlement and EPIPE-safe runner shutdown logging', () => {
  test('settleSurvivingBundleApps handles symlinked repos, enforces seal->signal->lift order, records DEV_APP_OUTLIVED_GROUP even on failure, and preserves gate vs non-gate errors', async () => {
    const base = await tempRoot('desktop-dev-fix3-survivor-');
    const realRepo = path.join(base, 'real-repo');
    const symlinkRepo = path.join(base, 'link-repo');
    const ownBundleDir = path.join(
      realRepo,
      'target/debug/Studio Dev.app/Contents/MacOS',
    );
    await mkdir(ownBundleDir, { recursive: true });
    await symlink(realRepo, symlinkRepo);

    const stack = makeStack(realRepo);
    const symlinkedExe = path.join(
      symlinkRepo,
      'target/debug/Studio Dev.app/Contents/MacOS/Studio Dev',
    );
    const foreignExe = '/Applications/Studio Dev.app/Contents/MacOS/Studio Dev';
    const journal = createDevEventJournal(stack.eventsDirectory);
    const order: string[] = [];
    const logs: string[] = [];
    let survivorAlive = true;
    let clock = 0;

    // 1. Symlinked survivor inside canonical repo is detected and stopped with seal -> TERM -> KILL -> lift.
    const report = await settleSurvivingBundleApps(stack, {
      holderPid: process.pid,
      gateWaitMs: 0,
      stopGraceMs: 200,
      gateProbes: {
        appRunning: () => true,
        activeWork: () => [],
        seal: (holder) => {
          order.push(`seal:${holder}`);
        },
        lift: (holder) => {
          order.push(`lift:${holder}`);
        },
      },
      log: (line) => logs.push(line),
      record: (fact) =>
        journal.record({
          lineageId: 'dev:stack',
          attemptId: 'owner-test',
          attemptOrdinal: 0,
          stage: 'owner',
          ...fact,
        }),
      ports: {
        listBundleApps: async () => [
          { pid: 7001, executable: symlinkedExe },
          { pid: 9999, executable: foreignExe },
        ],
        listProcesses: async () => [
          { pid: 7001, ppid: 1, pgid: 7001, command: symlinkedExe },
          {
            pid: 7002,
            ppid: 1,
            pgid: 7000,
            command: `bun ${path.join(realRepo, 'scripts/dev-bundle.ts')} studio-bin`,
          },
          {
            pid: 7003,
            ppid: 1,
            pgid: 7003,
            command: `bun ${realRepo}-other/scripts/dev-bundle.ts studio-bin`,
          },
        ],
        isPidAlive: (pid) => pid === 7001 && survivorAlive,
        isPidGone: async (pid) => !(pid === 7001 && survivorAlive),
        signalPid: (pid, sig) => {
          order.push(`${sig}:${pid}`);
          if (sig === 'SIGKILL') survivorAlive = false;
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });
    expect(report.survivors.map((entry) => entry.pid)).toEqual([7001]);
    expect(report.runners.map((entry) => entry.pid)).toEqual([7002]);
    expect(report.stoppedPids).toEqual([7001]);
    expect(report.keptPids).toEqual([]);
    expect(order).toEqual([
      `seal:${process.pid}`,
      'SIGTERM:7001',
      'SIGKILL:7001',
      `lift:${process.pid}`,
    ]);
    expect(report.psSnapshot).toContain('pid=7001');
    expect(report.psSnapshot).toContain('pid=7002');
    expect(logs.some((line) => line.includes('DEV_APP_OUTLIVED_GROUP'))).toBe(true);

    // 2. Non-gate probe error propagates unchanged (never masked as DEV_RESTART_WORK_ACTIVE)
    // AND DEV_APP_OUTLIVED_GROUP is still recorded in finally!
    const recordedOnFail: string[] = [];
    let probeErr: unknown = null;
    try {
      await settleSurvivingBundleApps(stack, {
        holderPid: process.pid,
        gateWaitMs: 0,
        gateProbes: {
          appRunning: () => {
            throw new Error('probe transport offline');
          },
          activeWork: () => [],
          seal: () => undefined,
          lift: () => undefined,
        },
        log: () => undefined,
        record: (fact) => {
          recordedOnFail.push(`${fact.code}:${fact.recovery}`);
        },
        ports: {
          listBundleApps: async () => [{ pid: 7100, executable: symlinkedExe }],
          listProcesses: async () => [],
        },
      });
    } catch (error) {
      probeErr = error;
    }
    expect(probeErr).toBeInstanceOf(Error);
    expect(isDesktopDevError(probeErr, 'DEV_RESTART_WORK_ACTIVE')).toBe(false);
    expect(recordedOnFail).toEqual(['DEV_APP_OUTLIVED_GROUP:none']);

    // 3. Closed restart gate keeps survivor, preserves activeWork, and blocks startDesktopDevOwner.
    const blockedRoot = await tempRoot('desktop-dev-fix3-blocked-');
    const blockedStack = makeStack(blockedRoot);
    let blockedErr: unknown = null;
    try {
      await startDesktopDevOwner(blockedStack, {
        installSignalHandlers: false,
        restartWaitMs: 0,
        gateProbes: {
          appRunning: () => true,
          activeWork: () => ['recording-active'],
          seal: () => undefined,
          lift: () => undefined,
        },
        survivorPorts: {
          listBundleApps: async () => [
            {
              pid: 8001,
              executable: path.join(
                blockedRoot,
                'target/debug/Studio Dev.app/Contents/MacOS/Studio Dev',
              ),
            },
          ],
          listProcesses: async () => [],
        },
      });
    } catch (error) {
      blockedErr = error;
    }
    expect(isDesktopDevError(blockedErr, 'DEV_RESTART_WORK_ACTIVE')).toBe(true);
    if (isDesktopDevError(blockedErr)) {
      expect(blockedErr.activeWork).toEqual(['recording-active']);
    }
    const blockedEvents = path.join(
      blockedStack.eventsDirectory,
      `dev-${new Date().toISOString().slice(0, 10)}.jsonl`,
    );
    const blockedFacts = readDevFacts(
      (await readFile(blockedEvents, 'utf8')).split('\n'),
    ).facts;
    expect(
      blockedFacts.find((fact) => fact.code === 'DEV_APP_OUTLIVED_GROUP')?.metrics,
    ).toMatchObject({ survivors: 1, stopped: 0, kept: 1 });
  });

  test('runDesktopDevBundle survives closed parent stdout/stderr pipes (real EPIPE on SIGTERM) and writes shutdown decisions (including kept) to owner FIFO', async () => {
    const root = await tempRoot('desktop-dev-fix3-epipe-');
    const debugDir = path.join(root, 'debug');
    const appDir = path.join(debugDir, 'Studio Dev.app');
    const macosDir = path.join(appDir, 'Contents', 'MacOS');
    await mkdir(macosDir, { recursive: true });
    const binPath = path.join(debugDir, 'studio-bin');
    await writeFile(binPath, 'binary-v1');
    const stack = makeStack(root);
    const executablePath = path.join(macosDir, 'Studio Dev');

    // 1. Real child process running runDesktopDevBundle with its stdout/stderr pipe reader destroyed
    // before SIGTERM proves installStdioEpipeGuards() lets shutdown stop the app and flush FIFO logs.
    const fifoPath = path.join(root, 'owner.pipe');
    const fifoChunks: string[] = [];
    const reader = await openLogFifo(
      fifoPath,
      (bytes) => fifoChunks.push(Buffer.from(bytes).toString('utf8')),
      () => undefined,
    );
    const readyFile = path.join(root, 'child-ready');
    const stoppedFile = path.join(root, 'app-stopped');
    const desktopDevIndex = path.resolve(import.meta.dir, '../src/desktop-dev/index.ts');
    const childScript = path.join(root, 'epipe-child.ts');
    await writeFile(
      childScript,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { defineDesktopDevStack, runDesktopDevBundle } from ${JSON.stringify(desktopDevIndex)};`,
        'const stack = defineDesktopDevStack({',
        `  repositoryRoot: ${JSON.stringify(root)},`,
        `  logDirectory: ${JSON.stringify(path.join(root, 'logs'))},`,
        `  appDataDirectory: ${JSON.stringify(path.join(root, 'data'))},`,
        `  viteCommand: ['bun', 'vite'],`,
        `  appCommand: ['bun', 'dev'],`,
        `  bundleId: 'com.example.studio.dev',`,
        `  binaryName: 'studio-bin',`,
        `  productName: 'Studio Dev',`,
        '  ownerCommandMatcher: /owner/,',
        `  restartGate: { sealDirectory: ${JSON.stringify(path.join(root, 'seals'))} },`,
        `  manager: { kind: 'launchd', label: 'com.example.studio.dev', plistPath: ${JSON.stringify(path.join(root, 'com.example.studio.dev.plist'))} },`,
        '});',
        'let appPid: number | null = null;',
        'const result = await runDesktopDevBundle(stack, {',
        `  binaryPath: ${JSON.stringify(binPath)},`,
        `  env: { [stack.nativeLogEnvVar]: ${JSON.stringify(fifoPath)} },`,
        '  gateWaitMs: 200,',
        '  stopGraceMs: 500,',
        '  startTimeoutMs: 2000,',
        '  ports: {',
        `    listBundleApps: async () => (appPid === null ? [] : [{ pid: appPid, executable: ${JSON.stringify(executablePath)} }]),`,
        `    extractEmbeddedPlist: async () => { throw new Error('reuse'); },`,
        '    openBundle: async () => { appPid = 6200; },',
        '    isPidAlive: (pid) => appPid === pid,',
        '    isPidGone: async (pid) => appPid !== pid,',
        `    signalPid: (pid, sig) => { writeFileSync(${JSON.stringify(stoppedFile)}, sig + ':' + pid); appPid = null; },`,
        `    spawnParentExitWatcher: () => { writeFileSync(${JSON.stringify(readyFile)}, 'ready'); return { stop: () => undefined }; },`,
        '  },',
        '});',
        'process.exit(result.exitCode);',
      ].join('\n'),
    );

    const child = spawnUnderTest([process.execPath, childScript], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    try {
      await until(() => Bun.file(readyFile).exists());
      // Close the parent read ends of child stdout/stderr so console.error triggers real EPIPE!
      child.stdout?.cancel().catch(() => undefined);
      child.stderr?.cancel().catch(() => undefined);
      child.kill('SIGTERM');
      expect(await child.exited).toBe(0);
      expect(await readFile(stoppedFile, 'utf8')).toBe('SIGTERM:6200');
      await until(() => fifoChunks.join('').includes('Studio Dev ended'));
      const fifoLog = fifoChunks.join('');
      expect(fifoLog).toContain('shutdown requested (SIGTERM)');
      expect(fifoLog).toContain('restart gate opened');
      expect(fifoLog).toContain('sending SIGTERM to Studio Dev (pid 6200)');
      expect(fifoLog).toContain('stopped Studio Dev (pid 6200) after SIGTERM');

      // 2. Closed shutdown gate writes `kept` decision to owner FIFO even when ports.log throws EPIPE.
      fifoChunks.length = 0;
      const abort = new AbortController();
      let appPid: number | null = null;
      const keptResult = await runDesktopDevBundle(stack, {
        binaryPath: binPath,
        env: { [stack.nativeLogEnvVar]: fifoPath },
        runnerPid: process.pid,
        gateWaitMs: 0,
        installSignalHandlers: false,
        signal: abort.signal,
        ports: {
          listBundleApps: async () =>
            appPid === null ? [] : [{ pid: appPid, executable: executablePath }],
          extractEmbeddedPlist: async () => {
            throw new Error('reuse');
          },
          openBundle: async () => {
            appPid = 6300;
          },
          gateProbes: {
            appRunning: () => true,
            activeWork: () => ['active-recording'],
            seal: () => undefined,
            lift: () => undefined,
          },
          isPidAlive: (pid) => appPid === pid,
          isPidGone: async (pid) => appPid !== pid,
          spawnParentExitWatcher: () => {
            abort.abort();
            return { stop: () => undefined };
          },
          sleep: async () => undefined,
          log: () => {
            throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          },
        },
      });
      expect(keptResult.exitCode).toBe(1);
      await until(() => fifoChunks.join('').includes('kept Studio Dev (pid 6300)'));
    } finally {
      reader.stop();
    }
  });
});

describe('Fix 4: FSEvents drop listener Vite plugin (no polling, no timers)', () => {
  test('reconciles MustScanSubDirs, UserDropped, KernelDropped, transform-only HMR, symlinked paths, errors, and close cleanly', async () => {
    expect(describeFsEventDropFlags(0)).toEqual([]);
    expect(describeFsEventDropFlags(0x00000100)).toEqual([]);
    expect(
      describeFsEventDropFlags(
        FSEVENT_FLAG_MUST_SCAN_SUBDIRS | FSEVENT_FLAG_USER_DROPPED,
      ),
    ).toEqual(['MustScanSubDirs', 'UserDropped']);
    expect(describeFsEventDropFlags(FSEVENT_FLAG_KERNEL_DROPPED)).toEqual([
      'KernelDropped',
    ]);

    const root = await tempRoot('desktop-dev-fix4-vite-');
    const srcDir = path.join(root, 'src');
    const srcLink = path.join(root, 'src-link');
    const otherDir = path.join(root, 'other');
    await mkdir(srcDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    await symlink(srcDir, srcLink);

    const fileA = path.join(srcDir, 'space.ts');
    const fileB = path.join(srcDir, 'helper.ts');
    const fileTransformOnly = path.join(srcDir, 'virtual-loaded.ts');
    const fileUntransformed = path.join(srcDir, 'raw.ts');
    for (const file of [fileA, fileB, fileTransformOnly, fileUntransformed]) {
      await writeFile(file, 'export const v = 1;\n');
      const baseTime = new Date(1_700_000_000_000);
      await utimes(file, baseTime, baseTime);
    }

    const hooks: {
      rawHandler: ((eventPath: string, flags: number) => void) | null;
      closeListener: (() => void) | null;
    } = { rawHandler: null, closeListener: null };
    let stoppedCount = 0;
    let failNextStat = false;
    const emitted: string[] = [];
    const logs: string[] = [];

    const fileToModulesMap = new Map<string, Set<ViteMissedEventsModuleNode>>([
      [fileA, new Set([{ file: fileA, transformResult: { code: 'v=1' } }])],
      [fileB, new Set([{ file: fileB, transformResult: { code: 'b=1' } }])],
      [
        fileTransformOnly,
        new Set([{ file: fileTransformOnly, transformResult: { code: 't=1' } }]),
      ],
      [fileUntransformed, new Set([{ file: fileUntransformed, transformResult: null }])],
    ]);
    const server: ViteMissedEventsServer = {
      config: { root },
      moduleGraph: { fileToModulesMap },
      watcher: {
        emit: (event, file) => {
          expect(event).toBe('change');
          emitted.push(file);
        },
      },
      httpServer: {
        once: (_event, listener) => {
          hooks.closeListener = listener;
        },
      },
    };

    const plugin = createViteMissedEventsPlugin({
      watchFsEvents: (_watchRoot, onEvent) => {
        hooks.rawHandler = onEvent;
        return () => {
          stoppedCount += 1;
        };
      },
      statMtimeMs: async (file) => {
        if (failNextStat) {
          failNextStat = false;
          throw new Error('simulated stat EIO');
        }
        const meta = await Bun.file(file)
          .stat()
          .catch(() => null);
        return meta === null ? null : meta.mtimeMs;
      },
      log: (line) => logs.push(line),
    });

    await plugin.configureServer(server);
    if (hooks.rawHandler === null) throw new Error('expected watchFsEvents handler');
    if (hooks.closeListener === null)
      throw new Error('expected httpServer close listener');

    // Load + transform pair, transform-only module (external load hook), virtual module ignored.
    await plugin.load('\0virtual:ignore-me');
    await plugin.load(`${fileA}?t=123`);
    await plugin.transform('code', `${fileA}?t=123`);
    await plugin.load(fileB);
    await plugin.transform('code', fileTransformOnly);
    await plugin.load(fileUntransformed);

    // Normal HMR transform refreshes transform-only module mtime without needing load().
    const t2 = new Date(1_700_000_002_000);
    await writeFile(fileTransformOnly, 'export const v = 2;\n');
    await utimes(fileTransformOnly, t2, t2);
    await plugin.transform('code2', fileTransformOnly);

    // Edit fileA and fileUntransformed on disk; leave fileB and fileTransformOnly at recorded mtime.
    const t3 = new Date(1_700_000_005_000);
    await writeFile(fileA, 'export const v = 2;\n');
    await utimes(fileA, t3, t3);
    await writeFile(fileUntransformed, 'export const v = 2;\n');
    await utimes(fileUntransformed, t3, t3);

    // Negative controls: non-drop flag and unrelated directory emit nothing.
    hooks.rawHandler(srcDir, 0x00000100);
    hooks.rawHandler(otherDir, FSEVENT_FLAG_MUST_SCAN_SUBDIRS);
    await plugin.flush();
    expect(emitted).toEqual([]);

    // Positive control: symlinked eventPath resolves to srcDir and emits ONLY fileA!
    hooks.rawHandler(srcLink, FSEVENT_FLAG_MUST_SCAN_SUBDIRS);
    await plugin.flush();
    expect(emitted).toEqual([fileA]);

    // Idempotency: repeat drop without further edit emits nothing.
    hooks.rawHandler(srcDir, FSEVENT_FLAG_MUST_SCAN_SUBDIRS);
    await plugin.flush();
    expect(emitted).toEqual([fileA]);

    // KernelDropped fullScan catches fileB and fileTransformOnly after another edit.
    const t4 = new Date(1_700_000_010_000);
    await writeFile(fileB, 'export const v = 3;\n');
    await utimes(fileB, t4, t4);
    await writeFile(fileTransformOnly, 'export const v = 3;\n');
    await utimes(fileTransformOnly, t4, t4);
    hooks.rawHandler(otherDir, FSEVENT_FLAG_KERNEL_DROPPED);
    await plugin.flush();
    expect(emitted).toEqual([fileA, fileB, fileTransformOnly]);

    // Errors inside reconciliation are logged instead of becoming unhandled rejections.
    failNextStat = true;
    hooks.rawHandler(srcDir, FSEVENT_FLAG_USER_DROPPED);
    await plugin.flush();
    expect(logs.some((line) => line.includes('simulated stat EIO'))).toBe(true);

    // Closing server stops subscription idempotently and drops arriving afterward never emit.
    hooks.closeListener();
    await plugin.closeBundle();
    expect(stoppedCount).toBe(1);
    const t5 = new Date(1_700_000_020_000);
    await writeFile(fileA, 'export const v = 99;\n');
    await utimes(fileA, t5, t5);
    hooks.rawHandler(srcDir, FSEVENT_FLAG_USER_DROPPED);
    await plugin.flush();
    expect(emitted).toEqual([fileA, fileB, fileTransformOnly]);

    // Darwin without fsevents installed logs clear inactive warning instead of crashing.
    const darwinLogs: string[] = [];
    const darwinPlugin = createViteMissedEventsPlugin({
      platform: 'darwin',
      log: (line) => darwinLogs.push(line),
    });
    await darwinPlugin.configureServer(server);
    expect(darwinLogs.some((line) => line.includes('fsevents module not found'))).toBe(
      true,
    );
  });
});
