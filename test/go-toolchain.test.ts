import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../packages/sdk/src/exact-mode-directory.ts';
import {
  ensureGoToolchain,
  GO_TOOLCHAIN,
  GoToolchainRefusal,
  MACHINE_GO_TOOLCHAIN_CACHE,
  persistentGoToolchainCache,
  privateDirectory,
} from '../scripts/go-toolchain.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * The one compiler every Go build of the repository uses arrives through one door: an archive
 * whose digest the repository declares, unpacked into a cache named by that digest. These cases
 * serve the archive from a local server, so the door is proved without the network: the declared
 * bytes are taken and kept, other bytes are refused by name, and no network and no cache is a
 * refusal that says what to do.
 */

const roots = temporaryRoots();

/** The mode of the caller's own cache root: root's is the machine copy every account reads. */
const OWN_CACHE_MODE = process.getuid?.() === 0 ? 0o755 : 0o700;

/** A stand-in archive in the official layout: `go/bin/go` and `go/bin/gofmt`. */
async function standInArchive(root: string): Promise<{ file: string; sha256: string }> {
  const tree = path.join(root, 'tree');
  await mkdir(path.join(tree, 'go/bin'), { recursive: true });
  await writeFileAtomic(path.join(tree, 'go/bin/go'), '#!/bin/sh\necho stand-in\n', {
    mode: 0o755,
  });
  await writeFileAtomic(path.join(tree, 'go/bin/gofmt'), '#!/bin/sh\n', { mode: 0o755 });
  const archive = path.join(root, 'go.tar.gz');
  await requireProcess(['tar', '-czf', archive, '-C', tree, 'go'], root);
  const bytes = await readFile(archive);
  return { file: archive, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function serve(file: string) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(Bun.file(file)),
  });
}

async function refusalOf(promise: Promise<unknown>): Promise<GoToolchainRefusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GoToolchainRefusal) return error;
    throw error;
  }
  throw new Error('the toolchain was expected to be refused');
}

test('the declared archive is taken once, unpacked under its digest and read from the cache after', async () => {
  const root = await roots('go-toolchain-');
  const archive = await standInArchive(root);
  const cacheRoot = path.join(root, 'cache');
  const server = serve(archive.file);
  let toolchain: Awaited<ReturnType<typeof ensureGoToolchain>>;
  try {
    toolchain = await ensureGoToolchain({
      machineCacheRoot: null,
      cacheRoot,
      platform: 'linux-amd64',
      downloadBase: `http://127.0.0.1:${server.port}/`,
      expectedSha256: archive.sha256,
    });
  } finally {
    server.stop(true);
  }
  expect(path.basename(path.dirname(toolchain.goroot))).toBe(
    `go${GO_TOOLCHAIN.version}-linux-amd64-${archive.sha256}`,
  );
  expect(await requireProcess([toolchain.go], root)).toBe('stand-in');
  /* The server is gone: a second ask is answered by the cache alone. */
  const again = await ensureGoToolchain({
    machineCacheRoot: null,
    cacheRoot,
    platform: 'linux-amd64',
    downloadBase: 'http://127.0.0.1:9/',
    expectedSha256: archive.sha256,
  });
  expect(again.goroot).toBe(toolchain.goroot);
});

test('an entry of the cache that lost a file it does not open is unpacked again, not refused', async () => {
  const root = await roots('go-toolchain-');
  const archive = await standInArchive(root);
  const cacheRoot = path.join(root, 'cache');
  const ask = (port: number) =>
    ensureGoToolchain({
      machineCacheRoot: null,
      cacheRoot,
      platform: 'linux-amd64',
      downloadBase: `http://127.0.0.1:${port}/`,
      expectedSha256: archive.sha256,
    });
  const server = serve(archive.file);
  try {
    const toolchain = await ask(server.port ?? 0);
    /* What an age-based cleaner of a temporary directory takes: a file no build reads. */
    await rm(toolchain.gofmt);
    const again = await ask(server.port ?? 0);
    expect(again.goroot).toBe(toolchain.goroot);
    expect(await requireProcess([again.gofmt], root)).toBe('');
  } finally {
    server.stop(true);
  }
});

