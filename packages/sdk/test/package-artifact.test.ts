import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  type BigIntStats,
  linkSync,
  lstatSync,
  type StatOptions,
  type Stats,
} from 'node:fs';
import files, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { assertInstalledSdkFiles } from '../src/frozen-package-archive.ts';
import { loadOnDemand } from '../src/load-on-demand.ts';
import {
  buildPackageArtifact,
  verifyPackageArtifact,
  verifyReviewTreePackageArtifact,
} from '../src/package-artifact.ts';

test('file digests stream bytes and honour cancellation instead of returning a partial digest', async () => {
  const root = await tempRoot('devkit-stream-digest-');
  const file = path.join(root, 'bytes');
  await files.writeFile(file, 'abc');
  expect(await fileSha256(file)).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const aborted = new AbortController();
  aborted.abort(new Error('digest cancelled'));
  await expect(fileSha256(file, { signal: aborted.signal })).rejects.toThrow(
    'digest cancelled',
  );
  await files.writeFile(file, Buffer.alloc(16 * 1024 ** 2));
  const active = new AbortController();
  const digest = fileSha256(file, { signal: active.signal });
  active.abort(new Error('digest stopped'));
  await expect(digest).rejects.toThrow();
});

const tempRoot = temporaryRoots();

/** The production reader still opens the real file and consumes its real descriptor and stream. */
async function observeDigestFile(
  file: string,
  observe: (handle: FileHandle, track: (restore: () => void) => void) => void,
): Promise<() => void> {
  const restores: (() => void)[] = [];
  const track = (restore: () => void) => restores.push(restore);
  // The test-only spy needs the module namespace to update the reader's named import.
  const namespace = await loadOnDemand(() => import('node:fs/promises'));
  const realOpen = namespace.open;
  const opened = spyOn(namespace, 'open').mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    if (args[0] === file) observe(handle, track);
    return handle;
  });
  track(() => opened.mockRestore());
  return () => {
    for (const restore of restores.reverse()) restore();
  };
}

function observeHandleRead(handle: FileHandle, onRead: (bytesRead: number) => void) {
  const realRead = handle.read.bind(handle);
  function wrappedRead<T extends NodeJS.ArrayBufferView>(
    buffer: T,
    offset?: number | null,
    length?: number | null,
    position?: number | null,
  ): Promise<{ bytesRead: number; buffer: T }>;
  function wrappedRead<T extends NodeJS.ArrayBufferView>(
    buffer: T,
    options?: {
      offset?: number;
      length?: number;
      position?: number | null;
    },
  ): Promise<{ bytesRead: number; buffer: T }>;
  function wrappedRead<T extends NodeJS.ArrayBufferView = Buffer>(options?: {
    buffer?: T;
    offset?: number;
    length?: number;
    position?: number | null;
  }): Promise<{ bytesRead: number; buffer: T }>;
  async function wrappedRead(
    first?:
      | NodeJS.ArrayBufferView
      | {
          buffer?: NodeJS.ArrayBufferView;
          offset?: number;
          length?: number;
          position?: number | null;
        },
    second?:
      | number
      | null
      | {
          offset?: number;
          length?: number;
          position?: number | null;
        },
    length?: number | null,
    position?: number | null,
  ): Promise<{ bytesRead: number; buffer: NodeJS.ArrayBufferView }> {
    const outcome =
      first !== undefined && ArrayBuffer.isView(first)
        ? typeof second === 'object' && second !== null
          ? await realRead(first, second)
          : await realRead(first, second, length, position)
        : await realRead(first);
    onRead(outcome.bytesRead);
    return outcome;
  }
  return spyOn(handle, 'read').mockImplementation(wrappedRead);
}

