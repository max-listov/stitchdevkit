import { describe, expect, test } from 'bun:test';
import { chmod, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createDurableFileStore, DURABLE_FILE_MODE } from '../src/durable-file.ts';
import { mkdirExactMode } from '../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../src/exact-mode-file.ts';

const tempRoot = temporaryRoots();

async function scratch(): Promise<string> {
  const root = await tempRoot('exact-mode-');
  return root;
}

/**
 * Run one write under a chosen umask and put the process back.
 *
 * The umask is set here rather than read from the environment, because a test
 * that reads it only fails on somebody else's machine: this defect passed
 * locally on `022` for as long as it existed and was caught by the release gate,
 * which runs as another user. One failure in 2287, on another person's run.
 */
async function underUmask<T>(mask: number, action: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}

describe('a file that keeps the mode it was given', () => {
  test('a strict umask does not take the group bits away', async () => {
    const root = await scratch();
    const file = path.join(root, 'state.json');
    await underUmask(0o077, () =>
      writeFileExactMode(file, '{"schema":"example/v1"}\n', { mode: 0o640 }),
    );
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect(await readFile(file, 'utf8')).toBe('{"schema":"example/v1"}\n');
  });

  test('the same is true of a mode nothing would have masked', async () => {
    /*
     * The control that keeps the first case honest: `0o600` survives a umask of
     * `077` either way, so a version of this that only checked a restrictive mode
     * would pass with the fix removed.
     */
    const root = await scratch();
    const file = path.join(root, 'private.json');
    await underUmask(0o077, () => writeFileExactMode(file, 'x\n', { mode: 0o600 }));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test('an exclusive create still refuses a file that exists', async () => {
    const root = await scratch();
    const file = path.join(root, 'once.json');
    await writeFileExactMode(file, 'first\n', { mode: 0o644, flag: 'wx' });
    expect((await stat(file)).mode & 0o777).toBe(0o644);
    await expect(
      writeFileExactMode(file, 'second\n', { mode: 0o644, flag: 'wx' }),
    ).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('first\n');
  });

  test('a durable record keeps its declared mode under a strict umask', async () => {
    /*
     * `open`'s third argument is masked exactly as `writeFile`'s option is, and
     * the durable store had the same hole one layer down.
     */
    const root = await scratch();
    const file = path.join(root, 'durable.json');
    const store = createDurableFileStore();
    await underUmask(0o077, () => store.replace('{"a":1}\n', file));
    expect((await stat(file)).mode & 0o777).toBe(DURABLE_FILE_MODE);
  });
});

describe('a directory whose existence is the admission check', () => {
  test('a non-recursive create refuses a directory that is already there', async () => {
    /*
     * Four call sites used exactly this as their admission: a second launch under
     * the same invocation id, and three staging roots. A sweep that gave everybody
     * `recursive: true` removed the refusal without a word, and the only thing that
     * said so was a test named after it — which is why the option has no default.
     */
    const root = await scratch();
    const once = path.join(root, 'once');
    expect(
      await underUmask(0o077, () =>
        mkdirExactMode(once, { mode: 0o750, recursive: false }),
      ),
    ).toBe(once);
    expect((await stat(once)).mode & 0o777).toBe(0o750);
    await expect(
      mkdirExactMode(once, { mode: 0o750, recursive: false }),
    ).rejects.toThrow();
  });

  test('a non-recursive create still refuses a missing parent', async () => {
    const root = await scratch();
    await expect(
      mkdirExactMode(path.join(root, 'no/parent'), { mode: 0o750, recursive: false }),
    ).rejects.toThrow();
  });
});

describe('a directory that keeps the mode it was given', () => {
  test('a new chain keeps the declared mode at every level it created', async () => {
    const root = await scratch();
    const deep = path.join(root, 'a/b/c');
    const created = await underUmask(0o077, () =>
      mkdirExactMode(deep, { mode: 0o750, recursive: true }),
    );
    expect(created).toBe(path.join(root, 'a'));
    /* Every level, not only the topmost: `mkdir -p` made them all, and the umask
     * masked them all. */
    for (const directory of [path.join(root, 'a'), path.join(root, 'a/b'), deep])
      expect((await stat(directory)).mode & 0o777).toBe(0o750);
  });

  test('a directory that already exists keeps the permissions somebody gave it', async () => {
    /*
     * The half that makes this a separate function rather than a chmod after the
     * call. `mkdir` with `recursive: true` says nothing about a directory it found,
     * and overwriting its mode is not restoring a declaration — it is discarding a
     * decision the operator of the node made by hand.
     */
    const root = await scratch();
    const existing = path.join(root, 'kept');
    await mkdirExactMode(existing, { mode: 0o755, recursive: true });
    await chmod(existing, 0o701);
    const created = await underUmask(0o077, () =>
      mkdirExactMode(existing, { mode: 0o750, recursive: true }),
    );
    expect(created).toBeUndefined();
    expect((await stat(existing)).mode & 0o777).toBe(0o701);
  });

  test('an existing parent is left alone while a new child is not', async () => {
    const root = await scratch();
    const parent = path.join(root, 'parent');
    await mkdirExactMode(parent, { mode: 0o755, recursive: true });
    await chmod(parent, 0o711);
    const child = path.join(parent, 'child');
    expect(
      await underUmask(0o077, () =>
        mkdirExactMode(child, { mode: 0o750, recursive: true }),
      ),
    ).toBe(child);
    expect((await stat(parent)).mode & 0o777).toBe(0o711);
    expect((await stat(child)).mode & 0o777).toBe(0o750);
  });
});
