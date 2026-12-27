import { expect, test } from 'bun:test';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GO_BUILD_CACHE_FRESH_MS, trimGoBuildCache } from '../scripts/go-build-cache.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const NOW = Date.UTC(2026, 0, 10);
const KIB = 1024;

async function cacheOf(entries: Record<string, number>): Promise<string> {
  const cache = await tempRoot('go-cache-');
  for (const [name, usedMs] of Object.entries(entries)) {
    const file = path.join(cache, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'x'.repeat(64 * KIB));
    await utimes(file, new Date(usedMs), new Date(usedMs));
  }
  return cache;
}

test('a Go build cache over its limit loses the entries used longest ago and nothing that is not an entry', async () => {
  const day = 24 * 3_600_000;
  const cache = await cacheOf({
    '00/oldest-d': NOW - 4 * day,
    '01/older-a': NOW - 3 * day,
    'ff/recent-d': NOW - day,
    'trim.txt': NOW - 9 * day,
    '00/README': NOW - 9 * day,
  });
  const trimmed = await trimGoBuildCache(cache, { limitBytes: 100 * KIB, nowMs: NOW });
  expect(trimmed).toEqual({ bytes: 64 * KIB, removedBytes: 128 * KIB });
  expect((await readdir(cache, { recursive: true })).sort()).toEqual([
    '00',
    '00/README',
    '01',
    'ff',
    'ff/recent-d',
    'trim.txt',
  ]);
  /* Within the limit nothing goes, and a cache that was never made is an empty one. */
  expect(await trimGoBuildCache(cache, { limitBytes: 64 * KIB, nowMs: NOW })).toEqual({
    bytes: 64 * KIB,
    removedBytes: 0,
  });
  expect(await trimGoBuildCache(path.join(cache, 'absent'))).toEqual({
    bytes: 0,
    removedBytes: 0,
  });
});

test('an entry a neighbour may be opening stays over the limit', async () => {
  const cache = await cacheOf({
    '00/a-d': NOW - GO_BUILD_CACHE_FRESH_MS + 60_000,
    '01/b-d': NOW - GO_BUILD_CACHE_FRESH_MS - 60_000,
  });
  expect(await trimGoBuildCache(cache, { limitBytes: 0, nowMs: NOW })).toEqual({
    bytes: 64 * KIB,
    removedBytes: 64 * KIB,
  });
  expect(await readdir(path.join(cache, '00'))).toEqual(['a-d']);
});
