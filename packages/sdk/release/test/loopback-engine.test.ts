import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PREPARED_SDK_ENVIRONMENT } from '../../../../test/fixtures/prepared-sdk.ts';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loopbackEngineName } from './fixtures/loopback-engine.ts';
import { publishOnce } from './fixtures/publish-once.ts';
import { sourceDigest } from './fixtures/source-digest.ts';

const tempRoot = temporaryRoots();
const sourceRoot = path.resolve(import.meta.dir, '../src');
const packageRoot = path.resolve(import.meta.dir, '../..');
/** Long enough for a loaded machine; the builds here only write one file. */
const HOLD_LIMIT_MS = 30_000;

/** A build that counts itself and writes the one file a published engine holds. */
function countedBuild(builds: { count: number }, content = 'engine') {
  return async (scratch: string) => {
    builds.count += 1;
    await writeFile(path.join(scratch, 'engine.js'), content);
  };
}

test('processes asking for one fixture build at once build it once, and a later one reads it', async () => {
  const root = await tempRoot('loopback-engine-once-');
  const graphRoot = path.join(root, 'engine-same');
  const builds = { count: 0 };
  await Promise.all(
    Array.from({ length: 4 }, () =>
      publishOnce(graphRoot, countedBuild(builds), HOLD_LIMIT_MS),
    ),
  );
  expect(builds.count).toBe(1);
  await publishOnce(graphRoot, countedBuild(builds), HOLD_LIMIT_MS);
  expect(builds.count).toBe(1);
  expect(await readFile(path.join(graphRoot, 'engine.js'), 'utf8')).toBe('engine');

  /* Another input is another name, and another name is built. */
  await publishOnce(path.join(root, 'engine-other'), countedBuild(builds), HOLD_LIMIT_MS);
  expect(builds.count).toBe(2);
});

test('a hold whose holder is gone is taken over, and a failed build leaves the name free', async () => {
  const root = await tempRoot('loopback-engine-hold-');
  const graphRoot = path.join(root, 'engine-abandoned');
  const gone = spawnUnderTest(['true'], { stdout: 'ignore' });
  await gone.exited;
  await mkdir(`${graphRoot}.hold`);
  await writeFile(path.join(`${graphRoot}.hold`, 'pid'), String(gone.pid));
  const builds = { count: 0 };
  await publishOnce(graphRoot, countedBuild(builds), HOLD_LIMIT_MS);
  expect(builds.count).toBe(1);

  const refused = path.join(root, 'engine-refused');
  await expect(
    publishOnce(
      refused,
      async () => {
        throw new Error('fixture build refused');
      },
      HOLD_LIMIT_MS,
    ),
  ).rejects.toThrow('fixture build refused');
  await publishOnce(refused, countedBuild(builds), HOLD_LIMIT_MS);
  expect(builds.count).toBe(2);
});

/*
 * A holder that was thought dead and lost its hold can still publish its build; the one that took
 * the name over then finds the name published when it renames its own build there. What was
 * published first stands and the late build is dropped, never raised.
 */
test('a build whose name was published while it built yields to what was published', async () => {
  const root = await tempRoot('loopback-engine-late-');
  const graphRoot = path.join(root, 'engine-late');
  await publishOnce(
    graphRoot,
    async (scratch) => {
      await mkdir(graphRoot);
      await writeFile(path.join(graphRoot, 'engine.js'), 'published first');
      await writeFile(path.join(scratch, 'engine.js'), 'built late');
    },
    HOLD_LIMIT_MS,
  );
  expect(await readFile(path.join(graphRoot, 'engine.js'), 'utf8')).toBe(
    'published first',
  );
  expect((await readdir(root)).sort()).toEqual(['engine-late']);
});

test('the engine is named after the run’s prepared tree only for that tree’s own package', async () => {
  const computed = `engine-${await sourceDigest(sourceRoot)}`;
  expect(await loopbackEngineName(sourceRoot, {})).toBe(computed);

  const root = await tempRoot('loopback-engine-name-');
  const descriptor = async (owner: string, tree: string) => {
    const file = path.join(root, `${tree.slice(0, 1)}-${path.basename(owner)}.json`);
    await writeFile(
      file,
      JSON.stringify({
        packageRoot: owner,
        sourceDigest: tree,
        archivePath: path.join(root, 'archive.tgz'),
        archiveDigest: '0'.repeat(64),
        manifestPath: path.join(root, 'archive.tgz.manifest.json'),
        manifestDigest: '0'.repeat(64),
      }),
    );
    return { [PREPARED_SDK_ENVIRONMENT]: file };
  };
  const owner = await realpath(packageRoot);
  const prepared = await loopbackEngineName(
    sourceRoot,
    await descriptor(owner, 'a'.repeat(64)),
  );
  expect(prepared).toMatch(/^engine-[0-9a-f]{16}$/);
  expect(prepared).not.toBe(computed);
  expect(
    await loopbackEngineName(sourceRoot, await descriptor(owner, 'a'.repeat(64))),
  ).toBe(prepared);
  /* A tree with another digest is another engine. */
  expect(
    await loopbackEngineName(sourceRoot, await descriptor(owner, 'b'.repeat(64))),
  ).not.toBe(prepared);
  /* The Bun, the platform and the architecture that build it, and which sources, are each in the name. */
  const running: { bun: string; platform: string; arch: string } = {
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
  };
  const named = async (runtime: typeof running, sources = sourceRoot) =>
    loopbackEngineName(sources, await descriptor(owner, 'a'.repeat(64)), runtime);
  expect(await named(running)).toBe(prepared);
  for (const other of [
    { ...running, bun: `${Bun.version}-other` },
    { ...running, platform: 'another-platform' },
    { ...running, arch: 'another-arch' },
  ])
    expect(await named(other)).not.toBe(prepared);
  expect(await named(running, path.join(packageRoot, 'src'))).not.toBe(prepared);
  /* A run prepared for another package says nothing about this one, which reads its own sources. */
  expect(
    await loopbackEngineName(sourceRoot, await descriptor(root, 'a'.repeat(64))),
  ).toBe(computed);
});
