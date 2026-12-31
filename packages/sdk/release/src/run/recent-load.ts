import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';

/*
 * The load of the last seconds, from the average the system keeps of a minute.
 *
 * A run that has just started is not in that average: after one second it shows a sixtieth of what the run asks
 * for. Three runs were let in within half a second by one reading, and the load of a machine of eighteen
 * processors went to 299. The average forgets by a known rule, so two readings of it give what stood in the queue
 * of the processors between them.
 */

/** The next run beside others starts this long after the last one: three times the system renews its average. */
export const START_GAP_MS = 15_000;
/** The average of a minute keeps `e^(-t/60 s)` of what it was. */
const AVERAGED_OVER_MS = 60_000;
/** The system renews the average this often, so readings closer together say nothing more. */
const RENEWED_MS = 5_000;
/** A reading further back says what the average itself says. */
const KEPT_MS = 60_000;

const LoadLookSchema = z.object({ at: z.number(), load1: z.number().min(0) });
export type LoadLook = z.infer<typeof LoadLookSchema>;
const LoadLooksSchema = z.object({
  schema: z.literal('load-looks/v1'),
  looks: z.array(LoadLookSchema),
});

/** How many were running or ready to run on average since the look that is at least `START_GAP_MS` old, or `null`. */
export function recentLoad(looks: readonly LoadLook[], now: LoadLook): number | null {
  const before = looks
    .filter(({ at }) => now.at - at >= START_GAP_MS && now.at - at <= KEPT_MS)
    .reduce<LoadLook | null>(
      (last, look) => (last === null || look.at > last.at ? look : last),
      null,
    );
  if (before === null) return null;
  const kept = Math.exp((before.at - now.at) / AVERAGED_OVER_MS);
  return Math.max(0, (now.load1 - before.load1 * kept) / (1 - kept));
}

export const loadLooksFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-places', 'load.json');

/** A file that is not there or does not parse holds no looks, and the average of the minute is all there is. */
async function readLooks(stateRoot: string, now: LoadLook): Promise<LoadLook[]> {
  const raw = await readFile(loadLooksFile(stateRoot), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const parsed = raw === null ? null : LoadLooksSchema.safeParse(parseJsonOrNull(raw));
  return (parsed?.success ? parsed.data.looks : []).filter(
    ({ at }) => at <= now.at && now.at - at <= KEPT_MS,
  );
}

/** What `recentLoad` says now, for whoever only reads the queue. */
export const readRecentLoad = async (
  stateRoot: string,
  now: LoadLook,
): Promise<number | null> => recentLoad(await readLooks(stateRoot, now), now);

/** What `recentLoad` says now, with this look kept for the next one. Asked under the admission lock. */
export async function lookAtLoad(
  stateRoot: string,
  now: LoadLook,
): Promise<number | null> {
  const looks = await readLooks(stateRoot, now);
  if (looks.every(({ at }) => now.at - at >= RENEWED_MS))
    await writeFileAtomic(
      loadLooksFile(stateRoot),
      `${JSON.stringify({ schema: 'load-looks/v1', looks: [...looks, now] })}\n`,
      { mode: 0o640 },
    ).catch((error: unknown) => {
      // tolerates: a queue whose folder is not made yet; the next look is the first.
      if (!isMissing(error)) throw error;
    });
  return recentLoad(looks, now);
}
