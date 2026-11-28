import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { RunWorkloadError } from './errors.ts';

const ScoreSchema = z.number().int().min(0).max(1000);
const scoreFile = '/proc/self/oom_score_adj';

/** Executed by the admitted guard before it starts either install or payload. */
export async function normalizeWorkloadPriority(
  score: number,
  io = {
    read: () => readFile(scoreFile, 'utf8'),
    write: (value: string) => writeFile(scoreFile, value),
  },
): Promise<void> {
  ScoreSchema.parse(score);
  try {
    if (Number((await io.read()).trim()) !== score) await io.write(`${score}\n`);
    const observed = Number((await io.read()).trim());
    if (observed !== score) throw new Error(`requested ${score}, observed ${observed}`);
  } catch (cause) {
    throw new RunWorkloadError(
      'run-workload-oom-priority-unavailable',
      `The disposable guard could not verify oom_score_adj=${score}; no payload was started.`,
      { cause },
    );
  }
}
