import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  clearDeadHold,
  holderOf,
  publishByRename,
  releaseHold,
  takeHold,
} from '../src/process-hold.ts';

const tempRoot = temporaryRoots();

async function goneProcess(): Promise<number> {
  const gone = spawnUnderTest(['true'], { stdout: 'ignore' });
  await gone.exited;
  return gone.pid;
}

test('a build is published by one rename, and one published first stands', async () => {
  const root = await tempRoot('process-hold-publish-');
  const target = path.join(root, 'name');
  const first = path.join(root, 'first');
  await mkdir(first);
  await writeFile(path.join(first, 'file'), 'first');
  expect(await publishByRename(first, target)).toBe(true);

  const late = path.join(root, 'late');
  await mkdir(late);
  await writeFile(path.join(late, 'file'), 'late');
  expect(await publishByRename(late, target)).toBe(false);
  expect(await readFile(path.join(target, 'file'), 'utf8')).toBe('first');
  expect(await readdir(root)).toEqual(['name']);

  /* Anything but a name already published is raised. */
  await expect(publishByRename(path.join(root, 'missing'), target)).rejects.toThrow(
    'ENOENT',
  );
});

test('a regular file is published atomically by link, and the first publication stands sequentially and concurrently', async () => {
  const root = await tempRoot('process-hold-file-publish-');
  const target = path.join(root, 'artifact.bin');
  const first = path.join(root, 'first.tmp');
  await writeFile(first, 'first-bytes');
  expect(await publishByRename(first, target)).toBe(true);
  expect(await readFile(target, 'utf8')).toBe('first-bytes');
  expect(await readdir(root)).toEqual(['artifact.bin']);

  const late = path.join(root, 'late.tmp');
  await writeFile(late, 'late-bytes');
  expect(await publishByRename(late, target)).toBe(false);
  expect(await readFile(target, 'utf8')).toBe('first-bytes');
  expect(await readdir(root)).toEqual(['artifact.bin']);

  /* Concurrent racers: exactly one wins, its bytes stand, and every loser copy is removed. */
  const raceRoot = await tempRoot('process-hold-file-race-');
  const raceTarget = path.join(raceRoot, 'shared.bin');
  const candidates = await Promise.all(
    Array.from({ length: 16 }, async (_, index) => {
      const candidate = path.join(raceRoot, `candidate-${index}.tmp`);
      await writeFile(candidate, `payload-${index}`);
      return { candidate, payload: `payload-${index}` };
    }),
  );
  const outcomes = await Promise.all(
    candidates.map(({ candidate }) => publishByRename(candidate, raceTarget)),
  );
  expect(outcomes.filter(Boolean)).toHaveLength(1);
  const winnerIndex = outcomes.indexOf(true);
  const winner = candidates[winnerIndex];
  expect(winner).toBeDefined();
  expect(await readFile(raceTarget, 'utf8')).toBe(winner?.payload ?? '');
  expect(await readdir(raceRoot)).toEqual(['shared.bin']);

  /* Distinct filesystem errors propagate rather than collapsing to false. */
  const orphan = path.join(root, 'orphan.tmp');
  await writeFile(orphan, 'orphan-bytes');
  await expect(
    publishByRename(orphan, path.join(root, 'no-such-dir', 'artifact.bin')),
  ).rejects.toThrow('ENOENT');
  expect(await readFile(orphan, 'utf8')).toBe('orphan-bytes');
});

test('a hold appears with its holder in it, is taken once, and leaves nothing when released', async () => {
  const root = await tempRoot('process-hold-take-');
  const hold = path.join(root, 'name.hold');
  expect(await takeHold(hold)).toBe(true);
  expect(await holderOf(hold)).toBe(process.pid);
  expect(await takeHold(hold)).toBe(false);
  expect(await readdir(root)).toEqual(['name.hold']);
  await releaseHold(hold);
  await releaseHold(hold);
  expect(await readdir(root)).toEqual([]);
});

test('a hold of a process that is gone is cleared, and a live one is left where it is', async () => {
  const root = await tempRoot('process-hold-clear-');
  const dead = path.join(root, 'dead.hold');
  await mkdir(dead);
  await writeFile(path.join(dead, 'pid'), String(await goneProcess()));
  expect(await clearDeadHold(dead)).toBe(true);

  const live = path.join(root, 'live.hold');
  expect(await takeHold(live)).toBe(true);
  expect(await clearDeadHold(live)).toBe(false);
  expect(await holderOf(live)).toBe(process.pid);

  /* A hold that is not there names nobody to clear; the caller simply takes the name next. */
  expect(await clearDeadHold(path.join(root, 'cleared.hold'))).toBe(false);
  expect(await readdir(root)).toEqual(['live.hold']);
});
