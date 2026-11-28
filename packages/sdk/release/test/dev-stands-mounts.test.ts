import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { parseMountPoints } from '../src/node/dev-stands/mount-points.ts';
import { removeRecoverablePaths } from '../src/node/dev-stands/recoverable-paths.ts';

/*
 * Nothing below a mount point is a stand's to remove. A mount is told two ways: by the kernel's
 * mount table, which names it whatever it is a mount of, and by the device number of an entry,
 * which is all there is where a process has no mount table to read. A bind mount of a directory
 * of the same filesystem has the device number of everything around it, so only the table sees it.
 */

const tempRoot = temporaryRoots();

async function standWithNestedDirectory(label: string) {
  const root = await tempRoot(label);
  const projectRoot = path.join(root, 'demo-stand');
  const nested = path.join(projectRoot, 'node_modules/nested-mount');
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(nested, 'precious.txt'), 'do-not-delete\n');
  await writeFile(path.join(projectRoot, 'node_modules/regular.txt'), 'stay\n');
  return { root, projectRoot, nested };
}

async function expectNothingRemoved(stand: { projectRoot: string; nested: string }) {
  expect(await readFile(path.join(stand.nested, 'precious.txt'), 'utf8')).toBe(
    'do-not-delete\n',
  );
  expect(
    await Bun.file(path.join(stand.projectRoot, 'node_modules/regular.txt')).exists(),
  ).toBe(true);
}

describe('a recoverable tree that holds a mount', () => {
  test('is refused by the device number of the mounted entry, with nothing removed', async () => {
    const stand = await standWithNestedDirectory('dev-stands-nested-mount-');
    const rootDev = (await lstat(stand.projectRoot)).dev;
    await expect(
      removeRecoverablePaths(stand.projectRoot, ['node_modules'], {
        readMountPoints: async () => null,
        readEntryStat: async (targetPath) => {
          const stat = await lstat(targetPath);
          if (targetPath.endsWith('nested-mount')) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              dev: rootDev + 99,
            });
          }
          return stat;
        },
      }),
    ).rejects.toMatchObject({ code: 'recoverable-path-cross-filesystem' });
    await expectNothingRemoved(stand);
  });

  test('is refused by the mount table when the mount shares the device of the tree', async () => {
    const stand = await standWithNestedDirectory('dev-stands-bind-mount-');
    const mountPoint = await realpath(stand.nested);
    await expect(
      removeRecoverablePaths(stand.projectRoot, ['node_modules'], {
        readMountPoints: async () => ['/', '/proc', mountPoint],
      }),
    ).rejects.toMatchObject({
      code: 'recoverable-path-cross-filesystem',
      message: expect.stringContaining('nested-mount'),
    });
    await expectNothingRemoved(stand);
  });

  test('is refused when the tree itself is the mount point', async () => {
    const stand = await standWithNestedDirectory('dev-stands-root-mount-');
    const mountPoint = await realpath(path.join(stand.projectRoot, 'node_modules'));
    await expect(
      removeRecoverablePaths(stand.projectRoot, ['node_modules'], {
        readMountPoints: async () => ['/', mountPoint],
      }),
    ).rejects.toMatchObject({ code: 'recoverable-path-cross-filesystem' });
    await expectNothingRemoved(stand);
  });

  test('is removed when everything mounted lies outside it, a sibling of a similar name included', async () => {
    const stand = await standWithNestedDirectory('dev-stands-mount-elsewhere-');
    const realProject = await realpath(stand.projectRoot);
    const outcome = await removeRecoverablePaths(stand.projectRoot, ['node_modules'], {
      readMountPoints: async () => [
        '/',
        realProject,
        path.join(realProject, 'node_modules-cache'),
      ],
    });
    expect(outcome.removedPaths).toEqual(['node_modules']);
    expect(await Bun.file(path.join(stand.projectRoot, 'node_modules')).exists()).toBe(
      false,
    );
  });
});

describe('the mount table of a process', () => {
  test('names the mount point of every line, with the kernel escapes undone', () => {
    expect(
      parseMountPoints(
        [
          '25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/root rw',
          '310 25 8:1 /srv/cache /work/demo\\040stand/node_modules rw,relatime shared:1 - ext4 /dev/root rw',
          '',
        ].join('\n'),
      ),
    ).toEqual(['/', '/work/demo stand/node_modules']);
  });

  test('refuses a line it cannot read a mount point from', () => {
    expect(() => parseMountPoints('25 1 8:1 /\n')).toThrow(
      'the mount table of this process has a line without a mount point',
    );
  });
});
