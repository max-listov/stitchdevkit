import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from './canonical-json.ts';
import {
  COMPILER_SLOT_WAIT_LIMIT_MS,
  watchCompilerPlaces,
} from './compiler-admission.ts';
import type { AppIconBuild } from './package-app-icon.ts';
import { packageManifestVersionlessDigest } from './package-library-emit-cache.ts';
import {
  copyLibraryTree,
  forEachLibraryFile,
  libraryTreeDigests,
} from './package-library-files.ts';
import { installedPackageNotices, installedPackageRoot } from './package-notices.ts';
import { buildOnceUnderHold, publishByRename } from './process-hold.ts';
import { Sha256HexSchema } from './wire-primitives.ts';

/**
 * A run's prepared libraries: the whole staged package as `prepareLibraryPackage` leaves it for the
 * package manager, kept under the run's library builds (`DEVKIT_LIBRARY_BUILD_CACHE`).
 *
 * A gate prepares one source tree again and again: measured on a run of the 55 files that pack,
 * 17 preparations of the same bytes, each about 5 s after the compilation itself was kept (staging,
 * restoring the compilation, the bundled helpers, the scan of every import). The first preparation
 * of a name is real and is kept; the others copy it back. The package manager still packs each
 * archive. Only a run sets the cache: an ordinary pack prepares for real, every release passes
 * `libraryCacheRoot: null` whatever its environment holds, and a check of the pack's determinism
 * passes null so it compares two preparations.
 *
 * What a kept preparation may stand for, and what it may not:
 * - The sources are named by the staged tree (`libraryPreparedKey`). The compiler and the bundler
 *   read the live package root, not the staged copy, so a tree edited between staging and building
 *   is kept under the name of the bytes it was staged with. Nothing here sees that; the run does,
 *   which asks at its end whether its tree still has the digest it started with (the gate's snapshot
 *   and `verify:sdk`, `assertPreparedSdkCurrent` in `bun run test`), and the cache dies with the run.
 * - The manifest is hashed without `version`: `prepareLibraryPackage` rewrites `staged/package.json`
 *   for the requested version after restore, and `lib/entrypoints/update.js` imports
 *   `../../package.json` externally, so synthetic-version packs of identical sources reuse the same
 *   prepared tree without baking in a prior version.
 * - The installed packages it embeds (every bundler input below `node_modules`, with its package's
 *   manifest and notices, and the declarations the terminal core copies) are not in the name, which
 *   is decided before anything is bundled. They are recorded with the kept tree, by real path and
 *   digest, and every reuse checks them: a run whose installed files changed is refused, never
 *   given a preparation of other bytes.
 */
export const LIBRARY_PREPARED_PREFIX = 'prepared-';

/** What a key is decided by besides the tree; a test names another packer or runtime to see the key follow. */
interface PreparedKeyContext {
  /** The directory of the packer's own modules: a change to how it prepares is a new key. */
  packer: string;
  /** The Bun that bundles the helpers and packs the archive. */
  bun: string;
  /** `process.platform-process.arch`: the updater bundles native packaging per platform. */
  platform: string;
}

const RUNNING_PACKER: PreparedKeyContext = {
  packer: import.meta.dir,
  bun: Bun.version,
  platform: `${process.platform}-${process.arch}`,
};

/**
 * The name of a prepared library: the compilation's own name (staged sources, compiler, types,
 * threads, tsconfig chain, lockfile) and what that name leaves out — the manifest canonically
 * without `version` (after restore, `prepareLibraryPackage` rewrites `staged/package.json` for
 * the requested version, and `lib/entrypoints/update.js` imports `../../package.json` externally),
 * the packer's own source, Bun, the platform and the architecture.
 */
export async function libraryPreparedKey(input: {
  emitKey: string;
  staged: string;
  icon: AppIconBuild;
  context?: PreparedKeyContext;
}): Promise<string> {
  const context = input.context ?? RUNNING_PACKER;
  const hash = createHash('sha256');
  const part = (label: string, value: string | Uint8Array) => {
    hash.update(`${label}\0`);
    hash.update(value);
    hash.update('\0');
  };
  part('emit', input.emitKey);
  part('icon', input.icon);
  const manifestPath = path.join(input.staged, 'package.json');
  const manifestBytes = await readFile(manifestPath);
  part(
    'manifest',
    await packageManifestVersionlessDigest(manifestPath, sha256Hex(manifestBytes)),
  );
  const packer = await libraryTreeDigests(context.packer);
  for (const [file, digest] of [...packer].sort(([a], [b]) => a.localeCompare(b)))
    part(`packer:${file}`, digest);
  part('bun', context.bun);
  part('platform', context.platform);
  return hash.digest('hex');
}

