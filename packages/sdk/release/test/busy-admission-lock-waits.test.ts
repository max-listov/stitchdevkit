import { describe, expect, test } from 'bun:test';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import {
  runProcess,
  spawnUnderTest,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { kernelFlock } from '../../src/kernel-flock.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import { runNodePlaceCli } from '../src/node/run-place-cli.ts';
import { NodeStateLockTimeoutError } from '../src/node/state-lock.ts';
import { admitRun } from '../src/run/admission.ts';
import {
  enterRunQueue,
  preProbeQueueWaiters,
  readRunWaiters,
  settleRunLine,
} from '../src/run/admission-queue.ts';
import { probeRunWaiterLease } from '../src/run/queue-lease.ts';
import { KernelFileLockTimeoutError } from '../src/system/kernel-file-lock.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

const tempRoot = temporaryRoots();
const CLI_ENTRY = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

async function syntheticIdentity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function createIsolatedQueueNode(): Promise<{
  nodeRoot: string;
  stateRoot: string;
  lockFile: string;
}> {
  const nodeRoot = await tempRoot('devkit-busy-lock-node-');
  const stateRoot = await stageRunQueue(nodeRoot, 2);
  await mkdir(path.join(stateRoot, 'locks'), { recursive: true });
  return {
    nodeRoot,
    stateRoot,
    lockFile: path.join(stateRoot, 'locks', 'run-admissions.lock'),
  };
}

async function holdExclusiveLock(lockFile: string): Promise<() => Promise<void>> {
  const handle = await open(
    lockFile,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o640,
  );
  const flock = await kernelFlock();
  if (!flock.tryLock(handle.fd, 'exclusive')) {
    await handle.close();
    throw new Error(`test could not hold exclusive lock on ${lockFile}`);
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      flock.unlock(handle.fd);
    } finally {
      await handle.close();
    }
  };
}

