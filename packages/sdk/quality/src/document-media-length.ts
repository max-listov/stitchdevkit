import { loadOnDemand } from '../../src/load-on-demand.ts';
import type { DocumentMediaTime } from './document-media/time.ts';

/** An end written in whole seconds may pass the end of the file by the rounding of it. */
const END_ROUNDING_SECONDS = 1;

const written = (seconds: number): string => `${Math.round(seconds * 100) / 100} s`;

/** The length of the file, or the reason nothing could say it. */
async function mediaSeconds(file: string): Promise<number | { problem: string }> {
  // load-on-demand: only a document that names a moment reads the length of a file.
  const { parseFile } = await loadOnDemand(() => import('music-metadata'));
  try {
    const { format } = await parseFile(file, { duration: true, skipCovers: true });
    /* `duration` is that of the sound of a video, which may end before its pictures do. */
    const seconds = format.containerDuration ?? format.duration;
    return seconds === undefined || !Number.isFinite(seconds) || seconds <= 0
      ? { problem: 'the file does not say it' }
      : seconds;
  } catch (error) {
    // tolerates: a file the parser cannot read; the reason becomes the finding of the check.
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

/** Why a moment is not in the file, or `null` when it is. */
export async function mediaTimeProblem(
  file: string,
  time: DocumentMediaTime,
): Promise<string | null> {
  const seconds = await mediaSeconds(file);
  if (typeof seconds !== 'number')
    return `the length cannot be read, so the moment ${written(time.start)} is not checked (${seconds.problem})`;
  if (time.start >= seconds)
    return `the moment ${written(time.start)} is past the end, the file lasts ${written(seconds)}`;
  if (time.end !== null && time.end >= seconds + END_ROUNDING_SECONDS)
    return `the range ends at ${written(time.end)}, past the end, the file lasts ${written(seconds)}`;
  return null;
}
