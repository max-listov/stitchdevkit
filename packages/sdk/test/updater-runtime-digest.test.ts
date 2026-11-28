import { expect, test } from 'bun:test';
import {
  mkdir,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  createUpdaterRuntimeDigest,
  hashRuntimeFiles,
} from '../src/consumer-update/updater-runtime-digest.ts';

const tempRoot = temporaryRoots();

const SUPPLY_MANIFEST = JSON.stringify({
  name: 'stitchdevkit',
  version: '0.1.0',
  devkitSupply: {
    schema: 'devkit-package-supply/v1',
    dependencies: 'package-manager',
    updater: 'self-contained',
  },
  bin: {},
  entrypoints: { update: './lib/entrypoints/update.js' },
});

/** A covered tree is `src`, `lib`, optional `release` and `quality`, and `package.json`; literal, so its digest can be pinned. */
async function runtime() {
  const root = await tempRoot('updater-runtime-digest-');
  await mkdir(path.join(root, 'src/nested'), { recursive: true });
  await mkdir(path.join(root, 'lib/entrypoints'), { recursive: true });
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'src/nested/b.ts'), 'export const b = 2;\n');
  await writeFile(
    path.join(root, 'lib/entrypoints/update.js'),
    'console.log("updater");\n',
  );
  await writeFile(path.join(root, 'package.json'), `${SUPPLY_MANIFEST}\n`);
  return root;
}
const PINNED_DIGEST = '216527fc82ded31ddf36d76b674005bffd968fb3fade918778eaff3afc0b1607';

/** The digest function is stable across versions: this vector is the hash of three fixed files. */
const ALGORITHM_VECTOR =
  '09308a2ff8070fa626cbeeee90faea70cfb39423334e44bcb97c1e3353cb9795';

test('a covered tree exceeding the total byte bound refuses instead of dropping files', async () => {
  const root = await runtime();
  const files: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const file = `src/budget-${index}`;
    await writeFile(path.join(root, file), '');
    await truncate(path.join(root, file), 64 * 1024 * 1024);
    files.push(file);
  }
  files.push('package.json');
  // Four individually admissible files consume the whole 256 MiB bound; metadata exceeds it.
  await expect(hashRuntimeFiles(root, files)).rejects.toThrow(
    'Updater runtime byte budget exceeded',
  );
});

/** Longer than the window in which a rewrite could keep a recorded identity. */
const SETTLED_MS = 250;

function counted() {
  let hashed = 0;
  const digest = createUpdaterRuntimeDigest((root, files) => {
    hashed += 1;
    return hashRuntimeFiles(root, files);
  });
  return { digest, hashed: () => hashed };
}

test('the digest of a file set is the pinned function of its bytes', async () => {
  const root = await tempRoot('updater-runtime-vector-');
  await mkdir(path.join(root, 'src/nested'), { recursive: true });
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'src/nested/b.ts'), 'export const b = 2;\n');
  await writeFile(path.join(root, 'package.json'), '{"name":"fixture"}\n');
  expect(
    await hashRuntimeFiles(root, ['src/a.ts', 'src/nested/b.ts', 'package.json']),
  ).toBe(ALGORITHM_VECTOR);
});

test('the digest of a covered tree is the pinned function of its file bytes', async () => {
  const root = await runtime();
  expect(await createUpdaterRuntimeDigest()(root)).toBe(PINNED_DIGEST);
});

test('bytes are hashed once per process, however many times the digest is asked for', async () => {
  const root = await runtime();
  // sleeps: the digest trusts a recorded file identity only once it is older than the settle window; the window is the subject.
  await Bun.sleep(SETTLED_MS);
  const { digest, hashed } = counted();
  const answers = new Set<string>();
  for (let call = 0; call < 6; call += 1) answers.add(await digest(root));
  expect([...answers]).toEqual([PINNED_DIGEST]);
  expect(hashed()).toBe(1);
});

