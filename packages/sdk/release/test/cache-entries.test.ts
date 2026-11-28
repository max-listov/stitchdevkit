import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { keyedCacheEntries, removeEntriesBeyond } from '../src/engine/cache-entries.ts';

const tempRoot = temporaryRoots();
const digest = (fill: string) => fill.repeat(64);

async function entryUsedMinutesAgo(root: string, name: string, minutes: number) {
  const target = path.join(root, name);
  await mkdir(target, { recursive: true });
  const moment = new Date(Date.now() - minutes * 60 * 1000);
  await utimes(target, moment, moment);
}

describe('content-keyed cache entries', () => {
  test('are the digest-named directories, newest use first; staging and files are not entries', async () => {
    const root = await tempRoot('cache-entries-');
    await entryUsedMinutesAgo(root, digest('a'), 30);
    await entryUsedMinutesAgo(root, digest('b'), 5);
    await entryUsedMinutesAgo(root, `${digest('c')}.preparing-1`, 1);
    await writeFile(path.join(root, 'verdict.json'), '{}');
    expect((await keyedCacheEntries(root)).map((entry) => entry.name)).toEqual([
      digest('b'),
      digest('a'),
    ]);
  });

  test('removal keeps the newest entries and reports exactly what it removed', async () => {
    const root = await tempRoot('cache-entries-beyond-');
    await entryUsedMinutesAgo(root, digest('a'), 30);
    await entryUsedMinutesAgo(root, digest('b'), 20);
    await entryUsedMinutesAgo(root, digest('c'), 10);
    const removed = await removeEntriesBeyond(root, await keyedCacheEntries(root), 2);
    expect(removed.map((entry) => entry.name)).toEqual([digest('a')]);
    expect((await readdir(root)).sort()).toEqual([digest('b'), digest('c')]);
  });
});
