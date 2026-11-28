import { expect, test } from 'bun:test';
import { mkdir, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { writeSupplyPackage } from '../../../test/fixtures/supply-package.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  createUpdaterRuntimeDigest,
  hashRuntimeFiles,
} from '../src/consumer-update/updater-runtime-digest.ts';

const tempRoot = temporaryRoots();
const PINNED_DIGEST = 'd9341905bdb78cf76a8de0421d6071aae502c9991bf7c0a83611576965f04943';

function barrier() {
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered, release };
}

async function runtime() {
  const root = await tempRoot('updater-runtime-reading-');
  await mkdir(path.join(root, 'src/nested'), { recursive: true });
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'src/nested/b.ts'), 'export const b = 2;\n');
  await writeFile(path.join(root, 'package.json'), '{"name":"fixture"}\n');
  return root;
}

test('out-of-order reads retain the pinned digest and bounded in-flight work', async () => {
  const root = await runtime();
  await writeFile(path.join(root, 'src/c.ts'), 'export const c = 3;\n');
  await writeFile(path.join(root, 'src/d.ts'), 'export const d = 4;\n');
  const firstStarted = barrier();
  const siblingsFinished = barrier();
  const firstRelease = barrier();
  const started: string[] = [];
  const completed: string[] = [];
  let active = 0;
  let maximum = 0;
  const digest = hashRuntimeFiles(
    root,
    ['src/nested/b.ts', 'src/a.ts', 'package.json', 'src/c.ts', 'src/d.ts'],
    async (config) => {
      const boundary = await createManagedFileBoundary(config);
      return {
        ...boundary,
        async read(file, options) {
          started.push(file);
          expect(options).toEqual({
            rejectSymlinks: true,
            singleLink: false,
            stable: true,
            maxBytes: 64 * 1024,
          });
          active += 1;
          maximum = Math.max(maximum, active);
          try {
            if (file === 'src/nested/b.ts') {
              firstStarted.release();
              await firstRelease.entered;
            }
            const value = await boundary.read(file, options);
            completed.push(file);
            if (completed.length === 4) siblingsFinished.release();
            return value;
          } finally {
            active -= 1;
          }
        },
      };
    },
  );
  try {
    await firstStarted.entered;
    await siblingsFinished.entered;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual([
      'src/nested/b.ts',
      'src/a.ts',
      'package.json',
      'src/c.ts',
      'src/d.ts',
    ]);
    expect(new Set(completed)).toEqual(
      new Set(['src/a.ts', 'package.json', 'src/c.ts', 'src/d.ts']),
    );
    firstRelease.release();
    expect(await digest).toBe(PINNED_DIGEST);
    expect(maximum).toBe(5);
    expect(active).toBe(0);
    expect(completed.slice(-1)).toEqual(['src/nested/b.ts']);
  } finally {
    firstRelease.release();
    await Promise.allSettled([digest]);
  }
});

test('refusal waits for sibling settlement and preserves the first input error', async () => {
  const root = await runtime();
  const firstStarted = barrier();
  const secondFailed = barrier();
  const firstRelease = barrier();
  const first = new Error('first input failure');
  const second = new Error('earlier completion failure');
  let settled = false;
  let finished = 0;
  const attempt = hashRuntimeFiles(
    root,
    ['src/a.ts', 'src/nested/b.ts'],
    async (config) => {
      const boundary = await createManagedFileBoundary(config);
      return {
        ...boundary,
        async read(file) {
          if (file === 'src/a.ts') {
            firstStarted.release();
            await firstRelease.entered;
            finished += 1;
            throw first;
          }
          finished += 1;
          secondFailed.release();
          throw second;
        },
      };
    },
  ).then(
    () => {
      settled = true;
      throw new Error('failed reads accepted');
    },
    (cause: unknown) => {
      settled = true;
      return cause;
    },
  );
  try {
    await firstStarted.entered;
    await secondFailed.entered;
    // One event-loop turn allows an incorrect fail-fast Promise.all to report its refusal.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(finished).toBe(1);
    firstRelease.release();
    expect(await attempt).toBe(first);
    expect(finished).toBe(2);
  } finally {
    firstRelease.release();
    await Promise.allSettled([attempt]);
  }
});

