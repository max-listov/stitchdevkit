import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { durableFiles } from '../durable-file.ts';
import { isMissing } from '../fs-presence.ts';
import { UtcInstantSchema } from '../wire-primitives.ts';
import { CRASH_RECORDS_MAX } from './budgets.ts';
import { type ConsumerUpdateLease, ConsumerUpdateLeaseSchema } from './owner-contract.ts';

/*
 * Human diagnostics, and nothing else. A worker that dies while changing the consumer tree
 * leaves a retained record of its lease here and a loud warning on the next launch's stderr;
 * no code reads the record back. The next update plans from the tree as it is, because a plan
 * derives only from the installed receipt, the package files and the target suite and shares
 * no state with a launch. Keep it for the operator who asks what the dead worker was doing;
 * delete it the day that question stops being asked, and nothing else changes.
 */

/** Where a consumer keeps the evidence of updates whose worker died mid-change. */
export const CRASH_RECORD_DIRECTORY = '.devkit/update-crashes';

const CRASH_RECORD_FILE = /^\d{15}-[a-f0-9-]{36}\.json$/;
const TIMESTAMP_DIGITS = 15;

const CrashRecordSchema = z.strictObject({
  schema: z.literal('consumer-update-crash/v1'),
  releasedAt: UtcInstantSchema,
  /** The lease exactly as the dead worker last published it, phase and launch included. */
  lease: ConsumerUpdateLeaseSchema,
});

/** A worker that died here may have left the consumer tree half changed. */
export function leavesPartialTree(phase: ConsumerUpdateLease['phase']): boolean {
  return phase === 'applying' || phase === 'settling';
}

/**
 * Keeps the lease of a worker that died while it was changing the tree.
 *
 * The record is written before the lease is released, so releasing never destroys the only
 * trace. At most `CRASH_RECORDS_MAX` records are kept per consumer, oldest dropped first; each
 * is bounded by the lease size.
 *
 * Returns the record's path, or `null` when the consumer root no longer exists, because
 * there is then no tree to have left partial.
 */
export async function recordConsumerUpdateCrash(
  lease: ConsumerUpdateLease,
  now = Date.now(),
): Promise<string | null> {
  const consumerRoot = lease.launch.consumerRoot;
  if (!(await directoryExists(consumerRoot))) return null;
  const directory = path.join(consumerRoot, CRASH_RECORD_DIRECTORY);
  const file = path.join(
    directory,
    `${String(now).padStart(TIMESTAMP_DIGITS, '0')}-${lease.launch.launchId}.json`,
  );
  const record = CrashRecordSchema.parse({
    schema: 'consumer-update-crash/v1',
    releasedAt: new Date(now).toISOString(),
    lease,
  });
  await durableFiles.replace(`${JSON.stringify(record, null, 2)}\n`, file);
  const kept = (await readdir(directory)).filter((name) => CRASH_RECORD_FILE.test(name));
  for (const name of kept.sort().slice(0, -CRASH_RECORDS_MAX))
    await rm(path.join(directory, name), { force: true });
  return file;
}

async function directoryExists(directory: string): Promise<boolean> {
  return Bun.file(directory)
    .stat()
    .then((stat) => stat.isDirectory())
    .catch((cause: unknown) => {
      if (isMissing(cause)) return false;
      throw cause;
    });
}
