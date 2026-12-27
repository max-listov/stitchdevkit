import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { ReleasePrepareCache } from '../contract/adapters.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { keyedCacheEntries } from './cache-entries.ts';
import { hashOutputTrees } from './candidate.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';
import { operatorLine } from './command-output.ts';
import { installRelevantBytes } from './install-inputs.ts';
import { pathExists } from './layout.ts';
import {
  type PrepareCacheEvidence,
  PrepareCacheEvidenceSchema,
  type PrepareCacheOperationTiming,
} from './prepare-cache-evidence.ts';

export const PrepareCacheManifestSchema = z.object({
  schemaVersion: z.literal(2),
  key: Sha256HexSchema,
  outputs: z.record(z.string(), Sha256HexSchema),
  coldPreparationDurationMs: z.number().int().nonnegative(),
  publicationDurationMs: z.number().int().nonnegative(),
  restoreDurationMs: z.number().int().nonnegative().nullable(),
});

export async function cacheKey(input: {
  project: RepositoryReleaseProject;
  releaseRoot: string;
  runnerSha256?: string;
  cache: ReleasePrepareCache;
}): Promise<string> {
  const hash = createHash('sha256');
  hash.update(Bun.version);
  hash.update('\0');
  hash.update(`${process.platform}/${process.arch}`);
  hash.update('\0');
  hash.update(input.project.runtime.id);
  hash.update('\0');
  hash.update(input.runnerSha256 ?? 'local-runner');
  hash.update('\0');
  hash.update(
    canonicalJson({
      install: input.project.commands.install,
      generate: input.project.commands.generate ?? null,
      candidatePaths: [...input.cache.candidatePaths].sort(),
    }),
  );
  const trackedInstallInputsResult = await runStageCommand({
    command: 'git',
    args: [
      'ls-files',
      ':(glob)**/package.json',
      ':(glob)**/bun.lock',
      ':(glob)**/bunfig.toml',
      ':(glob)**/.npmrc',
    ],
    cwd: input.releaseRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'judge' },
  });
  const trackedInstallInputs =
    trackedInstallInputsResult.exitCode === 0
      ? trackedInstallInputsResult.stdout
          .split('\n')
          .map((value) => value.trim())
          .filter(Boolean)
          .sort()
      : [];
  for (const installInput of trackedInstallInputs) {
    hash.update(installInput);
    hash.update('\0');
    hash.update(
      installRelevantBytes(
        installInput,
        await readFile(path.join(input.releaseRoot, installInput)),
      ),
    );
    hash.update('\0');
  }
  for (const keyFile of [...input.cache.keyFiles].sort()) {
    hash.update(keyFile);
    hash.update('\0');
    hash.update(
      installRelevantBytes(
        keyFile,
        await readFile(path.join(input.releaseRoot, keyFile)),
      ),
    );
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function paths(stateRoot: string, cache: ReleasePrepareCache, key: string) {
  const root = path.join(stateRoot, cache.statePath, key);
  return { root, manifest: path.join(root, '.prepare-cache-manifest.json') };
}

async function writeManifestAtomically(
  manifestPath: string,
  manifest: z.infer<typeof PrepareCacheManifestSchema>,
): Promise<void> {
  await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o640,
  });
}

export class PrepareCacheBudgetExceeded extends Error {
  constructor() {
    super('Prepare cache operation exceeded the cold preparation budget');
    this.name = 'PrepareCacheBudgetExceeded';
  }
}

export function timing(
  operations: PrepareCacheOperationTiming[],
  id: PrepareCacheOperationTiming['id'],
  startedAt: number,
): void {
  operations.push({ id, durationMs: Date.now() - startedAt });
}

function knownManifestCost(manifest: z.infer<typeof PrepareCacheManifestSchema>): number {
  return manifest.restoreDurationMs ?? manifest.publicationDurationMs;
}

function restoreBudget(coldPreparationDurationMs: number): number {
  return Math.min(10_000, Math.floor(coldPreparationDurationMs * 0.2));
}

