import { expect, test } from 'bun:test';
import { constants } from 'node:fs';
import { mkdir, open, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  anchoredChild,
  heldDirectoryIs,
  withAnchoredFilePath,
} from '../../src/anchored-path.ts';
import { readBoundedRegularBytes } from '../../src/bounded-file.ts';

/*
 * The operator journal holds its directory open and opens the journal inside it. Linux names the
 * child through `/proc/self/fd`; Darwin has no `/proc`, and every restart there failed `ENOENT`.
 * Both ways are asked here on this host: the Darwin way by naming the platform.
 */

const tempRoot = temporaryRoots();

async function held(location: string) {
  return open(
    location,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
}

const PLATFORMS: NodeJS.Platform[] = ['linux', 'darwin'];

for (const platform of PLATFORMS)
  test(`${platform}: the held directory is itself, a link to it is not, and a swapped one is not`, async () => {
    const root = await tempRoot(`held-directory-${platform}-`);
    const events = path.join(root, 'events');
    await mkdir(events);
    const handle = await held(events);
    try {
      expect(await heldDirectoryIs(handle, events, platform)).toBe(true);
      await symlink(events, path.join(root, 'linked'));
      expect(await heldDirectoryIs(handle, path.join(root, 'linked'), platform)).toBe(
        false,
      );
      /* The path now names another directory than the one held. */
      await rename(events, path.join(root, 'moved'));
      await mkdir(events);
      expect(await heldDirectoryIs(handle, events, platform)).toBe(false);
    } finally {
      await handle.close();
    }
    expect(anchoredChild(events, 7, 'events.jsonl', platform)).toBe(
      platform === 'linux'
        ? '/proc/self/fd/7/events.jsonl'
        : path.join(events, 'events.jsonl'),
    );
  });

test('a file read cannot return bytes after its held parent changes', async () => {
  const root = await tempRoot('held-file-');
  const images = path.join(root, 'images');
  const moved = path.join(root, 'moved');
  const outside = await tempRoot('other-file-');
  await mkdir(images);
  await writeFile(path.join(images, 'picture'), 'approved fixture');
  await writeFile(path.join(outside, 'picture'), 'other fixture');
  const read = (file: string) => readBoundedRegularBytes(file, 32);
  expect(await withAnchoredFilePath(root, 'images/picture', read)).toEqual(
    Buffer.from('approved fixture'),
  );
  await expect(
    withAnchoredFilePath(root, 'images/picture', async (file) => {
      await rename(images, moved);
      await symlink(outside, images);
      return read(file);
    }),
  ).rejects.toThrow('anchored-file-directory-changed');
});

linuxTest('a reader can traverse a directory it cannot list on Linux', async () => {
  const modulePath = path.resolve(import.meta.dir, '../../src/anchored-path.ts');
  const probe = await runUnprivileged(`
    import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
    import { withAnchoredFilePath } from ${JSON.stringify(modulePath)};
    await mkdir('images');
    await writeFile('images/picture', 'approved fixture');
    await chmod('images', 0o111);
    try {
      const listing = await readdir('images').then(() => 'listed', (error) => error.code);
      const bytes = await withAnchoredFilePath(process.cwd(), 'images/picture', readFile);
      console.log(JSON.stringify({ listing, picture: bytes.toString() }));
    } finally {
      await chmod('images', 0o755);
    }
  `);
  expect(probe).toEqual({ listing: 'EACCES', picture: 'approved fixture' });
});