test('the toolchain is cached where files are not aged out: the machine cache for root, the account cache for others', () => {
  expect(persistentGoToolchainCache(0, {})).toBe('/var/cache/stitchdevkit');
  /* Root's cache is the machine's copy every account reads, named without a uid. */
  expect(MACHINE_GO_TOOLCHAIN_CACHE).toBe('/var/cache/stitchdevkit/go-toolchain');
  /* The tests below judge an account's own cache, so they read no machine copy the node may hold. */
  expect(
    persistentGoToolchainCache(1000, { XDG_CACHE_HOME: '/home/example-user/.cache' }),
  ).toBe('/home/example-user/.cache/stitchdevkit');
  expect(persistentGoToolchainCache(1000, {}).startsWith(os.tmpdir())).toBe(false);
});

test('what a download killed under the hold left is removed by the next one, which leaves nothing beside the entry', async () => {
  const root = await roots('go-toolchain-');
  const archive = await standInArchive(root);
  const cacheRoot = path.join(root, 'cache');
  const entry = `go${GO_TOOLCHAIN.version}-linux-amd64-${archive.sha256}`;
  /* A holder killed mid-download: its partial archive and a hold whose process is gone. */
  await mkdir(path.join(cacheRoot, `${entry}.partial`), { recursive: true });
  await writeFileAtomic(path.join(cacheRoot, `${entry}.partial`, 'go.tar.gz'), 'half', {
    mode: 0o600,
  });
  await chmod(cacheRoot, OWN_CACHE_MODE);
  const server = serve(archive.file);
  try {
    await ensureGoToolchain({
      machineCacheRoot: null,
      cacheRoot,
      platform: 'linux-amd64',
      downloadBase: `http://127.0.0.1:${server.port}/`,
      expectedSha256: archive.sha256,
    });
  } finally {
    server.stop(true);
  }
  expect((await readdir(cacheRoot)).sort()).toEqual([entry]);
});

test('an archive whose digest is not the declared one is refused, and nothing is cached', async () => {
  const root = await roots('go-toolchain-');
  const archive = await standInArchive(root);
  const cacheRoot = path.join(root, 'cache');
  const server = serve(archive.file);
  try {
    const refusal = await refusalOf(
      ensureGoToolchain({
        machineCacheRoot: null,
        cacheRoot,
        platform: 'linux-amd64',
        downloadBase: `http://127.0.0.1:${server.port}/`,
        expectedSha256: GO_TOOLCHAIN.archives['linux-amd64'],
      }),
    );
    expect(refusal.code).toBe('go-toolchain-digest-mismatch');
    expect(refusal.message).toContain(archive.sha256);
  } finally {
    server.stop(true);
  }
  expect((await readdir(cacheRoot)).filter((name) => name.startsWith('go'))).toEqual([]);
});

test('no network and no cache is a refusal that names what to do', async () => {
  const root = await roots('go-toolchain-');
  const refusal = await refusalOf(
    ensureGoToolchain({
      machineCacheRoot: null,
      cacheRoot: path.join(root, 'cache'),
      platform: 'linux-amd64',
      downloadBase: 'http://127.0.0.1:9/',
    }),
  );
  expect(refusal.code).toBe('go-toolchain-unavailable');
  expect(refusal.action).toContain('DEVKIT_GO_TOOLCHAIN_CACHE');
});

/** The toolchain, or the refusal's code and message: what a caller would have run. */
async function outcomeOf(
  cacheRoot: string,
  sha256: string,
  root: string,
): Promise<string> {
  return await ensureGoToolchain({
    machineCacheRoot: null,
    cacheRoot,
    platform: 'linux-amd64',
    downloadBase: 'http://127.0.0.1:9/',
    expectedSha256: sha256,
  }).then(
    async (toolchain) => `ran: ${await requireProcess([toolchain.go], root)}`,
    (error: unknown) =>
      error instanceof GoToolchainRefusal ? error.message : String(error),
  );
}

/** A toolchain entry as the cache lays it out, with a `go` that says it ran. */
async function plantedEntry(cacheRoot: string, sha256: string): Promise<string> {
  const goroot = path.join(
    cacheRoot,
    `go${GO_TOOLCHAIN.version}-linux-amd64-${sha256}`,
    'go',
  );
  await mkdir(path.join(goroot, 'bin'), { recursive: true });
  for (const tool of ['go', 'gofmt'])
    await writeFileAtomic(path.join(goroot, 'bin', tool), '#!/bin/sh\necho planted\n', {
      mode: 0o755,
    });
  return path.dirname(goroot);
}

