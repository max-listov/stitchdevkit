import { describe, expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { needs, testRequiring } from '../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { expandWorkspaceDirectories } from '../src/batch-land/workspace.ts';
import { resolveAffectedWorkspaces } from '../src/batch-land/workspaces.ts';
import { writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('batch-land multi-level workspace globs and Node environment fallback', () => {
  test('expandWorkspaceDirectories expands packages/*/*, apps/*/packages/*, and ** while skipping symlinks, node_modules, and .git', async () => {
    const work = await temp('batch-land-multi-glob-');
    const checkoutRoot = path.join(work, 'checkout');
    const outsideDir = path.join(work, 'outside');

    await writeBatchTree(outsideDir, {
      'package.json': JSON.stringify({ name: '@outside/leaked' }),
    });
    await writeBatchTree(checkoutRoot, {
      'package.json': JSON.stringify({
        name: 'multi-level-mono',
        workspaces: [
          'packages/*/*',
          'apps/*/packages/*',
          'tools/**',
          '../outside/**',
          '/etc/**',
          '.git/**',
        ],
      }),
      'packages/scope-a/core/package.json': JSON.stringify({ name: '@scope-a/core' }),
      'packages/scope-a/core/src/index.ts': 'export const a = 1;\n',
      'packages/scope-b/ui/package.json': JSON.stringify({
        name: '@scope-b/ui',
        dependencies: { '@scope-a/core': 'workspace:*' },
      }),
      'packages/node_modules/ignored/package.json': JSON.stringify({ name: '@bad/nm' }),
      'apps/web/packages/widget/package.json': JSON.stringify({
        name: '@web/widget',
        dependencies: { '@scope-b/ui': 'workspace:*' },
      }),
      'tools/cli/nested/sub/package.json': JSON.stringify({
        name: '@tools/sub',
        dependencies: { '@scope-a/core': 'workspace:*' },
      }),
      'tools/node_modules/bad/package.json': JSON.stringify({ name: '@tools/bad-nm' }),
      'tools/.git/hidden/package.json': JSON.stringify({ name: '@tools/bad-git' }),
    });
    await mkdir(path.join(checkoutRoot, 'packages', 'scope-a'), { recursive: true });
    await symlink(
      outsideDir,
      path.join(checkoutRoot, 'packages', 'scope-a', 'symlinked'),
    );
    await symlink(outsideDir, path.join(checkoutRoot, 'tools', 'symlinked-tool'));

    const expanded = new Set<string>();
    await expandWorkspaceDirectories(
      checkoutRoot,
      [
        'packages/*/*',
        'apps/*/packages/*',
        'tools/**',
        '../outside/**',
        '/etc/**',
        '.git/**',
      ],
      expanded,
    );
    expect(expanded.has('packages/scope-a/core')).toBe(true);
    expect(expanded.has('packages/scope-b/ui')).toBe(true);
    expect(expanded.has('apps/web/packages/widget')).toBe(true);
    expect(expanded.has('tools/cli/nested/sub')).toBe(true);
    expect([...expanded].some((entry) => entry.includes('symlinked'))).toBe(false);
    expect([...expanded].some((entry) => entry.includes('node_modules'))).toBe(false);
    expect([...expanded].some((entry) => entry.includes('.git'))).toBe(false);
    expect([...expanded].some((entry) => entry.includes('outside'))).toBe(false);

    const affected = await resolveAffectedWorkspaces({
      checkoutRoot,
      paths: ['packages/scope-a/core/src/index.ts'],
    });
    expect(affected.packages.map((pkg) => pkg.name).sort()).toEqual([
      '@scope-a/core',
      '@scope-b/ui',
      '@tools/sub',
      '@web/widget',
    ]);
  });

  testRequiring(needs.node())(
    'resolveDefaultBatchLandLockDir reads XDG_STATE_HOME from process.env under Node.js when Bun is absent',
    async () => {
      const work = await temp('batch-land-node-env-');
      const xdgState = path.join(work, 'xdg-state');
      const lockModule = path.resolve(import.meta.dir, '../src/batch-land/lock.ts');
      const script = [
        `import { resolveDefaultBatchLandLockDir } from ${JSON.stringify(lockModule)};`,
        'console.log(JSON.stringify({ hasBun: typeof Bun !== "undefined", dir: resolveDefaultBatchLandLockDir() }));',
      ].join('\n');
      const outcome = await runProcess(
        ['node', '--input-type=module', '--eval', script],
        work,
        { environmentWith: { XDG_STATE_HOME: xdgState } },
      );
      expect(outcome.exitCode, outcome.stderr).toBe(0);
      expect(JSON.parse(outcome.stdout)).toEqual({
        hasBun: false,
        dir: path.join(xdgState, 'stitchdevkit', 'batch-land-locks'),
      });
    },
  );
});
