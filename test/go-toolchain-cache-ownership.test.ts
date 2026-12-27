import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, chown, cp, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../packages/sdk/src/exact-mode-directory.ts';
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
 *
 * Root's cache is the machine's copy: an account without root runs the compiler root published
 * there and keeps no second one, and a copy whose files are not root's is refused by name.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));

async function standInArchive(root: string): Promise<{ file: string; sha256: string }> {
  const tree = path.join(root, 'tree');
  /* The official archive's directories are 755 whatever the umask of the run that packs this one. */
  await mkdirExactMode(path.join(tree, 'go/bin'), { mode: 0o755, recursive: true });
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
      /* Root's cache is the machine's copy: every account reads it, root alone writes it. */
      expect(((await stat(own)).mode & 0o777).toString(8)).toBe('755');
    } finally {
      server.stop(true);
    }
  },
  120_000,
);

/** A probe run as an account without root: asks for the toolchain with no network and says what it got. */
function probeOf(input: { own: string; machine: string; sha256: string }): string {
  return `
    import { readdirSync } from 'node:fs';
    import { ensureGoToolchain, GoToolchainRefusal } from ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/go-toolchain.ts'))};
    const own = ${JSON.stringify(input.own)}.replace('<home>', process.env.HOME);
    try {
      const toolchain = await ensureGoToolchain({
        cacheRoot: own,
        machineCacheRoot: ${JSON.stringify(input.machine)},
        platform: 'linux-amd64',
        downloadBase: 'http://127.0.0.1:9/',
        expectedSha256: ${JSON.stringify(input.sha256)},
      });
      const ran = Bun.spawnSync([toolchain.go]).stdout.toString().trim();
      console.log(JSON.stringify({ goroot: toolchain.goroot, ownEntries: readdirSync(own), ran }));
    } catch (error) {
      if (!(error instanceof GoToolchainRefusal)) throw error;
      console.log(JSON.stringify({ refused: error.message }));
    }
  `;
}

nativeTest(
  'an account without root runs the compiler root published in the machine copy and keeps none of its own',
  async () => {
    const root = await roots.under('/tmp', 'go-toolchain-ownership-');
    await chmod(root, 0o755);
    const archive = await standInArchive(root);
    /* Its parent does not exist yet: root makes both with mode 755 whatever its umask. */
    const machine = path.join(root, 'var-cache', 'machine');
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(Bun.file(archive.file)),
    });
    try {
      await ensureGoToolchain({
        cacheRoot: machine,
        platform: 'linux-amd64',
        downloadBase: `http://127.0.0.1:${server.port}/`,
        expectedSha256: archive.sha256,
      });
    } finally {
      server.stop(true);
    }
    const entry = path.join(
      machine,
      `go${GO_TOOLCHAIN.version}-linux-amd64-${archive.sha256}`,
    );
    /* No network: the compiler can only come from the machine copy. */
    expect(
      await runUnprivileged(
        probeOf({ own: '<home>/cache', machine, sha256: archive.sha256 }),
      ),
    ).toEqual({ goroot: path.join(entry, 'go'), ownEntries: [], ran: 'stand-in' });

    /* No machine copy: the account goes to its own cache, which here has no network to fill it. */
    expect(
      await runUnprivileged(
        probeOf({
          own: '<home>/cache',
          machine: path.join(root, 'absent'),
          sha256: archive.sha256,
        }),
      ),
    ).toEqual({ refused: expect.stringMatching(/^go-toolchain-unavailable: /) });

    /* A copy whose compiler is not root's is refused by name, and its compiler never runs. */
    const placed = path.join(root, 'placed');
    await mkdirExactMode(placed, { mode: 0o755, recursive: false });
    const placedEntry = path.join(placed, path.basename(entry));
    await cp(entry, placedEntry, { recursive: true });
    await chown(path.join(placedEntry, 'go/bin/go'), 65534, 65534);
    expect(
      await runUnprivileged(
        probeOf({ own: '<home>/cache', machine: placed, sha256: archive.sha256 }),
      ),
    ).toEqual({
      refused:
        `go-toolchain-cache-unsafe: ${path.join(placedEntry, 'go/bin/go')} belongs to uid 65534, so a compiler there could be another account's. ` +
        'Nothing was executed. Remove ' +
        `${path.join(placedEntry, 'go/bin/go')}, or set DEVKIT_GO_TOOLCHAIN_CACHE to a directory only uid 65534 can write`,
    });
    expect((await readdir(placed)).sort()).toEqual([path.basename(entry)]);

    /* A copy whose root is the account's own is refused, though every file in it is root's: the
       account could swap the entry for one of its own between two builds. */
    const foreign = path.join(root, 'foreign');
    await mkdirExactMode(foreign, { mode: 0o755, recursive: false });
    await cp(entry, path.join(foreign, path.basename(entry)), { recursive: true });
    await chown(foreign, 65534, 65534);
    expect(
      await runUnprivileged(
        probeOf({ own: '<home>/cache', machine: foreign, sha256: archive.sha256 }),
      ),
    ).toEqual({
      refused: expect.stringContaining(`${foreign} belongs to uid 65534, not root`),
    });

    /* A copy the account cannot reach is said, not passed over for a private duplicate. */
    const hidden = path.join(root, 'hidden');
    await mkdirExactMode(path.join(hidden, 'machine'), { mode: 0o700, recursive: true });
    expect(
      await runUnprivileged(
        probeOf({
          own: '<home>/cache',
          machine: path.join(hidden, 'machine'),
          sha256: archive.sha256,
        }),
      ),
    ).toEqual({
      refused: expect.stringMatching(
        /^go-toolchain-cache-unreadable: .*hidden\/machine cannot be read by uid 65534 \(EACCES\)/,
      ),
    });
  },
  120_000,
);
