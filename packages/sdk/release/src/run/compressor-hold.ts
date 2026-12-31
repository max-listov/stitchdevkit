import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';

/*
 * What the queue does as a Mac runs out of room for compressed memory (`system/compressor-segments.ts`).
 *
 * A Mac that had a third to a half of that room taken was given run after run, and minutes later its kernel stopped
 * it. The share falls slowly after the work that raised it has ended, so a run that waits goes on well below the
 * share it was held at: at one figure for both the runs would start and be held by turns.
 */

/** From this share a new run waits while another one works. */
const HOLD_FROM = 0.4;
/** Below this one it starts again. */
const HOLD_UNTIL = 0.3;
/** From this one nobody starts, and the newest run is stopped. */
export const STOP_FROM = 0.6;
/** After a run was stopped the next one is not for so long: its memory comes back in seconds, not at once. */
export const STOP_GAP_MS = 10_000;

const CompressorStateSchema = z.object({
  schema: z.literal('compressor-state/v1'),
  /** New runs wait: the share reached `HOLD_FROM` and has not been below `HOLD_UNTIL` since. */
  holds: z.boolean(),
  /** When the last run was stopped, in milliseconds of the epoch. */
  stoppedAt: z.number().nullable(),
});
type CompressorState = Omit<z.infer<typeof CompressorStateSchema>, 'schema'>;

const compressorStateFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-places', 'compressor.json');

/** A file that is not there or does not parse says that nothing was held and nobody stopped. */
export async function readCompressorState(stateRoot: string): Promise<CompressorState> {
  const raw = await readFile(compressorStateFile(stateRoot), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  const parsed =
    raw === null ? null : CompressorStateSchema.safeParse(parseJsonOrNull(raw));
  return parsed?.success ? parsed.data : { holds: false, stoppedAt: null };
}

/** Asked under the admission lock. */
export async function writeCompressorState(
  stateRoot: string,
  { holds, stoppedAt }: CompressorState,
): Promise<void> {
  await writeFileAtomic(
    compressorStateFile(stateRoot),
    `${JSON.stringify({ schema: 'compressor-state/v1', holds, stoppedAt })}\n`,
    { mode: 0o640 },
  ).catch((error: unknown) => {
    // tolerates: a queue whose folder is not made yet has no run to hold or to stop.
    if (!isMissing(error)) throw error;
  });
}

const holdsAt = (share: number, before: boolean): boolean =>
  share >= HOLD_FROM || (before && share >= HOLD_UNTIL);

/** Whether new runs wait at this share, for whoever only reads the queue. */
export const readCompressorHold = async (
  stateRoot: string,
  share: number,
): Promise<boolean> => holdsAt(share, (await readCompressorState(stateRoot)).holds);

/** The same, kept for the next ask of any run. Asked under the admission lock. */
export async function holdByCompressor(
  stateRoot: string,
  share: number,
): Promise<boolean> {
  const state = await readCompressorState(stateRoot);
  const holds = holdsAt(share, state.holds);
  if (holds !== state.holds) await writeCompressorState(stateRoot, { ...state, holds });
  return holds;
}

/** A share as it is said: never rounded up to a limit it has not reached. */
export const percent = (share: number): string =>
  `${(Math.floor(share * 1_000) / 10).toFixed(1)}%`;

/** Why new runs wait at this share. */
export const describeCompressor = (share: number): string =>
  `${percent(share)} of the room for compressed memory is taken, and at 100% macOS stops; ${
    share >= STOP_FROM
      ? `from ${percent(STOP_FROM)} no run starts and the newest one is stopped`
      : `a new run waits from ${percent(HOLD_FROM)} until it is below ${percent(HOLD_UNTIL)}`
  }`;
