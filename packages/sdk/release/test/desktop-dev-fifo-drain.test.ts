import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import { isDesktopDevError } from '../src/desktop-dev/errors.ts';
import { openLogFifo, openLogFifoWriter } from '../src/desktop-dev/log-fifo.ts';
import { startDesktopDevOwner } from '../src/desktop-dev/owner.ts';
import {
  parseLsofCwdByPid,
  retireDesktopDevGroup,
} from '../src/desktop-dev/process-group.ts';

const tempRoot = temporaryRoots();

function makeStack(root: string, appCommand: readonly [string, ...string[]]) {
  return defineDesktopDevStack({
    repositoryRoot: root,
    logDirectory: path.join(root, 'logs'),
    appDataDirectory: path.join(root, 'data'),
    viteUrl: 'http://127.0.0.1:5173',
    viteCommand: ['bun', 'vite'],
    appCommand,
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
  });
}

describe('batched lsof cwd lookup in retireDesktopDevGroup', () => {
  test('parseLsofCwdByPid maps only fcwd paths per pid and ignores non-cwd descriptors', () => {
    const sample = [
      'p101',
      'ftxt',
      'n/usr/bin/bun',
      'fcwd',
      'n/workspace/my repo/app',
      'f0',
      'n/dev/null',
      'p202',
      'fmem',
      'n/lib/libc.so',
      'p303',
      'fcwd',
      'n/workspace/other',
      'n/should/be/ignored/without/fcwd',
    ].join('\n');
    const parsed = parseLsofCwdByPid(sample);
    expect([...parsed.entries()]).toEqual([
      [101, '/workspace/my repo/app'],
      [303, '/workspace/other'],
    ]);
  });

  test('retireDesktopDevGroup uses one batched lsof call, parses stdout even on exitCode 1, and fails closed on live pids missing cwd', async () => {
    const root = await tempRoot('desktop-dev-batched-lsof-');
    const binDir = path.join(root, 'fake-bin');
    const lsofCallsFile = path.join(root, 'lsof-calls.log');
    const groupFile = path.join(root, 'group.json');
    await mkdir(binDir, { recursive: true });
    await writeFile(groupFile, JSON.stringify({ owner: 999_991, pid: 7000 }));

    // Shim `lsof` exits 1 (like macOS/Linux when one PID in the batch already exited)
    // while still printing valid `fcwd` for living PID 7001!
    const lsofShim = path.join(binDir, 'lsof');
    await writeFile(
      lsofShim,
      [
        '#!/bin/bash',
        `echo "$*" >> ${JSON.stringify(lsofCallsFile)}`,
        'printf "p7001\\nftxt\\n/bin/sh\\nfcwd\\nn%s\\n" "$TEST_LIVE_CWD"',
        'exit 1',
      ].join('\n'),
    );
    await chmod(lsofShim, 0o755);

    const signals: string[] = [];
    let signaled = false;
    await retireDesktopDevGroup(groupFile, root, {
      ownerCommandMatcher: /owner/,
      env: {
        PATH: `${binDir}:${Bun.env.PATH ?? ''}`,
        TEST_LIVE_CWD: path.join(root, 'packages/app'),
      },
      ports: {
        ownerExists: () => false,
        groupMembers: async () => (signaled ? [] : [7001, 7002]),
        isGone: async (pid) => pid === 7002,
        signalGroup: (pgid, sig) => {
          signals.push(`${sig}:${pgid}`);
          signaled = true;
        },
        sleep: async () => undefined,
      },
    });

    expect(signals).toEqual(['SIGTERM:7000']);
    const calls = (await readFile(lsofCallsFile, 'utf8')).trim().split('\n');
    // Strictly ONE batched lsof call for both PIDs (not two sequential calls)!
    expect(calls).toEqual(['-a -p 7001,7002 -d cwd -Fpfn']);

    // Negative control: if PID 7002 is still alive (isGone === false) and absent from batched stdout -> refuse!
    await writeFile(groupFile, JSON.stringify({ owner: 999_991, pid: 7000 }));
    let unprovenErr: unknown = null;
    try {
      await retireDesktopDevGroup(groupFile, root, {
        ownerCommandMatcher: /owner/,
        env: {
          PATH: `${binDir}:${Bun.env.PATH ?? ''}`,
          TEST_LIVE_CWD: path.join(root, 'packages/app'),
        },
        ports: {
          ownerExists: () => false,
          groupMembers: async () => [7001, 7002],
          isGone: async () => false,
          signalGroup: () => undefined,
          sleep: async () => undefined,
        },
      });
    } catch (error) {
      unprovenErr = error;
    }
    expect(isDesktopDevError(unprovenErr, 'DEV_GROUP_OWNERSHIP_UNPROVEN')).toBe(true);
  });
});

