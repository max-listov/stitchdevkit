import { randomUUID } from 'node:crypto';
import { cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { isAtomicStagingName } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { ignoreMissing } from '../../../src/fs-presence.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { keyedCacheEntries, removeEntriesBeyond } from './cache-entries.ts';
import { hashOutputTrees } from './candidate.ts';
import { operatorLine } from './command-output.ts';
import { pathExists } from './layout.ts';
import {
  cacheKey,
  evidence,
  knownCacheCost,
  PrepareCacheBudgetExceeded,
  PrepareCacheManifestSchema,
  paths,
  timing,
} from './prepare-cache.ts';
import type { PrepareCacheEvidence } from './prepare-cache-evidence.ts';
import {
  abandonPublication,
  standingRefusal,
  verdictPath,
} from './prepare-cache-verdict.ts';

export async function savePrepareCache(input: {
  project: RepositoryReleaseProject;
  releaseRoot: string;
  stateRoot: string;
  runnerSha256?: string;
  key: string;
  coldPreparationDurationMs: number;
  priorEvidence?: PrepareCacheEvidence | null;
}): Promise<PrepareCacheEvidence | null> {
  const cache = input.project.prepareCache;
  if (!cache) return null;
  const operations = [...(input.priorEvidence?.operations ?? [])];
  /*
   * Validate the declared boundary before any decision about caching. Checking
   * it later made the check reachable only when preparation happened to run
   * longer than the publication threshold: the same commit passed at 4852ms and
   * failed above 5000ms, so a misconfigured path surfaced or hid by stopwatch.
   * Whether the cache is worth publishing is a policy question; whether the
   * declaration matches what preparation produced is not.
   */
  const validationStartedAt = Date.now();
  const install = input.project.commands.install;
  for (const candidatePath of cache.candidatePaths) {
    if (await pathExists(path.join(input.releaseRoot, candidatePath))) continue;
    throw new Error(
      `Prepare cache output is missing: ${candidatePath} was not produced by \`${install.executable} ${install.args.join(' ')}\` in ${install.cwd ?? '.'}`,
    );
  }
  timing(operations, 'validation', validationStartedAt);
  if (input.coldPreparationDurationMs < cache.minimumColdPreparationDurationMs) {
    operatorLine(
      `→ ${cache.id}: prepare cache skipped because ${input.coldPreparationDurationMs}ms cold prepare is below ${cache.minimumColdPreparationDurationMs}ms minimum`,
    );
    return evidence({
      cache,
      key: input.key,
      hit: false,
      decision: 'skipped-below-threshold',
      coldPreparationDurationMs: input.coldPreparationDurationMs,
      operations,
    });
  }
  const key = input.key || (await cacheKey({ ...input, cache }));
  const cachePaths = paths(input.stateRoot, cache, key);
  if (await pathExists(cachePaths.root)) return input.priorEvidence ?? null;
  const knownCacheCostMs = await knownCacheCost({
    stateRoot: input.stateRoot,
    cache,
  });
  if (knownCacheCostMs !== null && knownCacheCostMs >= input.coldPreparationDurationMs) {
    operatorLine(
      `→ ${cache.id}: prepare cache skipped because known cache cost is not faster`,
    );
    return evidence({
      cache,
      key,
      hit: false,
      decision: 'skipped-known-negative',
      coldPreparationDurationMs: input.coldPreparationDurationMs,
      knownCacheCostMs,
      operations,
    });
  }
  const refusal = await standingRefusal({
    stateRoot: input.stateRoot,
    cache,
    key,
    coldPreparationDurationMs: input.coldPreparationDurationMs,
  });
  if (refusal) {
    operatorLine(
      `→ ${cache.id}: prepare cache skipped because publishing it did not finish within ${refusal.unfinishedWithinMs}ms, against a ${input.coldPreparationDurationMs}ms cold prepare`,
    );
    return evidence({
      cache,
      key,
      hit: false,
      decision: 'skipped-known-negative',
      coldPreparationDurationMs: input.coldPreparationDurationMs,
      knownCacheCostMs: refusal.unfinishedWithinMs,
      operations,
    });
  }
  const publicationStartedAt = Date.now();
  const deadline = publicationStartedAt + input.coldPreparationDurationMs;
  const assertWithinBudget = (): void => {
    if (Date.now() >= deadline) throw new PrepareCacheBudgetExceeded();
  };
  await mkdirExactMode(path.dirname(cachePaths.root), { mode: 0o750, recursive: true });
  const staging = `${cachePaths.root}.preparing-${process.pid}-${randomUUID()}`;
  await rm(staging, { recursive: true, force: true });
  /*
   * Both halves of publication are bounded by one deadline and give up the same
   * way, so they share one exit. Written as two catches they were two copies of
   * one paragraph differing in a label — and the second copy was the one no
   * test could reach, because which half the deadline lands in is a stopwatch
   * result rather than a decision.
   */
  let stage: 'publication' | 'hashing' = 'publication';
  let stageStartedAt = publicationStartedAt;
  let outputs: Record<string, string>;
  try {
    for (const candidatePath of cache.candidatePaths) {
      const source = path.join(input.releaseRoot, candidatePath);
      const target = path.join(staging, candidatePath);
      await mkdir(path.dirname(target), { recursive: true });
      await cp(source, target, {
        recursive: true,
        verbatimSymlinks: true,
        filter() {
          assertWithinBudget();
          return true;
        },
      });
    }
    timing(operations, 'publication', publicationStartedAt);
    stage = 'hashing';
    stageStartedAt = Date.now();
    outputs = await hashOutputTrees(staging, cache.candidatePaths, {
      project: input.project,
      assertContinue: assertWithinBudget,
    });
    timing(operations, 'hash', stageStartedAt);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (!(error instanceof PrepareCacheBudgetExceeded)) throw error;
    timing(operations, stage === 'publication' ? 'publication' : 'hash', stageStartedAt);
    return await abandonPublication({
      stateRoot: input.stateRoot,
      cache,
      key,
      stage,
      coldPreparationDurationMs: input.coldPreparationDurationMs,
      spentBeforeDeadlineMs: Date.now() - publicationStartedAt,
      operations,
    });
  }
  const publicationDurationMs = Date.now() - publicationStartedAt;
  const manifest = PrepareCacheManifestSchema.parse({
    schemaVersion: 2,
    key,
    outputs,
    coldPreparationDurationMs: input.coldPreparationDurationMs,
    publicationDurationMs,
    restoreDurationMs: null,
  });
  await writeFileExactMode(
    path.join(staging, '.prepare-cache-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o640 },
  );
  try {
    await rename(staging, cachePaths.root);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (!(await pathExists(cachePaths.manifest))) throw error;
  }
  /*
   * A publication that finished refutes any recorded refusal, whichever key it
   * was measured for: the number that mattered has just been taken again.
   */
  await rm(verdictPath(input.stateRoot, cache), { force: true }).catch(
    ignoreMissing('prepare cache verdict'),
  );
  operatorLine(`✓ ${cache.id}: saved prepare cache ${key.slice(0, 12)}`);
  return evidence({
    cache,
    key,
    hit: false,
    decision: 'published',
    coldPreparationDurationMs: input.coldPreparationDurationMs,
    knownCacheCostMs: publicationDurationMs,
    operations,
  });
}

const STALE_STAGING_AGE_MS = 60 * 60 * 1000;

interface PrepareCachePruneReport {
  inspectedEntries: number;
  retainedEntries: number;
  removedEntries: number;
  removedStaging: number;
}

/*
 * Bound the cache to the declared number of entries, newest use first. Both
 * publication and restore rewrite the manifest inside an entry, so an entry
 * directory's mtime is its last use and ordering by it is an LRU. Staging
 * directories belong to a crashed publication once they outlive any plausible
 * save; a running one is younger than the age floor and survives.
 */
export async function prunePrepareCache(input: {
  project: RepositoryReleaseProject;
  stateRoot: string;
}): Promise<PrepareCachePruneReport> {
  const report: PrepareCachePruneReport = {
    inspectedEntries: 0,
    retainedEntries: 0,
    removedEntries: 0,
    removedStaging: 0,
  };
  const cache = input.project.prepareCache;
  if (!cache) return report;
  const cacheRoot = path.join(input.stateRoot, cache.statePath);
  if (!(await pathExists(cacheRoot))) return report;
  const now = Date.now();
  for (const entry of await readdir(cacheRoot, { withFileTypes: true })) {
    const target = path.join(cacheRoot, entry.name);
    /* A crashed verdict write leaves its temporary at the cache root, where
     * nothing else walks; only this pass can ever remove it. */
    const crashedFile = entry.isFile() && isAtomicStagingName(entry.name);
    const crashedDirectory = entry.isDirectory() && entry.name.includes('.preparing-');
    if (!crashedFile && !crashedDirectory) continue;
    if (now - (await stat(target)).mtimeMs < STALE_STAGING_AGE_MS) continue;
    await rm(target, { recursive: true, force: true });
    report.removedStaging += 1;
  }
  const keyed = await keyedCacheEntries(cacheRoot);
  report.inspectedEntries = keyed.length;
  for (const entry of keyed.slice(0, cache.retainedEntries)) {
    report.retainedEntries += 1;
    /* A crashed manifest rewrite leaves its temporary beside the manifest;
     * inside a retained entry only this pass can ever remove it. */
    for (const inner of await readdir(path.join(cacheRoot, entry.name), {
      withFileTypes: true,
    })) {
      if (!inner.isFile() || !isAtomicStagingName(inner.name)) continue;
      const orphan = path.join(cacheRoot, entry.name, inner.name);
      if (now - (await stat(orphan)).mtimeMs < STALE_STAGING_AGE_MS) continue;
      await rm(orphan, { force: true });
      report.removedStaging += 1;
    }
  }
  report.removedEntries = (
    await removeEntriesBeyond(cacheRoot, keyed, cache.retainedEntries)
  ).length;
  if (report.removedEntries > 0 || report.removedStaging > 0) {
    operatorLine(
      `→ ${cache.id}: pruned ${report.removedEntries} prepare cache entries and ${report.removedStaging} stale staging directories`,
    );
  }
  return report;
}
