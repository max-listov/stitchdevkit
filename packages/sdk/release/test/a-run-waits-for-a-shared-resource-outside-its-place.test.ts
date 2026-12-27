import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { symlink } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_NEEDS_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { runNodeSettingsCli } from '../src/node/settings/cli.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import { readNodeQueue } from '../src/run/node-queue.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A run that needs an exclusive resource — such as a virtual display — declares it with
 * `--needs <resource>` so it waits in line while that resource is held (by another run or by an
 * external `flock` lock configured in `resource-locks`), without taking a run place away from
 * ordinary runs that do not need it.
 */

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const KERNEL_FLOCK_MODULE = path.resolve(import.meta.dir, '../../src/kernel-flock.ts');

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

function cleanNodeEnv(
  nodeRoot: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [NODE_RUN_NEEDS_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
      ...extra,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** Spawn an external process outside DevKit holding an exclusive `flock` on `lockPath`. */
async function startExternalFlockHolder(lockPath: string, readyFile: string) {
  const script = `
    import { constants } from 'node:fs';
    import { open, writeFile } from 'node:fs/promises';
    import { kernelFlock } from ${JSON.stringify(KERNEL_FLOCK_MODULE)};
    const handle = await open(${JSON.stringify(lockPath)}, constants.O_RDWR | constants.O_CREAT, 0o600);
    const flock = await kernelFlock();
    if (!flock.tryLock(handle.fd, 'exclusive')) process.exit(2);
    await writeFile(${JSON.stringify(readyFile)}, String(process.pid));
    setInterval(() => {}, 10_000);
  `;
  const proc = spawnUnderTest([process.execPath, '-e', script], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  await until(() => existsSync(readyFile) || proc.exitCode !== null, 15_000);
  if (proc.exitCode !== null) {
    throw new Error(
      `external flock holder exited ${proc.exitCode}: ${await streamText(proc.stderr)}`,
    );
  }
  return proc;
}

describe('a run waits for a shared resource outside its place', () => {
  test('parseRunArguments accepts repeatable --needs, deduplicates, and rejects invalid combinations', () => {
    const parsed = parseRunArguments([
      '--label',
      'snap-1',
      '--kind',
      'test',
      '--needs',
      'display',
      '--needs',
      'camera',
      '--needs',
      'display',
      '--',
      'echo',
      'ok',
    ]);
    expect(parsed.needs).toEqual(['display', 'camera']);

    expect(() =>
      parseRunArguments([
        '--label',
        'bad-name',
        '--kind',
        'test',
        '--needs',
        'Display_1',
        '--',
        'echo',
      ]),
    ).toThrow(/--needs/);

    expect(() =>
      parseRunArguments([
        '--label',
        'obs',
        '--kind',
        'test',
        '--observe-only',
        '--needs',
        'display',
        '--',
        'echo',
      ]),
    ).toThrow(/--observe-only takes no place, so --needs does not apply/);

    expect(() =>
      parseRunArguments([
        '--label',
        'wait-only',
        '--kind',
        'wait',
        '--deadline',
        '10',
        '--needs',
        'display',
        '--',
        'sleep',
        '1',
      ]),
    ).toThrow(/--kind wait does no work and takes no place, so --needs does not apply/);

    expect(() =>
      parseRunArguments([
        '--label',
        'too-many',
        '--kind',
        'test',
        '--needs',
        'r1',
        '--needs',
        'r2',
        '--needs',
        'r3',
        '--needs',
        'r4',
        '--needs',
        'r5',
        '--needs',
        'r6',
        '--needs',
        'r7',
        '--needs',
        'r8',
        '--needs',
        'r9',
        '--',
        'echo',
      ]),
    ).toThrow(/at most 8/);
  });

  test('an ordinary run passes a queued run waiting on a busy resource, while FIFO holds for eligible runs', async () => {
    const root = await tempRoot('devkit-needs-unit-');
    const alive = new Set([process.pid, 9_001, 9_002, 9_003]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const now = () => new Date('2026-12-26T20:00:00Z');

    const holder = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'snap-1',
      pid: 9_001,
      needs: ['display'],
      now,
      ...probe,
    });
    expect(holder.status).toBe('admitted');

    const secondAsk = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'snap-2',
      pid: 9_002,
      needs: ['display'],
      now,
      ...probe,
    });
    expect(secondAsk.status).toBe('refused');
    if (secondAsk.status === 'refused') {
      expect(secondAsk.reason).toBe('run-admission-resource-busy');
      expect(secondAsk.detail).toContain('resource "display" is held by PID 9001');
      expect(secondAsk.detail).toContain('"snap-1"');
    }

    const snap2Wait = await enterRunQueue({
      stateRoot: root,
      label: 'snap-2',
      waitSeconds: 600,
      pid: 9_002,
      needs: ['display'],
      now,
      ...probe,
    });

    /* An ordinary run does not wait behind snap-2 when a place is free. */
    const ordinary = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'ordinary-check',
      pid: 9_003,
      now,
      ...probe,
    });
    expect(ordinary.status).toBe('admitted');
    if (ordinary.status === 'admitted') await ordinary.release();

    /* Negative control: FIFO still holds when another eligible ordinary waiter stands ahead. */
    const ordinaryWait = await enterRunQueue({
      stateRoot: root,
      label: 'ordinary-first',
      waitSeconds: 600,
      pid: 9_003,
      now: () => new Date('2026-12-26T20:01:00Z'),
      ...probe,
    });
    const newcomer = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'ordinary-late',
      now: () => new Date('2026-12-26T20:02:00Z'),
      ...probe,
    });
    expect(newcomer.status).toBe('refused');
    if (newcomer.status === 'refused') {
      expect(newcomer.reason).toBe('run-admission-queued');
      expect(newcomer.detail).toContain('"ordinary-first"');
    }
    await ordinaryWait.leave();

    /* Once snap-1 dies without releasing, its sidecar is reclaimed and snap-2 takes the place. */
    alive.delete(9_001);
    const snap2Admitted = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'snap-2',
      pid: 9_002,
      waitId: snap2Wait.waitId,
      needs: ['display'],
      now: () => new Date('2026-12-26T20:03:00Z'),
      ...probe,
    });
    expect(snap2Admitted.status).toBe('admitted');
    await snap2Wait.leave();
    if (snap2Admitted.status === 'admitted') await snap2Admitted.release();
  });

  test('an unreadable external resource lock fails closed instead of pretending the resource is free', async () => {
    const root = await tempRoot('devkit-needs-unreadable-');
    const dangling = path.join(root, 'dangling.lock');
    await symlink(path.join(root, 'missing-target'), dangling);

    await expect(
      admitRun({
        stateRoot: root,
        concurrentRuns: 1,
        label: 'snap-1',
        needs: ['display'],
        resourceLocks: { display: dangling },
      }),
    ).rejects.toThrow(/run-resource-lock-unreadable/);
  });

  test('live runs: ordinary passes snap-2, queue shows who holds what, SIGKILL releases the resource, and DEVKIT_RUN_NEEDS is set', async () => {
    const nodeRoot = await tempRoot('devkit-needs-live-');
    const work = await tempRoot('devkit-needs-work-');
    await stageRunQueue(nodeRoot, 2);
    const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });

    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runNodeSettingsCli({
        args: [
          'resource-locks',
          'display',
          '$TMPDIR/display.lock',
          '--why',
          'one virtual display per machine',
        ],
        targetRoot: nodeRoot,
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      }),
    ).toBe(0);

    const snap1Started = path.join(work, 'snap1-started');
    const snap1NeedsFile = path.join(work, 'snap1-needs');
    const snap2NeedsFile = path.join(work, 'snap2-needs');
    const ordinaryDone = path.join(work, 'ordinary-done');
    const env = cleanNodeEnv(nodeRoot, { TMPDIR: work });

    const snap1 = spawnUnderTest(
      [
        process.execPath,
        '--no-env-file',
        RUN_PLACE_CLI,
        '--label',
        'snap-1',
        '--kind',
        'test',
        '--needs',
        'display',
        '--no-wait',
        '--',
        process.execPath,
        '-e',
        `import { writeFileSync } from 'node:fs';
         writeFileSync(${JSON.stringify(snap1NeedsFile)}, process.env.DEVKIT_RUN_NEEDS ?? '');
         writeFileSync(${JSON.stringify(snap1Started)}, String(process.pid));
         setInterval(() => {}, 10_000);`,
      ],
      { cwd: nodeRoot, env, stdout: 'pipe', stderr: 'pipe' },
    );
    let snap2: ReturnType<typeof spawnUnderTest<'ignore', 'pipe', 'pipe'>> | null = null;
    let snap1ChildPid: number | null = null;
    try {
      await until(() => existsSync(snap1Started) || snap1.exitCode !== null, 15_000);
      if (snap1.exitCode !== null) {
        throw new Error(
          `snap-1 exited ${snap1.exitCode}: ${await streamText(snap1.stderr)}`,
        );
      }
      snap1ChildPid = Number((await Bun.file(snap1Started).text()).trim());
      expect(await Bun.file(snap1NeedsFile).text()).toBe('display');

      snap2 = spawnUnderTest(
        [
          process.execPath,
          '--no-env-file',
          RUN_PLACE_CLI,
          '--label',
          'snap-2',
          '--kind',
          'test',
          '--needs',
          'display',
          '--wait',
          '30',
          '--',
          process.execPath,
          '-e',
          `import { writeFileSync } from 'node:fs';
           writeFileSync(${JSON.stringify(snap2NeedsFile)}, process.env.DEVKIT_RUN_NEEDS ?? '');`,
        ],
        { cwd: nodeRoot, env, stdout: 'pipe', stderr: 'pipe' },
      );

      await until(async () => {
        if (snap2 && snap2.exitCode !== null) {
          throw new Error(
            `snap-2 exited early (${snap2.exitCode}): ${await streamText(snap2.stderr)}`,
          );
        }
        const snapshot = await readNodeQueue({ profileFile });
        return (
          snapshot.status === 'ok' &&
          snapshot.holders.some((h) => h.label === 'snap-1') &&
          snapshot.waiters.some((w) => w.label === 'snap-2')
        );
      }, 20_000);

      const snapshot = await readNodeQueue({ profileFile });
      expect(snapshot.status).toBe('ok');
      if (snapshot.status === 'ok') {
        expect(snapshot.holders).toHaveLength(1);
        const firstHolder = snapshot.holders[0];
        if (firstHolder === undefined) throw new Error('expected snap-1 holder');
        expect(firstHolder.label).toBe('snap-1');
        expect(firstHolder.needs).toEqual(['display']);
        expect(snapshot.waiters).toHaveLength(1);
        expect(snapshot.waiters[0]?.label).toBe('snap-2');
        expect(snapshot.waiters[0]?.needs).toEqual(['display']);
        expect(snapshot.waiters[0]?.waitingForResource).toEqual({
          resource: 'display',
          holder: {
            kind: 'run',
            id: firstHolder.id,
            label: 'snap-1',
            pid: firstHolder.pid,
          },
        });
        const rendered = renderNodeQueue(snapshot).join('\n');
        expect(rendered).toContain('holds display');
        expect(rendered).toContain(
          `waiting for display (held by snap-1, PID ${firstHolder.pid})`,
        );
      }

      /* Ordinary run passes snap-2 and completes immediately while snap-1 still holds display. */
      const ordinary = spawnUnderTest(
        [
          process.execPath,
          '--no-env-file',
          RUN_PLACE_CLI,
          '--label',
          'ordinary',
          '--kind',
          'test',
          '--no-wait',
          '--',
          process.execPath,
          '-e',
          `import { writeFileSync } from 'node:fs';
           writeFileSync(${JSON.stringify(ordinaryDone)}, process.env.DEVKIT_RUN_NEEDS ?? 'none');`,
        ],
        { cwd: nodeRoot, env, stdout: 'pipe', stderr: 'pipe' },
      );
      const [ordinaryCode, ordinaryErr] = await Promise.all([
        ordinary.exited,
        streamText(ordinary.stderr),
      ]);
      expect(ordinaryCode, ordinaryErr).toBe(0);
      expect(await Bun.file(ordinaryDone).text()).toBe('none');
      expect(snap1.exitCode).toBeNull();
      expect(snap2.exitCode).toBeNull();

      /* Killing snap-1 with SIGKILL frees both its place and the display resource for snap-2. */
      snap1.kill('SIGKILL');
      await snap1.exited;

      const [snap2Code, snap2Err] = await Promise.all([
        snap2.exited,
        streamText(snap2.stderr),
      ]);
      expect(snap2Code, snap2Err).toBe(0);
      expect(await Bun.file(snap2NeedsFile).text()).toBe('display');
    } finally {
      await stopProcessGroup(snap1);
      if (
        snap1ChildPid !== null &&
        Number.isInteger(snap1ChildPid) &&
        snap1ChildPid > 1
      ) {
        try {
          process.kill(snap1ChildPid, 'SIGKILL');
        } catch {
          // tolerates: child already exited when its parent died.
        }
      }
      if (snap2) await stopProcessGroup(snap2);
    }
  });

  test('external flock holder blocks --needs without taking a place, lets ordinary runs pass, and unblocks on exit', async () => {
    const nodeRoot = await tempRoot('devkit-needs-external-');
    const work = await tempRoot('devkit-needs-ext-work-');
    await stageRunQueue(nodeRoot, 1);
    const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
    const lockPath = path.join(work, 'display.lock');

    expect(
      await runNodeSettingsCli({
        args: [
          'resource-locks',
          'display',
          lockPath,
          '--why',
          'external display server lock',
        ],
        targetRoot: nodeRoot,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);

    const readyFile = path.join(work, 'ext-ready');
    const extHolder = await startExternalFlockHolder(lockPath, readyFile);
    const env = cleanNodeEnv(nodeRoot, { TMPDIR: work });
    const snapDone = path.join(work, 'snap-done');
    const ordinaryDone = path.join(work, 'ordinary-done');
    let snap: ReturnType<typeof spawnUnderTest<'ignore', 'pipe', 'pipe'>> | null = null;

    try {
      snap = spawnUnderTest(
        [
          process.execPath,
          '--no-env-file',
          RUN_PLACE_CLI,
          '--label',
          'snap-ext',
          '--kind',
          'test',
          '--needs',
          'display',
          '--wait',
          '30',
          '--',
          process.execPath,
          '-e',
          `import { writeFileSync } from 'node:fs';
           writeFileSync(${JSON.stringify(snapDone)}, process.env.DEVKIT_RUN_NEEDS ?? '');`,
        ],
        { cwd: nodeRoot, env, stdout: 'pipe', stderr: 'pipe' },
      );

      await until(async () => {
        if (snap && snap.exitCode !== null) {
          throw new Error(
            `snap-ext exited early (${snap.exitCode}): ${await streamText(snap.stderr)}`,
          );
        }
        const snapshot = await readNodeQueue({ profileFile });
        return (
          snapshot.status === 'ok' && snapshot.waiters.some((w) => w.label === 'snap-ext')
        );
      }, 20_000);

      const snapshot = await readNodeQueue({ profileFile });
      expect(snapshot.status).toBe('ok');
      if (snapshot.status === 'ok') {
        expect(snapshot.holders).toHaveLength(0);
        expect(snapshot.waiters).toHaveLength(1);
        expect(snapshot.waiters[0]?.waitingForResource).toEqual({
          resource: 'display',
          holder: { kind: 'external' },
        });
        expect(renderNodeQueue(snapshot).join('\n')).toContain(
          'waiting for display (held outside the queue)',
        );
      }

      /* Even on a 1-place node, an ordinary run takes the free place while snap-ext waits on the external lock. */
      const ordinary = spawnUnderTest(
        [
          process.execPath,
          '--no-env-file',
          RUN_PLACE_CLI,
          '--label',
          'ordinary-pass',
          '--kind',
          'test',
          '--no-wait',
          '--',
          process.execPath,
          '-e',
          `import { writeFileSync } from 'node:fs';
           writeFileSync(${JSON.stringify(ordinaryDone)}, 'ok');`,
        ],
        { cwd: nodeRoot, env, stdout: 'pipe', stderr: 'pipe' },
      );
      const [ordinaryCode, ordinaryErr] = await Promise.all([
        ordinary.exited,
        streamText(ordinary.stderr),
      ]);
      expect(ordinaryCode, ordinaryErr).toBe(0);
      expect(await Bun.file(ordinaryDone).text()).toBe('ok');
      expect(snap.exitCode).toBeNull();

      /* Release external lock via SIGKILL: snap-ext takes the place and finishes. */
      extHolder.kill('SIGKILL');
      await extHolder.exited;

      const [snapCode, snapErr] = await Promise.all([
        snap.exited,
        streamText(snap.stderr),
      ]);
      expect(snapCode, snapErr).toBe(0);
      expect(await Bun.file(snapDone).text()).toBe('display');
    } finally {
      await stopProcessGroup(extHolder);
      if (snap) await stopProcessGroup(snap);
    }
  });

  test('external flock lock absent on disk leaves the resource free without creating the lock file', async () => {
    const root = await tempRoot('devkit-needs-absent-');
    const missingLock = path.join(root, 'never-created.lock');

    const admitted = await admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'snap-clean',
      needs: ['display'],
      resourceLocks: { display: missingLock },
    });
    expect(admitted.status).toBe('admitted');
    expect(existsSync(missingLock)).toBe(false);
    if (admitted.status === 'admitted') await admitted.release();
  });
});
