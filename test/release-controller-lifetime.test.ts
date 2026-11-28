import { expect, test } from 'bun:test';
import { constants } from 'node:fs';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import type { NodeRunPlace } from '../packages/sdk/release/src/node/run-place.ts';
import { readPublicationRuns } from '../packages/sdk/release/src/publication/runs-read.ts';
import { kernelFlock } from '../packages/sdk/src/kernel-flock.ts';
import type { ReleaseTransactionOutcome } from '../scripts/release-transaction/contract.ts';
import { runHostCommand } from '../scripts/release-transaction/host-command.ts';
import {
  ownReleaseLifetime,
  releaseCommandEnvironment,
} from '../scripts/release-transaction/lifetime.ts';
import {
  releaseExitStatus,
  runReleaseTransactionProcess,
} from '../scripts/release-transaction/process.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
} from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const roots = temporaryRoots();

test('a normal controller lifetime returns host results and removes its signal listeners', async () => {
  const before = process.listenerCount('SIGTERM');
  const lifetime = await ownReleaseLifetime();
  try {
    expect(
      await runHostCommand({
        argv: ['printf', 'controller-result'],
        cwd: process.cwd(),
        timeoutMs: 5000,
        signal: lifetime.signal,
      }),
    ).toBe('controller-result');
    expect(lifetime.signal.aborted).toBe(false);
    expect(lifetime.exitCode).toBeNull();
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
  } finally {
    await lifetime.close();
  }
  expect(process.listenerCount('SIGTERM')).toBe(before);
});

test('the command environment carries the actual CLI and invoking wrapper native lifetimes', async () => {
  const environment = await releaseCommandEnvironment();
  if (environment === 'ambient')
    throw new Error('Explicit caller lifetimes were not declared');
  const raw = environment.declared.DEVKIT_RELEASE_CALLERS;
  if (!raw) throw new Error('Caller identities missing');
  const callers = JSON.parse(raw);
  expect(callers).toEqual([
    expect.objectContaining({ pid: process.pid, instance: expect.any(Object) }),
    expect.objectContaining({ pid: process.ppid, instance: expect.any(Object) }),
  ]);
});

test('a failed host command retains its failure while its controller closes normally', async () => {
  const lifetime = await ownReleaseLifetime();
  try {
    await expect(
      runHostCommand({
        argv: ['/bin/sh', '-c', 'exit 7'],
        cwd: process.cwd(),
        timeoutMs: 5000,
        signal: lifetime.signal,
      }),
    ).rejects.toThrow('exited 7');
    expect(lifetime.signal.aborted).toBe(false);
    expect(lifetime.exitCode).toBeNull();
  } finally {
    await lifetime.close();
  }
});

test('a cancelled host command never starts its next payload', async () => {
  const root = await roots('release-cancelled-command-');
  const marker = path.join(root, 'started');
  const controller = new AbortController();
  controller.abort(new Error('release-control-cancelled'));
  await expect(
    runHostCommand({
      argv: [
        process.execPath,
        '-e',
        `await Bun.write(${JSON.stringify(marker)}, 'started');`,
      ],
      cwd: root,
      timeoutMs: 5000,
      signal: controller.signal,
    }),
  ).rejects.toThrow('release-control-cancelled');
  expect(await Bun.file(marker).exists()).toBe(false);
});

const source = (file: string) => JSON.stringify(path.join(import.meta.dir, '..', file));

test('the release:publish process hands the lifetime signal to the engine, so SIGTERM stops its host command', async () => {
  const root = await roots('release-process-signal-');
  const ready = path.join(root, 'payload-pid');
  const next = path.join(root, 'next-command');
  const script = path.join(root, 'publish.ts');
  await writeFile(
    script,
    `
import { runReleaseTransactionProcess } from ${source('scripts/release-transaction/process.ts')};
process.exitCode = await runReleaseTransactionProcess({
  stopAfterGates: true,
  take: async () => ({ status: 'unmanaged' }),
  release: async (_profile, environment) => {
    await environment.host({
      argv: [${JSON.stringify(process.execPath)}, '-e', ${JSON.stringify(`await Bun.write(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000);`)}],
      cwd: ${JSON.stringify(root)},
      timeoutMs: 120000,
    });
    await Bun.write(${JSON.stringify(next)}, 'started');
    return { status: 'gates-passed' };
  },
});
`,
  );
  const child = spawnUnderTest([process.execPath, script], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  try {
    await until(() => Bun.file(ready).exists(), 10_000, 'host payload started');
    const payload = Number(await readFile(ready, 'utf8'));
    child.kill('SIGTERM');
    const result = await collectProcess(child);
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
      exitCode: 143,
      stderr: '',
    });
    expect(await Bun.file(next).exists()).toBe(false);
    await until(
      async () => !(await Bun.file(`/proc/${payload}/stat`).exists()),
      5_000,
      'the cancelled host payload is gone',
    );
  } finally {
    await stopProcessGroup(child);
  }
}, 20_000);

