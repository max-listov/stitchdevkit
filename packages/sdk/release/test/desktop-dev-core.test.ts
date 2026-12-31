import { describe, expect, test } from 'bun:test';
import { closeSync, constants, openSync, writeSync } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { isProcessRunning } from 'stitchkit/process';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { FileChangedWhileHashingError } from '../../src/file-sha256.ts';
import { errnoCodeOf } from '../../src/os-errno.ts';
import {
  type DesktopDevStackInput,
  defineDesktopDevStack,
} from '../src/desktop-dev/contract.ts';
import { DesktopDevError, isDesktopDevError } from '../src/desktop-dev/errors.ts';
import { createDevEventJournal, readDevFacts } from '../src/desktop-dev/events.ts';
import {
  checkLockfileChanged,
  readLockfileState,
  watchLockfiles,
} from '../src/desktop-dev/lockfile-watch.ts';
import { openLogFifo } from '../src/desktop-dev/log-fifo.ts';
import { createLogFramer, DevLogWriter } from '../src/desktop-dev/log-writer.ts';
import { readDevOverlayUrl } from '../src/desktop-dev/readiness.ts';
import {
  findSocketListener,
  inspectSingleInstance,
  parseSocketListenerFromLsof,
  singleInstanceSocketPath,
} from '../src/desktop-dev/single-instance.ts';
import {
  buildDesktopDevStackEnv,
  DEFAULT_DEV_APP_LOG_LEVEL,
  DEFAULT_NATIVE_LOG_ENV_VAR,
} from '../src/desktop-dev/stack-env.ts';

const tempRoot = temporaryRoots();

