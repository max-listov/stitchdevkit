import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { readLockedVersions } from '../src/deps/locked-versions.ts';

const roots = temporaryRoots();

const lock = (packages: Record<string, unknown[]>) => ({
  lockfileVersion: 1,
  workspaces: {
    '': {
      name: 'example',
      dependencies: { kit: '0.2.1', '@example/app': 'workspace:*', color: '^2.0.0' },
      devDependencies: { tool: '1.0.0' },
    },
  },
  packages: {
    kit: ['kit@0.2.1', '', {}, 'sha512-a'],
    color: ['color@2.0.0', '', {}, 'sha512-b'],
    tool: ['tool@1.0.0', '', { dependencies: { kit: '0.2.0' } }, 'sha512-c'],
    '@example/app': ['@example/app@workspace:app'],
    ...packages,
  },
});

async function copiesOf(packages: Record<string, unknown[]>) {
  const root = await roots('deps-second-copies-');
  await Bun.write(path.join(root, 'bun.lock'), JSON.stringify(lock(packages)));
  return (await readLockedVersions(root)).secondCopies();
}

test('a direct dependency that another one brings in a different version is named with its range', async () => {
  expect(await copiesOf({ 'tool/kit': ['kit@0.2.0', '', {}, 'sha512-d'] })).toEqual([
    {
      packageName: 'kit',
      version: '0.2.1',
      under: 'tool',
      otherVersion: '0.2.0',
      asks: '0.2.0',
    },
  ]);
});

test('one version, a copy under a workspace member and one below a transitive package are not', async () => {
  expect(
    await copiesOf({
      'tool/kit': ['kit@0.2.1', '', {}, 'sha512-a'],
      '@example/app/kit': ['kit@0.1.0', '', {}, 'sha512-e'],
      'deep/color': ['color@1.0.0', '', {}, 'sha512-f'],
      'tool/deep/kit': ['kit@0.1.0', '', {}, 'sha512-e'],
    }),
  ).toEqual([]);
});