test('small reads fill one bounded batch without starting the next batch early', async () => {
  const root = await runtime();
  const files = Array.from({ length: 33 }, (_, index) => `src/small-${index}`);
  await Promise.all(files.map((file) => writeFile(path.join(root, file), 'small')));
  const started: string[] = [];
  let active = 0;
  let maximum = 0;
  const held = barrier();
  const siblings = barrier();
  let completed = 0;
  const attempt = hashRuntimeFiles(root, files, async (config) => {
    const boundary = await createManagedFileBoundary(config);
    return {
      ...boundary,
      async read(file, options) {
        started.push(file);
        active += 1;
        maximum = Math.max(maximum, active);
        try {
          if (file === files[0]) await held.entered;
          const result = await boundary.read(file, options);
          completed += 1;
          if (completed === 31) siblings.release();
          return result;
        } finally {
          active -= 1;
        }
      },
    };
  });
  try {
    await siblings.entered;
    expect(started).toEqual(files.slice(0, 32));
    expect(maximum).toBe(32);
    held.release();
    await attempt;
    expect(started).toEqual(files);
    expect(active).toBe(0);
  } finally {
    held.release();
    await Promise.allSettled([attempt]);
  }
});

test('large files retain the four-read byte cap after the small descriptor probe', async () => {
  const root = await runtime();
  const files = Array.from({ length: 5 }, (_, index) => `src/large-${index}`);
  await Promise.all(
    files.map((file) => writeFile(path.join(root, file), new Uint8Array(65 * 1024))),
  );
  const first = barrier();
  const held = barrier();
  const siblings = barrier();
  const started: string[] = [];
  let active = 0;
  let maximum = 0;
  let completed = 0;
  const attempt = hashRuntimeFiles(root, files, async (config) => {
    const boundary = await createManagedFileBoundary(config);
    return {
      ...boundary,
      async read(file, options) {
        if (options?.maxBytes !== 64 * 1024 * 1024) return boundary.read(file, options);
        started.push(file);
        active += 1;
        maximum = Math.max(maximum, active);
        try {
          if (file === files[0]) {
            first.release();
            await held.entered;
          }
          const value = await boundary.read(file, options);
          completed += 1;
          if (completed === 3) siblings.release();
          return value;
        } finally {
          active -= 1;
        }
      },
    };
  });
  try {
    await first.entered;
    await siblings.entered;
    expect(started).toEqual(files.slice(0, 4));
    expect(maximum).toBe(4);
    held.release();
    await attempt;
    expect(started).toEqual(files);
    expect(active).toBe(0);
  } finally {
    held.release();
    await Promise.allSettled([attempt]);
  }
});

test('an individual oversized file refuses through the same managed reader', async () => {
  const root = await runtime();
  const file = 'src/too-large';
  await writeFile(path.join(root, file), '');
  await truncate(path.join(root, file), 64 * 1024 * 1024 + 1);
  await expect(hashRuntimeFiles(root, [file, 'package.json'])).rejects.toMatchObject({
    code: 'FILE_TOO_LARGE',
    message: 'file exceeds the 67108864-byte cap',
  });
});

/** What a runtime of the current supply holds beside its sources: the manifest, the updater and the import inventory. */
const SUPPLY_FILES = ['lib/entrypoints/update.js', 'lib/package-imports.json'];

test('the file budget includes package metadata at the exact boundary', async () => {
  const root = await tempRoot('updater-runtime-count-');
  // The runtime of the current supply is built first; the sources then fill what is left of the budget.
  await writeSupplyPackage({ directory: root, version: '0.0.1', files: { 'src/0': '' } });
  const files = Array.from(
    { length: 16_384 - SUPPLY_FILES.length - 1 },
    (_, index) => `src/${index}`,
  );
  for (let offset = 1; offset < files.length; offset += 128)
    await Promise.all(
      files
        .slice(offset, offset + 128)
        .map((file) => writeFile(path.join(root, file), '')),
    );
  const digest = createUpdaterRuntimeDigest(async (_root, covered) => {
    expect(covered).toHaveLength(16_384);
    expect(covered).toEqual(expect.arrayContaining(['package.json', ...SUPPLY_FILES]));
    return 'bounded';
  });
  expect(await digest(root)).toBe('bounded');
  await writeFile(path.join(root, 'src/one-too-many'), '');
  await expect(digest(root)).rejects.toThrow('Updater runtime file budget exceeded');
  await expect(
    hashRuntimeFiles(root, [
      ...files,
      'package.json',
      ...SUPPLY_FILES,
      'src/one-too-many',
    ]),
  ).rejects.toThrow('Updater runtime file budget exceeded');
}, 30_000);

test('a tree changed during hashing is refused after all byte reads settle', async () => {
  const root = await tempRoot('updater-runtime-changing-');
  await writeSupplyPackage({
    directory: root,
    version: '0.0.1',
    files: { 'src/a.ts': 'export const a = 1;\n' },
  });
  const digest = createUpdaterRuntimeDigest(async (directory, files) => {
    const value = await hashRuntimeFiles(directory, files);
    await writeFile(path.join(directory, 'src/a.ts'), 'changed after byte read');
    return value;
  });
  await expect(digest(root)).rejects.toThrow(
    'Updater runtime changed while it was being digested',
  );
});
