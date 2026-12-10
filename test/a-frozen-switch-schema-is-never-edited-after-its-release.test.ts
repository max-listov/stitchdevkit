import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../packages/sdk/src/fs-presence.ts';
import { releaseComparison } from '../scripts/gate-selection.ts';
import { testRequiring } from './fixtures/native-required.ts';
import { requireProcess, runProcessBytes } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * A frozen state file is what a released switch binary reads and writes; the Go compatibility test
 * holds the binary to it (`traffic-switch/internal/state/compatibility_test.go`). That test cannot
 * see whether the frozen file itself was edited together with a field, which is how a schema
 * changes under its old name. Once a release holds a frozen file, the tree holds it byte for byte:
 * a new field is a new schema and a new frozen file, never an edit of a released one.
 */

const FROZEN = 'traffic-switch/internal/state/testdata';
const REPOSITORY = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

/** The frozen files the newest release HEAD descends from holds and the tree no longer holds as they were. */
async function frozenFilesEditedSinceRelease(
  root: string,
): Promise<{ tag: string; released: string[]; edited: string[] } | { refusal: string }> {
  const release = await releaseComparison(root);
  if ('refusal' in release) return release;
  const listed = await requireProcess(
    ['git', 'ls-tree', '-r', '--name-only', release.tag, '--', FROZEN],
    root,
  );
  const released = listed.split('\n').filter((line) => line !== '');
  const edited: string[] = [];
  for (const file of released) {
    const shipped = await runProcessBytes(
      ['git', 'show', `${release.tag}:${file}`],
      root,
    );
    if (shipped.exitCode !== 0) throw new Error(`${release.tag}:${file} cannot be read`);
    const current = await orNullWhenAbsent(() => readFile(path.join(root, file)));
    if (current === null || !Buffer.from(shipped.stdout).equals(current))
      edited.push(file);
  }
  return { tag: release.tag, released, edited };
}

async function write(root: string, file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), contents);
}

/** A repository whose release `v1.0.0` holds one frozen state file and its field list. */
async function releasedRepository(): Promise<{
  root: string;
  git: (...args: string[]) => Promise<string>;
}> {
  const root = await tempRoot('frozen-switch-schema-');
  const git = (...args: string[]) => requireProcess(['git', '-C', root, ...args], root);
  await git('init', '-q');
  await git('config', 'user.email', 'fixture-user@example.invalid');
  await git('config', 'user.name', 'fixture');
  await write(root, 'package.json', '{"version":"1.0.1"}\n');
  await write(root, `${FROZEN}/traffic-switch-state-v1.json`, '{"schema":"v1"}\n');
  await write(root, `${FROZEN}/traffic-switch-state-v1.fields.json`, '["schema"]\n');
  await git('add', '--all');
  await git('commit', '-q', '-m', 'release');
  await git('tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
  return { root, git };
}

test('a frozen file the release holds is held by the tree byte for byte', async () => {
  const { root } = await releasedRepository();
  expect(await frozenFilesEditedSinceRelease(root)).toEqual({
    tag: 'v1.0.0',
    released: [
      `${FROZEN}/traffic-switch-state-v1.fields.json`,
      `${FROZEN}/traffic-switch-state-v1.json`,
    ],
    edited: [],
  });
});

test('a field added together with an edit of the released field list is refused', async () => {
  const { root } = await releasedRepository();
  await write(
    root,
    `${FROZEN}/traffic-switch-state-v1.fields.json`,
    '["schema","added"]\n',
  );
  await write(
    root,
    `${FROZEN}/traffic-switch-state-v1.json`,
    '{"schema":"v1","added":1}\n',
  );
  expect(await frozenFilesEditedSinceRelease(root)).toMatchObject({
    edited: [
      `${FROZEN}/traffic-switch-state-v1.fields.json`,
      `${FROZEN}/traffic-switch-state-v1.json`,
    ],
  });
});

test('a released frozen file removed from the tree is refused, a new one is not', async () => {
  const { root, git } = await releasedRepository();
  await rm(path.join(root, FROZEN, 'traffic-switch-state-v1.json'));
  await write(root, `${FROZEN}/traffic-switch-state-v2.json`, '{"schema":"v2"}\n');
  await git('add', '--all');
  await git('commit', '-q', '-m', 'next');
  expect(await frozenFilesEditedSinceRelease(root)).toMatchObject({
    edited: [`${FROZEN}/traffic-switch-state-v1.json`],
  });
});

test('a repository with no release to compare with says so instead of passing', async () => {
  const root = await tempRoot('frozen-switch-schema-untagged-');
  await requireProcess(['git', '-C', root, 'init', '-q'], root);
  expect(await frozenFilesEditedSinceRelease(root)).toEqual({
    refusal: 'no release tag to compare with',
  });
});

/*
 * Asked of this checkout only where it holds a release tag: the gate's snapshot (a shared clone with
 * tags) and the clean runner (`fetch-depth: 0`) do. A clone without tags or a source archive has no
 * release to compare with, which is the refusal above, not an edit; the lane that demands every
 * test (`DEVKIT_REQUIRE_NATIVE=1`) still fails there.
 */
const tagged = await releaseComparison(REPOSITORY);
const taggedTest = testRequiring(
  'refusal' in tagged ? `a release tag in this checkout (${tagged.refusal})` : null,
);

taggedTest(
  'this repository has not edited a frozen switch schema since its newest release',
  async () => {
    const verdict = await frozenFilesEditedSinceRelease(REPOSITORY);
    expect(verdict).toMatchObject({ edited: [] });
  },
);
