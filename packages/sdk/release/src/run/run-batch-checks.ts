import { stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { repositoryAt } from '../../../src/run-repository.ts';
import { admissionProcessIsHeld } from './admission-process.ts';
import { readRunWaiters } from './admission-queue.ts';
import { readRunAdmissions } from './admission-registry.ts';
import { probeRunHolderLease } from './queue-lease.ts';
import type { RunBatch } from './run-batch.ts';
import { readRunCwd } from './run-cwd.ts';

/*
 * While the common checks of a batch run, heavy work of other projects waits for them: beside a build of
 * somebody else a type check of 12 seconds waited 22 minutes for the load to fall.
 *
 * They are many runs one after another, with hours of repairs between the rounds. So the others wait while a
 * run of the batch works or waits, and a little after its end: time for the lead to start the next one, and
 * not for a whole machine to stand idle until somebody closes the batch.
 */
const BETWEEN_CHECKS_MS = 10 * 60_000;

const lastCheckFile = (stateRoot: string, batch: Pick<RunBatch, 'id'>): string =>
  path.join(stateRoot, 'run-places', `batch-check-${batch.id}`);

/** Said when a common check ends, so the next one still finds the machine free. */
export async function noteBatchCheckEnded(
  stateRoot: string,
  batch: Pick<RunBatch, 'id'>,
): Promise<void> {
  await writeFileAtomic(lastCheckFile(stateRoot, batch), '', {
    mode: 0o640,
    durability: 'none',
  });
}

const isOfBatch = async (
  stateRoot: string,
  batch: RunBatch,
  run: { id: string; label: string },
): Promise<boolean> => {
  if (batch.openToAll.includes(run.label)) return false;
  const cwd = await readRunCwd(stateRoot, run.id);
  return cwd !== null && (await repositoryAt(cwd)) === batch.repository;
};

/** Whether the common checks go on now: a run of the batch works, waits, or has just ended. */
export async function batchChecksGoOn(
  stateRoot: string,
  batch: RunBatch,
  now: Date = new Date(),
): Promise<boolean> {
  if (batch.checks === null) return false;
  const ended = await orNullWhenAbsent(() => stat(lastCheckFile(stateRoot, batch)));
  const last = Math.max(Date.parse(batch.checks.startedAt), ended?.mtimeMs ?? 0);
  if (now.getTime() - last < BETWEEN_CHECKS_MS) return true;
  for (const { waitId: id, label } of await readRunWaiters(stateRoot))
    if (await isOfBatch(stateRoot, batch, { id, label })) return true;
  for (const entry of (await readRunAdmissions(stateRoot)).admissions) {
    if (
      !(await isOfBatch(stateRoot, batch, { id: entry.admissionId, label: entry.label }))
    )
      continue;
    const lease = await probeRunHolderLease(stateRoot, entry.admissionId);
    if (lease === 'held') return true;
    if (lease !== 'released' && (await admissionProcessIsHeld(entry, {}))) return true;
  }
  return false;
}

/** What a run of another project is told while it waits, with the hour the lead named. */
export function describeBatchChecks(batch: RunBatch): string {
  const until = batch.checks?.until ?? null;
  return `run-batch-checks: the common checks of ${batch.repository} run on this machine, led by ${batch.lead.address}, ${until === null ? 'and nobody said until when' : `about until ${until}`}; heavy work of others starts after them`;
}
