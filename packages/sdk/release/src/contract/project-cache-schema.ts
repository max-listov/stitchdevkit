import { z } from 'zod';
import { RelativePathSchema } from './paths.ts';

/**
 * What counts as a new runtime error in this consumer's logs.
 *
 * Only the consumer knows its log format, so runtime-error patterns are
 * required consumer data and the engine provides no heuristic default.
 */
/**
 * What counts as a new runtime error, per stream.
 *
 * `errorLog` demanded at least one pattern, which was right while every process
 * had an error log: a project with no signal at all has no runtime-error gate,
 * and that must not be reachable by omission. It stopped being right when a
 * revision-bound systemd unit began sending both streams to one file — for
 * those processes `logs.error` is a path nothing writes, so the field that
 * names it has to be empty, and a floor of one made the only correct
 * declaration impossible to write.
 *
 * The floor moves to where it belongs: at least one pattern *somewhere*, for a project that
 * runs a process; a project of files writes no log and declares none. Which of the two fields
 * carries it is decided by which file the process actually writes, and a project that puts
 * them in the wrong one, or runs a process and names no pattern, is refused by name in
 * `project-validation-build.ts`.
 */
export const RuntimeErrorSignalsSchema = z
  .strictObject({
    errorLog: z.array(z.string().min(1)).default([]),
    combinedLog: z.array(z.string().min(1)).default([]),
    /* A line one of these matches is not a match of the field it narrows. */
    errorLogExclusions: z.array(z.string().min(1)).optional(),
    combinedLogExclusions: z.array(z.string().min(1)).optional(),
  })
  .refine((value) => value.errorLog.length > 0 || !value.errorLogExclusions?.length, {
    path: ['errorLogExclusions'],
    error:
      'runtime-error-exclusion-narrows-nothing: errorLogExclusions needs a pattern in errorLog to narrow',
  })
  .refine(
    (value) => value.combinedLog.length > 0 || !value.combinedLogExclusions?.length,
    {
      path: ['combinedLogExclusions'],
      error:
        'runtime-error-exclusion-narrows-nothing: combinedLogExclusions needs a pattern in combinedLog to narrow',
    },
  );

export const ReleaseBuildCacheSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  candidatePath: RelativePathSchema,
  statePath: RelativePathSchema,
  keyFiles: z.array(RelativePathSchema).min(1),
  /**
   * What a miss of the exact key does. `exact` builds cold, as a cache that
   * cannot tell a stale entry from a valid one must. `nearest` restores the most
   * recent earlier entry first — right for a cache that validates its own
   * entries, such as Next.js's `.next/cache`, where a changed lockfile made
   * every such build cold: 130–197 s against 33–61 s warm on one project. The
   * build then saves under the new key, and one earlier entry is kept to
   * restore from.
   */
  restore: z.enum(['exact', 'nearest']).default('exact'),
  /**
   * How the cache's bytes travel between the node state and the candidate. `copy` writes them
   * again each way: 2.1 GiB took a node whose disk writes 63 MB/s half a minute before the
   * build and as long after it. `link` makes hard links where both are on one volume and copies
   * across volumes, so a restore and a save write nothing. It is right for a build that replaces
   * the cache files it changes — writes a new file and renames it over the old one — because a
   * linked file is one file under three names: the saved entry, the candidate being built and
   * the release that saved it. A build that writes into a cache file where it lies changes all
   * three; the engine notices it on the saved entry, which it compares with the record of its
   * save before every restore and removes when they differ, and cannot undo it in a release.
   */
  transfer: z.enum(['copy', 'link']).default('copy'),
  /**
   * The files of a `link` cache its build writes where they lie, as globs of paths relative to
   * the cache (`LOG` at any depth is two stars, a slash and `LOG`; a cache that is one file is
   * asked by its own name). They are copied each way and every other file is linked, so the build
   * appends to its own copy and a build that fails before the save changes no saved entry.
   * Turbopack's persistent cache is such a writer (measured on Next.js 16.4): it appends to `LOG`
   * and `CURRENT` on every build and adds its tables under new names. Only a file the build
   * changes in place is named here: one it replaces needs no copy, and one it changes in place
   * and does not name is still noticed on the saved entry and costs the next build its warm start.
   */
  writtenInPlace: z
    .array(
      z
        .string()
        .min(1)
        .refine(
          (glob) =>
            !glob.startsWith('/') &&
            !glob.includes('\\') &&
            !glob.split('/').includes('..'),
          {
            error:
              'a written-in-place glob is a path relative to the cache, with forward slashes: an absolute one, one that climbs out with `..` and one with a backslash match no file of it',
          },
        ),
    )
    .min(1)
    .max(32)
    .optional(),
});

/*
 * A gate tool's own incremental cache (a `.tsbuildinfo`, a linter cache),
 * surviving between releases in state. The gate always executes in full —
 * this accelerates the tool, never substitutes its verdict. A full plan
 * never restores: the from-scratch proof exists by construction.
 */
export const ReleaseGateCacheSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  gate: z.string().min(1),
  candidatePath: RelativePathSchema,
  statePath: RelativePathSchema,
  keyFiles: z.array(RelativePathSchema).min(1),
  retainedEntries: z.number().int().min(1).default(2),
});

export const ReleasePrepareCacheSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  candidatePaths: z.array(RelativePathSchema).min(1),
  statePath: RelativePathSchema,
  keyFiles: z.array(RelativePathSchema).min(1),
  minimumColdPreparationDurationMs: z.number().int().nonnegative().default(5_000),
  /*
   * Cache entries kept after cleanup, newest-used first. Every key change
   * (lockfile, runner bundle, Bun version) creates a multi-gigabyte entry, so
   * an unbounded cache eventually fills the production disk.
   */
  retainedEntries: z.number().int().min(1).default(2),
});