describe('contract and errors', () => {
  test('defineDesktopDevStack validates paths, normalizes defaults, and refuses invalid input', async () => {
    const root = await tempRoot('desktop-dev-contract-');
    const stack = defineDesktopDevStack({
      repositoryRoot: root,
      logDirectory: path.join(root, 'logs'),
      appDataDirectory: path.join(root, 'data'),
      viteUrl: 'http://127.0.0.1:5173',
      viteCommand: ['bun', 'run', 'vite'],
      appCommand: ['bun', 'run', 'dev'],
      bundleId: 'com.example.studio.dev',
      binaryName: 'studio-app',
      productName: 'Studio Dev',
      ownerCommandMatcher: /\/owner\.ts$/u,
      restartGate: { sealDirectory: path.join(root, 'data', 'restart-seals') },
      manager: {
        kind: 'launchd',
        label: 'com.example.studio.dev',
        plistPath: path.join(root, 'com.example.studio.dev.plist'),
      },
    });

    expect(stack.nativeLogEnvVar).toBe(DEFAULT_NATIVE_LOG_ENV_VAR);
    expect(stack.appLogLevel).toBe(DEFAULT_DEV_APP_LOG_LEVEL);
    expect(stack.executableName).toBe('Studio Dev');
    expect(stack.signingIdentity).toBe('-');
    expect(stack.minimumSystemVersion).toBe('14.0');
    expect(stack.singleInstanceSocketPath).toBe('/tmp/com_example_studio_dev_si.sock');
    expect(stack.eventsDirectory).toBe(path.join(root, 'logs', 'events'));
    expect(stack.logFile).toBe(path.join(root, 'logs', 'desktop-dev.log'));
    expect(stack.groupFile).toBe(path.join(root, 'logs', 'desktop-dev-group.json'));
    expect(stack.nativeLogFifo).toBe(path.join(root, 'logs', 'desktop-dev-native.pipe'));

    expect(() =>
      defineDesktopDevStack({
        repositoryRoot: 'relative/path',
        logDirectory: path.join(root, 'logs'),
        appDataDirectory: path.join(root, 'data'),
        viteCommand: ['vite'],
        appCommand: ['app'],
        bundleId: 'com.example.studio.dev',
        binaryName: 'studio-app',
        productName: 'Studio Dev',
        ownerCommandMatcher: (cmd) => cmd.includes('owner'),
        restartGate: { sealDirectory: path.join(root, 'seals') },
        manager: {
          kind: 'launchd',
          label: 'com.example.studio.dev',
          plistPath: path.join(root, 'studio.plist'),
        },
      }),
    ).toThrow(DesktopDevError);
  });

  test('isDesktopDevError and errnoCodeOf classify typed errors without reading messages', () => {
    const err = new DesktopDevError('DEV_RESTART_WORK_ACTIVE', 'work running', {
      activeWork: ['job-1'],
    });
    expect(isDesktopDevError(err)).toBe(true);
    expect(isDesktopDevError(err, 'DEV_RESTART_WORK_ACTIVE')).toBe(true);
    expect(isDesktopDevError(err, 'DEV_NOT_READY')).toBe(false);
    expect(isDesktopDevError(new Error('other'))).toBe(false);
    expect(err.activeWork).toEqual(['job-1']);

    const posix = Object.assign(new Error('gone'), { code: 'ESRCH' });
    expect(errnoCodeOf(posix)).toBe('ESRCH');
    expect(errnoCodeOf(new Error('plain'))).toBeUndefined();
    expect(errnoCodeOf('not-an-error')).toBeUndefined();

    for (const invalidPid of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(isProcessRunning(invalidPid)).toBe(false);
    }
  });

  test('defineDesktopDevStack rejects path traversal names, non-HTTP URLs, and invalid runtime field types', async () => {
    const root = await tempRoot('desktop-dev-contract-invalid-');
    const baseInput: DesktopDevStackInput = {
      repositoryRoot: root,
      logDirectory: path.join(root, 'logs'),
      appDataDirectory: path.join(root, 'data'),
      viteUrl: 'http://127.0.0.1:5173',
      viteCommand: ['bun', 'run', 'vite'],
      appCommand: ['bun', 'run', 'dev'],
      bundleId: 'com.example.studio.dev',
      binaryName: 'studio-app',
      productName: 'Studio Dev',
      ownerCommandMatcher: /\/owner\.ts$/u,
      restartGate: { sealDirectory: path.join(root, 'data', 'restart-seals') },
      manager: {
        kind: 'launchd',
        label: 'com.example.studio.dev',
        plistPath: path.join(root, 'com.example.studio.dev.plist'),
      },
    };
    const expectConfigInvalid = (raw: Record<string, unknown>): void => {
      let caught: unknown = null;
      try {
        Reflect.apply(defineDesktopDevStack, undefined, [raw]);
      } catch (error) {
        caught = error;
      }
      expect(isDesktopDevError(caught, 'DEV_STACK_CONFIG_INVALID')).toBe(true);
    };

    for (const badSegment of ['.', '..', '../escape', 'a/b', 'a\\b', 'a\0b']) {
      expectConfigInvalid({ ...baseInput, logFileName: badSegment });
      expectConfigInvalid({ ...baseInput, groupFileName: badSegment });
      expectConfigInvalid({ ...baseInput, nativeLogFifoName: badSegment });
      expectConfigInvalid({ ...baseInput, productName: badSegment });
      expectConfigInvalid({ ...baseInput, executableName: badSegment });
      expectConfigInvalid({ ...baseInput, binaryName: badSegment });
      expectConfigInvalid({ ...baseInput, bundleId: badSegment });
      expectConfigInvalid({
        ...baseInput,
        extraBinaries: [
          { sourcePath: path.join(root, 'helper'), bundleName: badSegment },
        ],
      });
      expectConfigInvalid({
        ...baseInput,
        manager: { ...baseInput.manager, dumpBackupSuffix: badSegment },
      });
    }

    for (const badUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://127.0.0.1/',
    ]) {
      expectConfigInvalid({ ...baseInput, viteUrl: badUrl });
    }
    expectConfigInvalid({ ...baseInput, viteUrl: 12345 });
    expectConfigInvalid({ ...baseInput, viteUrl: null });
    expectConfigInvalid({ ...baseInput, restartGate: null });
    expectConfigInvalid({ ...baseInput, restartGate: 'not-an-object' });
    expectConfigInvalid({
      ...baseInput,
      restartGate: { sealDirectory: path.join(root, 'seals'), activeWork: 'bad' },
    });

    expectConfigInvalid({
      ...baseInput,
      extraBinaries: [
        {
          sourcePath: path.join(root, 'helper'),
          bundleName: 'helper',
          entitlementsPath: 'relative/entitlements.plist',
        },
      ],
    });
    expectConfigInvalid({
      ...baseInput,
      extraBinaries: [
        {
          sourcePath: path.join(root, 'helper'),
          bundleName: 'helper',
          hardenedRuntime: 'yes',
        },
      ],
    });
    const withExtraSigning = defineDesktopDevStack({
      ...baseInput,
      extraBinaries: [
        {
          sourcePath: path.join(root, 'helper'),
          bundleName: 'helper',
          entitlementsPath: path.join(root, 'helper-entitlements.plist'),
          hardenedRuntime: true,
        },
      ],
    });
    expect(withExtraSigning.extraBinaries).toEqual([
      {
        sourcePath: path.join(root, 'helper'),
        bundleName: 'helper',
        entitlementsPath: path.join(root, 'helper-entitlements.plist'),
        hardenedRuntime: true,
      },
    ]);

    const overlayFile = path.join(root, 'overlay.json');
    await writeFile(
      overlayFile,
      JSON.stringify({ build: { devUrl: 'file:///tmp/app' } }),
    );
    await expect(readDevOverlayUrl(overlayFile)).rejects.toThrow('http: or https:');
    await writeFile(
      overlayFile,
      JSON.stringify({ build: { devUrl: 'https://127.0.0.1:5173' } }),
    );
    expect(await readDevOverlayUrl(overlayFile)).toBe('https://127.0.0.1:5173');
  });
});

