import { expect, test } from 'bun:test';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { collectProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { guardCompressor } from '../src/node/run-compressor-guard.ts';
import { admitRun } from '../src/run/admission.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { readCompressorState, STOP_GAP_MS } from '../src/run/compressor-hold.ts';
import { readNodeRunHistory } from '../src/run/run-history.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * From half of its room for compressed memory a Mac went to the end of it in a minute and a half, and the kernel
 * stopped it with the work of everybody. The newest run of the queue is stopped before that.
 */

const tempRoot = temporaryRoots();
const RUN = path.resolve(import.meta.dir, 'fixtures/run-beside-compressed-memory.ts');

test('at 60% exactly the newest run is stopped, says why, and the others go on', async () => {
  const nodeRoot = await tempRoot('devkit-newest-run-');
  const stateRoot = await stageRunQueue(nodeRoot, 3);
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const shareFile = path.join(nodeRoot, 'share');
  const endFile = path.join(nodeRoot, 'end');
  const says = (share: number) => writeFileAtomic(shareFile, String(share));
  await says(0.2);
  const env = Object.fromEntries(
    Object.entries({
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const places = async () =>
    (await readRunAdmissions(stateRoot)).admissions.map(({ label }) => label);
  const start = async (label: string) => {
    const child = spawnUnderTest(
      [process.execPath, '--no-env-file', RUN, label, shareFile, profileFile, endFile],
      { cwd: nodeRoot, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    await until(async () => (await places()).includes(label), 45_000);
    return { child, ended: collectProcess(child) };
  };
  const oldest = await start('oldest');
  const middle = await start('middle');
  const newest = await start('newest');
  try {
    await says(0.6);
    const stopped = await newest.ended;
    await says(0.5);
    expect(stopped.exitCode, stopped.stderr).toBe(137);
    const said = `${stopped.stdout}${stopped.stderr}`
      .split('\n')
      .filter((line) => line.includes('run-compressed-memory-exhausted:'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(
      'the run was stopped, because it is the newest one and the machine is about to run out of compressed memory: 60.0% of the room',
    );
    expect(await places()).toEqual(['oldest', 'middle']);
    expect([oldest.child.exitCode, middle.child.exitCode]).toEqual([null, null]);
    await Bun.write(endFile, '');
    for (const { ended } of [oldest, middle]) {
      const { exitCode, stdout, stderr } = await ended;
      expect(exitCode, stderr).toBe(0);
      expect(`${stdout}${stderr}`).not.toContain('run-compressed-memory-exhausted');
    }
    const kept = new Map(
      (await readNodeRunHistory({ profileFile })).flatMap(({ runs }) =>
        runs.map((run) => [run.label, run] as const),
      ),
    );
    /* The machine stopped it, so it is no failure of the code it ran on. */
    expect(kept.get('newest')).toMatchObject({
      status: 'aborted',
      compressedMemory: { most: 0.6, stoppedAt: 0.6 },
    });
    expect(kept.get('oldest')).toMatchObject({ status: 'passed' });
    expect(kept.get('oldest')?.compressedMemory?.stoppedAt).toBeUndefined();
  } finally {
    for (const { child } of [oldest, middle, newest]) child.kill('SIGTERM');
    await Promise.all([oldest, middle, newest].map(({ child }) => child.exited));
  }
});

test('the next run is stopped only when the share stays, and not beside another stop', async () => {
  const stateRoot = await tempRoot('devkit-next-run-');
  const place = async (label: string, second: number) => {
    const outcome = await admitRun({
      stateRoot,
      concurrentRuns: 3,
      label,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
      holderLease: true,
    });
    if (outcome.status !== 'admitted') throw new Error(JSON.stringify(outcome));
    return outcome;
  };
  const older = await place('older', 1);
  /* By an earlier DevKit: nothing in it looks at the share. */
  const newer = await place('newer', 2);
  /* A process that starts nothing, so nothing of the test itself is ended. */
  const idle = spawnUnderTest([process.execPath, '-e', 'setInterval(() => {}, 1_000)'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const lines: string[] = [];
  let looks = 0;
  let clock = 1_000_000;
  const guard = guardCompressor({
    run: { stateRoot, admissionId: older.admissionId },
    root: idle.pid,
    report: (line) => lines.push(line),
    measure: async () => {
      looks += 1;
      return 0.7;
    },
    readTable: async () => new Map(),
    now: () => clock,
  });
  try {
    await until(() => looks >= 3, 20_000);
    expect(guard.stoppedAt()).toBeNull();
    clock += STOP_GAP_MS;
    await until(() => guard.stoppedAt() === 0.7, 20_000);
    expect(lines).toHaveLength(1);
    expect((await readCompressorState(stateRoot)).stoppedAt).toBe(clock);

    /* The newest one now, right after that stop: it waits for what the stop gives back. */
    clock += STOP_GAP_MS - 1;
    let others = 0;
    const next = guardCompressor({
      run: { stateRoot, admissionId: newer.admissionId },
      root: idle.pid,
      report: () => {},
      measure: async () => {
        others += 1;
        return 0.7;
      },
      readTable: async () => new Map(),
      now: () => clock,
    });
    try {
      await until(() => others >= 3, 20_000);
      expect(next.stoppedAt()).toBeNull();
      clock += 1;
      await until(() => next.stoppedAt() === 0.7, 20_000);
    } finally {
      next.stop();
    }
  } finally {
    guard.stop();
    idle.kill();
    await idle.exited;
    await older.release();
    await newer.release();
  }
});

test('a machine without the figure is asked once, and a share that cannot be read is said once', async () => {
  const stateRoot = await tempRoot('devkit-no-figure-');
  const run = { stateRoot, admissionId: crypto.randomUUID() };
  const lines: string[] = [];
  let absent = 0;
  let unread = 0;
  const without = guardCompressor({
    run,
    root: process.pid,
    report: (line) => lines.push(line),
    measure: async () => {
      absent += 1;
      return null;
    },
  });
  const blind = guardCompressor({
    run,
    root: process.pid,
    report: (line) => lines.push(line),
    measure: async () => {
      unread += 1;
      throw new Error('no answer');
    },
  });
  try {
    await until(() => unread >= 3, 20_000);
    expect(absent).toBe(1);
    expect([without.most(), blind.most()]).toEqual([null, null]);
    expect(lines).toEqual([
      '→ the room for compressed memory is not guarded until it can be read: Error: no answer',
    ]);
  } finally {
    without.stop();
    blind.stop();
  }
});