test('every kind of change is seen: rewritten bytes, a touched file, an added or removed one', async () => {
  const root = await runtime();
  // sleeps: the digest trusts a recorded file identity only once it is older than the settle window; the window is the subject.
  await Bun.sleep(SETTLED_MS);
  const { digest, hashed } = counted();
  expect(await digest(root)).toBe(PINNED_DIGEST);

  // Same length, different bytes.
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 9;\n');
  const rewritten = await digest(root);
  expect(rewritten).not.toBe(PINNED_DIGEST);
  expect(hashed()).toBe(2);

  // Restoring the bytes restores the digest, and a timestamp-only change is still re-observed.
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  expect(await digest(root)).toBe(PINNED_DIGEST);
  // sleeps: the digest trusts a recorded file identity only once it is older than the settle window; the window is the subject.
  await Bun.sleep(SETTLED_MS);
  const later = new Date(Date.now() + 5_000);
  await utimes(path.join(root, 'src/a.ts'), later, later);
  const hashedBefore = hashed();
  expect(await digest(root)).toBe(PINNED_DIGEST);
  expect(hashed()).toBe(hashedBefore + 1);

  // sleeps: the digest trusts a recorded file identity only once it is older than the settle window; the window is the subject.
  await Bun.sleep(SETTLED_MS);
  await writeFile(path.join(root, 'src/extra.ts'), 'export {};\n');
  const added = await digest(root);
  expect(added).not.toBe(PINNED_DIGEST);
  await rm(path.join(root, 'src/extra.ts'));
  // sleeps: the digest trusts a recorded file identity only once it is older than the settle window; the window is the subject.
  await Bun.sleep(SETTLED_MS);
  expect(await digest(root)).toBe(PINNED_DIGEST);

  await rename(path.join(root, 'src/nested/b.ts'), path.join(root, 'src/nested/b.moved'));
  expect(await digest(root)).not.toBe(PINNED_DIGEST);
});

test('a tree that changed within the identity window is never answered from the first hash', async () => {
  const root = await runtime();
  const { digest, hashed } = counted();
  await digest(root);
  await digest(root);
  expect(hashed()).toBe(2);
  // sleeps: the digest trusts a recorded file identity only once it is older than the settle window; the window is the subject.
  await Bun.sleep(SETTLED_MS);
  await digest(root);
  await digest(root);
  expect(hashed()).toBe(3);
});

test('links and non-regular entries inside the covered tree are refused', async () => {
  const root = await runtime();
  await symlink('/etc/hostname', path.join(root, 'src/link.ts'));
  await expect(createUpdaterRuntimeDigest()(root)).rejects.toThrow('symlink refused');
  await rm(path.join(root, 'src/link.ts'));
  await rm(path.join(root, 'lib'), { recursive: true });
  await symlink(path.join(root, 'src'), path.join(root, 'lib'));
  await expect(createUpdaterRuntimeDigest()(root)).rejects.toThrow('symlink refused');
});

test('every Release, Quality and native asset is covered, and the package manager’s node_modules is not', async () => {
  const root = await runtime();
  const covered = [
    'release/src/runner/runner.js',
    'release/vendor/native.so',
    'quality/src/graph.js',
    'lib/entrypoints/native.assets/loader.dylib',
  ];
  for (const file of covered) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), 'original');
  }
  const digest = createUpdaterRuntimeDigest();
  const initial = await digest(root);
  for (const file of covered) {
    await writeFile(path.join(root, file), 'modified');
    expect(await digest(root)).not.toBe(initial);
    await writeFile(path.join(root, file), 'original');
    expect(await digest(root)).toBe(initial);
  }
  await mkdir(path.join(root, 'node_modules/ky'), { recursive: true });
  await writeFile(
    path.join(root, 'node_modules/ky/index.js'),
    'installed by the package manager',
  );
  await symlink('/etc/hostname', path.join(root, 'node_modules/symlink'));
  expect(await digest(root)).toBe(initial);
  await symlink('/etc/hostname', path.join(root, 'release/symlink'));
  await expect(digest(root)).rejects.toThrow('symlink refused');
});