describe('openLogFifo drainAndStop and fast-ending owner group log preservation', () => {
  test('drainAndStop reads buffered FIFO lines, respects maxMs ceiling, and allows a child process to exit cleanly without process.exit', async () => {
    const root = await tempRoot('desktop-dev-fifo-drain-');
    const fifoPath = path.join(root, 'drain.pipe');
    const received: string[] = [];
    const handle = await openLogFifo(
      fifoPath,
      (bytes) => received.push(Buffer.from(bytes).toString('utf8')),
      () => undefined,
    );
    const writer = await openLogFifoWriter(fifoPath);
    try {
      expect(writer.writeLine('buffered-line-1')).toBe(true);
      expect(writer.writeLine('buffered-line-2')).toBe(true);
      expect(writer.writeLine('buffered-line-3')).toBe(true);
      await handle.drainAndStop({ quietMs: 40, maxMs: 250 });
      const merged = received.join('');
      expect(merged).toContain('buffered-line-1');
      expect(merged).toContain('buffered-line-2');
      expect(merged).toContain('buffered-line-3');
    } finally {
      writer.close();
      handle.stop();
    }

    // Negative control: calling synchronous stop() immediately after writing drops unread bytes
    // before the async ReadStream delivers them, whereas drainAndStop delivers all 3 lines.
    const dropFifo = path.join(root, 'drop.pipe');
    const droppedChunks: string[] = [];
    const dropHandle = await openLogFifo(
      dropFifo,
      (bytes) => droppedChunks.push(Buffer.from(bytes).toString('utf8')),
      () => undefined,
    );
    const dropWriter = await openLogFifoWriter(dropFifo);
    try {
      expect(dropWriter.writeLine('lost-1')).toBe(true);
      expect(dropWriter.writeLine('lost-2')).toBe(true);
      dropHandle.stop();
      expect(droppedChunks.join('')).toBe('');
    } finally {
      dropWriter.close();
      dropHandle.stop();
    }

    // Hard ceiling test: continuous writes cannot delay drainAndStop past maxMs.
    const busyFifo = path.join(root, 'busy.pipe');
    const busyHandle = await openLogFifo(
      busyFifo,
      () => undefined,
      () => undefined,
    );
    const busyWriter = await openLogFifoWriter(busyFifo);
    const feeder = setInterval(() => {
      busyWriter.writeLine('burst-chunk');
    }, 10);
    const started = performance.now();
    try {
      await busyHandle.drainAndStop({ quietMs: 80, maxMs: 120 });
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      clearInterval(feeder);
      busyWriter.close();
      busyHandle.stop();
    }

    // Natural exit check: subprocess opens FIFO, drains, and exits WITHOUT calling process.exit().
    const desktopDevIndex = path.resolve(import.meta.dir, '../src/desktop-dev/index.ts');
    const exitScript = path.join(root, 'natural-exit.ts');
    const naturalFifo = path.join(root, 'natural.pipe');
    const outFile = path.join(root, 'natural-out.txt');
    await writeFile(
      exitScript,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { openLogFifo, openLogFifoWriter } from ${JSON.stringify(desktopDevIndex)};`,
        'const chunks: string[] = [];',
        `const handle = await openLogFifo(${JSON.stringify(naturalFifo)}, (b) => chunks.push(Buffer.from(b).toString('utf8')), () => undefined);`,
        `const writer = await openLogFifoWriter(${JSON.stringify(naturalFifo)});`,
        `writer.writeLine('natural-line-1');`,
        `writer.writeLine('natural-line-2');`,
        'writer.close();',
        'await handle.drainAndStop({ quietMs: 40, maxMs: 250 });',
        `writeFileSync(${JSON.stringify(outFile)}, chunks.join(''));`,
      ].join('\n'),
    );
    const childOutcome = await runProcess([process.execPath, exitScript], root, {
      timeoutMs: 5_000,
    });
    expect(childOutcome.exitCode).toBe(0);
    const naturalOut = await readFile(outFile, 'utf8');
    expect(naturalOut).toContain('natural-line-1');
    expect(naturalOut).toContain('natural-line-2');
  });

  test('startDesktopDevOwner delivers all 3 runner shutdown lines written to the FIFO during a fast (< 1 s) group stop', async () => {
    const root = await tempRoot('desktop-dev-fast-stop-');
    const readyFile = path.join(root, 'runner-up');
    const stack = makeStack(root, [
      'bash',
      '-c',
      [
        `fifo="$${'DEVKIT_DESKTOP_DEV_NATIVE_LOG'}"`,
        'on_term() {',
        `  printf '[dev-bundle] ending\\n' > "$fifo"`,
        `  printf 'restart-gate: sealed\\n' > "$fifo"`,
        `  printf '[dev-bundle] pid 42 ended after SIGTERM\\n' > "$fifo"`,
        '  exit 0',
        '}',
        'trap on_term TERM',
        `printf 'runner up\\n' > "$fifo"`,
        `touch ${JSON.stringify(readyFile)}`,
        'sleep 30 &',
        'wait',
      ].join('\n'),
    ]);

    const owner = await startDesktopDevOwner(stack, {
      installSignalHandlers: false,
      drainTimeoutMs: 5_000,
      gateProbes: {
        appRunning: () => false,
        activeWork: () => [],
        seal: () => undefined,
        lift: () => undefined,
      },
    });
    await until(() => Bun.file(readyFile).exists());
    await until(async () =>
      (await readFile(stack.logFile, 'utf8').catch(() => '')).includes('runner up'),
    );

    const stopStarted = performance.now();
    owner.stop('fast-stop-test');
    expect(await owner.done).toBe(0);
    expect(performance.now() - stopStarted).toBeLessThan(2_000);

    const logContent = await readFile(stack.logFile, 'utf8');
    expect(logContent).toContain('[dev-bundle] ending');
    expect(logContent).toContain('restart-gate: sealed');
    expect(logContent).toContain('[dev-bundle] pid 42 ended after SIGTERM');
  });
});
