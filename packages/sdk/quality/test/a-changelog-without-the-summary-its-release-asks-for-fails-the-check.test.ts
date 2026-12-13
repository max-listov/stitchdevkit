import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertProductReleaseTreeReady } from '../../release/src/product/product-release-preflight.ts';
import type { ReleaseUnit } from '../../release/src/release/unit-contract.ts';
import { readDeclaredProductUnit } from '../../src/release-declaration-read.ts';
import { checkChangelogs } from '../src/changelog-check.ts';
import { releaseSummaryFindings } from '../src/changelog-summary-check.ts';

/*
 * A project's `## Unreleased` held one bullet and no paragraph above it. `devkit quality check`
 * said `✅ changelog: 1 file(s) read as the release engine reads them`, the gate went green, and
 * `devkit deploy` refused with `release-content-summary-missing`: the parser the check ran reads a
 * section without a summary as well formed, and whether one is required is the release unit's
 * `summaryPolicy`, which the check never read. It reads the unit from the declaration now and asks
 * the tree check the deploy's own question, so the refusal is the deploy's line, at the section.
 */

const tempRoot = temporaryRoots();

const unit: ReleaseUnit = {
  id: 'fixture',
  kind: 'package',
  manifest: 'package.json',
  tagPrefix: 'v',
  changelog: 'CHANGELOG.md',
  shippingPaths: ['src'],
  targets: ['npm'],
  members: [],
  zeroMajorBreaking: 'minor',
};

async function repository(changelog: string): Promise<string> {
  const root = await tempRoot('changelog-summary-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      version: '1.2.0',
      release: { kind: 'minor', audience: [], migration: '' },
    }),
  );
  await writeFile(path.join(root, 'CHANGELOG.md'), changelog);
  return root;
}

const declared =
  (declaredUnit: ReleaseUnit) =>
  async (): ReturnType<typeof readDeclaredProductUnit> => ({
    status: 'declared',
    module: 'scripts/release/project-config.ts',
    unit: declaredUnit,
  });

test('notes without the summary the unit requires fail the check with the line the deploy refuses with', async () => {
  const root = await repository('# Changelog\n\n## 1.2.0\n\n- Only a bullet.\n');
  const deploy = await assertProductReleaseTreeReady({ root, unit }).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(deploy).toStartWith('release-content-summary-missing: fixture 1.2.0:');
  expect(
    await checkChangelogs(root, (repo) => releaseSummaryFindings(repo, declared(unit))),
  ).toEqual({
    files: 1,
    findings: [{ file: 'CHANGELOG.md', line: 3, message: deploy ?? '' }],
  });

  expect(
    await checkChangelogs(root, (repo) =>
      releaseSummaryFindings(repo, declared({ ...unit, summaryPolicy: 'optional' })),
    ),
  ).toEqual({ files: 1, findings: [] });
  const summarised = await repository(
    '# Changelog\n\n## 1.2.0\n\nAdds the second import path.\n\n- Only a bullet.\n',
  );
  expect(
    await checkChangelogs(summarised, (repo) =>
      releaseSummaryFindings(repo, declared(unit)),
    ),
  ).toEqual({
    files: 1,
    findings: [],
  });
  /* Notes not written yet are whether the tree is due for a release, which `devkit check` answers. */
  const unwritten = await repository(
    '# Changelog\n\n## 1.1.0\n\nThe previous release.\n',
  );
  expect(
    await checkChangelogs(unwritten, (repo) =>
      releaseSummaryFindings(repo, declared(unit)),
    ),
  ).toEqual({
    files: 1,
    findings: [],
  });
  /* A declaration the check cannot read is said, not taken for a project without a release. */
  const unreadable = await checkChangelogs(root, (repo) =>
    releaseSummaryFindings(repo, async () => ({
      status: 'unreadable',
      module: 'devkit.config.ts',
      reason: 'stitchdevkit is not installed in this project',
    })),
  );
  expect(unreadable.findings).toEqual([
    {
      file: 'devkit.config.ts',
      line: 1,
      message:
        'the release declaration cannot be read for its release summary policy: stitchdevkit is not installed in this project',
    },
  ]);
});

test('the unit is read from the declaration the release loads, and a project without one has none', async () => {
  const root = await repository('# Changelog\n\n## 1.2.0\n\n- Only a bullet.\n');
  expect(await readDeclaredProductUnit(root)).toEqual({ status: 'none', module: null });
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await writeFile(
    path.join(root, 'scripts/release/project-config.ts'),
    `export const releaseProject = { id: 'fixture', productRelease: { unit: ${JSON.stringify(unit)} } };\n`,
  );
  expect(await readDeclaredProductUnit(root)).toEqual({
    status: 'declared',
    module: 'scripts/release/project-config.ts',
    unit,
  });
  expect(
    (await checkChangelogs(root)).findings.map((finding) => finding.message),
  ).toEqual([
    expect.stringMatching(/^release-content-summary-missing: fixture 1\.2\.0:/),
  ]);
  await writeFile(
    path.join(root, 'scripts/release/project-config.ts'),
    `export const releaseProject = { id: 'fixture' };\n`,
  );
  expect(await readDeclaredProductUnit(root)).toEqual({
    status: 'none',
    module: 'scripts/release/project-config.ts',
  });
});
