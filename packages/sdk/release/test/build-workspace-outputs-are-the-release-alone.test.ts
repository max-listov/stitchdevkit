import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { transferWorkspaceOutputs } from '../src/engine/stable-build-workspace.ts';

const tempRoot = temporaryRoots();

/*
 * A Wire service descriptor is read on the node through a reader that refuses a file with more than
 * one link. The outputs of a build-workspace release were linked into `releases/<sha>`, so every such
 * release of a project with a Wire service stopped at its build with
 * `wire-service-descriptor-refused: … managed file has multiple links`.
 */
describe('a build workspace hands its outputs to the release', () => {
  test('every transferred file is the release’s alone, and an unmanaged cache stays in the workspace', async () => {
    const root = await tempRoot('build-workspace-transfer-');
    const workspaceRoot = path.join(root, 'build-workspace');
    const releaseRoot = path.join(root, 'releases', 'a'.repeat(40));
    await mkdir(path.join(workspaceRoot, 'packages/backend/dist'), { recursive: true });
    await mkdir(path.join(workspaceRoot, 'packages/frontend/.next/cache'), {
      recursive: true,
    });
    await mkdir(releaseRoot, { recursive: true });
    const descriptor = 'packages/backend/dist/campaigns.descriptor.json';
    await writeFile(
      path.join(workspaceRoot, descriptor),
      '{"service":"example.campaigns"}\n',
    );
    await writeFile(
      path.join(workspaceRoot, 'packages/frontend/.next/BUILD_ID'),
      'build\n',
    );
    await writeFile(
      path.join(workspaceRoot, 'packages/frontend/.next/cache/entry'),
      'cache\n',
    );

    await transferWorkspaceOutputs({
      workspaceRoot,
      releaseRoot,
      plan: {
        workspaceRoot,
        lockFile: path.join(root, 'build-workspace.lock'),
        unmanagedNextCaches: ['packages/frontend/.next/cache'],
        transferPaths: ['packages/backend/dist', 'packages/frontend/.next'],
        excludedTransferPaths: ['packages/frontend/.next/cache'],
      },
    });

    for (const file of [descriptor, 'packages/frontend/.next/BUILD_ID']) {
      const stat = await lstat(path.join(releaseRoot, file));
      expect({ file, links: stat.nlink }).toEqual({ file, links: 1 });
    }
    expect(await readFile(path.join(releaseRoot, descriptor), 'utf8')).toContain(
      'example.campaigns',
    );
    expect(
      await readFile(
        path.join(workspaceRoot, 'packages/frontend/.next/cache/entry'),
        'utf8',
      ),
    ).toBe('cache\n');
    await expect(
      lstat(path.join(releaseRoot, 'packages/frontend/.next/cache/entry')),
    ).rejects.toThrow();
  });
});
