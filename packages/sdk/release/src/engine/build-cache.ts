import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { readDirentsOrEmpty } from '../../../src/fs-presence.ts';
import { isSha256Hex } from '../../../src/wire-primitives.ts';
import type { ReleaseBuildCache } from '../contract/adapters.ts';
import {
  type CacheTransfer,
  entryIsUnchanged,
  linkCacheTree,
  recordCacheEntry,
  writtenInPlaceOf,
} from './build-cache-transfer.ts';
import { operatorLine } from './command-output.ts';
import { pathExists } from './layout.ts';

/** What one build cache did in a release: whether it warmed the build, and how its bytes moved. */
export interface BuildCacheOutcome {
  id: string;
  hit: boolean;
  restoredFrom?: string;
  restore?: CacheTransfer;
  save?: CacheTransfer;
}

export async function resolveBuildCacheKey(
  releaseRoot: string,
  cache: ReleaseBuildCache,
  buildInputFingerprints: Record<string, string> = {},
): Promise<string> {
  const hash = createHash('sha256');
  for (const keyFile of cache.keyFiles) {
    hash.update(keyFile);
    hash.update('\0');
    hash.update(await readFile(path.join(releaseRoot, keyFile)));
    hash.update('\0');
  }
  for (const [id, fingerprint] of Object.entries(buildInputFingerprints).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    hash.update(id);
    hash.update('\0');
    hash.update(fingerprint);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function getCachePaths(
  releaseRoot: string,
  stateRoot: string,
  cache: ReleaseBuildCache,
  key: string,
) {
  return {
    candidate: path.join(releaseRoot, cache.candidatePath),
    persistent: path.join(stateRoot, cache.statePath, key),
  };
}

function containsRelativePath(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve('/', parent), path.resolve('/', child));
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`))
  );
}

export function findOverlappingReusedOutput(
  cache: ReleaseBuildCache,
  reusedOutputs: string[],
): string | undefined {
  return reusedOutputs.find(
    (output) =>
      containsRelativePath(output, cache.candidatePath) ||
      containsRelativePath(cache.candidatePath, output),
  );
}

function getEligibleBuildCaches(
  project: { buildCaches: readonly ReleaseBuildCache[] },
  reusedOutputs: string[],
): ReleaseBuildCache[] {
  return project.buildCaches.filter(
    (cache) => !findOverlappingReusedOutput(cache, reusedOutputs),
  );
}

/**
 * Put a saved entry in front of the build.
 *
 * A cache declared `transfer: 'link'` gets hard links instead of a second copy of its bytes. Its
 * entry is first compared with what the cache root recorded when it was saved: a build that
 * changed a cache file where it lay, and then failed, changed the saved entry too. Such an entry
 * is removed and is a miss. An entry the root holds no record of was saved by a copy and has
 * never been shared; it is copied once more and recorded, since nothing would show a change to it.
 */
async function restoreEntry(
  cache: ReleaseBuildCache,
  entry: string,
  candidate: string,
): Promise<CacheTransfer | null> {
  const cacheRoot = path.dirname(entry);
  const name = path.basename(entry);
  const verdict: Awaited<ReturnType<typeof entryIsUnchanged>> =
    cache.transfer === 'link'
      ? await entryIsUnchanged(cacheRoot, name)
      : { status: 'unrecorded' };
  if (verdict.status === 'changed') {
    operatorLine(
      `→ ${cache.id}: saved build cache ${name.slice(0, 12)} is not what was saved (${verdict.what}); removed`,
    );
    await rm(entry, { recursive: true, force: true });
    return null;
  }
  await mkdir(path.dirname(candidate), { recursive: true });
  if (verdict.status === 'unchanged')
    return await linkCacheTree(
      entry,
      candidate,
      undefined,
      writtenInPlaceOf(cache.writtenInPlace),
    );
  await cp(entry, candidate, { recursive: true });
  return { transfer: 'copied', ...(await recordCacheEntry(cacheRoot, name)) };
}

const megabytes = (transfer: CacheTransfer) =>
  `${transfer.transfer} ${transfer.files} file(s), ${(transfer.bytes / 1024 ** 2).toFixed(1)} MiB${
    transfer.inPlace === undefined
      ? ''
      : `, of them ${transfer.inPlace.files} written in place copied, ${(transfer.inPlace.bytes / 1024 ** 2).toFixed(1)} MiB`
  }`;

export async function restoreBuildCaches(
  project: { buildCaches: readonly ReleaseBuildCache[] },
  releaseRoot: string,
  stateRoot: string,
  reusedOutputs: string[],
  buildInputFingerprints: Record<string, string> = {},
): Promise<BuildCacheOutcome[]> {
  const outcomes: BuildCacheOutcome[] = [];
  for (const cache of project.buildCaches) {
    const reusedOutput = findOverlappingReusedOutput(cache, reusedOutputs);
    if (reusedOutput) {
      operatorLine(
        `→ ${cache.id}: skipped build cache for reused output ${reusedOutput}`,
      );
      outcomes.push({ id: cache.id, hit: true });
      continue;
    }
    const key = await resolveBuildCacheKey(releaseRoot, cache, buildInputFingerprints);
    const paths = getCachePaths(releaseRoot, stateRoot, cache, key);
    const cacheRoot = path.dirname(paths.persistent);
    if (
      (await pathExists(paths.persistent)) ||
      (cache.restore === 'nearest' && (await nearestEntry(cacheRoot, key)) !== null)
    ) {
      if (await pathExists(paths.candidate)) {
        throw new Error(`Build cache target already exists: ${paths.candidate}`);
      }
    }
    const exact = (await pathExists(paths.persistent))
      ? await restoreEntry(cache, paths.persistent, paths.candidate)
      : null;
    if (exact !== null) {
      operatorLine(
        `✓ ${cache.id}: restored build cache ${key.slice(0, 12)} (${megabytes(exact)})`,
      );
      outcomes.push({ id: cache.id, hit: true, restore: exact });
      continue;
    }
    /* The newest earlier entry that is still what was saved; one that is not is removed and the next is asked. */
    let restored: { from: string; transfer: CacheTransfer } | null = null;
    while (cache.restore === 'nearest' && restored === null) {
      const nearest = await nearestEntry(cacheRoot, key);
      if (nearest === null) break;
      const transfer = await restoreEntry(
        cache,
        path.join(cacheRoot, nearest),
        paths.candidate,
      );
      if (transfer !== null) restored = { from: nearest, transfer };
    }
    if (restored === null) {
      operatorLine(`→ ${cache.id}: cold build cache`);
      outcomes.push({ id: cache.id, hit: false });
      continue;
    }
    operatorLine(
      `✓ ${cache.id}: restored the nearest build cache ${restored.from.slice(0, 12)} for ${key.slice(0, 12)} (${megabytes(restored.transfer)})`,
    );
    outcomes.push({
      id: cache.id,
      hit: false,
      restoredFrom: restored.from,
      restore: restored.transfer,
    });
  }
  return outcomes;
}

/** The most recently written entry of a cache other than `key`, if any. */
async function nearestEntry(cacheRoot: string, key: string): Promise<string | null> {
  const entries = await readDirentsOrEmpty(cacheRoot);
  let best: { name: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSha256Hex(entry.name) || entry.name === key) continue;
    const { mtimeMs } = await stat(path.join(cacheRoot, entry.name));
    if (best === null || mtimeMs > best.mtimeMs) best = { name: entry.name, mtimeMs };
  }
  return best?.name ?? null;
}

/**
 * Keep what the build left in each cache, and record what was kept.
 *
 * The candidate keeps its cache: a cache may lie inside an output the release serves. A cache
 * declared `transfer: 'link'` is kept as hard links to the candidate's files, so the entry and the
 * release share them from then on; the record written beside the entries is what the next restore
 * compares the entry with. The files such a cache declares `writtenInPlace` are copied each way
 * instead, so the entry holds its own.
 */
export async function saveBuildCaches(
  project: { buildCaches: readonly ReleaseBuildCache[] },
  releaseRoot: string,
  stateRoot: string,
  reusedOutputs: string[],
  buildInputFingerprints: Record<string, string> = {},
): Promise<Array<{ id: string; save: CacheTransfer }>> {
  const saved: Array<{ id: string; save: CacheTransfer }> = [];
  for (const cache of getEligibleBuildCaches(project, reusedOutputs)) {
    const key = await resolveBuildCacheKey(releaseRoot, cache, buildInputFingerprints);
    const paths = getCachePaths(releaseRoot, stateRoot, cache, key);
    if (!(await pathExists(paths.candidate))) {
      throw new Error(`Build did not produce configured cache: ${paths.candidate}`);
    }
    await mkdir(path.dirname(paths.persistent), { recursive: true });
    const staging = `${paths.persistent}.next-${process.pid}`;
    await rm(staging, { recursive: true, force: true });
    let moved: Pick<CacheTransfer, 'transfer' | 'inPlace'> = { transfer: 'copied' };
    if (cache.transfer === 'link')
      moved = await linkCacheTree(
        paths.candidate,
        staging,
        undefined,
        writtenInPlaceOf(cache.writtenInPlace),
      );
    else await cp(paths.candidate, staging, { recursive: true });
    await rm(paths.persistent, { recursive: true, force: true });
    await rename(staging, paths.persistent);
    const cacheRoot = path.dirname(paths.persistent);
    const { files, bytes } = await recordCacheEntry(cacheRoot, key);
    const save: CacheTransfer = {
      transfer: moved.transfer,
      files,
      bytes,
      ...(moved.inPlace === undefined ? {} : { inPlace: moved.inPlace }),
    };
    saved.push({ id: cache.id, save });
    /*
     * An exact cache keeps only its current entry. A `nearest` cache also keeps
     * the newest earlier one, so the next miss has something to restore from.
     */
    const keepEarlier =
      cache.restore === 'nearest' ? await nearestEntry(cacheRoot, key) : null;
    for (const entry of await readdir(cacheRoot, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        isSha256Hex(entry.name) &&
        entry.name !== key &&
        entry.name !== keepEarlier
      ) {
        await rm(path.join(cacheRoot, entry.name), { recursive: true });
      }
    }
    operatorLine(
      `✓ ${cache.id}: saved build cache ${key.slice(0, 12)} (${megabytes(save)})`,
    );
  }
  return saved;
}