test('a second signal ends a release whose unwind does not finish, naming what it leaves behind', async () => {
  const root = await roots('release-second-signal-');
  const ready = path.join(root, 'ready');
  const script = path.join(root, 'stuck.ts');
  await writeFile(
    script,
    `
import { runWithinReleaseLifetime } from ${source('scripts/release-transaction/lifetime.ts')};
process.exitCode = await runWithinReleaseLifetime(async (signal) => {
  signal.addEventListener('abort', () => Bun.write(${JSON.stringify(ready)}, 'cancelled'));
  await Bun.write(${JSON.stringify(ready)}, 'running');
  return await new Promise<number>(() => setInterval(() => {}, 1000));
});
`,
  );
  const child = spawnUnderTest([process.execPath, script], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  try {
    await until(
      async () =>
        (await Bun.file(ready).exists()) && (await readFile(ready, 'utf8')) === 'running',
      10_000,
      'stuck release started',
    );
    child.kill('SIGINT');
    await until(
      async () => (await readFile(ready, 'utf8')) === 'cancelled',
      5_000,
      'first signal cancelled the work',
    );
    child.kill('SIGTERM');
    const result = await collectProcess(child);
    expect(result.exitCode).toBe(143);
    expect(result.stderr).toContain('release-interrupted-again: SIGTERM');
  } finally {
    await stopProcessGroup(child);
  }
}, 20_000);

test('the release:publish process hands the engine its options and a working host, and maps the outcome', async () => {
  const seen: string[] = [];
  expect(
    await runReleaseTransactionProcess({
      stopAfterGates: true,
      take: async () => ({ status: 'unmanaged' }),
      release: async (_profile, environment, options) => {
        seen.push(
          JSON.stringify(options),
          await environment.host({
            argv: ['printf', 'host-ran'],
            cwd: process.cwd(),
            timeoutMs: 5000,
          }),
        );
        return { status: 'identity-incomplete' };
      },
    }),
  ).toBe(3);
  expect(seen).toEqual(['{"stopAfterGates":true}', 'host-ran']);
  const statuses: ReleaseTransactionOutcome['status'][] = [
    'release-verified',
    'gates-passed',
    'identity-incomplete',
    'fenced',
    'failed',
  ];
  expect(statuses.map(releaseExitStatus)).toEqual([0, 0, 3, 1, 1]);
});

test('group SIGTERM, SIGINT and SIGHUP keep transaction.lock through unwind and record terminal failed in publication journal via runCanonicalRelease', async () => {
  const root = await roots('release-signal-terminal-');
  const script = path.join(root, 'signal-publish.ts');
  const cases: ReadonlyArray<readonly ['SIGTERM' | 'SIGINT' | 'SIGHUP', number]> = [
    ['SIGTERM', 143],
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ];

  await writeFile(
    script,
    `
import { readFile, writeFile } from 'node:fs/promises';
import { commandText, runFiniteCommand } from ${source('packages/sdk/src/index.ts')};
import { runCanonicalRelease } from ${source('scripts/release-transaction/engine.ts')};
import { runWithinReleaseLifetime } from ${source('scripts/release-transaction/lifetime.ts')};
import { until } from ${source('test/fixtures/until.ts')};

const configFile = process.argv[2] ?? '';
const readyFile = process.argv[3] ?? '';
const unwindingFile = process.argv[4] ?? '';
const proceedFile = process.argv[5] ?? '';

const config = JSON.parse(await readFile(configFile, 'utf8'));

process.exitCode = await runWithinReleaseLifetime(async (signal) => {
  const host = async (input: {
    argv: string[];
    cwd: string;
    logFile?: string;
    stdin?: string;
  }) => {
    const [executable, ...args] = input.argv;
    if (executable === 'chown') return '';
    if (executable === 'bun') {
      if (args.join(' ') === 'run gates') {
        await writeFile(readyFile, 'running');
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await writeFile(unwindingFile, 'unwinding');
        await until(() => Bun.file(proceedFile).exists(), 10_000, 'proceed signal');
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error(String(signal.reason ?? 'aborted'));
      }
      if (input.logFile) await writeFile(input.logFile, args.join(' ') + '\\n');
      return '';
    }
    if (!executable) throw new Error('missing executable');
    const outcome = await runFiniteCommand({
      argv: [executable, ...args],
      cwd: input.cwd,
      environment: {
        declared: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: config.home,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
      descendants: 'terminate-after-leader',
      ...(input.stdin === undefined
        ? {}
        : { stdin: new TextEncoder().encode(input.stdin) }),
      output: { capture: { maxBytes: 1_048_576 } },
      timeoutMs: 60_000,
      signal,
    });
    if (outcome.exitCode !== 0)
      throw new Error(
        executable +
          ' exited ' +
          String(outcome.exitCode) +
          ': ' +
          commandText(outcome, 'stderr', { trim: true }),
      );
    return commandText(outcome, 'stdout', { trim: true });
  };
  const outcome = await runCanonicalRelease(config.profile, {
    host,
    ownerUid: config.ownerUid,
    publicationRoot: config.publicationRoot,
    nodeStateRoot: config.nodeStateRoot,
    headroom: async () => {},
    installationPolicy: async () => {},
    gateScope: async () => ({ wrapper: [], scope: null, memoryMb: null }),
    scopeMemory: async () => ({ status: 'within-limit' }),
    roomBesideGates: async () => 'smoke runs after gates in signal test',
    elapsedSeconds: () => 1,
    signal,
  });
  return outcome.status === 'failed' ? 1 : 0;
});
`,
  );

  const flock = await kernelFlock();
  for (const [signalName, expectedExit] of cases) {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const configFile = path.join(root, `config-${signalName}.json`);
    const readyFile = path.join(root, `ready-${signalName}`);
    const unwindingFile = path.join(root, `unwinding-${signalName}`);
    const proceedFile = path.join(root, `proceed-${signalName}`);
    await writeFile(
      configFile,
      JSON.stringify({
        profile: fixture.profile,
        home: path.join(path.dirname(fixture.repository), 'home'),
        ownerUid: fixture.environment.ownerUid,
        publicationRoot: fixture.environment.publicationRoot,
        nodeStateRoot: fixture.environment.nodeStateRoot,
      }),
    );
    const lockFile = path.join(fixture.transactionRoot, 'transaction.lock');
    const child = spawnUnderTest(
      [process.execPath, script, configFile, readyFile, unwindingFile, proceedFile],
      { cwd: root, stdout: 'ignore', stderr: 'pipe' },
    );
    try {
      await until(
        () => Bun.file(readyFile).exists(),
        15_000,
        `gates started (${signalName})`,
      );
      /* Signal the whole process group (including flock inside withFileFence). */
      process.kill(-child.pid, signalName);
      await until(
        () => Bun.file(unwindingFile).exists(),
        10_000,
        `unwind entered (${signalName})`,
      );
      /* Prove transaction.lock survived the process-group signal during unwind. */
      const handle = await open(lockFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        expect(flock.tryLock(handle.fd, 'exclusive')).toBe(false);
      } finally {
        await handle.close();
      }
      await writeFile(proceedFile, 'go');
      const result = await collectProcess(child);
      expect(result.exitCode).toBe(expectedExit);

      const page = await readPublicationRuns({
        root: fixture.environment.publicationRoot,
      });
      expect(page.status).toBe('ok');
      if (page.status === 'ok') {
        expect(page.runs.length).toBe(1);
        expect(page.runs[0]?.state).toBe('failed');
        expect(page.runs[0]?.stage).toBe('gates-running');
        expect(page.runs[0]?.stages.at(-1)?.detail).toContain(
          `release-interrupted: ${signalName}`,
        );
      }
    } finally {
      await stopProcessGroup(child);
      await rm(readyFile, { force: true });
      await rm(unwindingFile, { force: true });
      await rm(proceedFile, { force: true });
    }
  }
}, 45_000);

test('caller exit followed by first OS signal lets unwind complete instead of forcing process.exit', async () => {
  const root = await roots('release-caller-plus-signal-');
  const ready = path.join(root, 'ready');
  const aborted = path.join(root, 'aborted');
  const unwound = path.join(root, 'unwound');
  const allowFinish = path.join(root, 'allow-finish');
  const workerScript = path.join(root, 'worker.ts');
  const callerScript = path.join(root, 'caller.ts');

  await writeFile(
    callerScript,
    `
import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(path.join(root, 'caller-ready'))}, 'up');
await new Promise(() => setInterval(() => {}, 1000));
`,
  );
  await writeFile(
    workerScript,
    `
import { rename, writeFile } from 'node:fs/promises';
import { runWithinReleaseLifetime } from ${source('scripts/release-transaction/lifetime.ts')};
import { until } from ${source('test/fixtures/until.ts')};

process.exitCode = await runWithinReleaseLifetime(async (signal) => {
  await writeFile(${JSON.stringify(ready)}, 'running');
  await new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  await writeFile(${JSON.stringify(`${aborted}.tmp`)}, String(signal.reason));
  await rename(${JSON.stringify(`${aborted}.tmp`)}, ${JSON.stringify(aborted)});
  await until(() => Bun.file(${JSON.stringify(allowFinish)}).exists(), 10_000, 'allow finish');
  await writeFile(${JSON.stringify(`${unwound}.tmp`)}, 'done');
  await rename(${JSON.stringify(`${unwound}.tmp`)}, ${JSON.stringify(unwound)});
  return 1;
});
`,
  );

  const caller = spawnUnderTest([process.execPath, callerScript], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  try {
    await until(
      () => Bun.file(path.join(root, 'caller-ready')).exists(),
      10_000,
      'caller started',
    );
    const observed = await observeProcessInstance(caller.pid);
    if (observed.state !== 'observed') throw new Error('caller process unavailable');
    const worker = spawnUnderTest([process.execPath, workerScript], {
      cwd: root,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        ...Bun.env,
        DEVKIT_RELEASE_CALLERS: JSON.stringify([
          { pid: caller.pid, instance: observed.instance },
        ]),
      },
    });
    try {
      await until(() => Bun.file(ready).exists(), 10_000, 'worker started');
      /* 1. Kill declared caller so ownReleaseLifetime aborts with release-caller-ended. */
      caller.kill('SIGKILL');
      await collectProcess(caller);
      await until(() => Bun.file(aborted).exists(), 10_000, 'caller exit observed');
      expect(await readFile(aborted, 'utf8')).toContain('release-caller-ended');
      /* 2. First OS signal after caller death must NOT trigger immediate process.exit. */
      worker.kill('SIGTERM');
      await writeFile(allowFinish, 'go');
      const result = await collectProcess(worker);
      expect(result.exitCode).toBe(143);
      expect(result.stderr).not.toContain('release-interrupted-again');
      expect(await readFile(unwound, 'utf8')).toBe('done');
    } finally {
      await stopProcessGroup(worker);
    }
  } finally {
    await stopProcessGroup(caller);
  }
}, 25_000);

test('the release stands in the node line first, runs only once it holds the place, and gives it back', async () => {
  const events: string[] = [];
  const granted: NodeRunPlace = {
    status: 'granted',
    held: {
      unit: 'devkit-run-0123456789ab.scope',
      manager: 'system',
      scratchBytes: 1,
      cpuPercent: 100,
    },
    wrapper: [],
    memoryMb: 512,
    release: async () => {
      events.push('place given back');
    },
  };
  expect(
    await runReleaseTransactionProcess({
      stopAfterGates: true,
      take: async (input) => {
        events.push(
          `in line as ${input.label} for ${input.project}, memory ${input.headroom}`,
        );
        return granted;
      },
      release: async () => {
        events.push('transaction');
        return { status: 'gates-passed' };
      },
    }),
  ).toBe(0);
  expect(events).toEqual([
    'in line as stitchdevkit-release for stitchdevkit, memory caller',
    'transaction',
    'place given back',
  ]);

  const refusedEvents: string[] = [];
  expect(
    await runReleaseTransactionProcess({
      stopAfterGates: true,
      take: async () => ({ status: 'refused', message: 'waited 7200 s of 7200 s' }),
      release: async () => {
        refusedEvents.push('transaction');
        return { status: 'gates-passed' };
      },
    }),
  ).toBe(1);
  expect(refusedEvents).toEqual([]);
});
