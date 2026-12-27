import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleasePrepareCache } from '../contract/adapters.ts';
import { operatorLine } from './command-output.ts';
import { evidence } from './prepare-cache.ts';
import type {
  PrepareCacheEvidence,
  PrepareCacheOperationTiming,
} from './prepare-cache-evidence.ts';

/**
 * What a publication that was abandoned by its own budget learned.
 *
 * Publication stops the moment it has spent more than the cold preparation it
 * would save, which is the right call and left nothing behind: the staging tree
 * is removed and the measurement with it, so the next release starts the same
 * copy, reaches the same deadline and throws away the same tree. Measured on a
 * production node whose cache directory had been empty since the day it was
 * declared — 53438ms of copying against a 52000ms install, every release,
 * forever, for a cache that can never exist.
 *
 * The verdict is identified by the key it was measured for, never by its age:
 * a different key is different bytes and deserves its own attempt. Age only
 * expires it, because the cost belongs to a disk that can be replaced, and a
 * verdict that never expires is right until the day it silently is not.
 *
 * What it records is a bound and not a cost, which is the only honest thing an
 * interrupted measurement can offer: publication is cut off at its deadline, so
 * the number it leaves is always about the deadline rather than about the work.
 * Two runs on one node reported 53438ms and 36100ms for the same copy — not
 * because copying changed, but because the install it was racing did. Naming it
 * a cost would invite exactly the arithmetic it cannot support.
 */
const PrepareCachePublicationVerdictSchema = z.strictObject({
  schemaVersion: z.literal(1),
  key: Sha256HexSchema,
  /**
   * Publishing did not finish within this many milliseconds. A lower bound on
   * the real cost, never the cost — the attempt was stopped, not completed.
   */
  unfinishedWithinMs: z.number().int().nonnegative(),
  /** What it was racing, so the comparison can be re-read rather than trusted. */
  coldPreparationDurationMs: z.number().int().nonnegative(),
  measuredAt: UtcInstantSchema,
});

type PrepareCachePublicationVerdict = z.infer<
  typeof PrepareCachePublicationVerdictSchema
>;

/**
 * How long a measured refusal stands before the machine is asked again.
 *
 * Long enough that a daily release never repeats the measurement, short enough
 * that a faster disk is noticed without anybody remembering this file exists.
 */
export const PREPARE_CACHE_VERDICT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * The verdict's file name, stated once.
 *
 * The retention inventory has to know it: it walks this same root and judges
 * every entry against the shape of a cache key, so a name it does not know
 * makes the whole capacity plan `ambiguous-owner` and reclaims nothing. Two
 * copies of this string would be two chances for that to come back.
 */
export const PREPARE_CACHE_VERDICT_FILE = '.prepare-cache-verdict.json';

export function verdictPath(stateRoot: string, cache: ReleasePrepareCache): string {
  return path.join(stateRoot, cache.statePath, PREPARE_CACHE_VERDICT_FILE);
}

async function readPublicationVerdict(input: {
  stateRoot: string;
  cache: ReleasePrepareCache;
  key: string;
  now: number;
}): Promise<PrepareCachePublicationVerdict | null> {
  const file = verdictPath(input.stateRoot, input.cache);
  /* tolerates: a verdict that cannot be read; it only spares a pointless rebuild, so no verdict is the answer and never a reason to fail a release. */
  const raw = await readFile(file, 'utf8').catch(() => null);
  if (raw === null) return null;
  const parsed = PrepareCachePublicationVerdictSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success || parsed.data.key !== input.key) return null;
  const age = input.now - Date.parse(parsed.data.measuredAt);
  return age >= 0 && age <= PREPARE_CACHE_VERDICT_TTL_MS ? parsed.data : null;
}

/**
 * A refusal that still stands against the install being compared with today.
 *
 * This is the other half of a question that had only one answer: a published
 * entry says what *using* the cache costs, and nothing said what *making* one
 * costs, because only a publication that finished could ever be measured. So a
 * publication that can never finish was re-attempted from scratch every
 * release.
 *
 * The comparison is redone rather than remembered as a decision, and it is a
 * comparison the bound can actually support. Publishing did not finish within
 * `unfinishedWithinMs`, so it certainly will not finish within anything shorter
 * — that is a refusal. Against a longer install it might well finish, and only
 * the machine can say, so it is asked again. Preparation that has grown slower
 * can turn a rejected cache into one worth having, and a verdict that skipped
 * the comparison would go on refusing it.
 */
export async function standingRefusal(input: {
  stateRoot: string;
  cache: ReleasePrepareCache;
  key: string;
  coldPreparationDurationMs: number;
}): Promise<PrepareCachePublicationVerdict | null> {
  const verdict = await readPublicationVerdict({
    stateRoot: input.stateRoot,
    cache: input.cache,
    key: input.key,
    now: Date.now(),
  });
  if (verdict === null) return null;
  return verdict.unfinishedWithinMs >= input.coldPreparationDurationMs ? verdict : null;
}

/**
 * Give up on publishing, and keep what giving up cost.
 *
 * The measurement is the whole value of the attempt: without it the next
 * release repeats the copy byte for byte to learn the same number. Writing it
 * down is best-effort — a state root that refuses the write is a node that
 * keeps paying, which is exactly today's behaviour and never a reason to fail a
 * release that has otherwise succeeded.
 */
export async function abandonPublication(input: {
  stateRoot: string;
  cache: ReleasePrepareCache;
  key: string;
  stage: 'publication' | 'hashing';
  coldPreparationDurationMs: number;
  /** How long the attempt ran before its deadline stopped it. */
  spentBeforeDeadlineMs: number;
  operations: PrepareCacheOperationTiming[];
}): Promise<PrepareCacheEvidence> {
  operatorLine(
    `→ ${input.cache.id}: prepare cache skipped after ${input.stage} exceeded cold cost (${input.spentBeforeDeadlineMs}ms against ${input.coldPreparationDurationMs}ms)`,
  );
  await writePublicationVerdict({
    stateRoot: input.stateRoot,
    cache: input.cache,
    verdict: {
      schemaVersion: 1,
      key: input.key,
      unfinishedWithinMs: input.spentBeforeDeadlineMs,
      coldPreparationDurationMs: input.coldPreparationDurationMs,
      measuredAt: new Date().toISOString(),
    },
  }).catch((error: unknown) => {
    operatorLine(
      `→ ${input.cache.id}: prepare cache verdict not recorded: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return evidence({
    cache: input.cache,
    key: input.key,
    hit: false,
    decision: 'skipped-budget-exceeded',
    coldPreparationDurationMs: input.coldPreparationDurationMs,
    knownCacheCostMs: input.spentBeforeDeadlineMs,
    operations: input.operations,
  });
}

async function writePublicationVerdict(input: {
  stateRoot: string;
  cache: ReleasePrepareCache;
  verdict: PrepareCachePublicationVerdict;
}): Promise<void> {
  const file = verdictPath(input.stateRoot, input.cache);
  await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
  await writeFileAtomic(
    file,
    `${JSON.stringify(PrepareCachePublicationVerdictSchema.parse(input.verdict), null, 2)}\n`,
    { mode: 0o640 },
  );
}
