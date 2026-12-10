import { appendFile } from 'node:fs/promises';
import {
  childProcessIds,
  processTreeResidentBytes,
} from '../release/src/system/process-tree-memory.ts';

/*
 * What a compiler weighs, measured where it runs: while a process holds a compiler place, the
 * processes it starts are sampled, and the heaviest tree among them is written to the run's
 * weight log when the place goes back. The run that named the log keeps the largest as the weight
 * of a place for its next run (`release/src/node/run-compiler-places.ts`).
 *
 * The holder does not name its compiler's process, so a hold counts every child its process
 * started after the place was taken; two holds of one process at once may each see the other's
 * compiler. The weight is then the heavier of the two, never less than either.
 */

const MIB = 1_048_576;
/** A compiler's peak lasts seconds; a second between samples finds it. */
const SAMPLE_INTERVAL_MS = 1_000;

export interface CompilerWeightSample {
  /** Ends the sampling and appends the peak to the log, when the hold started a process. */
  finish(): Promise<void>;
}

/** Sample what this process starts while it holds one compiler place, into `logFile`. */
export async function sampleCompilerWeight(
  logFile: string,
): Promise<CompilerWeightSample> {
  const before = new Set(await childProcessIds(process.pid));
  let peakBytes = 0;
  let reading: Promise<void> = Promise.resolve();
  const read = () => {
    reading = reading
      .then(async () => {
        const started = (await childProcessIds(process.pid)).filter(
          (pid) => !before.has(pid),
        );
        if (started.length === 0) return;
        for (const bytes of (await processTreeResidentBytes(new Set(started))).values())
          peakBytes = Math.max(peakBytes, bytes);
      })
      // tolerates: a sample /proc refused is a sample missed; the compilation is not the measurement's.
      .catch(() => {});
  };
  const timer = setInterval(read, SAMPLE_INTERVAL_MS);
  return {
    async finish() {
      clearInterval(timer);
      await reading;
      if (peakBytes === 0) return;
      // tolerates: the weight log is a measurement for the next run and never fails a compilation.
      await appendFile(
        logFile,
        `${JSON.stringify({ peakMb: Math.ceil(peakBytes / MIB), pid: process.pid })}\n`,
      ).catch(() => {});
    },
  };
}
