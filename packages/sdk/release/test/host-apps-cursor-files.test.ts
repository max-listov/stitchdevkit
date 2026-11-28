import { expect, test } from 'bun:test';
import { readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { pruneCursorFiles } from '../src/host-apps/cursor-files.ts';

const tempRoot = temporaryRoots();
const DAY = 24 * 60 * 60 * 1_000;
const NOW = Date.parse('2026-10-16T00:00:00.000Z');
const pattern = /^hal1_[A-Za-z0-9_-]{32,96}\.json$/;

function cursorName(seed: string): string {
  return `hal1_${seed.padEnd(40, 'x')}.json`;
}

async function aged(directory: string, name: string, ageMs: number, content = '{}') {
  const file = path.join(directory, name);
  await writeFile(file, content);
  const at = new Date(NOW - ageMs);
  await utimes(file, at, at);
}

const prune = (directory: string, maximumFiles = 10_000) =>
  pruneCursorFiles({
    directory,
    namePattern: pattern,
    nowMs: NOW,
    lifetimeMs: 15 * 60 * 1_000,
    tombstoneMs: DAY,
    maximumFiles,
    label: 'test cursor',
  });

test('a cursor leaves with its age, whatever the file holds, and a stranger stays', async () => {
  const directory = await tempRoot('devkit-cursor-prune-');
  await aged(directory, cursorName('fresh'), 60_000);
  await aged(directory, cursorName('tombstone'), 2 * 60 * 60 * 1_000);
  await aged(directory, cursorName('expired'), 2 * DAY);
  await aged(directory, cursorName('corrupt'), 2 * DAY, 'not json at all');
  await aged(directory, 'operator-notes.txt', 30 * DAY);

  await prune(directory);

  expect((await readdir(directory)).sort()).toEqual(
    [cursorName('fresh'), cursorName('tombstone'), 'operator-notes.txt'].sort(),
  );
});

test('the cap removes the oldest cursors first', async () => {
  const directory = await tempRoot('devkit-cursor-cap-');
  await aged(directory, cursorName('a'), 3_000);
  await aged(directory, cursorName('b'), 2_000);
  await aged(directory, cursorName('c'), 1_000);

  await prune(directory, 2);

  expect((await readdir(directory)).sort()).toEqual(
    [cursorName('b'), cursorName('c')].sort(),
  );
});

test('a directory that is not there prunes nothing', async () => {
  const directory = path.join(await tempRoot('devkit-cursor-absent-'), 'missing');
  await prune(directory);
  expect(await readdir(path.dirname(directory))).toEqual([]);
});
