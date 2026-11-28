import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { ReleaseUnitSchema } from '../../src/release/unit-contract.ts';
import { writeFixturePassport } from '../project-fixture.ts';

export const packageUnit = ReleaseUnitSchema.parse({
  id: 'widget',
  kind: 'package',
  manifest: 'packages/widget/package.json',
  changelog: 'packages/widget/CHANGELOG.md',
  shippingPaths: ['packages/widget'],
  targets: ['linux-x64'],
  tagPrefix: 'v',
  members: [],
  zeroMajorBreaking: 'minor',
});
export const applicationUnit = ReleaseUnitSchema.parse({
  id: 'web',
  kind: 'application',
  manifest: 'package.json',
  changelog: 'nested/NOTES.md',
  shippingPaths: ['nested'],
  targets: ['linux-x64'],
  tagPrefix: 'v',
  members: [],
  versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
});
export const suiteUnit = ReleaseUnitSchema.parse({
  id: 'all',
  kind: 'suite',
  manifest: 'release.json',
  changelog: 'RELEASES.md',
  shippingPaths: ['packages', 'nested'],
  targets: ['linux-x64'],
  tagPrefix: 'v',
  members: ['packages/widget/package.json'],
  zeroMajorBreaking: 'minor',
});

export async function commitReleaseContentFixture(
  root: string,
  version = '1.2.3',
  calendar = '2026.10.08.2',
): Promise<string> {
  await mkdir(path.join(root, 'packages/widget'), { recursive: true });
  await mkdir(path.join(root, 'nested'), { recursive: true });
  await writeFixturePassport(root, []);
  const passport = await Bun.file(path.join(root, '.passport.json')).json();
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      ...passport,
      identity: { ...passport.identity, project: 'fixture' },
    }),
  );
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      version: calendar,
      releaseUnits: [suiteUnit, packageUnit, applicationUnit],
    }),
  );
  for (const [file, value] of [
    ['release.json', version],
    [packageUnit.manifest, version],
  ]) {
    if (!file || !value) throw new Error('fixture file/value required');
    await writeFile(path.join(root, file), JSON.stringify({ version: value }));
  }
  for (const [file, value] of [
    [suiteUnit.changelog, version],
    [packageUnit.changelog, version],
    [applicationUnit.changelog, calendar],
  ]) {
    if (!file || !value) throw new Error('fixture file/value required');
    await writeFile(
      path.join(root, file),
      `## ${value}\n\nDeliver the declared ${file} changes.\n`,
    );
  }
  await git(
    root,
    'add',
    '--',
    '.passport.json',
    'package.json',
    'release.json',
    'RELEASES.md',
    'packages/widget',
    'nested',
  );
  await git(root, 'commit', '-m', `release ${version}`);
  return git(root, 'rev-parse', 'HEAD');
}

export async function initializeReleaseContentFixture(root: string): Promise<string> {
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Release Test');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  return commitReleaseContentFixture(root);
}
