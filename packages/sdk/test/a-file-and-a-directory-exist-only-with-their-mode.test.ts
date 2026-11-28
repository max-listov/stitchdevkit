import { expect, test } from 'bun:test';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runUnprivileged } from '../../../test/fixtures/as-unprivileged.ts';
import { watchFirstSeenModes } from '../../../test/fixtures/first-seen-modes.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../src/exact-mode-file.ts';

const tempRoot = temporaryRoots();
const EXACT_MODE_DIRECTORY = path.resolve(
  import.meta.dir,
  '../src/exact-mode-directory.ts',
);

/** Runs `action` under `mask` and puts the process umask back. */
async function underUmask<T>(mask: number, action: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}

/*
 * A file written `0o600` holds a key or a token. Written with the umask's rights and narrowed by
 * `chmod` after, it stands `0o644` under umask `022` for a moment, and a process that opens it then
 * keeps reading after the `chmod`. The helpers create no wider than the mode and set the exact mode
 * before the data: a watcher in another process never meets the file, nor a directory, with any
 * rights for the group or others, and what lands is exactly the mode asked for.
 */
test('a file and a directory made with an exact mode exist only with it, from their birth', async () => {
  const files = await tempRoot('exact-mode-files-');
  const watchFiles = await watchFirstSeenModes({
    watched: files,
    control: await tempRoot('exact-mode-files-watch-'),
    kind: 'file',
  });
  for (let index = 0; index < 20; index++)
    await writeFileExactMode(path.join(files, `secret-${index}`), 'token', {
      mode: 0o600,
    });
  const seenFiles = await watchFiles.stop();
  expect(Object.keys(seenFiles)).toHaveLength(20);
  expect(new Set(Object.values(seenFiles))).toEqual(new Set([0o600]));
  expect(await readFile(path.join(files, 'secret-0'), 'utf8')).toBe('token');

  const directories = await tempRoot('exact-mode-directories-');
  const watchDirectories = await watchFirstSeenModes({
    watched: directories,
    control: await tempRoot('exact-mode-directories-watch-'),
    kind: 'directory',
  });
  for (let index = 0; index < 20; index++)
    await mkdirExactMode(path.join(directories, `private-${index}`), {
      mode: 0o700,
      recursive: false,
    });
  const seenDirectories = await watchDirectories.stop();
  expect(Object.keys(seenDirectories)).toHaveLength(20);
  expect(new Set(Object.values(seenDirectories))).toEqual(new Set([0o700]));

  /* What the umask would take from a wider mode is given back: the mode on disk is the one asked. */
  const shared = path.join(files, 'shared');
  await writeFileExactMode(shared, 'readable', { mode: 0o644 });
  expect((await stat(shared)).mode & 0o777).toBe(0o644);
});

/*
 * A private directory a product makes for a socket or a key is often a chain (`run/private/socket`)
 * and is made under whatever umask the process inherited. Every level of it is met by a watcher in
 * another process only with the owner's rights, from the moment it appears, under a permissive, an
 * ordinary, a strict and a total umask; and every level ends with exactly the mode asked for.
 */
test('a private chain exists only with the rights of its owner at every level, under any umask', async () => {
  const directories = await tempRoot('exact-mode-chain-');
  const watch = await watchFirstSeenModes({
    watched: directories,
    control: await tempRoot('exact-mode-chain-watch-'),
    kind: 'directory',
    recursive: true,
  });
  const masks = [0o000, 0o022, 0o077, 0o777];
  for (const mask of masks)
    await underUmask(mask, () =>
      mkdirExactMode(path.join(directories, `umask-${mask.toString(8)}/run/private`), {
        mode: 0o700,
        recursive: true,
      }),
    );
  const seen = await watch.stop();
  expect(Object.keys(seen)).toHaveLength(masks.length * 3);
  expect(Object.entries(seen).filter(([, mode]) => (mode & 0o077) !== 0)).toEqual([]);
  for (const level of Object.keys(seen))
    expect((await stat(path.join(directories, level))).mode & 0o777).toBe(0o700);
});

/*
 * The control that keeps the watcher honest: a chain made the ordinary way, with the umask's rights,
 * is seen with them at every level, so an empty list of wide modes above is a measurement.
 */
test('the watcher sees a chain made with the rights of the umask at every level', async () => {
  const directories = await tempRoot('umask-chain-');
  const watch = await watchFirstSeenModes({
    watched: directories,
    control: await tempRoot('umask-chain-watch-'),
    kind: 'directory',
    recursive: true,
  });
  await underUmask(0o022, () =>
    mkdir(path.join(directories, 'run/private'), { recursive: true }),
  );
  expect(await watch.stop()).toEqual({ run: 0o755, 'run/private': 0o755 });
});

/*
 * A umask that takes the owner's search bit leaves a fresh parent nobody but root may create a
 * child in. Made level by level, each one has its mode before the next is created inside it, so an
 * account without root gets the whole chain. Root passes either way, so the account is not root.
 */
test('an account without root makes a chain under a umask that takes its own search bit', async () => {
  const answer = await runUnprivileged(
    [
      "import { stat } from 'node:fs/promises';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      `import { mkdirExactMode } from ${JSON.stringify(EXACT_MODE_DIRECTORY)};`,
      'const modes = {};',
      'for (const mask of [0o777, 0o100]) {',
      /* The probe's temporary directory is its own and fresh; each umask gets a chain under it. */
      "  const root = path.join(os.tmpdir(), 'umask-' + mask.toString(8));",
      '  const previous = process.umask(mask);',
      "  const outcome = await mkdirExactMode(path.join(root, 'run/private/socket'), { mode: 0o700, recursive: true })",
      "    .then(() => 'created', (error) => String(error));",
      '  process.umask(previous);',
      '  modes[mask.toString(8)] = { outcome, levels: [] };',
      "  for (const level of ['run', 'run/private', 'run/private/socket'])",
      '    modes[mask.toString(8)].levels.push(await stat(path.join(root, level)).then((entry) => entry.mode & 0o777, () => null));',
      '}',
      'console.log(JSON.stringify(modes));',
    ].join('\n'),
  );
  const level = z.object({ outcome: z.string(), levels: z.array(z.number().nullable()) });
  const modes = z.record(z.string(), level).parse(answer);
  for (const mask of ['777', '100'])
    expect(modes[mask]).toEqual({ outcome: 'created', levels: [0o700, 0o700, 0o700] });
}, 60_000);