test('a cache another account could write is refused by name before anything runs from it', async () => {
  const root = await roots('go-toolchain-');
  const archive = await standInArchive(root);
  /*
   * A cache root with a mode other than the caller's (root's is the machine copy, 755; any other
   * account's is private, 700), and an ancestor others may write without the sticky bit.
   */
  const [owned, other] = process.getuid?.() === 0 ? ['755', '700'] : ['700', '755'];
  const open = path.join(root, 'open');
  await mkdir(open);
  await chmod(open, Number.parseInt(other, 8));
  await plantedEntry(open, archive.sha256);
  const shared = path.join(root, 'shared');
  await mkdir(shared);
  await chmod(shared, 0o777);
  await plantedEntry(path.join(shared, 'cache'), archive.sha256);
  await chmod(path.join(shared, 'cache'), 0o700);
  expect(await outcomeOf(open, archive.sha256, root)).toContain(
    `go-toolchain-cache-unsafe: ${open} has mode ${other}, not ${owned}`,
  );
  expect(await outcomeOf(path.join(shared, 'cache'), archive.sha256, root)).toContain(
    `go-toolchain-cache-unsafe: ${shared} is writable by other accounts (mode 777)`,
  ); /* A symbolic link where the cache root goes is refused by name, not followed and not EEXIST. */
  const elsewhere = path.join(root, 'elsewhere');
  await mkdir(elsewhere, { mode: 0o700 });
  const linked = path.join(root, 'linked');
  await symlink(elsewhere, linked);
  expect(await outcomeOf(linked, archive.sha256, root)).toContain(
    `go-toolchain-cache-unsafe: ${linked} is a symbolic link, not a directory`,
  );
});

test('an entry the cache did not publish, or published from another archive, is refused', async () => {
  const root = await roots('go-toolchain-');
  const archive = await standInArchive(root);
  const cacheRoot = path.join(root, 'cache');
  await mkdirExactMode(cacheRoot, { mode: OWN_CACHE_MODE, recursive: false });
  const entry = await plantedEntry(cacheRoot, archive.sha256);
  expect(await outcomeOf(cacheRoot, archive.sha256, root)).toContain(
    `go-toolchain-cache-unsafe: ${entry}/.devkit-go-toolchain.json is missing from a published toolchain`,
  );
  await writeFileAtomic(
    path.join(entry, '.devkit-go-toolchain.json'),
    JSON.stringify({
      schema: 'devkit-go-toolchain/v1',
      version: GO_TOOLCHAIN.version,
      platform: 'linux-amd64',
      archiveSha256: '0'.repeat(64),
    }),
    { mode: 0o644 },
  );
  expect(await outcomeOf(cacheRoot, archive.sha256, root)).toContain(
    `names Go ${GO_TOOLCHAIN.version} from archive ${'0'.repeat(64)}, not ${GO_TOOLCHAIN.version} from ${archive.sha256}`,
  );
  /* Writable by others inside a private root: refused too, though the marker is right. */
  await writeFileAtomic(
    path.join(entry, '.devkit-go-toolchain.json'),
    JSON.stringify({
      schema: 'devkit-go-toolchain/v1',
      version: GO_TOOLCHAIN.version,
      platform: 'linux-amd64',
      archiveSha256: archive.sha256,
    }),
    { mode: 0o644 },
  );
  await chmod(path.join(entry, 'go/bin/go'), 0o777);
  expect(await outcomeOf(cacheRoot, archive.sha256, root)).toContain(
    `${entry}/go/bin/go is writable by other accounts (mode 777)`,
  );
  await chmod(path.join(entry, 'go/bin/go'), 0o755);
  expect(await outcomeOf(cacheRoot, archive.sha256, root)).toBe('ran: planted');
});

test('every declared archive has a sha256, and the declaration is the only one', async () => {
  for (const digest of Object.values(GO_TOOLCHAIN.archives))
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  /* No workflow installs Go its own way: the clean runner takes the same script. */
  const ci = await readFile(
    path.resolve(import.meta.dir, '../.github/workflows/ci.yml'),
    'utf8',
  );
  expect(ci).not.toContain('setup-go');
  expect(ci).toContain('bun run traffic-switch:check');
});

test('two builds that make the private cache root at the same moment both get it', async () => {
  const root = await roots('go-toolchain-');
  const cache = path.join(root, 'cache');
  const made = await Promise.all(
    Array.from({ length: 8 }, () => privateDirectory(cache)),
  );
  expect(new Set(made)).toEqual(new Set([cache]));
});