export async function knownCacheCost(input: {
  stateRoot: string;
  cache: ReleasePrepareCache;
}): Promise<number | null> {
  const cacheRoot = path.join(input.stateRoot, input.cache.statePath);
  if (!(await pathExists(cacheRoot))) return null;
  const costs: number[] = [];
  for (const entry of await keyedCacheEntries(cacheRoot)) {
    const manifestPath = path.join(cacheRoot, entry.name, '.prepare-cache-manifest.json');
    if (!(await pathExists(manifestPath))) continue;
    const parsed = PrepareCacheManifestSchema.safeParse(
      JSON.parse(await readFile(manifestPath, 'utf8')),
    );
    if (parsed.success) costs.push(knownManifestCost(parsed.data));
  }
  return costs.length === 0 ? null : Math.min(...costs);
}

export function evidence(input: {
  cache: ReleasePrepareCache;
  key: string;
  hit: boolean;
  decision: PrepareCacheEvidence['decision'];
  coldPreparationDurationMs?: number | null;
  knownCacheCostMs?: number | null;
  operations: PrepareCacheOperationTiming[];
}): PrepareCacheEvidence {
  return PrepareCacheEvidenceSchema.parse({
    id: input.cache.id,
    key: input.key,
    hit: input.hit,
    decision: input.decision,
    coldPreparationDurationMs: input.coldPreparationDurationMs ?? null,
    knownCacheCostMs: input.knownCacheCostMs ?? null,
    operations: input.operations,
  });
}

