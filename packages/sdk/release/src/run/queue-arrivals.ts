import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../../src/bounded-file.ts';
import { RunProgressKindSchema } from '../../../src/run-progress-contract.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { fileParseMemo } from '../system/file-parse-memo.ts';

/*
 * A wait or an entire run can fit between two resident reads. Keep only the facts
 * that disappear when a waiter or holder leaves. The live queue is still the sole
 * authority for who holds a place, including abandoned leases and dead owners.
 */
const MAX_ARRIVALS = 256;
const MAX_BYTES = 262_144;
const ArrivalSchema = z.strictObject({
  token: z.uuid(),
  type: z.enum(['queued', 'started']),
  occurredAt: UtcInstantSchema,
  pid: z.int().positive(),
  label: z.string().min(1),
  kind: RunProgressKindSchema.nullable(),
  memoryMb: z.int().positive().nullable(),
});
type Arrival = z.infer<typeof ArrivalSchema>;
const RecentArrivalsSchema = z.strictObject({
  schema: z.literal('run-arrivals/v1'),
  entries: z.array(ArrivalSchema).max(MAX_ARRIVALS),
});

export function runArrivalsFile(stateRoot: string): string {
  return path.join(stateRoot, 'run-arrivals.json');
}

async function readRunArrivals(stateRoot: string): Promise<Arrival[]> {
  const raw = await readBoundedRegularFileOrNull(runArrivalsFile(stateRoot), MAX_BYTES);
  return raw === null ? [] : RecentArrivalsSchema.parse(JSON.parse(raw)).entries;
}

const parsedArrivals = fileParseMemo<readonly Arrival[]>();

/**
 * The recent arrivals for a reader that keeps nothing it is handed: the event indexer reads them
 * every two seconds, and the file is replaced only when a run is admitted.
 */
export function readRecentRunArrivals(stateRoot: string): Promise<readonly Arrival[]> {
  const file = runArrivalsFile(stateRoot);
  return parsedArrivals(file, () => readRunArrivals(stateRoot));
}

/**
 * Called under the same lock as the successful queue mutation. Replace by rename so
 * that a different account sharing the admission directory can write the next entry.
 * An observation failure must never orphan an already granted place.
 */
export async function recordRunArrival(stateRoot: string, entry: Arrival): Promise<void> {
  try {
    const entries = await readRunArrivals(stateRoot);
    entries.push(ArrivalSchema.parse(entry));
    const tail = entries.slice(-MAX_ARRIVALS);
    const encode = () => JSON.stringify({ schema: 'run-arrivals/v1', entries: tail });
    let text = encode();
    while (Buffer.byteLength(text) > MAX_BYTES && tail.length > 1) {
      tail.splice(0, Math.floor(tail.length / 2));
      text = encode();
    }
    if (Buffer.byteLength(text) > MAX_BYTES)
      throw new Error('run arrival exceeds the observation budget');
    await writeFileAtomic(runArrivalsFile(stateRoot), text, { mode: 0o640 });
  } catch (error) {
    // tolerates: the admission is committed. A resident can still observe the live queue.
    console.warn(
      `Run arrival could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
