import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import {
  admitEverySource,
  calendarUnit,
  change,
  createNamingRepository,
  now,
  prepare,
} from './release-naming-test-helpers.ts';

const tempRoot = temporaryRoots();
const repository = (version?: string) => createNamingRepository(tempRoot, version);

describe('a release names itself before it is gated', () => {
  test('new explicit compositions get distinct calendar identities even when application bytes match', async () => {
    const { root, origin } = await repository();
    await prepare(root);
    const source = await readFile(path.join(root, 'src/index.ts'));
    const web = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['web'],
    });
    const backend = await prepareProductReleaseVersion({
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend'],
    });
    expect(web.version).toBe('2026.09.24.2');
    expect(backend.version).toBe('2026.09.24.3');
    expect(web.sha).not.toBe(backend.sha);
    expect(await readFile(path.join(root, 'src/index.ts'))).toEqual(source);
    expect(await git(origin, 'rev-parse', `${web.tag}^{commit}`)).toBe(web.sha);
    expect(await git(origin, 'rev-parse', `${backend.tag}^{commit}`)).toBe(backend.sha);
    const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('Publish selected components: backend.');
    expect(changelog.startsWith('# Changelog\n')).toBeTrue();
    expect(await prepare(root)).toMatchObject({ status: 'current', sha: backend.sha });
    expect(
      await prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        admitNaming: admitEverySource,
        unit: calendarUnit,
        now,
        invocationComponents: ['backend'],
        requirePrepared: true,
      }),
    ).toMatchObject({ status: 'current', sha: backend.sha, version: backend.version });
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(backend.sha);
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        admitNaming: admitEverySource,
        unit: calendarUnit,
        now,
        invocationComponents: ['web'],
        requirePrepared: true,
      }),
    ).rejects.toThrow('product-candidate-not-prepared');
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(backend.sha);
  });

  test('a captured grant refuses an unprepared tag or edited source without naming mutations', async () => {
    const { root } = await repository();
    await prepare(root);
    const unprepared = await git(root, 'rev-parse', 'HEAD');
    const request = {
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend', 'web'],
      requirePrepared: true,
    };
    await expect(prepareProductReleaseVersion(request)).rejects.toThrow(
      'product-candidate-not-prepared',
    );
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(unprepared);
    const prepared = await prepareProductReleaseVersion({
      ...request,
      requirePrepared: false,
    });
    expect(await prepareProductReleaseVersion(request)).toMatchObject({
      status: 'current',
      sha: prepared.sha,
    });
    expect(
      await prepareProductReleaseVersion({ ...request, invocationComponents: undefined }),
    ).toMatchObject({ status: 'current', sha: prepared.sha });
    await change(root, 'src/index.ts', 'export const value = 9;\n', 'feat: changed');
    const changed = await git(root, 'rev-parse', 'HEAD');
    await expect(prepareProductReleaseVersion(request)).rejects.toThrow(
      'product-candidate-not-prepared',
    );
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(changed);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('a retry after a documentation commit publishes the missing tag on its admitted source', async () => {
    const { root, origin } = await repository();
    const named = await prepare(root);
    const tagRef = `refs/tags/${named.tag}`;
    const tagObject = await git(root, 'rev-parse', tagRef);
    await git(origin, 'update-ref', '-d', tagRef);
    await change(root, 'README.md', '# Fixture\n', 'docs: readme');
    const head = await git(root, 'rev-parse', 'HEAD');
    const options = { repositoryRoot: root, branch: 'main', unit: calendarUnit, now };

    // A local prepared tag can outlive its refused push while the branch keeps moving.
    await expect(
      prepareProductReleaseVersion({
        ...options,
        admitNaming: async () => {
          throw new Error('unproven fixture candidate');
        },
      }),
    ).rejects.toThrow('unproven fixture candidate');
    expect(await git(root, 'ls-remote', '--refs', 'origin', tagRef)).toBe('');
    const asked: string[][] = [];
    const retry = () =>
      prepareProductReleaseVersion({
        ...options,
        admitNaming: async (sources) => {
          asked.push([...sources]);
        },
      });
    expect(await retry()).toMatchObject({ status: 'unchanged', sha: named.sha });
    expect(asked).toEqual([[named.sha]]);
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(named.sha);
    expect(await git(origin, 'rev-parse', tagRef)).toBe(tagObject);

    await git(root, 'push', '--quiet', 'origin', 'main');
    await git(origin, 'update-ref', '-d', tagRef);
    expect(await retry()).toMatchObject({ status: 'unchanged', sha: named.sha });
    expect(await git(origin, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(await git(origin, 'rev-parse', tagRef)).toBe(tagObject);
  });

  test('a commit beside the delivery keeps a named number for the same composition; another composition names itself', async () => {
    const { root } = await repository();
    await prepare(root);
    const backend = {
      repositoryRoot: root,
      branch: 'main',
      admitNaming: admitEverySource,
      unit: calendarUnit,
      now,
      invocationComponents: ['backend'],
    };
    const named = await prepareProductReleaseVersion(backend);
    expect(named).toMatchObject({ status: 'bumped', version: '2026.09.24.2' });
    await change(root, 'docs/task.md', '# A task file\n', 'docs: task');
    const tags = await git(root, 'tag', '--list');
    expect(await prepareProductReleaseVersion(backend)).toMatchObject({
      status: 'unchanged',
      version: '2026.09.24.2',
      sha: named.sha,
    });
    /* A grant captured for the named commit stays valid. */
    expect(
      await prepareProductReleaseVersion({ ...backend, requirePrepared: true }),
    ).toMatchObject({ status: 'unchanged', sha: named.sha });
    expect(await git(root, 'tag', '--list')).toBe(tags);
    const web = await prepareProductReleaseVersion({
      ...backend,
      invocationComponents: ['web'],
    });
    expect(web).toMatchObject({ status: 'bumped', version: '2026.09.24.3' });
    expect(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')).toContain(
      '## 2026.09.24.3 — 2026-09-24\n\nPublish selected components: web.',
    );
  });

  test('naming admits the source it names before it writes, and nothing when it writes nothing', async () => {
    const { root } = await repository();
    const initial = await git(root, 'rev-parse', 'HEAD');
    const asked: (readonly string[])[] = [];
    const recording = {
      repositoryRoot: root,
      branch: 'main',
      unit: calendarUnit,
      now,
      admitNaming: async (sources: readonly string[]) => {
        asked.push(sources);
      },
    };
    expect(await prepareProductReleaseVersion(recording)).toMatchObject({
      status: 'tagged',
    });
    expect(await prepareProductReleaseVersion(recording)).toMatchObject({
      status: 'current',
    });
    expect(asked).toEqual([[initial]]);
    /* A version commit named again with another composition is admitted by itself or the source it stands on. */
    const web = await prepareProductReleaseVersion({
      ...recording,
      invocationComponents: ['web'],
    });
    await prepareProductReleaseVersion({
      ...recording,
      invocationComponents: ['backend'],
    });
    expect(await git(root, 'rev-parse', `${web.sha}^1`)).toBe(initial);
    expect(asked).toEqual([[initial], [initial], [web.sha, initial]]);

    await change(root, 'src/index.ts', 'export const value = 5;\n', 'feat: five');
    await change(
      root,
      'CHANGELOG.md',
      '# Changelog\n\n## Unreleased\n\nA delivery change in the fixture.\n\n- A delivery change.\n',
      'docs: notes',
    );
    const head = await git(root, 'rev-parse', 'HEAD');
    const tags = await git(root, 'tag', '--list');
    await expect(
      prepareProductReleaseVersion({
        ...recording,
        admitNaming: async () => {
          throw new Error('fixture-gate-unproven');
        },
      }),
    ).rejects.toThrow('fixture-gate-unproven');
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(root, 'tag', '--list')).toBe(tags);
    expect(await git(root, 'status', '--porcelain')).toBe('');
  });

  test('a refused admission leaves an untagged version untagged', async () => {
    const { root, origin } = await repository();
    await expect(
      prepareProductReleaseVersion({
        repositoryRoot: root,
        branch: 'main',
        unit: calendarUnit,
        now,
        admitNaming: async () => {
          throw new Error('fixture-gate-unproven');
        },
      }),
    ).rejects.toThrow('fixture-gate-unproven');
    expect(await git(root, 'tag', '--list')).toBe('');
    expect(await git(origin, 'tag', '--list')).toBe('');
  });
});
