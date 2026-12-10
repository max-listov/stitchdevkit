import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { resolveThroughExistingAncestor } from '../../../src/path-ancestor.ts';

const MAX_TIMINGS_ENTRIES = 10_000;

export const BunTestTimingsSchema = z.strictObject({
  version: z.literal(1),
  files: z.record(z.string(), z.number().nonnegative()),
});

export type BunTestTimings = z.infer<typeof BunTestTimingsSchema>;

const errorDetail = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The account's cache directory: `XDG_CACHE_HOME`, else `~/.cache`, or `null` when neither is absolute. */
export function resolveCacheBaseDirectory(
  environment: Readonly<Record<string, string | undefined>>,
): string | null {
  const xdg = environment.XDG_CACHE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return xdg;
  const home = environment.HOME?.trim();
  return home && path.isAbsolute(home) ? path.join(home, '.cache') : null;
}

async function isInsideAnyGitRoot(candidate: string, start: string): Promise<boolean> {
  let current = start;
  for (;;) {
    if (
      (await lstatOrNull(path.join(current, '.git'))) !== null &&
      isPathInside(candidate, current)
    ) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Resolve the out-of-tree timings cache file for `cwd`, or `null` when no absolute cache root
 * exists or the resolved target would land inside `cwd` or an enclosing Git worktree.
 */
export async function resolveBunTestTimingsCachePath(input: {
  cwd: string;
  environment?: Readonly<Record<string, string | undefined>>;
  report?: (line: string) => void;
}): Promise<string | null> {
  const base = resolveCacheBaseDirectory(input.environment ?? Bun.env);
  if (base === null) {
    input.report?.(
      '→ bun-test timings cache disabled: neither XDG_CACHE_HOME nor HOME is an absolute path',
    );
    return null;
  }
  try {
    const realCwd = await realpath(input.cwd);
    const candidate = path.join(
      base,
      'stitchdevkit',
      'bun-test-timings',
      `${sha256Hex(realCwd)}.json`,
    );
    const realCandidate = await resolveThroughExistingAncestor(candidate, {
      onBrokenSymlink: (symlinkPath, cause) =>
        new Error(`broken symlink at ${symlinkPath}`, { cause }),
    });
    if (
      isPathInside(realCandidate, realCwd) ||
      (await isInsideAnyGitRoot(realCandidate, realCwd))
    ) {
      input.report?.(
        `→ bun-test timings cache disabled: ${candidate} resolves inside the project or Git worktree`,
      );
      return null;
    }
    return realCandidate;
  } catch (error) {
    input.report?.(`→ bun-test timings cache disabled: ${errorDetail(error)}`);
    return null;
  }
}

/** Read and validate a Bun timings JSON file; returns `null` when missing, unreadable or corrupt. */
export async function readValidBunTestTimings(
  filePath: string,
  options: { report?: (line: string) => void; warnOnInvalid?: boolean } = {},
): Promise<BunTestTimings | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    options.report?.(`→ bun-test timings ignored (${filePath}): ${errorDetail(error)}`);
    return null;
  }
  const parsedJson = parseJsonOrNull(raw);
  const parsed = parsedJson === null ? null : BunTestTimingsSchema.safeParse(parsedJson);
  if (parsed === null || !parsed.success) {
    if (options.warnOnInvalid !== false) {
      options.report?.(`→ bun-test timings ignored (${filePath}): invalid timings JSON`);
    }
    return null;
  }
  return parsed.data;
}

/**
 * Atomically merge timing files from passing shards into `cachePath` (`0o700` directory,
 * `0o600` file, capped at 10 000 entries). Cache I/O errors warn and never fail a test run.
 */
export async function mergeBunTestTimingsCache(input: {
  cachePath: string;
  shardTimingsFiles: readonly string[];
  report?: (line: string) => void;
}): Promise<void> {
  try {
    const fresh = new Map<string, number>();
    for (const shardFile of input.shardTimingsFiles) {
      const parsed = await readValidBunTestTimings(shardFile, { report: input.report });
      if (parsed === null) continue;
      for (const [file, durationMs] of Object.entries(parsed.files))
        fresh.set(file, durationMs);
    }
    if (fresh.size === 0) return;

    const existing = await readValidBunTestTimings(input.cachePath, {
      report: input.report,
      warnOnInvalid: false,
    });
    const merged = new Map<string, number>();
    for (const [file, durationMs] of Object.entries(existing?.files ?? {})) {
      if (!fresh.has(file)) merged.set(file, durationMs);
    }
    for (const [file, durationMs] of fresh) merged.set(file, durationMs);

    const bounded = [...merged.entries()].slice(-MAX_TIMINGS_ENTRIES);
    const validated = BunTestTimingsSchema.parse({
      version: 1,
      files: Object.fromEntries(bounded),
    });
    await mkdirExactMode(path.dirname(input.cachePath), { mode: 0o700, recursive: true });
    await writeFileAtomic(input.cachePath, `${JSON.stringify(validated, null, 2)}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    input.report?.(`→ bun-test timings cache update skipped: ${errorDetail(error)}`);
  }
}
