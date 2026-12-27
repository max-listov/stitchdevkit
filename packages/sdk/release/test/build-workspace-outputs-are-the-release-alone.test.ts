import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  transferWorkspaceOutputs,
  withStableBuildWorkspace,
} from '../src/engine/stable-build-workspace.ts';
import {
  collectStageOperations,
  type StageOperationSpan,
} from '../src/engine/stage-operations.ts';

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
        builtOutputs: ['packages/backend/dist', 'packages/frontend/.next'],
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

  test('withStableBuildWorkspace releases hard-linked passport and asset files on exit while keeping unmanaged caches', async () => {
    const root = await tempRoot('build-workspace-release-links-');
    const workspaceRoot = path.join(root, 'build-workspace');
    const releaseRoot = path.join(root, 'releases', 'b'.repeat(40));
    await mkdir(path.join(releaseRoot, 'assets'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.passport.json'),
      '{"schemaVersion":1,"identity":{"repositoryId":"example/app"}}\n',
    );
    await writeFile(path.join(releaseRoot, 'assets/logo.png'), 'png-bytes');
    await writeFile(path.join(releaseRoot, '.git'), 'gitdir: /tmp/example\n');

    const planWithCache = {
      workspaceRoot,
      lockFile: path.join(root, '.build-workspace.lock'),
      builtOutputs: ['.next'],
      unmanagedNextCaches: ['.next/cache'],
      transferPaths: ['.next'],
      excludedTransferPaths: ['.next/cache'],
    };

    let nlinkDuringBuild = 0;
    const spans: StageOperationSpan[] = [];
    await collectStageOperations(spans, () =>
      withStableBuildWorkspace(
        {
          options: { project: { lockWaitSeconds: 10 } },
          layout: { runtimeRoot: root, releaseRoot },
          plan: planWithCache,
        },
        async (builtRoot) => {
          nlinkDuringBuild = (await lstat(path.join(releaseRoot, '.passport.json')))
            .nlink;
          await mkdir(path.join(builtRoot, '.next/cache'), { recursive: true });
          await writeFile(path.join(builtRoot, '.next/cache/warm'), 'cached');
        },
      ),
    );

    expect(spans.map((span) => span.id)).toEqual([
      'build-workspace-sync',
      'build-workspace-cleanup',
    ]);
    expect(nlinkDuringBuild).toBe(2);
    expect((await lstat(path.join(releaseRoot, '.passport.json'))).nlink).toBe(1);
    expect((await lstat(path.join(releaseRoot, 'assets/logo.png'))).nlink).toBe(1);
    expect(await readFile(path.join(workspaceRoot, '.next/cache/warm'), 'utf8')).toBe(
      'cached',
    );
    await expect(lstat(path.join(workspaceRoot, '.passport.json'))).rejects.toThrow();
    await expect(lstat(path.join(workspaceRoot, '.git'))).rejects.toThrow();

    /* Even when the build throws and no unmanaged caches exist, every hard link and workspace dir are cleaned up. */
    const planNoCache = {
      workspaceRoot,
      lockFile: path.join(root, '.build-workspace.lock'),
      builtOutputs: ['.next'],
      unmanagedNextCaches: [],
      transferPaths: ['.next'],
      excludedTransferPaths: [],
    };
    await expect(
      withStableBuildWorkspace(
        {
          options: { project: { lockWaitSeconds: 10 } },
          layout: { runtimeRoot: root, releaseRoot },
          plan: planNoCache,
        },
        async () => {
          throw new Error('simulated build failure');
        },
      ),
    ).rejects.toThrow('simulated build failure');

    expect((await lstat(path.join(releaseRoot, '.passport.json'))).nlink).toBe(1);
    expect((await lstat(path.join(releaseRoot, 'assets/logo.png'))).nlink).toBe(1);
    await expect(lstat(workspaceRoot)).rejects.toThrow();
  });
});
