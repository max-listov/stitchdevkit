import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  bundleOfExecutable,
  listAppProcessesByBundleId,
  listProcessTable,
  parseProcessTable,
} from '../src/desktop-dev/app-process.ts';
import { defineDesktopDevStack } from '../src/desktop-dev/contract.ts';
import { readDevFacts } from '../src/desktop-dev/events.ts';
import { startDesktopDevOwner } from '../src/desktop-dev/owner.ts';
import { endProcessGroup, groupGone } from '../src/desktop-dev/process-group.ts';

const tempRoot = temporaryRoots();

function makeOwnerStack(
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

describe('owner.ts and app-process.ts', () => {
  test('startDesktopDevOwner merges child output + FIFO into DevLogWriter, records facts, watches lockfile, and drains group on stop', async () => {
    const root = await tempRoot('desktop-dev-owner-');
    const lockFile = path.join(root, 'bun.lock');
    await writeFile(lockFile, 'lock-v1\n');
    const stack = makeOwnerStack(root, { lockfiles: [lockFile] });

    const owner = await startDesktopDevOwner(stack, {
      installSignalHandlers: false,
      lockfileIntervalMs: 30,
      lockfileSettleMs: 60,
      drainTimeoutMs: 10_000,
      gateProbes: {
        appRunning: () => false,
        activeWork: () => [],
        seal: () => undefined,
        lift: () => undefined,
      },
    });

    expect(owner.pid).toBeDefined();
    await until(async () => {
      const text = await readFile(stack.logFile, 'utf8').catch(() => '');
      return text.includes('owner-child-stdout') && text.includes('owner-child-stderr');
    });

    // Write directly to native FIFO and confirm it merges into the same log file.
    await writeFile(stack.nativeLogFifo, 'native-fifo-line\n');
    await until(async () =>
      (await readFile(stack.logFile, 'utf8')).includes('native-fifo-line'),
    );

    // Mutate lockfile -> owner passes restart gate and drains its group cleanly!
    await writeFile(lockFile, 'lock-v2-updated\n');
    const exitCode = await owner.done;
    expect(exitCode).toBe(0);
    expect(await Bun.file(stack.groupFile).exists()).toBe(false);

    const logContent = await readFile(stack.logFile, 'utf8');
    expect(logContent).toContain('bun.lock changed');
    const eventFiles = await Bun.file(
      path.join(
        stack.eventsDirectory,
        `dev-${new Date().toISOString().slice(0, 10)}.jsonl`,
      ),
    ).text();
    const { facts } = readDevFacts(eventFiles.split('\n'));
    expect(facts.map((fact) => fact.code)).toEqual([
      'DEV_STACK_STARTED',
      'DEV_STACK_STOPPED',
    ]);
  });

  test('startDesktopDevOwner aborts an in-flight lockfile gate wait on stop and re-arms watching after a gate timeout', async () => {
    // 1. Stopping an owner while a lockfile restart waits on the gate aborts cleanly without EBADF and lifts the seal.
    const rootAbort = await tempRoot('desktop-dev-owner-abort-');
    const lockFileAbort = path.join(rootAbort, 'bun.lock');
    await writeFile(lockFileAbort, 'v1\n');
    const stackAbort = makeOwnerStack(rootAbort, { lockfiles: [lockFileAbort] });
    const liftedHolders: number[] = [];
    let activeChecks = 0;
    const ownerAbort = await startDesktopDevOwner(stackAbort, {
      installSignalHandlers: false,
      lockfileIntervalMs: 25,
      lockfileSettleMs: 50,
      restartWaitMs: 60_000,
      drainTimeoutMs: 10_000,
      gateProbes: {
        appRunning: () => true,
        activeWork: () => {
          activeChecks += 1;
          return ['busy-job'];
        },
        seal: () => undefined,
        lift: (holder) => {
          liftedHolders.push(holder);
        },
      },
    });
    await writeFile(lockFileAbort, 'v2\n');
    await until(() => activeChecks >= 1, 5_000);
    ownerAbort.stop('test-abort');
    expect(await ownerAbort.done).toBe(0);
    expect(liftedHolders).toContain(process.pid);

    // 2. After a lockfile restart times out on an active gate, a subsequent lockfile change once idle still triggers restart!
    const rootRetry = await tempRoot('desktop-dev-owner-retry-');
    const lockFileRetry = path.join(rootRetry, 'bun.lock');
    await writeFile(lockFileRetry, 'v1\n');
    const stackRetry = makeOwnerStack(rootRetry, { lockfiles: [lockFileRetry] });
    let busy = true;
    const ownerRetry = await startDesktopDevOwner(stackRetry, {
      installSignalHandlers: false,
      lockfileIntervalMs: 25,
      lockfileSettleMs: 50,
      restartWaitMs: 0,
      drainTimeoutMs: 10_000,
      gateProbes: {
        appRunning: () => true,
        activeWork: () => (busy ? ['busy-job'] : []),
        seal: () => undefined,
        lift: () => undefined,
      },
    });
    await writeFile(lockFileRetry, 'v2-while-busy\n');
    await until(
      async () =>
        (await readFile(stackRetry.logFile, 'utf8').catch(() => '')).includes(
          'the stack keeps running',
        ),
      5_000,
    );
    busy = false;
    await writeFile(lockFileRetry, 'v3-once-idle\n');
    expect(await ownerRetry.done).toBe(0);
  });

  test('a group that takes SIGTERM and stays is ended all the same', async () => {
    const root = await tempRoot('desktop-dev-group-end-');
    const ready = path.join(root, 'ready');
    const child = spawnUnderTest(
      ['bash', '-c', `trap '' TERM; echo > ${JSON.stringify(ready)}; sleep 600 & wait`],
      { cwd: root },
    );
    await until(() => Bun.file(ready).exists());
    expect(await endProcessGroup(child.pid, { graceMs: 200 })).toBe(true);
    expect(await groupGone(child.pid)).toBe(true);
    await child.exited;
    /* One that is not there is gone already. */
    expect(await endProcessGroup(child.pid, { graceMs: 200 })).toBe(true);
  });

  test('startDesktopDevOwner rolls back child, group file, and signal listeners on init failure, handles spawn ENOENT, and preserves natural exit code racing with lockfile restart', async () => {
    // 1. Init failure after spawn/group-file/signal-handlers rolls back every acquired resource.
    const rootRollback = await tempRoot('desktop-dev-owner-rollback-');
    const lockAsDir = path.join(rootRollback, 'bun.lock-dir');
    await mkdir(lockAsDir, { recursive: true });
    const pidFile = path.join(rootRollback, 'spawned.pid');
    const rollbackStack = makeOwnerStack(rootRollback, {
      appCommand: [
        'bash',
        '-c',
        `echo "$$" > ${JSON.stringify(pidFile)}; sleep 30 & wait`,
      ],
      lockfiles: [lockAsDir],
    });
    const beforeListeners = {
      SIGINT: process.listenerCount('SIGINT'),
      SIGTERM: process.listenerCount('SIGTERM'),
      SIGHUP: process.listenerCount('SIGHUP'),
    };
    await expect(
      startDesktopDevOwner(rollbackStack, { installSignalHandlers: true }),
    ).rejects.toThrow();
    expect(process.listenerCount('SIGINT')).toBe(beforeListeners.SIGINT);
    expect(process.listenerCount('SIGTERM')).toBe(beforeListeners.SIGTERM);
    expect(process.listenerCount('SIGHUP')).toBe(beforeListeners.SIGHUP);
    expect(await Bun.file(rollbackStack.groupFile).exists()).toBe(false);
    if (await Bun.file(pidFile).exists()) {
      const spawnedPid = Number((await readFile(pidFile, 'utf8')).trim());
      if (Number.isInteger(spawnedPid) && spawnedPid > 0) {
        /* The rollback waits for it: when the start has failed, the group is gone. */
        expect(await groupGone(spawnedPid)).toBe(true);
      }
    }

    // 2. Spawn ENOENT is caught immediately without unhandled 'error' and resolves done to 1.
    const rootEnoent = await tempRoot('desktop-dev-owner-enoent-');
    const enoentLock = path.join(rootEnoent, 'bun.lock');
    await writeFile(enoentLock, 'v1\n');
    const enoentStack = makeOwnerStack(rootEnoent, {
      appCommand: [path.join(rootEnoent, 'nonexistent-binary-executable')],
      lockfiles: [enoentLock],
    });
    const enoentOwner = await startDesktopDevOwner(enoentStack, {
      installSignalHandlers: false,
      lockfileIntervalMs: 50,
      lockfileSettleMs: 50,
    });
    expect(await enoentOwner.done).toBe(1);
    expect(await readFile(enoentStack.logFile, 'utf8')).toContain('spawn failed:');

    // 3. Natural child exit racing with lockfile restart preserves natural exit code and lifts seal.
    const rootRace = await tempRoot('desktop-dev-owner-race-');
    const raceLock = path.join(rootRace, 'bun.lock');
    const exitTrigger = path.join(rootRace, 'exit-now');
    await writeFile(raceLock, 'v1\n');
    const raceStack = makeOwnerStack(rootRace, {
      appCommand: [
        'bash',
        '-c',
        `while [ ! -f ${JSON.stringify(exitTrigger)} ]; do sleep 0.02; done; exit 42`,
      ],
      lockfiles: [raceLock],
    });
    const activeWorkDeferred = Promise.withResolvers<readonly string[]>();
    let activeWorkEntered = false;
    const liftedHolders: number[] = [];
    const raceOwner = await startDesktopDevOwner(raceStack, {
      installSignalHandlers: false,
      lockfileIntervalMs: 25,
      lockfileSettleMs: 50,
      restartWaitMs: 10_000,
      drainTimeoutMs: 10_000,
      gateProbes: {
        appRunning: () => true,
        activeWork: () => {
          activeWorkEntered = true;
          return activeWorkDeferred.promise;
        },
        seal: () => undefined,
        lift: (holder) => {
          liftedHolders.push(holder);
        },
      },
    });
    await writeFile(raceLock, 'v2\n');
    await until(() => activeWorkEntered, 5_000);
    await writeFile(exitTrigger, 'go');
    await until(async () =>
      (await readFile(raceStack.logFile, 'utf8').catch(() => '')).includes(
        'leader exited code=42',
      ),
    );
    activeWorkDeferred.resolve([]);
    expect(await raceOwner.done).toBe(42);
    expect(liftedHolders).toContain(process.pid);
    const raceEventsText = await Bun.file(
      path.join(
        raceStack.eventsDirectory,
        `dev-${new Date().toISOString().slice(0, 10)}.jsonl`,
      ),
    ).text();
    const stopFact = readDevFacts(raceEventsText.split('\n')).facts.find(
      (fact) => fact.code === 'DEV_STACK_STOPPED',
    );
    expect(stopFact?.reason).toContain('leader exited code=42');
  });

  test('app-process helpers parse bundle paths, process tables, and cache Info.plist lookups per bundle', async () => {
    expect(bundleOfExecutable('/Applications/Studio.app/Contents/MacOS/Studio')).toBe(
      '/Applications/Studio.app',
    );
    expect(bundleOfExecutable('/usr/bin/bun')).toBeNull();
    expect(parseProcessTable('  42  1  42 /usr/bin/bun run dev\n')).toEqual([
      { pid: 42, ppid: 1, pgid: 42, command: '/usr/bin/bun run dev' },
    ]);
    expect((await listProcessTable()).some((row) => row.pid === process.pid)).toBe(true);

    let plistReads = 0;
    const matched = await listAppProcessesByBundleId('com.example.studio.dev', {
      listComm: async () => [
        { pid: 10, executable: '/tmp/Studio Dev.app/Contents/MacOS/Studio Dev' },
        { pid: 11, executable: '/tmp/Studio Dev.app/Contents/MacOS/helper' },
        { pid: 12, executable: '/tmp/Other.app/Contents/MacOS/Other' },
        { pid: 13, executable: '/usr/bin/node' },
      ],
      readBundleId: async (bundlePath) => {
        plistReads += 1;
        return bundlePath.endsWith('Studio Dev.app')
          ? 'com.example.studio.dev'
          : 'com.example.other';
      },
    });
    expect(plistReads).toBe(2); // Studio Dev.app read once for both pids 10 & 11
    expect(matched.map((entry) => entry.pid)).toEqual([10, 11]);

    // Exercise default listPidAndComm + plutil-backed readBundleIdentifier with a real Info.plist and PATH shim.
    const root = await tempRoot('desktop-dev-app-proc-');
    const fakeBundle = path.join(root, 'Demo.app');
    await mkdir(path.join(fakeBundle, 'Contents'), { recursive: true });
    await writeFile(
      path.join(fakeBundle, 'Contents', 'Info.plist'),
      '<plist><dict><key>CFBundleIdentifier</key><string>com.example.demo</string></dict></plist>',
    );
    const binDir = path.join(root, 'bin');
    await mkdir(binDir, { recursive: true });
    const plutilShim = path.join(binDir, 'plutil');
    await writeFile(plutilShim, '#!/bin/bash\necho "com.example.demo"\n');
    await chmod(plutilShim, 0o755);
    const shimEnv = { ...Bun.env, PATH: `${binDir}:${Bun.env.PATH ?? ''}` };
    const matchedWithShim = await listAppProcessesByBundleId('com.example.demo', {
      env: shimEnv,
      listComm: async () => [
        { pid: 77, executable: path.join(fakeBundle, 'Contents/MacOS/Demo') },
      ],
    });
    expect(matchedWithShim).toHaveLength(1);
    // Also exercise real `ps -axww -o pid=,comm=` path (returns empty for synthetic bundleId on Linux).
    expect(
      await listAppProcessesByBundleId('com.example.nonexistent-test-bundle'),
    ).toEqual([]);
  });
});
