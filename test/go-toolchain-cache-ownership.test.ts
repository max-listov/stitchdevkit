import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  ensureGoToolchain,
  GO_TOOLCHAIN,
  GoToolchainRefusal,
} from '../scripts/go-toolchain.ts';
import { runUnprivileged } from './fixtures/as-unprivileged.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * Root builds the signed release binaries with the cached compiler, so the cache is where another
 * account would plant one. Here an account without root prepares the cache root, the toolchain
 * entry and a `go` that leaves a trace, inside a directory every account may write, as the system's
 * `/tmp` is; root then asks for the toolchain. The planted compiler is refused by name and never
 * runs. Under the same shared directory, a cache root root creates itself is accepted.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));

async function standInArchive(root: string): Promise<{ file: string; sha256: string }> {
  const tree = path.join(root, 'tree');
  await mkdir(path.join(tree, 'go/bin'), { recursive: true });
  for (const tool of ['go', 'gofmt'])
    await writeFileAtomic(path.join(tree, 'go/bin', tool), '#!/bin/sh\necho stand-in\n', {
      mode: 0o755,
    });
  const archive = path.join(root, 'go.tar.gz');
  await requireProcess(['tar', '-czf', archive, '-C', tree, 'go'], root);
  return {
    file: archive,
    sha256: createHash('sha256')
      .update(await readFile(archive))
      .digest('hex'),
  };
}

nativeTest(
  'a compiler another account placed in a shared directory is refused by name and never runs',
  async () => {
    /* Under /tmp: the account without root must reach the shared directory. */
    const root = await roots.under('/tmp', 'go-toolchain-ownership-');
    const archive = await standInArchive(root);
    const shared = path.join(root, 'shared');
    await mkdir(shared);
    await chmod(shared, 0o1777);
    await chmod(root, 0o755);
    const cacheRoot = path.join(shared, 'go-toolchain-0');
    const trace = path.join(shared, 'planted-go-ran');
    const entry = path.join(
      cacheRoot,
      `go${GO_TOOLCHAIN.version}-linux-amd64-${archive.sha256}`,
    );
    const planted = await runUnprivileged(`
      import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
      const bin = ${JSON.stringify(path.join(entry, 'go/bin'))};
      mkdirSync(bin, { recursive: true, mode: 0o755 });
      chmodSync(${JSON.stringify(cacheRoot)}, 0o700);
      for (const tool of ['go', 'gofmt'])
        writeFileSync(bin + '/' + tool, '#!/bin/sh\\necho PLANTED-GO-RAN-AS-$(id -u) | tee ${trace}\\n', { mode: 0o755 });
      writeFileSync(${JSON.stringify(path.join(entry, '.devkit-go-toolchain.json'))}, JSON.stringify({
        schema: 'devkit-go-toolchain/v1', version: ${JSON.stringify(GO_TOOLCHAIN.version)},
        platform: 'linux-amd64', archiveSha256: ${JSON.stringify(archive.sha256)},
      }), { mode: 0o644 });
      console.log(JSON.stringify({ uid: process.getuid() }));
    `);
    expect(planted).toEqual({ uid: 65534 });
    const outcome = await ensureGoToolchain({
      cacheRoot,
      platform: 'linux-amd64',
      downloadBase: 'http://127.0.0.1:9/',
      expectedSha256: archive.sha256,
    }).then(
      async (toolchain) => `ran: ${await requireProcess([toolchain.go], root)}`,
      (error: unknown) =>
        error instanceof GoToolchainRefusal ? error.message : String(error),
    );
    expect(outcome).toBe(
      `go-toolchain-cache-unsafe: ${cacheRoot} belongs to uid 65534, so a compiler there could be another account's. ` +
        `Nothing was executed. Remove ${cacheRoot}, or set DEVKIT_GO_TOOLCHAIN_CACHE to a directory only uid 0 can write`,
    );
    // tolerates: no trace, which is the proof.
    expect(await stat(trace).catch(() => null)).toBeNull();

    /* The same shared directory with a cache root root makes itself: accepted, and it runs. */
    const own = path.join(shared, 'own-cache');
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(Bun.file(archive.file)),
    });
    try {
      const toolchain = await ensureGoToolchain({
        cacheRoot: own,
        platform: 'linux-amd64',
        downloadBase: `http://127.0.0.1:${server.port}/`,
        expectedSha256: archive.sha256,
      });
      expect(await requireProcess([toolchain.go], root)).toBe('stand-in');
      expect(((await stat(own)).mode & 0o777).toString(8)).toBe('700');
    } finally {
      server.stop(true);
    }
  },
  120_000,
);
