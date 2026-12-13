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
    `release-content-notes-not-declared: widget 1.2.3: "## 1.2.3" in ${packageUnit.changelog} holds no notes; describe the release under it`,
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
  /* The refusal names the unit, the version and where the notes go, not only its code. */
  expect(() => assertReleaseContentNotes(missing)).toThrow(
    `release-content-notes-not-declared: widget 1.2.3: ${packageUnit.changelog} has no "## 1.2.3" section; the release carries 1.2.3, so its notes go under "## 1.2.3" (a version the manifest names before it has a tag is released as named, and "## Unreleased" is not read)`,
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

test('ReleaseContentSchema preserves historical records without summary while assertReleaseContentNotes enforces summaryPolicy', async () => {
  const historical = ReleaseContentSchema.parse({
    status: 'declared',
    schema: 'release-content/v1',
    repositoryId: 'example/app',
    sha: 'a'.repeat(40),
    units: [
      {
        unit: {
          id: 'example-app',
          kind: 'application',
          manifest: 'package.json',
          tagPrefix: 'v',
          changelog: 'CHANGELOG.md',
          shippingPaths: ['src'],
          targets: ['production'],
          members: [],
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
        version: '2026.12.01.1',
        manifest: { path: 'package.json', sha256: '1'.repeat(64), bytes: 42 },
        changelog: { path: 'CHANGELOG.md', sha256: '2'.repeat(64), bytes: 64 },
        notes: { status: 'declared', text: '- Historical bullet without intro summary.' },
      },
    ],
  });
  expect(historical.status).toBe('declared');
  if (historical.status === 'declared') {
    expect(historical.units[0]?.summary).toBeUndefined();
  }

  /* Fleet default requires summary paragraph. */
  expect(() => assertReleaseContentNotes(historical)).toThrow(
    'release-content-summary-missing',
  );

  /* Explicit summaryPolicy: optional permits absent summary. */
  expect(() =>
    assertReleaseContentNotes(historical, { summaryPolicy: 'optional' }),
  ).not.toThrow();

  if (historical.status !== 'declared') throw new Error('expected declared content');
  const firstUnit = historical.units[0];
  if (!firstUnit) throw new Error('expected first release unit');

  /* Even under optional policy, an invalid summary paragraph is refused loudly. */
  const invalidSummary = ReleaseContentSchema.parse({
    ...historical,
    units: [
      {
        ...firstUnit,
        unit: { ...firstUnit.unit, summaryPolicy: 'optional' },
        notes: {
          status: 'declared',
          text: 'Uses `backticks` in intro summary.\n\n- Bullet.',
        },
      },
    ],
  });
  expect(() => assertReleaseContentNotes(invalidSummary)).toThrow(
    'release-content-summary-invalid',
  );

  /* Valid intro summary passes default strict policy and matches extracted summary. */
  const validSummary = ReleaseContentSchema.parse({
    ...historical,
    units: [
      {
        ...firstUnit,
        summary: 'Ship release summary validation for all application releases.',
        notes: {
          status: 'declared',
          text: 'Ship release summary validation for all application releases.\n\n- Bullet.',
        },
      },
    ],
  });
  expect(() => assertReleaseContentNotes(validSummary)).not.toThrow();

  /* Negative control: fabricated entry.summary without an intro paragraph in notes.text fails closed. */
  const fabricatedSummary = ReleaseContentSchema.parse({
    ...historical,
    units: [
      {
        ...firstUnit,
        summary: 'Fabricated summary not present in changelog notes.',
        notes: {
          status: 'declared',
          text: '- Bullet only without an intro paragraph.',
        },
      },
    ],
  });
  expect(() => assertReleaseContentNotes(fabricatedSummary)).toThrow(
    'release-content-summary-mismatch',
  );
});

test('readDeclaredReleaseContent and readProductReleaseContent accept explicit repositoryId without .passport.json and fail closed on conflicts or corruption', async () => {
  const root = await temporary('release-content-no-passport-');
  await initializeReleaseContentFixture(root);
  await git(root, 'rm', '-f', '.passport.json');
  await writeFile(
    path.join(root, packageUnit.changelog),
    '# Changelog\n\n## 1.2.3 — 2026-12-06\n\nShip public library declarations without a committed passport file.\n\n- Support explicit repositoryId when no passport exists.\n',
  );
  await git(root, 'add', '--', packageUnit.changelog);
  await git(root, 'commit', '-m', 'remove passport for public source');
  const noPassportSha = await git(root, 'rev-parse', 'HEAD');

  const declared = await readDeclaredReleaseContent({
    repositoryRoot: root,
    sha: noPassportSha,
    repositoryId: 'example/public-lib',
  });
  expect(declared.status).toBe('declared');
  if (declared.status !== 'declared') throw new Error('expected declared content');
  expect(declared.repositoryId).toBe('example/public-lib');
  const pkgEntry = declared.units.find((entry) => entry.unit.id === packageUnit.id);
  expect(pkgEntry?.summary).toBe(
    'Ship public library declarations without a committed passport file.',
  );

  const product = await readProductReleaseContent({
    repositoryRoot: root,
    sha: noPassportSha,
    unit: applicationUnit,
    repositoryId: 'example/public-lib',
  });
  expect(product.status).toBe('declared');
  if (product.status !== 'declared') throw new Error('expected declared product content');
  expect(product.repositoryId).toBe('example/public-lib');

  /* Negative control: neither .passport.json nor explicit repositoryId refuses without placeholder. */
  await expect(
    readDeclaredReleaseContent({ repositoryRoot: root, sha: noPassportSha }),
  ).rejects.toThrow('release-content-source-unavailable: .passport.json');

  /* Negative control: blank or padded repositoryId refuses schema validation. */
  await expect(
    readDeclaredReleaseContent({
      repositoryRoot: root,
      sha: noPassportSha,
      repositoryId: '   ',
    }),
  ).rejects.toThrow();

  /* Negative control: non-existent SHA refuses even when explicit repositoryId is provided. */
  await expect(
    readReleaseContent({
      repositoryRoot: root,
      sha: 'f'.repeat(40),
      declaration: { units: [packageUnit] },
      repositoryId: 'example/public-lib',
    }),
  ).rejects.toThrow('release-content-source-unavailable');

  /* Negative control: conflicting committed .passport.json refuses loudly. */
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({ identity: { repositoryId: 'example/other-repo' } }),
  );
  await git(root, 'add', '--', '.passport.json');
  await git(root, 'commit', '-m', 'add conflicting passport');
  const conflictSha = await git(root, 'rev-parse', 'HEAD');
  await expect(
    readDeclaredReleaseContent({
      repositoryRoot: root,
      sha: conflictSha,
      repositoryId: 'example/public-lib',
    }),
  ).rejects.toThrow('release-content-repository-id-mismatch');

  /* Positive control: matching committed .passport.json passes with explicit repositoryId. */
  const matched = await readDeclaredReleaseContent({
    repositoryRoot: root,
    sha: conflictSha,
    repositoryId: 'example/other-repo',
  });
  expect(matched.status === 'declared' && matched.repositoryId).toBe(
    'example/other-repo',
  );

  /* Negative control: corrupt JSON in committed .passport.json refuses even with explicit repositoryId. */
  await writeFile(path.join(root, '.passport.json'), '{not-valid-json');
  await git(root, 'add', '--', '.passport.json');
  await git(root, 'commit', '-m', 'corrupt passport json');
  const corruptJsonSha = await git(root, 'rev-parse', 'HEAD');
  await expect(
    readDeclaredReleaseContent({
      repositoryRoot: root,
      sha: corruptJsonSha,
      repositoryId: 'example/public-lib',
    }),
  ).rejects.toThrow('release-content-passport-invalid');

  /* Negative control: schema-invalid committed .passport.json refuses even with explicit repositoryId. */
  await writeFile(path.join(root, '.passport.json'), JSON.stringify({ identity: {} }));
  await git(root, 'add', '--', '.passport.json');
  await git(root, 'commit', '-m', 'schema-invalid passport');
  const invalidSchemaSha = await git(root, 'rev-parse', 'HEAD');
  await expect(
    readDeclaredReleaseContent({
      repositoryRoot: root,
      sha: invalidSchemaSha,
      repositoryId: 'example/public-lib',
    }),
  ).rejects.toThrow('release-content-passport-invalid');
});
