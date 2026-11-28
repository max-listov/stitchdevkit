import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { processesRootedIn } from '../src/run-scratch-processes.ts';
import { RUN_SCRATCH_OWNER_FILE, sweepRunScratch } from '../src/run-scratch-sweep.ts';
import { DEAD_PID, writeRunScratchOwner } from './fixtures/run-scratch-owner.ts';

const temp = temporaryRoots();
const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');

/** A directory of the prefix, old enough that only its owner decides, with the given owner file. */
async function scratchWith(
  base: string,
  name: string,
  owner: 'dead' | 'corrupt' | 'absent' | 'unreadable',
): Promise<string> {
  const directory = path.join(base, name);
  await mkdir(directory, { recursive: true });
  const ownerFile = path.join(directory, RUN_SCRATCH_OWNER_FILE);
  if (owner === 'dead')
    await writeRunScratchOwner(path.dirname(ownerFile), {
      pid: DEAD_PID,
      prefix: 'lane',
    });
  /* A directory where the file belongs fails the read for root and non-root alike. */
  if (owner === 'unreadable') await mkdir(ownerFile);
  if (owner === 'corrupt') await writeFile(ownerFile, '{ half written');
  await utimes(directory, LONG_AGO, LONG_AGO);
  return directory;
}

const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  );

describe('a sweep removes a directory only when it knows nobody owns it', () => {
  test('a dead owner loses its directory, an unreadable owner file keeps it and says so', async () => {
    const base = await temp('devkit-sweep-owner-');
    const dead = await scratchWith(base, 'lane-dead', 'dead');
    const unreadable = await scratchWith(base, 'lane-unreadable', 'unreadable');
    const complaints = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const swept = await sweepRunScratch({ prefix: 'lane', base });
      expect(swept.map((entry) => entry.directory)).toEqual([dead]);
      expect(await exists(dead)).toBe(false);
      expect(await exists(unreadable)).toBe(true);
      expect(complaints.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining(`${unreadable}: its owner cannot be read`),
      ]);
    } finally {
      complaints.mockRestore();
    }
  });

  test('a half-written or missing owner file is no owner yet, and the grace window decides', async () => {
    const base = await temp('devkit-sweep-grace-');
    const corrupt = await scratchWith(base, 'lane-corrupt', 'corrupt');
    const absent = await scratchWith(base, 'lane-absent', 'absent');
    const fresh = path.join(base, 'lane-fresh');
    await mkdir(fresh);
    await writeFile(path.join(fresh, RUN_SCRATCH_OWNER_FILE), '{ half written');

    const swept = await sweepRunScratch({ prefix: 'lane', base });

    expect(swept.map((entry) => entry.directory).sort()).toEqual(
      [absent, corrupt].sort(),
    );
    expect(await exists(fresh)).toBe(true);
  });

  test('a base that is not there has nothing to sweep and one that cannot be listed has not been swept', async () => {
    const base = await temp('devkit-sweep-base-');
    expect(
      await sweepRunScratch({ prefix: 'lane', base: path.join(base, 'nothing') }),
    ).toEqual([]);
    const aFile = path.join(base, 'a-file');
    await writeFile(aFile, 'x');
    await expect(sweepRunScratch({ prefix: 'lane', base: aFile })).rejects.toMatchObject({
      message: expect.stringContaining('run-scratch-sweep-unavailable'),
      cause: expect.any(Error),
    });
  });
});

describe('the process table is read, or the answer says what it could not read', () => {
  /** A process-table fixture: one directory per pid holding `cwd`, `exe` and `environ`. */
  async function procWith(
    inside: string,
    processes: Record<number, 'inside' | 'elsewhere' | 'gone' | 'unreadable'>,
  ): Promise<string> {
    const proc = await temp('devkit-proc-');
    for (const [pid, kind] of Object.entries(processes)) {
      const directory = path.join(proc, pid);
      await mkdir(directory);
      if (kind === 'gone') continue;
      if (kind === 'unreadable') {
        /* `readlink` of something that is not a link is `EINVAL`: not absence, not a refusal. */
        await writeFile(path.join(directory, 'cwd'), 'not a link');
        continue;
      }
      await symlink(kind === 'inside' ? inside : '/', path.join(directory, 'cwd'));
      await symlink('/bin/sleep', path.join(directory, 'exe'));
      await writeFile(path.join(directory, 'environ'), '');
    }
    return proc;
  }

  test('processes holding the directory are found, and the ones that left are not unchecked', async () => {
    const inside = await temp('devkit-inside-');
    const procRoot = await procWith(inside, {
      4101: 'inside',
      4102: 'elsewhere',
      4103: 'gone',
    });
    expect(await processesRootedIn(inside, { platform: 'linux', procRoot })).toEqual({
      known: true,
      pids: [4101],
      unchecked: [],
    });
  });

  test('a process that cannot be read is reported beside the ones that were, not as an empty answer', async () => {
    const inside = await temp('devkit-inside-');
    const procRoot = await procWith(inside, { 4101: 'inside', 4102: 'unreadable' });
    const answer = await processesRootedIn(inside, { platform: 'linux', procRoot });
    expect(answer.known).toBe(true);
    if (!answer.known) throw new Error('expected a readable table');
    expect(answer.pids).toEqual([4101]);
    expect(answer.unchecked).toEqual([
      expect.stringContaining('process 4102 could not be read'),
    ]);
  });

  test('a table that is not there or cannot be listed is not an empty one', async () => {
    const base = await temp('devkit-proc-base-');
    const missing = await processesRootedIn('/x', {
      platform: 'linux',
      procRoot: path.join(base, 'no-proc'),
    });
    expect(missing).toMatchObject({
      known: false,
      reason: expect.stringContaining('does not exist'),
    });
    const aFile = path.join(base, 'a-file');
    await writeFile(aFile, 'x');
    const unlistable = await processesRootedIn('/x', {
      platform: 'linux',
      procRoot: aFile,
    });
    expect(unlistable).toMatchObject({
      known: false,
      reason: expect.stringContaining('cannot be listed'),
    });
  });
});