test('file digests preserve empty and multi-chunk binary identities with an active signal', async () => {
  const root = await tempRoot('devkit-digest-identities-');
  const file = path.join(root, 'bytes');
  await files.writeFile(file, '');
  expect(await fileSha256(file)).toBe(
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  const bytes = Buffer.alloc(256 * 1024 + 13);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 256;
  await files.writeFile(file, bytes);
  const signal = new AbortController().signal;
  expect(await fileSha256(file, { signal })).toBe(
    createHash('sha256').update(bytes).digest('hex'),
  );
  expect(signal.aborted).toBe(false);
});

test('file digests observe cancellation after actual stat before constructing a stream and close the descriptor', async () => {
  const root = await tempRoot('devkit-digest-opening-');
  const file = path.join(root, 'bytes');
  await files.writeFile(file, Buffer.alloc(256 * 1024));
  const active = new AbortController();
  const reason = new Error('digest cancelled after stat');
  let metadataReads = 0;
  let reads = 0;
  let closed = false;
  const restore = await observeDigestFile(file, (handle, track) => {
    const realStat = handle.stat.bind(handle);
    function abortingStat(options?: StatOptions & { bigint?: false }): Promise<Stats>;
    function abortingStat(options: StatOptions & { bigint: true }): Promise<BigIntStats>;
    function abortingStat(options?: StatOptions): Promise<Stats | BigIntStats>;
    async function abortingStat(options?: StatOptions): Promise<Stats | BigIntStats> {
      const metadata = await realStat(options);
      metadataReads++;
      active.abort(reason);
      return metadata;
    }
    const stated = spyOn(handle, 'stat').mockImplementation(abortingStat);
    track(() => stated.mockRestore());
    const reading = observeHandleRead(handle, () => {
      reads++;
    });
    track(() => reading.mockRestore());
    const realClose = handle.close.bind(handle);
    const closing = spyOn(handle, 'close').mockImplementation(async () => {
      await realClose();
      closed = true;
    });
    track(() => closing.mockRestore());
  });
  try {
    await expect(fileSha256(file, { signal: active.signal })).rejects.toBe(reason);
    expect(metadataReads).toBe(1);
    expect(reads).toBe(0);
    expect(closed).toBe(true);
  } finally {
    restore();
  }
});

test('file digests cancel after actual stream bytes instead of returning a partial digest', async () => {
  const root = await tempRoot('devkit-digest-streaming-');
  const file = path.join(root, 'bytes');
  await files.writeFile(file, Buffer.alloc(256 * 1024));
  const active = new AbortController();
  const reason = new Error('digest cancelled during streaming');
  let observedBytes = 0;
  let closed = false;
  const restore = await observeDigestFile(file, (handle, track) => {
    const reading = observeHandleRead(handle, (bytesRead) => {
      if (bytesRead > 0) {
        observedBytes += bytesRead;
        active.abort(reason);
      }
    });
    track(() => reading.mockRestore());
    const realClose = handle.close.bind(handle);
    const closing = spyOn(handle, 'close').mockImplementation(async () => {
      await realClose();
      closed = true;
    });
    track(() => closing.mockRestore());
  });
  try {
    await expect(fileSha256(file, { signal: active.signal })).rejects.toThrow();
    expect(observedBytes).toBeGreaterThan(0);
    expect(observedBytes).toBeLessThan(256 * 1024);
    expect(active.signal.reason).toBe(reason);
    expect(closed).toBe(true);
  } finally {
    restore();
  }
});

test('file digests still refuse metadata growth during actual streaming', async () => {
  const root = await tempRoot('devkit-digest-mutated-');
  const file = path.join(root, 'bytes');
  await files.writeFile(file, Buffer.alloc(256 * 1024));
  let observedBytes = 0;
  let mutated = false;
  const restore = await observeDigestFile(file, (handle, track) => {
    const reading = observeHandleRead(handle, (bytesRead) => {
      if (!mutated && bytesRead > 0) {
        mutated = true;
        observedBytes += bytesRead;
        appendFileSync(file, 'mutation');
      }
    });
    track(() => reading.mockRestore());
  });
  try {
    await expect(fileSha256(file)).rejects.toThrow('File changed while hashing');
    expect(observedBytes).toBeGreaterThan(0);
  } finally {
    restore();
  }
});

for (const mutation of ['hardlink', 'bytes']) {
  test(`installed SDK byte comparison distinguishes ${mutation} changes during actual streaming`, async () => {
    const root = await tempRoot('installed-sdk-stream-');
    const installed = path.join(root, 'installed');
    const approved = path.join(root, 'approved');
    await files.mkdir(installed);
    await files.mkdir(approved);
    const file = path.join(installed, 'module.js');
    const expected = path.join(approved, 'module.js');
    await files.writeFile(expected, Buffer.alloc(256 * 1024));
    await files.copyFile(expected, file);
    let observedBytes = 0;
    let mutated = false;
    const restore = await observeDigestFile(file, (handle, track) => {
      const reading = observeHandleRead(handle, (bytesRead) => {
        if (!mutated && bytesRead > 0) {
          mutated = true;
          observedBytes += bytesRead;
          if (mutation === 'hardlink') linkSync(file, path.join(root, 'cache-alias'));
          else appendFileSync(file, 'mutation');
        }
      });
      track(() => reading.mockRestore());
    });
    try {
      const compared = assertInstalledSdkFiles(installed, approved);
      if (mutation === 'hardlink') {
        await compared;
        expect(lstatSync(file).nlink).toBe(2);
      } else await expect(compared).rejects.toThrow('File changed while hashing');
      expect(observedBytes).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });
}

test('file digests keep refusing nonregular files and final symlinks', async () => {
  const root = await tempRoot('devkit-digest-regular-');
  const file = path.join(root, 'bytes');
  const link = path.join(root, 'link');
  await files.writeFile(file, 'abc');
  await files.symlink(file, link);
  await expect(fileSha256(root)).rejects.toThrow('File digest requires a regular file');
  await expect(fileSha256(link)).rejects.toMatchObject({ code: 'ELOOP' });
});

describe('package artifact', () => {
  test('separates committed publication from dirty review-tree candidates and detects tampering', async () => {
    const root = await tempRoot('release-package-');
    const packageRoot = path.join(root, 'source');
    const outputRoot = path.join(root, 'artifacts');
    await files.mkdir(path.join(packageRoot, 'src'), { recursive: true });
    await files.writeFile(
      path.join(packageRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: '@example/release-engine',
          version: '1.2.3',
          private: true,
          type: 'module',
          files: ['src'],
        },
        null,
        2,
      )}\n`,
    );
    await files.writeFile(path.join(packageRoot, 'src/index.ts'), 'export {};\n');
    await git(packageRoot, 'init', '-b', 'main');
    await git(packageRoot, 'config', 'user.email', 'release-test@example.invalid');
    await git(packageRoot, 'config', 'user.name', 'Release Test');
    await git(packageRoot, 'add', '.');
    await git(packageRoot, 'commit', '-m', 'fixture');

    const artifact = await buildPackageArtifact({ packageRoot, outputRoot });
    const manifest = await verifyPackageArtifact(artifact.manifestPath);
    expect(manifest.name).toBe('@example/release-engine');
    expect(manifest.version).toBe('1.2.3');
    expect(manifest.archive).toBe('example-release-engine-1.2.3.tgz');

    await files.writeFile(
      path.join(packageRoot, 'src/index.ts'),
      'export const changed = 1;\n',
    );
    await expect(buildPackageArtifact({ packageRoot, outputRoot })).rejects.toThrow(
      'Package repository is not clean',
    );
    const candidate = await buildPackageArtifact({
      packageRoot,
      outputRoot: path.join(root, 'candidate'),
      provenance: 'review-tree',
    });
    const reviewed = await verifyReviewTreePackageArtifact(candidate.manifestPath);
    expect(reviewed.provenance).toBe('review-tree');
    expect(reviewed.baseSourceSha).toBe(manifest.sourceSha);
    expect('sourceSha' in reviewed).toBe(false);
    expect(reviewed.reviewedTreeDigest).toMatch(/^[a-f0-9]{64}$/);
    await expect(verifyPackageArtifact(candidate.manifestPath)).rejects.toThrow();
    await files.writeFile(
      path.join(packageRoot, 'src/index.ts'),
      'export const changed = 2;\n',
    );
    const changed = await buildPackageArtifact({
      packageRoot,
      outputRoot: path.join(root, 'changed'),
      provenance: 'review-tree',
    });
    const second = await verifyReviewTreePackageArtifact(changed.manifestPath);
    expect(second.baseSourceSha).toBe(reviewed.baseSourceSha);
    expect(second.reviewedTreeDigest).not.toBe(reviewed.reviewedTreeDigest);
    await files.writeFile(
      changed.manifestPath,
      JSON.stringify({ ...second, reviewedTreeDigest: '0'.repeat(64) }),
    );
    await expect(verifyReviewTreePackageArtifact(changed.manifestPath)).rejects.toThrow(
      'Review-tree packed tree digest mismatch',
    );

    await Bun.write(artifact.archivePath, 'tampered');
    await expect(verifyPackageArtifact(artifact.manifestPath)).rejects.toThrow(
      'Package artifact checksum mismatch',
    );
  });
});

test('installed SDK verification reads Bun integrity metadata through hard-link churn', async () => {
  const root = await tempRoot('installed-sdk-bun-tag-');
  const installed = path.join(root, 'installed');
  const approved = path.join(root, 'approved');
  await files.mkdir(installed);
  await files.mkdir(approved);
  await files.writeFile(path.join(approved, 'module.js'), 'export {};');
  await files.copyFile(
    path.join(approved, 'module.js'),
    path.join(installed, 'module.js'),
  );
  const tag = path.join(installed, '.bun-tag');
  await files.writeFile(tag, `sha512-${Buffer.alloc(64).toString('base64')}`);
  let linked = 0;
  // The test-only spy needs the module namespace to update the reader's named `node:fs` imports.
  const fsNamespace = await loadOnDemand(() => import('node:fs'));
  const realOpenSync = fsNamespace.openSync;
  const realFstatSync = fsNamespace.fstatSync;
  const realCloseSync = fsNamespace.closeSync;
  const watchedDescriptors = new Set<number>();
  const opened = spyOn(fsNamespace, 'openSync').mockImplementation((...args) => {
    const fd = realOpenSync(...args);
    if (args[0] === tag) watchedDescriptors.add(fd);
    return fd;
  });
  function linkingFstatSync(
    fd: number,
    options?: StatOptions & { bigint?: false },
  ): Stats;
  function linkingFstatSync(
    fd: number,
    options: StatOptions & { bigint: true },
  ): BigIntStats;
  function linkingFstatSync(fd: number, options?: StatOptions): Stats | BigIntStats;
  // The first fstat is the read's snapshot; a store link made right after it moves only ctime.
  function linkingFstatSync(fd: number, options?: StatOptions): Stats | BigIntStats {
    const metadata =
      options === undefined ? realFstatSync(fd) : realFstatSync(fd, options);
    if (watchedDescriptors.has(fd) && linked === 0)
      linkSync(tag, path.join(root, `store-link-${++linked}`));
    return metadata;
  }
  const stated = spyOn(fsNamespace, 'fstatSync').mockImplementation(linkingFstatSync);
  const closed = spyOn(fsNamespace, 'closeSync').mockImplementation((fd) => {
    watchedDescriptors.delete(fd);
    return realCloseSync(fd);
  });
  try {
    await assertInstalledSdkFiles(installed, approved);
    expect(linked).toBe(1);
    expect(lstatSync(tag).nlink).toBe(2);
  } finally {
    closed.mockRestore();
    stated.mockRestore();
    opened.mockRestore();
  }
});
