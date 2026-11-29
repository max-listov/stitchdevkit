import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { acquireRunScratch } from '../src/run-scratch.ts';
import {
  RUN_SCRATCH_OWNER_FILE,
  RunScratchOwnerSchema,
  sweepRunScratch,
} from '../src/run-scratch-sweep.ts';
import { writeRunScratchOwner } from './fixtures/run-scratch-owner.ts';

const temp = temporaryRoots();

/** A pid no process holds: the kernel's highest pid is 2^22, never 2^22 - 1 in use. */
const NO_SUCH_PID = 2 ** 22 - 1;

async function thisProcess(): Promise<ProcessInstance> {
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed')
    throw new Error('the test process cannot observe itself', { cause: observed.cause });
  return observed.instance;
}

/** A scratch directory of the prefix whose marker names `pid` as it was recorded. */
async function plant(
  base: string,
  name: string,
  owner: { pid: number; process?: ProcessInstance },
): Promise<string> {
  const directory = path.join(base, name);
  await mkdir(directory);
  await writeRunScratchOwner(directory, {
    pid: owner.pid,
    ...(owner.process ? { process: owner.process } : {}),
    prefix: 'lane',
  });
  return directory;
}

const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  );

/**
 * A pid says who owned a scratch directory only while nothing else holds the number. After a
 * reboot, or once the owner died and the counter wrapped, a living stranger answers to the
 * recorded pid and a pid-only sweep keeps the dead run's tree for as long as the stranger
 * lives. The marker therefore records which process the pid was, and the sweep asks the
 * StitchKit probe about exactly that process.
 *
 * Every case below uses the real probe against this very process: the recorded instance is a
 * copy of what the kernel says about it, altered in the one field the case is about.
 */
describe('a scratch owner is the process that was recorded, not whoever holds its pid', () => {
  test('a run records the instance of its own process in its marker', async () => {
    const base = await temp('devkit-owner-instance-');
    const scratch = await acquireRunScratch({ prefix: 'lane', base });
    try {
      const marker = RunScratchOwnerSchema.parse(
        JSON.parse(
          await readFile(path.join(scratch.root, RUN_SCRATCH_OWNER_FILE), 'utf8'),
        ),
      );
      expect(marker.pid).toBe(process.pid);
      expect(marker.process).toEqual(await thisProcess());
    } finally {
      await scratch.release();
    }
  });

  test('the same process keeps its directory; a reused pid and another boot lose it', async () => {
    const base = await temp('devkit-owner-reuse-');
    const self = await thisProcess();
    const matched = await plant(base, 'lane-matched', {
      pid: process.pid,
      process: self,
    });
    const earlierStartId =
      BigInt(self.startId) > 1n ? String(BigInt(self.startId) - 1n) : '1';
    const reused = await plant(base, 'lane-reused', {
      pid: process.pid,
      process: { ...self, startId: earlierStartId },
    });
    const otherBoot = await plant(base, 'lane-other-boot', {
      pid: process.pid,
      process: { ...self, bootId: `${self.bootId}-earlier` },
    });
    const gone = await plant(base, 'lane-gone', { pid: NO_SUCH_PID, process: self });

    const swept = await sweepRunScratch({ prefix: 'lane', base, graceMs: 60_000 });

    expect(swept.map((entry) => entry.directory).sort()).toEqual(
      [gone, otherBoot, reused].sort(),
    );
    /* The denominator: the process that wrote the marker is still there and still owns it. */
    expect(await exists(matched)).toBe(true);
    expect(await exists(reused)).toBe(false);
    expect(await exists(otherBoot)).toBe(false);
    expect(await exists(gone)).toBe(false);
  });

  test('an owner that cannot be identified keeps its directory and the sweep says why', async () => {
    const base = await temp('devkit-owner-unidentified-');
    const self = await thisProcess();
    const other = await plant(base, 'lane-other-namespace', {
      pid: process.pid,
      process: { ...self, namespace: `${self.namespace}-other` },
    });
    const complaints = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await sweepRunScratch({ prefix: 'lane', base, graceMs: 0 })).toEqual([]);
      expect(await exists(other)).toBe(true);
      expect(complaints.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining(
          `${other}: its owner (pid ${process.pid}) cannot be identified`,
        ),
      ]);
    } finally {
      complaints.mockRestore();
    }
  });

  test('a marker written before the instance was recorded is judged by its pid alone', async () => {
    const base = await temp('devkit-owner-legacy-');
    const alive = await plant(base, 'lane-legacy-alive', { pid: process.pid });
    const dead = await plant(base, 'lane-legacy-dead', { pid: NO_SUCH_PID });

    const swept = await sweepRunScratch({ prefix: 'lane', base, graceMs: 0 });

    expect(swept.map((entry) => entry.directory)).toEqual([dead]);
    expect(await exists(alive)).toBe(true);
  });

  test('a sweep for another account collects that account and leaves the current one', async () => {
    const base = await temp('devkit-owner-account-');
    const dead = await plant(base, 'lane-account-dead', { pid: NO_SUCH_PID });
    const uid = process.getuid?.() ?? 0;

    /* The directory belongs to this account, so a sweep named for another account passes it by. */
    expect(
      await sweepRunScratch({ prefix: 'lane', base, graceMs: 0, ownerUid: uid + 1 }),
    ).toEqual([]);
    expect(await exists(dead)).toBe(true);

    const swept = await sweepRunScratch({
      prefix: 'lane',
      base,
      graceMs: 0,
      ownerUid: uid,
    });
    expect(swept.map((entry) => entry.directory)).toEqual([dead]);
    expect(await exists(dead)).toBe(false);
  });
});