export async function restorePrepareCache(input: {
  project: RepositoryReleaseProject;
  releaseRoot: string;
  stateRoot: string;
  runnerSha256?: string;
}): Promise<{ hit: boolean; key: string; evidence: PrepareCacheEvidence | null }> {
  const cache = input.project.prepareCache;
  if (!cache) return { hit: false, key: '', evidence: null };
  const operations: PrepareCacheOperationTiming[] = [];
  const identityStartedAt = Date.now();
  const key = await cacheKey({ ...input, cache });
  timing(operations, 'identity', identityStartedAt);
  const cachePaths = paths(input.stateRoot, cache, key);
  const lookupStartedAt = Date.now();
  if (!(await pathExists(cachePaths.root)) || !(await pathExists(cachePaths.manifest))) {
    timing(operations, 'lookup', lookupStartedAt);
    operatorLine(`→ ${cache.id}: cold prepare cache`);
    return {
      hit: false,
      key,
      evidence: evidence({ cache, key, hit: false, decision: 'cold-miss', operations }),
    };
  }
  const manifest = PrepareCacheManifestSchema.parse(
    JSON.parse(await readFile(cachePaths.manifest, 'utf8')),
  );
  timing(operations, 'lookup', lookupStartedAt);
  if (manifest.key !== key) {
    throw new Error(`Prepare cache identity mismatch: ${cache.id}`);
  }
  const knownCacheCostMs = knownManifestCost(manifest);
  if (manifest.coldPreparationDurationMs < cache.minimumColdPreparationDurationMs) {
    operatorLine(
      `→ ${cache.id}: prepare cache disabled because ${manifest.coldPreparationDurationMs}ms cold prepare is below ${cache.minimumColdPreparationDurationMs}ms minimum`,
    );
    return {
      hit: false,
      key,
      evidence: evidence({
        cache,
        key,
        hit: false,
        decision: 'skipped-below-threshold',
        coldPreparationDurationMs: manifest.coldPreparationDurationMs,
        knownCacheCostMs,
        operations,
      }),
    };
  }
  const acceptedRestoreBudgetMs = restoreBudget(manifest.coldPreparationDurationMs);
  if (knownCacheCostMs > acceptedRestoreBudgetMs) {
    operatorLine(
      `→ ${cache.id}: prepare cache disabled because known ${knownCacheCostMs}ms cost exceeds ${acceptedRestoreBudgetMs}ms warm budget`,
    );
    return {
      hit: false,
      key,
      evidence: evidence({
        cache,
        key,
        hit: false,
        decision: 'skipped-known-negative',
        coldPreparationDurationMs: manifest.coldPreparationDurationMs,
        knownCacheCostMs,
        operations,
      }),
    };
  }
  const startedAt = Date.now();
  const deadline = startedAt + acceptedRestoreBudgetMs;
  const assertWithinBudget = (): void => {
    if (Date.now() >= deadline) throw new PrepareCacheBudgetExceeded();
  };
  const integrityStartedAt = Date.now();
  let observed: Record<string, string>;
  try {
    observed = await hashOutputTrees(cachePaths.root, cache.candidatePaths, {
      project: input.project,
      assertContinue: assertWithinBudget,
    });
  } catch (error) {
    if (!(error instanceof PrepareCacheBudgetExceeded)) throw error;
    timing(operations, 'integrity', integrityStartedAt);
    return {
      hit: false,
      key,
      evidence: evidence({
        cache,
        key,
        hit: false,
        decision: 'restore-rejected',
        coldPreparationDurationMs: manifest.coldPreparationDurationMs,
        knownCacheCostMs,
        operations,
      }),
    };
  }
  timing(operations, 'integrity', integrityStartedAt);
  if (canonicalJson(observed) !== canonicalJson(manifest.outputs)) {
    throw new Error(`Prepare cache integrity mismatch: ${cache.id}`);
  }
  const restoreStartedAt = Date.now();
  try {
    for (const candidatePath of cache.candidatePaths) {
      const target = path.join(input.releaseRoot, candidatePath);
      if (await pathExists(target)) {
        throw new Error(`Prepare cache target already exists: ${candidatePath}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(cachePaths.root, candidatePath), target, {
        recursive: true,
        verbatimSymlinks: true,
        filter() {
          assertWithinBudget();
          return true;
        },
      });
    }
  } catch (error) {
    if (!(error instanceof PrepareCacheBudgetExceeded)) throw error;
    timing(operations, 'restore', restoreStartedAt);
    for (const candidatePath of cache.candidatePaths) {
      await rm(path.join(input.releaseRoot, candidatePath), {
        recursive: true,
        force: true,
      });
    }
    const restoreDurationMs = Date.now() - startedAt;
    await writeManifestAtomically(cachePaths.manifest, {
      ...manifest,
      restoreDurationMs,
    });
    return {
      hit: false,
      key,
      evidence: evidence({
        cache,
        key,
        hit: false,
        decision: 'restore-rejected',
        coldPreparationDurationMs: manifest.coldPreparationDurationMs,
        knownCacheCostMs: restoreDurationMs,
        operations,
      }),
    };
  }
  timing(operations, 'restore', restoreStartedAt);
  const restoreDurationMs = Date.now() - startedAt;
  await writeManifestAtomically(cachePaths.manifest, { ...manifest, restoreDurationMs });
  if (restoreDurationMs > acceptedRestoreBudgetMs) {
    for (const candidatePath of cache.candidatePaths) {
      await rm(path.join(input.releaseRoot, candidatePath), {
        recursive: true,
        force: true,
      });
    }
    operatorLine(
      `→ ${cache.id}: prepare cache disabled after ${restoreDurationMs}ms restore exceeded ${acceptedRestoreBudgetMs}ms warm budget`,
    );
    return {
      hit: false,
      key,
      evidence: evidence({
        cache,
        key,
        hit: false,
        decision: 'restore-rejected',
        coldPreparationDurationMs: manifest.coldPreparationDurationMs,
        knownCacheCostMs: restoreDurationMs,
        operations,
      }),
    };
  }
  operatorLine(`✓ ${cache.id}: restored prepare cache ${key.slice(0, 12)}`);
  return {
    hit: true,
    key,
    evidence: evidence({
      cache,
      key,
      hit: true,
      decision: 'restored',
      coldPreparationDurationMs: manifest.coldPreparationDurationMs,
      knownCacheCostMs: restoreDurationMs,
      operations,
    }),
  };
}