describe('busy run-admissions lock waiting and pre-start exit contract', () => {
  test('standInNodeLine retries across NodeStateLockTimeoutError in both ask and enter within --wait and refuses cleanly when --wait expires', async () => {
    const lockTimeout = () =>
      new NodeStateLockTimeoutError(
        'run-admissions',
        new KernelFileLockTimeoutError('/tmp/run-admissions.lock', 10_000, {
          pid: 4242,
          acquiredAt: '2026-12-04T00:00:00.000Z',
        }),
      );

    let clock = 0;
    let askCalls = 0;
    let enterCalls = 0;
    let leftQueue = false;
    const reports: string[] = [];

    const granted = await takeNodeRunPlace({
      label: 'lock-waiter',
      wait: {
        seconds: 60,
        now: () => clock,
        pause: async (ms) => {
          clock += ms;
        },
      },
      report: (line) => reports.push(line),
      ask: async ({ waitId }) => {
        askCalls += 1;
        if (askCalls <= 2) {
          clock += 10_000;
          return {
            status: 'busy',
            message: 'run-admission-lock-busy: run-admissions lock is held',
            waitsFor: 'run-admission-lock-busy',
          };
        }
        expect(waitId).toBe('wait-1');
        return {
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          release: async () => {},
        };
      },
      queue: async () => {
        enterCalls += 1;
        if (enterCalls === 1) {
          clock += 10_000;
          throw lockTimeout();
        }
        return {
          waitId: 'wait-1',
          leave: async () => {
            leftQueue = true;
            return null;
          },
        };
      },
    });

    expect(granted.status).toBe('granted');
    expect(askCalls).toBe(3);
    expect(enterCalls).toBe(2);
    expect(leftQueue).toBeTrue();
    expect(reports.some((line) => line.includes('run-admission-lock-busy'))).toBeTrue();

    /* When --wait runs out while enter keeps hitting lock contention, refuse cleanly instead of throwing. */
    let expiredClock = 0;
    const refused = await takeNodeRunPlace({
      label: 'lock-expired',
      wait: {
        seconds: 15,
        now: () => expiredClock,
        pause: async (ms) => {
          expiredClock += ms;
        },
      },
      report: () => {},
      ask: async () => {
        expiredClock += 10_000;
        return {
          status: 'busy',
          message: 'run-admission-lock-busy: run-admissions lock is held',
          waitsFor: 'run-admission-lock-busy',
        };
      },
      queue: async () => {
        expiredClock += 10_000;
        throw lockTimeout();
      },
    });
    expect(refused.status).toBe('refused');
    if (refused.status === 'refused') {
      expect(refused.message).toContain('run-admission-lock-busy');
      expect(refused.message).toContain('Waited 20 s of 15 s');
    }
  });

  test('devkit-run waits out a >10 s busy admission lock and runs the command, while expired --wait and unreadable registries exit 75 with a single command-not-started line', async () => {
    const node = await createIsolatedQueueNode();
    const env: Record<string, string | undefined> = {
      DEVKIT_NODE_ROOT: node.nodeRoot,
      DEVKIT_REFUSE_REAL_NODE_ROOT: '1',
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
    };

    /* 1. Short --wait while lock is held: exit 75, single stderr line, no stack trace, command never ran. */
    const releaseShort = await holdExclusiveLock(node.lockFile);
    try {
      const shortRun = await runProcess(
        [
          'bun',
          CLI_ENTRY,
          '--label',
          'short-busy',
          '--kind',
          'test',
          '--wait',
          '1',
          '--',
          'sh',
          '-c',
          'echo SHOULD_NOT_RUN',
        ],
        process.cwd(),
        { environmentWith: env },
      );
      expect(shortRun.exitCode).toBe(75);
      expect(shortRun.stdout).toBe('');
      const stderrLines = shortRun.stderr
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toMatch(
        /^command not started: run-admission-lock-busy: run-admissions lock is held/u,
      );
      expect(shortRun.stderr).not.toContain('KernelFileLockTimeoutError');
    } finally {
      await releaseShort();
    }

    /* 2. Real >10 s lock hold with --wait 25: devkit run reports waiting after 10 s, does not crash, and runs once released. */
    const releaseLong = await holdExclusiveLock(node.lockFile);
    try {
      const spawnEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries({ ...Bun.env, ...env })) {
        if (value !== undefined) spawnEnv[key] = value;
      }
      const child = spawnUnderTest(
        [
          'bun',
          CLI_ENTRY,
          '--label',
          'wait-past-10s',
          '--kind',
          'test',
          '--wait',
          '25',
          '--',
          'sh',
          '-c',
          'echo RAN_AFTER_LOCK',
        ],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: spawnEnv,
        },
      );
      let stderrText = '';
      const stderrDone = (async () => {
        const reader = child.stderr.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          stderrText += decoder.decode(chunk.value, { stream: true });
        }
      })();
      await until(() => stderrText.includes('run-admission-lock-busy'), 15_000);
      await releaseLong();
      const [exitCode, stdoutText] = await Promise.all([
        child.exited,
        streamText(child.stdout),
        stderrDone,
      ]);
      expect(exitCode, stderrText).toBe(0);
      expect(stdoutText.trim()).toBe('RAN_AFTER_LOCK');
    } finally {
      await releaseLong();
    }

    /* 3. Unreadable run-admissions.json before command start: exit 75, single command-not-started line, no stack. */
    await writeFile(path.join(node.stateRoot, 'run-admissions.json'), '{not-json');
    const brokenRegistry = await runProcess(
      [
        'bun',
        CLI_ENTRY,
        '--label',
        'corrupt-reg',
        '--kind',
        'test',
        '--no-wait',
        '--',
        'sh',
        '-c',
        'echo SHOULD_NOT_RUN',
      ],
      process.cwd(),
      { environmentWith: env },
    );
    expect(brokenRegistry.exitCode).toBe(75);
    expect(brokenRegistry.stdout).toBe('');
    const brokenLines = brokenRegistry.stderr
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(brokenLines).toHaveLength(1);
    expect(brokenLines[0]).toMatch(/^command not started: /u);
    expect(brokenLines[0]).toContain('run-admissions.json');

    /* 4. Contrast control: after repairing the registry, a failing command exits with its own code 1 (not 75). */
    await writeFile(
      path.join(node.stateRoot, 'run-admissions.json'),
      `${JSON.stringify({ schema: 'run-admissions/v2', admissions: [] })}\n`,
    );
    const failedCmd = await runProcess(
      [
        'bun',
        CLI_ENTRY,
        '--label',
        'red-cmd',
        '--kind',
        'test',
        '--',
        'sh',
        '-c',
        'exit 1',
      ],
      process.cwd(),
      { environmentWith: env },
    );
    expect(failedCmd.exitCode).toBe(1);
    expect(failedCmd.stderr).not.toContain('command not started:');

    /* Direct typed pre-start refusal inside runNodePlaceCli exits 75. */
    const typedLockExit = await runNodePlaceCli(
      ['--label', 'typed-lock', '--kind', 'test', '--', 'true'],
      {
        run: async () => {
          throw new NodeStateLockTimeoutError(
            'run-admissions',
            new KernelFileLockTimeoutError('/tmp/run-admissions.lock', 10_000, null),
          );
        },
      },
    );
    expect(typedLockExit).toBe(75);
  });

  test('waiter kernel flock leases and out-of-lock pre-probing eliminate subprocess probes under the admission lock', async () => {
    const stateRoot = await tempRoot('devkit-waiter-lease-');

    /* Real waiter acquires an O_CLOEXEC kernel flock lease and releases it on leave(). */
    const waiter = await enterRunQueue({
      stateRoot,
      label: 'live-waiter',
      waitSeconds: 300,
    });
    expect(await probeRunWaiterLease(stateRoot, waiter.waitId)).toBe('held');
    expect((await readRunWaiters(stateRoot)).map((entry) => entry.waitId)).toContain(
      waiter.waitId,
    );
    await waiter.leave();
    expect(await probeRunWaiterLease(stateRoot, waiter.waitId)).toBe('absent');

    /* SIGKILL of a waiting child immediately flips its lease to 'released' and removes it from readRunWaiters. */
    const child = spawnUnderTest(
      [
        'bun',
        '-e',
        `import { enterRunQueue } from ${JSON.stringify(import.meta.resolve('../src/run/admission-queue.ts'))};
const w = await enterRunQueue({ stateRoot: ${JSON.stringify(stateRoot)}, label: 'doomed-waiter', waitSeconds: 300 });
console.log(w.waitId);
/* Nothing refers to the waiter any more: collecting it must not give its lease back. */
setInterval(() => {}, 1_000);
for (let round = 0; round < 5; round += 1) {
  Bun.gc(true);
  await new Promise((resolve) => setImmediate(resolve));
}
console.log('collected');`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    let waiterId = '';
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    while (!waiterId.includes('collected')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      waiterId += decoder.decode(chunk.value, { stream: true });
    }
    waiterId = waiterId.split('\n')[0] ?? '';
    expect(await probeRunWaiterLease(stateRoot, waiterId)).toBe('held');
    child.kill('SIGKILL');
    await child.exited;
    expect(await probeRunWaiterLease(stateRoot, waiterId)).toBe('released');
    expect(await readRunWaiters(stateRoot)).toEqual([]);

    /* Legacy waiters without lease files use preProbed results inside settleRunLine with zero in-lock probe calls. */
    const legacyRoot = await tempRoot('devkit-legacy-waiters-');
    const alivePids = new Set(Array.from({ length: 13 }, (_, index) => 8_000 + index));
    const seedProbe = {
      readProcessIdentity: syntheticIdentity,
      probeOwner: probeWhere((pid) => alivePids.has(pid)),
    };
    for (const pid of alivePids) {
      await enterRunQueue({
        stateRoot: legacyRoot,
        label: `legacy-${pid}`,
        waitSeconds: 600,
        pid,
        ...seedProbe,
      });
    }
    const seeded = await readRunWaiters(legacyRoot, seedProbe);
    expect(seeded).toHaveLength(13);

    const preProbed = new Map(
      seeded.map((entry) => [
        `${entry.waitId}:${entry.pid}:${entry.process.startId}`,
        true,
      ]),
    );
    let inLockProbeCalls = 0;
    const { line: aged } = await settleRunLine(legacyRoot, {
      preProbed,
      probeOwner: async (pid, recorded) => {
        inLockProbeCalls += 1;
        return seedProbe.probeOwner(pid, recorded);
      },
    });
    expect(aged).toHaveLength(13);
    expect(inLockProbeCalls).toBe(0);

    /* Holder kernel flock lease lets admitRun verify a live holder without spawning a process probe. */
    const holderRoot = await tempRoot('devkit-holder-lease-fast-');
    const first = await admitRun({
      stateRoot: holderRoot,
      concurrentRuns: 1,
      label: 'holder-1',
      holderLease: true,
    });
    expect(first.status).toBe('admitted');
    try {
      const second = await admitRun({
        stateRoot: holderRoot,
        concurrentRuns: 1,
        label: 'holder-2',
        holderLease: true,
      });
      expect(second.status).toBe('refused');
      if (second.status === 'refused') {
        expect(second.reason).toBe('run-admission-full');
      }
      const pre = await preProbeQueueWaiters(holderRoot);
      expect(pre.size).toBe(0);
    } finally {
      if (first.status === 'admitted') await first.release();
    }
  });
});
