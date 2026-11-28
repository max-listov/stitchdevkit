import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import {
  RUN_SCRATCH_OWNER_FILE,
  type RunScratchOwnerSchema,
} from '../../src/run-scratch-sweep.ts';

type RunScratchOwner = z.infer<typeof RunScratchOwnerSchema>;

/**
 * The owner marker a run writes into its scratch directory, as a test sets one up, with a fixed
 * start unless the test names one. It is written as given, unvalidated, so a test can plant the
 * marker of another boot or a stranger's process. A pid no process holds (`DEAD_PID`)
 * makes a dead run.
 */
export async function writeRunScratchOwner(
  directory: string,
  owner: Pick<RunScratchOwner, 'pid' | 'prefix'> &
    Partial<Pick<RunScratchOwner, 'process' | 'startedAt'>>,
): Promise<void> {
  await writeFile(
    path.join(directory, RUN_SCRATCH_OWNER_FILE),
    `${JSON.stringify({
      schema: 'run-scratch-owner/v1',
      startedAt: '2026-01-01T00:00:00.000Z',
      ...owner,
    })}\n`,
  );
}

/** A pid above every default `pid_max`, so no process holds it. */
export const DEAD_PID = 2 ** 22 - 1;