const EmbeddedSchema = z.record(z.string(), Sha256HexSchema);

/**
 * The installed files a preparation embeds, from the files its builds read: each one below
 * `node_modules` by its real path, with the manifest and the notices of the package it belongs to.
 * Files of the package being prepared are named by the key instead.
 */
async function embeddedInstalledFiles(read: readonly string[]): Promise<string[]> {
  const files = new Set<string>();
  for (const file of read) {
    const real = await realpath(file);
    const owner = installedPackageRoot(real);
    if (owner === null) continue;
    files.add(real);
    files.add(path.join(owner, 'package.json'));
    for (const notice of await installedPackageNotices(owner))
      files.add(path.join(owner, notice));
  }
  return [...files].sort();
}

async function fileDigests(files: readonly string[]): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  await forEachLibraryFile(files, async (file) => {
    digests[file] = sha256Hex(await readFile(file));
  });
  return Object.fromEntries(
    Object.entries(digests).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** The kept package; beside it, the installed files it embeds and their digests. */
const KEPT_PACKAGE = 'package';
const KEPT_EMBEDDED = 'embedded.json';

/**
 * Restore a kept preparation in place of the staged tree; false when the run has none for this
 * key. A kept preparation whose installed files are no longer the ones it embedded is refused.
 */
async function restorePreparedLibrary(kept: string, staged: string): Promise<boolean> {
  // tolerates: a key the run has not kept yet; the answer is to prepare, which is what false says.
  if (!(await stat(kept).catch(() => null))?.isDirectory()) return false;
  const embedded = EmbeddedSchema.parse(
    JSON.parse(await readFile(path.join(kept, KEPT_EMBEDDED), 'utf8')),
  );
  const none: Record<string, string> = {};
  // tolerates: an embedded file that is gone, which is a changed one; the refusal names it.
  const now = await fileDigests(Object.keys(embedded)).catch(() => none);
  for (const [file, digest] of Object.entries(embedded))
    if (now[file] !== digest)
      throw new Error(
        `library-prepared-installed-changed: ${file} is not the file the preparation kept in ${kept} embedded; the run's installed packages changed under it`,
      );
  await rm(staged, { recursive: true, force: true });
  await copyLibraryTree(path.join(kept, KEPT_PACKAGE), staged);
  return true;
}

/** Keep the prepared tree and what it embeds under its name, published by one rename. */
async function keepPreparedLibrary(
  kept: string,
  staged: string,
  read: readonly string[],
): Promise<void> {
  const preparing = `${kept}.preparing-${process.pid}`;
  await rm(preparing, { recursive: true, force: true });
  await mkdir(preparing);
  await copyLibraryTree(staged, path.join(preparing, KEPT_PACKAGE));
  const embedded = await fileDigests(await embeddedInstalledFiles(read));
  await writeFile(
    path.join(preparing, KEPT_EMBEDDED),
    `${JSON.stringify(embedded, null, 2)}\n`,
  );
  /* A name another process published first holds the same tree and stands. */
  await publishByRename(preparing, kept);
}

/**
 * A preparation waits for a compiler slot and compiles at most once: slot wait plus emit bound and
 * the rest, counted while the run's compiler places stand still when it names them.
 */
const PREPARED_HOLD_LIMIT_MS = COMPILER_SLOT_WAIT_LIMIT_MS + 240_000;

/**
 * Prepare one name once per run, however many processes ask for it at the same moment: the first
 * runs `prepare` on the staged tree, which returns every file its builds read, and keeps the result;
 * the others wait and copy it back.
 */
export async function prepareLibraryOnce(input: {
  cacheRoot: string;
  key: string;
  staged: string;
  prepare: () => Promise<readonly string[]>;
}): Promise<void> {
  await mkdir(input.cacheRoot, { recursive: true });
  const kept = path.join(input.cacheRoot, `${LIBRARY_PREPARED_PREFIX}${input.key}`);
  await buildOnceUnderHold({
    hold: `${kept}.hold`,
    reuse: () => restorePreparedLibrary(kept, input.staged),
    build: async () => keepPreparedLibrary(kept, input.staged, await input.prepare()),
    holdLimitMs: PREPARED_HOLD_LIMIT_MS,
    stillForMs: watchCompilerPlaces(),
    expired: (holder) =>
      new Error(
        `library-prepared-hold-expired: ${kept}.hold is held by ${holder ?? 'a process that named no pid'} for more than ${PREPARED_HOLD_LIMIT_MS / 1000} s, with the run's compiler places standing still that long when it names them, and its preparation was never published`,
      ),
  });
}
