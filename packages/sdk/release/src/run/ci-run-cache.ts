import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { runFolder } from '../../../src/devkit-folders.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { refusesRealNodeRoot } from '../../../src/run-progress-store.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { type CiRunSummary, CiRunSummarySchema } from './ci-run-contract.ts';

const CI_RUN_CACHE_SCHEMA = 'ci-run-cache/v1';
const CI_RUN_CACHE_DIR_MODE = 0o700;
const CI_RUN_CACHE_FILE_MODE = 0o600;

const CiRunCacheEntrySchema = z.strictObject({
  schema: z.literal(CI_RUN_CACHE_SCHEMA),
  cachedAt: UtcInstantSchema,
  run: CiRunSummarySchema,
});

type CiRunCacheEntry = z.infer<typeof CiRunCacheEntrySchema>;

export interface CachedCiRunLookup {
  readonly fresh: CiRunSummary | null;
  /** Repository recovered from an existing (possibly expired) cache entry for the same `runId`. */
  readonly staleRepository: string | null;
}

function cacheFileName(repository: string, runId: number): string {
  return `${repository.toLowerCase().replace('/', '__')}--${runId}.json`;
}

/** Resolve the cache directory for CI runs, or `null` when test isolation forbids host state. */
export function resolveCiRunCacheRoot(input: {
  readonly cacheRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): string | null {
  if (input.cacheRoot !== undefined) return path.resolve(input.cacheRoot);
  if (refusesRealNodeRoot(input.environment)) return null;
  return path.join(runFolder('state', input.environment ?? Bun.env), 'ci-runs');
}

async function readCacheFile(filePath: string): Promise<CiRunCacheEntry | null> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    // tolerates: unreadable cache file degrades to live lookup rather than breaking observation.
    return null;
  }
  try {
    const parsed = CiRunCacheEntrySchema.safeParse(JSON.parse(rawText));
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: corrupted cache JSON degrades to live lookup and is overwritten on next success.
    return null;
  }
}

function isFreshCacheEntry(
  entry: CiRunCacheEntry,
  nowMs: number,
  activeTtlMs: number,
  completedTtlMs: number,
): boolean {
  const cachedMs = Date.parse(entry.cachedAt);
  if (!Number.isFinite(cachedMs)) return false;
  const ageMs = nowMs - cachedMs;
  if (ageMs < 0) return false;
  const ttlMs = entry.run.status === 'completed' ? completedTtlMs : activeTtlMs;
  return ageMs <= ttlMs;
}

/** Look up one cached CI run snapshot by `runId` (and optional `repository`), respecting TTLs. */
export async function readCachedCiRun(input: {
  readonly cacheRoot: string | null;
  readonly runId: number;
  readonly repository?: string;
  readonly nowMs: number;
  readonly activeTtlMs: number;
  readonly completedTtlMs: number;
  readonly bypassFresh?: boolean;
}): Promise<CachedCiRunLookup> {
  if (input.cacheRoot === null) return { fresh: null, staleRepository: null };

  if (input.repository !== undefined) {
    const filePath = path.join(
      input.cacheRoot,
      cacheFileName(input.repository, input.runId),
    );
    const entry = await readCacheFile(filePath);
    if (
      entry === null ||
      entry.run.runId !== input.runId ||
      entry.run.repository.toLowerCase() !== input.repository.toLowerCase()
    ) {
      return { fresh: null, staleRepository: null };
    }
    const fresh =
      !input.bypassFresh &&
      isFreshCacheEntry(entry, input.nowMs, input.activeTtlMs, input.completedTtlMs)
        ? entry.run
        : null;
    return { fresh, staleRepository: entry.run.repository };
  }

  let names: string[];
  try {
    names = await readdir(input.cacheRoot);
  } catch (error) {
    if (isMissing(error)) return { fresh: null, staleRepository: null };
    // tolerates: unreadable cache directory degrades to live resolution.
    return { fresh: null, staleRepository: null };
  }
  const suffix = `--${input.runId}.json`;
  const matching: CiRunCacheEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(suffix)) continue;
    const entry = await readCacheFile(path.join(input.cacheRoot, name));
    if (entry !== null && entry.run.runId === input.runId) {
      matching.push(entry);
    }
  }
  if (matching.length !== 1) {
    return { fresh: null, staleRepository: null };
  }
  const [only] = matching;
  if (only === undefined) return { fresh: null, staleRepository: null };
  const fresh =
    !input.bypassFresh &&
    isFreshCacheEntry(only, input.nowMs, input.activeTtlMs, input.completedTtlMs)
      ? only.run
      : null;
  return { fresh, staleRepository: only.run.repository };
}

/** Persist a CI run snapshot atomically into the DevKit state cache (fail-open on write errors). */
export async function writeCachedCiRun(input: {
  readonly cacheRoot: string | null;
  readonly run: CiRunSummary;
  readonly cachedAt: string;
}): Promise<void> {
  if (input.cacheRoot === null) return;
  const entry: CiRunCacheEntry = {
    schema: CI_RUN_CACHE_SCHEMA,
    cachedAt: input.cachedAt,
    run: input.run,
  };
  try {
    await mkdirExactMode(input.cacheRoot, {
      mode: CI_RUN_CACHE_DIR_MODE,
      recursive: true,
    });
    const filePath = path.join(
      input.cacheRoot,
      cacheFileName(input.run.repository, input.run.runId),
    );
    await writeFileAtomic(filePath, `${JSON.stringify(entry, null, 2)}\n`, {
      mode: CI_RUN_CACHE_FILE_MODE,
    });
  } catch {
    // tolerates: cache write failure (e.g. read-only state dir) never breaks live CI observation.
  }
}