describe('stack environment', () => {
  test('buildDesktopDevStackEnv strips Bun inspector vars, sets native log and RUST_LOG', () => {
    const env = buildDesktopDevStackEnv(
      {
        PATH: '/usr/bin',
        RUST_LOG: 'warn',
        BUN_INSPECT: '1',
        BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9999',
        BUN_INSPECT_NOTIFY: '1',
        BUN_INSPECT_PRELOAD: '/tmp/preload.js',
        UNSET_KEY: undefined,
      },
      {
        nativeLogPath: '/Users/example-user/logs/native.pipe',
        extra: { CUSTOM_ORIGIN: 'http://127.0.0.1:4000' },
      },
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      RUST_LOG: 'info',
      DEVKIT_DESKTOP_DEV_NATIVE_LOG: '/Users/example-user/logs/native.pipe',
      CUSTOM_ORIGIN: 'http://127.0.0.1:4000',
    });
  });
});

describe('events journal', () => {
  test('records valid JSONL facts, prunes files past retention, and counts invalid lines', async () => {
    const root = await tempRoot('desktop-dev-events-');
    const eventsDir = path.join(root, 'events');
    await mkdir(eventsDir, { recursive: true });
    const oldFile = path.join(eventsDir, 'dev-2026-01-01.jsonl');
    await writeFile(oldFile, '{}\n');
    const oldDate = new Date('2026-01-01T00:00:00Z');
    await utimes(oldFile, oldDate, oldDate);

    const nowDate = new Date('2026-06-15T12:00:00.000Z');
    const journal = createDevEventJournal(eventsDir, {
      now: () => nowDate,
      producerName: 'example-dev',
    });
    const first = journal.record({
      type: 'service_started',
      lineageId: 'dev:stack',
      attemptId: 'owner-1',
      attemptOrdinal: 0,
      recovery: 'none',
      stage: 'owner',
      code: 'DEV_STACK_STARTED',
      metrics: { group: 1234 },
    });
    const second = journal.record({
      type: 'stage_failed',
      lineageId: 'dev:vite',
      attemptId: 'restart-1',
      attemptOrdinal: 1,
      recovery: 'retried',
      stage: 'dev_server',
      code: 'DEV_VITE_SILENT',
      reason: 'sample captured',
      metrics: { cpuShare: 0.02 },
    });
    expect(first.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    expect(second.producer.name).toBe('example-dev');

    const files = await readdir(eventsDir);
    expect(files).toEqual(['dev-2026-06-15.jsonl']);

    const raw = await readFile(path.join(eventsDir, 'dev-2026-06-15.jsonl'), 'utf8');
    const parsed = readDevFacts([
      ...raw.split('\n'),
      'not-json',
      JSON.stringify({ schemaVersion: 2 }),
      '',
    ]);
    expect(parsed.facts).toHaveLength(2);
    expect(parsed.rejected).toBe(2);
    expect(parsed.facts[1]?.metrics.cpuShare).toBe(0.02);
  });
});

describe('log writer, framer, and FIFO', () => {
  test('DevLogWriter rotates on size and day boundaries, compresses archives, and prunes old ones', async () => {
    const root = await tempRoot('desktop-dev-log-writer-');
    const logFile = path.join(root, 'logs', 'dev.log');
    let current = new Date('2026-06-10T10:00:00.000Z');
    const writer = new DevLogWriter(logFile, {
      maxBytes: 32,
      retentionDays: 7,
      now: () => current,
    });
    writer.write('first line exceeding thirty two bytes!!\n');
    writer.write('second line triggers rotation\n');
    current = new Date('2026-06-11T10:00:00.000Z');
    writer.write('next day line\n');
    writer.close();

    const files = (await readdir(path.dirname(logFile))).sort();
    const archives = files.filter((name) => name.endsWith('.gz'));
    expect(archives).toHaveLength(2);
    const unzipped = gunzipSync(
      await readFile(path.join(path.dirname(logFile), archives[0] ?? '')),
    ).toString('utf8');
    expect(unzipped).toContain('first line exceeding');
    expect((await stat(logFile)).mode & 0o777).toBe(0o600);

    // Aging an archive past retention causes the next writer startup to prune it.
    const agedArchive = path.join(path.dirname(logFile), archives[0] ?? '');
    const past = new Date('2026-05-01T00:00:00.000Z');
    await utimes(agedArchive, past, past);
    const writer2 = new DevLogWriter(logFile, {
      retentionDays: 7,
      now: () => new Date('2026-06-12T00:00:00.000Z'),
    });
    writer2.close();
    const afterPrune = await readdir(path.dirname(logFile));
    expect(afterPrune).not.toContain(archives[0]);
  });

  test('createLogFramer preserves split UTF-8 code points and flushes pending data on close', () => {
    const lines: string[] = [];
    const framer = createLogFramer({ write: (line) => lines.push(line) });
    const full = new TextEncoder().encode('hello — world\npartial');
    // Split right in the middle of the 3-byte em-dash (bytes 6..8).
    framer.push(full.subarray(0, 7));
    framer.push(full.subarray(7));
    expect(lines).toEqual(['hello — world\n']);
    framer.close();
    expect(lines).toEqual(['hello — world\n', 'partial']);
  });

  test('openLogFifo creates a FIFO, streams writes without EOF, and refuses non-FIFO files', async () => {
    const root = await tempRoot('desktop-dev-fifo-');
    const fifoPath = path.join(root, 'native.pipe');
    const chunks: string[] = [];
    const sink = await openLogFifo(
      fifoPath,
      (bytes) => chunks.push(new TextDecoder().decode(bytes)),
      () => undefined,
    );
    try {
      await writeFile(fifoPath, 'line-one\n');
      await writeFile(fifoPath, 'line-two\n');
      await until(() => chunks.join('').includes('line-two\n'));
      expect(chunks.join('')).toContain('line-one\n');
      expect(chunks.join('')).toContain('line-two\n');
    } finally {
      sink.stop();
    }

    const regular = path.join(root, 'plain.txt');
    await writeFile(regular, 'not a fifo');
    await expect(
      openLogFifo(
        regular,
        () => undefined,
        () => undefined,
      ),
    ).rejects.toThrow(DesktopDevError);

    // Open failure wraps POSIX error as DEV_LOG_FIFO_FAILED with cause.
    let openErr: unknown = null;
    try {
      await openLogFifo(
        path.join(root, 'never-created.pipe'),
        () => undefined,
        () => undefined,
        { createFifo: async () => undefined },
      );
    } catch (error) {
      openErr = error;
    }
    expect(isDesktopDevError(openErr, 'DEV_LOG_FIFO_FAILED')).toBe(true);
    expect(openErr instanceof Error && openErr.cause !== undefined).toBe(true);

    // stop() destroys the FIFO stream, closes its fd (ENXIO on non-blocking writer), and delivers no further writes.
    const countAfterStop = chunks.length;
    await until(() => {
      try {
        const probeFd = openSync(fifoPath, constants.O_WRONLY | constants.O_NONBLOCK);
        closeSync(probeFd);
        return false;
      } catch (error) {
        return errnoCodeOf(error) === 'ENXIO';
      }
    });
    const probeRw = openSync(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      writeSync(probeRw, 'line-after-stop\n');
    } finally {
      closeSync(probeRw);
    }
    expect(chunks.length).toBe(countAfterStop);
  });
});

describe('lockfile watcher and single-instance socket', () => {
  test('lockfile change detection ignores identical bytes and fires after settle window', async () => {
    const root = await tempRoot('desktop-dev-lockfile-');
    const lock = path.join(root, 'bun.lock');
    await writeFile(lock, 'v1\n');
    const initial = await readLockfileState(lock);
    expect(initial.digest).not.toBeNull();

    // Same bytes with new mtime -> no change.
    const future = new Date(Date.now() + 5_000);
    await writeFile(lock, 'v1\n');
    await utimes(lock, future, future);
    const sameBytes = await checkLockfileChanged(initial);
    expect(sameBytes.changed).toBe(false);

    // Absent file is represented cleanly as null stamp/digest.
    const missing = await readLockfileState(absentPath(root, 'missing.lock'));
    expect(missing.stamp).toBeNull();
    expect(missing.digest).toBeNull();

    // Real watcher fires once after settleMs when bytes actually change.
    const notified: string[] = [];
    const watcher = await watchLockfiles([lock], (file) => notified.push(file), {
      settleMs: 60,
    });
    try {
      await writeFile(lock, 'v2-changed\n');
      await until(() => notified.length === 1);
      expect(notified).toEqual([lock]);
    } finally {
      watcher.stop();
    }
  });

  test('a lockfile written while it is read is asked again and not forgotten', async () => {
    const root = await tempRoot('desktop-dev-lockfile-written-');
    const lock = path.join(root, 'bun.lock');
    await writeFile(lock, 'v1\n');
    const notified: string[] = [];
    const errors: unknown[] = [];
    let refused = 0;
    const watcher = await watchLockfiles([lock], (file) => notified.push(file), {
      settleMs: 60,
      onError: (error) => errors.push(error),
      /* Every read the events of the write woke meets the writer; no event comes after them. */
      compare: async (before) => {
        const compared = await checkLockfileChanged(before);
        if (!compared.changed || refused >= 3) return compared;
        refused += 1;
        throw new FileChangedWhileHashingError(lock);
      },
    });
    try {
      await writeFile(lock, 'v2-changed\n');
      await until(() => notified.length === 1);
      expect(refused).toBe(3);
      expect(errors).toEqual([]);
    } finally {
      watcher.stop();
    }
  });

  test('single-instance socket path, lsof parsing, and live Unix socket listener lookup', async () => {
    expect(singleInstanceSocketPath('com.example.app-dev')).toBe(
      '/tmp/com_example_app_dev_si.sock',
    );
    expect(
      parseSocketListenerFromLsof(
        'p4242\nn/tmp/com_example_app_dev_si.sock type=STREAM\n',
        '/tmp/com_example_app_dev_si.sock',
      ),
    ).toBe(4242);
    expect(
      parseSocketListenerFromLsof('p4242\nn/tmp/other.sock\n', '/tmp/missing.sock'),
    ).toBeNull();

    // Real Unix domain socket on Linux proves end-to-end lsof detection and stale-socket state.
    const socketDir = await tempRoot.forSockets('si-');
    const socketPath = path.join(socketDir, 'app_si.sock');
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
    try {
      const state = await inspectSingleInstance(socketPath);
      expect(state.exists).toBe(true);
      expect(state.listener).toBe(process.pid);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Absent socket reports exists: false, listener: null.
    const absent = await inspectSingleInstance(absentPath(socketDir, 'none.sock'), {
      runLsof: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    expect(absent).toEqual({
      path: path.join(socketDir, 'none.sock'),
      exists: false,
      listener: null,
    });

    await expect(
      findSocketListener('/tmp/any.sock', {
        runLsof: async () => ({ exitCode: 2, stdout: '', stderr: 'fatal lsof failure' }),
      }),
    ).rejects.toThrow('lsof exited 2');
  });

  test('findSocketListener and inspectSingleInstance fall back to parent realpath on Darwin EOPNOTSUPP/ENOTSUP and fail closed on other errno', async () => {
    const baseDir = await tempRoot.forSockets('si-eop-');
    const realDir = path.join(baseDir, 'r');
    const linkDir = path.join(baseDir, 'l');
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, linkDir);

    const realSocketPath = path.join(realDir, 'app_si.sock');
    const linkedSocketPath = path.join(linkDir, 'app_si.sock');
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(realSocketPath, () => resolve());
    });
    try {
      const state = await inspectSingleInstance(linkedSocketPath, {
        resolveRealpath: async (target) => {
          if (target === linkedSocketPath) {
            throw Object.assign(new Error('operation not supported on socket'), {
              code: 'EOPNOTSUPP',
            });
          }
          return await realpath(target);
        },
      });
      expect(state).toEqual({
        path: linkedSocketPath,
        exists: true,
        listener: process.pid,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // ENOTSUP on macOS /tmp -> /private/tmp resolves parent directory and matches lsof entry.
    const darwinPid = await findSocketListener('/tmp/com_example_dev_si.sock', {
      runLsof: async () => ({
        exitCode: 0,
        stdout: 'p7777\nn/private/tmp/com_example_dev_si.sock type=STREAM\n',
        stderr: '',
      }),
      resolveRealpath: async (target) => {
        if (target === '/tmp/com_example_dev_si.sock') {
          throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' });
        }
        if (target === '/tmp') return '/private/tmp';
        throw new Error(`unexpected realpath target: ${target}`);
      },
    });
    expect(darwinPid).toBe(7777);

    // Negative control: unrelated errno on the socket path is never swallowed.
    await expect(
      findSocketListener('/tmp/com_example_dev_si.sock', {
        runLsof: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        resolveRealpath: async () => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        },
      }),
    ).rejects.toThrow('permission denied');

    // Negative control: unrelated errno on the parent directory after EOPNOTSUPP still throws.
    await expect(
      findSocketListener('/tmp/com_example_dev_si.sock', {
        runLsof: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        resolveRealpath: async (target) => {
          if (target === '/tmp/com_example_dev_si.sock') {
            throw Object.assign(new Error('operation not supported on socket'), {
              code: 'EOPNOTSUPP',
            });
          }
          throw Object.assign(new Error('parent permission denied'), { code: 'EACCES' });
        },
      }),
    ).rejects.toThrow('parent permission denied');
  });
});
