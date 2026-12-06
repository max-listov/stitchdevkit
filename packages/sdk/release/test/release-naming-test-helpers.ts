import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import type { ReleaseUnit } from '../src/release/unit-contract.ts';

/** This helper admits every source; which source a gate must have proved is proved by the naming-gate tests. */
export const admitEverySource = async (_sources: readonly string[]) => {};

export const calendarUnit: ReleaseUnit = {
  id: 'fixture-app',
  kind: 'application',
  manifest: 'package.json',
  tagPrefix: 'v',
  changelog: 'CHANGELOG.md',
  shippingPaths: ['src'],
  targets: ['fixture-app'],
  members: [],
  versionStrategy: { kind: 'calendar', timeZone: 'Asia/Novosibirsk' },
};

/* 2026-09-24 12:00 in Novosibirsk. */
export const now = new Date('2026-09-24T05:00:00Z');

/** A repository at a published calendar version, with a bare `origin` beside it. */
export async function createNamingRepository(
  tempRoot: TemporaryRoot,
  version = '2026.09.24.1',
): Promise<{ root: string; origin: string }> {
  const base = await tempRoot('release-naming-');
  const origin = path.join(base, 'origin.git');
  const root = path.join(base, 'work');
  await git(base, 'init', '--quiet', '--bare', origin);
  await git(base, 'init', '--quiet', '-b', 'main', root);
  await git(root, 'config', 'user.name', 'Fixture');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await git(root, 'remote', 'add', 'origin', origin);
  await Bun.write(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(
    path.join(root, 'package.json'),
    `{\n  "name": "fixture-app",\n  "version": "${version}",\n  "release": { "kind": "patch", "audience": [], "migration": "" }\n}\n`,
  );
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## ${version} — 2026-09-24\n\nFirst delivery of the fixture.\n\n- First delivery of the fixture.\n`,
  );
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  return { root, origin };
}

export async function change(
  root: string,
  file: string,
  content: string,
  message: string,
) {
  await Bun.write(path.join(root, file), content);
  await git(root, 'add', file);
  await git(root, 'commit', '--quiet', '-m', message);
}

export const prepare = (root: string) =>
  prepareProductReleaseVersion({
    repositoryRoot: root,
    branch: 'main',
    admitNaming: admitEverySource,
    unit: calendarUnit,
    now,
  });
