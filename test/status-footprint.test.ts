import { expect, test } from 'bun:test';
import { link, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  bytesOfPlace,
  footprintPlaces,
  measureFootprint,
  readFootprint,
} from '../scripts/status-footprint.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

async function machine() {
  const root = await tempRoot('status-footprint-');
  const temporary = path.join(root, 'tmp');
  const cache = path.join(root, 'cache/stitchdevkit');
  const transactions = path.join(root, 'transactions');
  await Promise.all(
    [temporary, cache, transactions].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  return { root, places: { temporary, cache, transactions } };
}

test('the footprint counts what a run left and not what else lives in the temporary directory', async () => {
  const { places } = await machine();
  await mkdir(path.join(places.temporary, 'stitchdevkit-test-AbC123'));
  await writeFile(
    path.join(places.temporary, 'stitchdevkit-test-AbC123/owner'),
    'x'.repeat(2048),
  );
  await mkdir(path.join(places.temporary, '.1f73a8b1e3098d67-1.stitchdevkit'));
  await writeFile(
    path.join(places.temporary, '.1f73a8b1e3098d67-1.stitchdevkit/a'),
    'y'.repeat(4096),
  );
  await mkdir(path.join(places.temporary, '.1f73a8b1e3098d67-2.stitchkit'));
  await writeFile(
    path.join(places.temporary, '.1f73a8b1e3098d67-2.stitchkit/a'),
    'y'.repeat(8192),
  );
  await writeFile(
    path.join(places.temporary, 'someone-elses-file'),
    'z'.repeat(1_000_000),
  );
  await writeFile(path.join(places.cache, 'entry'), 'c'.repeat(8192));
  const line = await readFootprint(places);
  expect(line.state).toBe('ok');
  expect(line.detail).toStartWith('run roots 1 (');
  expect(line.detail).toContain('install debris 1 (');
  expect(line.detail).toContain('release transactions 0.00 GiB');
  // The unrelated megabyte is outside the figure: both entries together are far under it.
  expect(line.detail).not.toContain('0.01 GiB');
});

test('a place that cannot be measured makes the line unknown, never a smaller number', async () => {
  const { places } = await machine();
  const failing = async () => {
    throw new Error('EACCES');
  };
  expect(await readFootprint(places, failing)).toMatchObject({
    state: 'unknown',
    detail: 'size unmeasurable',
  });
  expect(
    await readFootprint({
      ...places,
      temporary: path.join(places.temporary, 'absent'),
    }),
  ).toMatchObject({ state: 'unknown', detail: 'temporary unreadable' });
});

test('a machine without a release owner says its transactions are not located', async () => {
  const { places } = await machine();
  const line = await readFootprint({ ...places, transactions: null });
  expect(line.state).toBe('ok');
  expect(line.detail).toContain('release transactions not located');
});

test('the places follow the cache home the environment names', () => {
  expect(footprintPlaces({ XDG_CACHE_HOME: '/srv/cache' }, '/srv/tx')).toMatchObject({
    cache: '/srv/cache/stitchdevkit',
    transactions: '/srv/tx',
  });
});

test('an account’s scratch root is counted by the runs inside it, and a root that cannot be listed is named, not counted as empty', async () => {
  const { places } = await machine();
  const mine = path.join(places.temporary, 'stitchdevkit-1000');
  await mkdir(path.join(mine, 'stitchdevkit-gates-aaaaaa'), { recursive: true });
  await mkdir(path.join(mine, 'bun-test-install-cache-bbbbbb'));
  await writeFile(path.join(mine, 'bun-test-install-cache-bbbbbb/x'), 'x'.repeat(4096));
  /* A file where a root belongs cannot be listed, as another account's 0700 root cannot. */
  const foreign = path.join(places.temporary, 'stitchdevkit-1001');
  await writeFile(foreign, 'not a directory');

  const footprint = await measureFootprint(places);

  expect(footprint).toMatchObject({
    schema: 'devkit-footprint/v1',
    state: 'ok',
    scratchRoots: [mine],
    unreadableRoots: [foreign],
    runs: { count: 2 },
  });
  if (footprint.state !== 'ok') throw new Error('expected a measured footprint');
  expect(footprint.runs.bytes).toBeGreaterThanOrEqual(4096);
  expect(footprint.transactions).toMatchObject({ bytes: expect.any(Number) });
  const line = await readFootprint(places);
  expect(line.detail).toStartWith('run roots 2 (');
  expect(line.detail).toContain('1 scratch root(s) not readable here, not counted');
});

test('the JSON footprint is read-only: it prints what is there and removes nothing', async () => {
  const { root, places } = await machine();
  const scratchRoot = path.join(places.temporary, `stitchdevkit-${process.getuid?.()}`);
  await mkdir(path.join(scratchRoot, 'stitchdevkit-gates-aaaaaa'), { recursive: true });
  await writeFile(
    path.join(scratchRoot, 'stitchdevkit-gates-aaaaaa/owner'),
    'x'.repeat(8192),
  );

  const answered = await runProcess(
    ['bun', path.resolve(import.meta.dir, '../scripts/status-footprint.ts'), '--json'],
    root,
    {
      environmentWith: {
        TMPDIR: places.temporary,
        XDG_CACHE_HOME: path.dirname(places.cache),
      },
    },
  );

  expect(answered.exitCode).toBe(0);
  expect(JSON.parse(answered.stdout)).toMatchObject({
    schema: 'devkit-footprint/v1',
    state: 'ok',
    scratchRoots: [scratchRoot],
    runs: { count: 1 },
  });
  expect(
    await Bun.file(path.join(scratchRoot, 'stitchdevkit-gates-aaaaaa/owner')).exists(),
  ).toBe(true);
  const refused = await runProcess(
    ['bun', path.resolve(import.meta.dir, '../scripts/status-footprint.ts'), '--delete'],
    root,
  );
  expect(refused.exitCode).toBe(64);
});

test('the bytes are counted without du: apparent sizes, a hard link once, a missing place as nothing', async () => {
  const { places } = await machine();
  const place = path.join(places.temporary, 'sized');
  await mkdir(path.join(place, 'nested'), { recursive: true });
  await writeFile(path.join(place, 'a'), 'x'.repeat(1000));
  await writeFile(path.join(place, 'nested/b'), 'x'.repeat(234));
  await link(path.join(place, 'a'), path.join(place, 'nested/a-again'));
  await symlink(path.join(place, 'a'), path.join(place, 'link'));
  expect(await bytesOfPlace(place)).toBe(1234);
  expect(await bytesOfPlace(path.join(place, 'a'))).toBe(1000);
  expect(await bytesOfPlace(path.join(place, 'absent'))).toBe(0);
  expect(await bytesOfPlace(path.join(place, 'a/below-a-file'))).toBe(0);
});

test('the extraction directories of DevKit are counted apart from those of other packages', async () => {
  const { places } = await machine();
  const leftovers: Array<[string, number]> = [
    ['.1f73a8b1e3098d67-1.stitchdevkit', 3000],
    ['.1f73a8b1e3098d67-2.stitchkit', 5000],
    ['.1f73a8b1e3098d67-3.node-gyp', 7000],
    /* Not a Bun extraction name at all: counted nowhere. */
    ['.cache-of-something', 9000],
  ];
  for (const [name, size] of leftovers) {
    await mkdir(path.join(places.temporary, name));
    await writeFile(path.join(places.temporary, name, 'f'), 'x'.repeat(size));
  }
  const footprint = await measureFootprint(places);
  if (footprint.state !== 'ok') throw new Error('expected a measured footprint');
  expect(footprint.installDebris).toEqual({ count: 1, bytes: 3000 });
  expect(footprint.foreignInstallDebris).toEqual({ count: 2, bytes: 12000 });
  const line = await readFootprint(places);
  expect(line.detail).toContain('install debris 1 (');
  expect(line.detail).toContain("other packages' extraction 2 (");
});
