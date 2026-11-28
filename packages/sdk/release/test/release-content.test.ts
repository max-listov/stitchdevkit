import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  readDeclaredReleaseContent,
  readProductReleaseContent,
  readReleaseContent,
} from '../src/release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  ReleaseContentSchema,
} from '../src/release/content-contract.ts';
import {
  applicationUnit,
  commitReleaseContentFixture,
  initializeReleaseContentFixture,
  packageUnit,
} from './fixtures/release-content.ts';

const temporary = temporaryRoots();

test('content contracts bundle for a browser without runtime imports', async () => {
  const root = await temporary('release-content-browser-');
  const output = path.join(root, 'browser.js');
  await requireProcess(
    [
      'bun',
      'build',
      path.join(import.meta.dir, '../src/release/content-contract.ts'),
      '--target=browser',
      '--outfile',
      output,
    ],
    root,
  );
  const text = await readFile(output, 'utf8');
  expect(text).not.toContain('bun:ffi');
  expect(text).not.toContain('node:');
});

test('committed content describes CalVer applications, packages and lockstep suites after a later release', async () => {
  const root = await temporary('release-content-');
  const sha = await initializeReleaseContentFixture(root);
  const first = await readDeclaredReleaseContent({ repositoryRoot: root, sha });
  expect(first.status).toBe('declared');
  if (first.status !== 'declared') throw new Error('fixture description missing');
  expect(first.units.map((entry) => entry.unit.kind)).toEqual([
    'suite',
    'package',
    'application',
  ]);
  expect(first.units.map((entry) => entry.version)).toEqual([
    '1.2.3',
    '1.2.3',
    '2026.10.08.2',
  ]);
  for (const entry of first.units) {
    expect(entry.notes.status).toBe('declared');
    expect(entry.manifest.path).toBe(entry.unit.manifest);
    expect(entry.changelog.bytes).toBeGreaterThan(0);
  }
  const next = await commitReleaseContentFixture(root, '1.2.4', '2026.10.08.3');
  expect(
    (await readDeclaredReleaseContent({ repositoryRoot: root, sha: next })).status,
  ).toBe('declared');
  expect(await readDeclaredReleaseContent({ repositoryRoot: root, sha })).toEqual(first);
  const app = await readProductReleaseContent({
    repositoryRoot: root,
    sha,
    unit: applicationUnit,
  });
  expect(app.status === 'declared' && app.units[0]?.version).toBe('2026.10.08.2');
  expect(() => assertReleaseContentIdentity(first, { sha: next })).toThrow(
    'release-content-identity-mismatch',
  );
  expect(() => assertReleaseContentIdentity(first, { sha, unitId: 'foreign' })).toThrow(
    'release-content-identity-mismatch',
  );
  expect(() =>
    assertReleaseContentIdentity(first, { sha, repositoryId: 'foreign/repository' }),
  ).toThrow('release-content-identity-mismatch');
  expect(() =>
    assertReleaseContentIdentity(first, { sha, unitId: 'web', version: '1.2.3' }),
  ).toThrow('release-content-identity-mismatch');
  const unit = first.units[0];
  if (!unit) throw new Error('fixture unit required');
  expect(
    ReleaseContentSchema.safeParse({
      ...first,
      units: [{ ...unit, manifest: { ...unit.manifest, path: 'foreign.json' } }],
    }).success,
  ).toBe(false);
  expect(ReleaseContentSchema.safeParse({ ...first, units: [unit, unit] }).success).toBe(
    false,
  );
});

test('empty and missing notes, unavailable descriptions and undeclared units remain distinct', async () => {
  const root = await temporary('release-content-absence-');
  await initializeReleaseContentFixture(root);
  await writeFile(path.join(root, packageUnit.changelog), '## 1.2.3\n\n');
  await git(root, 'add', '--', packageUnit.changelog);
  await git(root, 'commit', '-m', 'empty notes');
  const input = {
    repositoryRoot: root,
    sha: await git(root, 'rev-parse', 'HEAD'),
    declaration: { units: [packageUnit] },
  };
  const empty = await readReleaseContent(input);
  expect(empty.status === 'declared' && empty.units[0]?.notes.status).toBe('empty');
  expect(() => assertReleaseContentNotes(empty)).toThrow(
    'release-content-notes-not-declared',
  );
  await writeFile(
    path.join(root, packageUnit.changelog),
    '## 1.2.2\n\nPrevious release.\n',
  );
  await git(root, 'add', '--', packageUnit.changelog);
  await git(root, 'commit', '-m', 'previous notes only');
  const missing = await readReleaseContent({
    ...input,
    sha: await git(root, 'rev-parse', 'HEAD'),
  });
  expect(missing.status === 'declared' && missing.units[0]?.notes.status).toBe(
    'not-declared',
  );
  await writeFile(path.join(root, 'package.json'), '{"version":"1.2.3"}');
  await git(root, 'add', '--', 'package.json');
  await git(root, 'commit', '-m', 'legacy unit declaration');
  expect(
    await readDeclaredReleaseContent({
      repositoryRoot: root,
      sha: await git(root, 'rev-parse', 'HEAD'),
    }),
  ).toEqual({ status: 'unavailable', reason: 'release-unit-not-declared' });
  await expect(readReleaseContent({ ...input, sha: 'f'.repeat(40) })).rejects.toThrow(
    'release-content-source-unavailable',
  );
  await expect(
    readReleaseContent({
      ...input,
      declaration: {
        ...input.declaration,
        units: [{ ...packageUnit, manifest: '../package.json' }],
      },
    }),
  ).rejects.toThrow();
});
