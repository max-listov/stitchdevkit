import { readFile, rm } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';

/**
 * What a run or release paused, written before the first stop and marked returned after the stands
 * start again, one file per pausing process so concurrent runs never settle each other's. A process
 * that ended before its return ran leaves its file behind, and the next run or status starts those
 * stands.
 *
 * The return does not remove the record either: it marks it `returnedAt`, because PM2 answering a
 * start says nothing about the stand a second later. Whoever reads the records next removes it once
 * the stands stayed up, and starts once more a stand PM2 gave up on (`startedOnceMore`); one that
 * falls again is named and left.
 */
export const ReleaseMemoryPauseSchema = z.strictObject({
  schema: z.literal('release-memory-pause/v1'),
  pid: z.number().int().positive(),
  /** The pausing process as the kernel knows it, so a reused pid is not taken for it. */
  process: ProcessInstanceSchema,
  stands: z.array(z.string().min(1)).min(1),
  pausedAt: UtcInstantSchema,
  returnedAt: UtcInstantSchema.optional(),
  startedOnceMore: z.boolean().optional(),
});
export type ReleaseMemoryPause = z.infer<typeof ReleaseMemoryPauseSchema>;

/** Minimal PM2 control surface needed to judge and restore paused stands. */
export interface PauseRecordPm2 {
  held(): Promise<string[] | null>;
  fallen(names: readonly string[]): Promise<string[] | null>;
  start(names: readonly string[]): Promise<void>;
}

/**
 * The paused stands PM2 still holds, and the ones it no longer does.
 *
 * A stand is paused by name, and while it is paused something else can delete that name from PM2:
 * a PM2 daemon restarted from an old dump forgets every app the dump does not list. A name PM2 no
 * longer holds has nothing to start; it is named, and its owner registers it again. PM2 that
 * cannot be read is asked to start them all, which is what it was asked before.
 */
export async function standsPm2Holds(
  control: Pick<PauseRecordPm2, 'held'>,
  names: readonly string[],
): Promise<{ present: string[]; gone: string[] }> {
  if (names.length === 0) return { present: [], gone: [] };
  const held = await control.held();
  if (held === null) return { present: [...names], gone: [] };
  return {
    present: names.filter((name) => held.includes(name)),
    gone: names.filter((name) => !held.includes(name)),
  };
}

export function describeGoneStands(gone: readonly string[]): string {
  return `→ release memory: ${gone.join(', ')} left PM2 while paused (no app of that name is registered now); nothing to start — their owner registers them again`;
}

export async function writePause(
  record: string,
  pause: ReleaseMemoryPause,
): Promise<void> {
  await writeFileAtomic(
    record,
    `${JSON.stringify(ReleaseMemoryPauseSchema.parse(pause))}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** A pause record as written, or a refusal that names the file and what to do with it. */
export async function readReleaseMemoryPause(
  record: string,
): Promise<ReleaseMemoryPause> {
  try {
    return ReleaseMemoryPauseSchema.parse(JSON.parse(await readFile(record, 'utf8')));
  } catch (cause) {
    throw new Error(
      `release-memory-pause-unreadable: ${record} (${cause instanceof Error ? cause.message : String(cause)}); start the stands it names with pm2 and remove it`,
      { cause },
    );
  }
}

export async function pausingProcess(
  pid: number,
  instance: z.infer<typeof ProcessInstanceSchema>,
): Promise<'running' | 'gone' | 'unknown'> {
  const owner = await probeProcessOwner(pid, instance);
  if (owner.identity === 'matched') return 'running';
  if (['pid-gone', 'reused-pid', 'different-boot'].includes(owner.identity))
    return 'gone';
  return 'unknown';
}

/**
 * Judge stands a run returned: remove the record when they stayed up, start once more the ones PM2
 * gave up on, and name the ones that fell after that. A return younger than `settleMs` and a PM2
 * that cannot be read are left for the next reader, and said: a record nobody has judged is not a
 * stand known to be up.
 */
export async function settleReturnedStands(input: {
  record: string;
  pause: ReleaseMemoryPause;
  returnedAt: string;
  control: Pick<PauseRecordPm2, 'fallen' | 'start'>;
  report: (line: string) => void;
  now: number;
  settleMs: number;
}): Promise<string[]> {
  const stands = input.pause.stands.join(', ');
  if (input.now - Date.parse(input.returnedAt) < input.settleMs) {
    input.report(
      `→ release memory: ${stands} returned at ${input.returnedAt}, not judged yet (${input.settleMs / 1_000} s after a return)`,
    );
    return [];
  }
  const fallen = await input.control.fallen(input.pause.stands);
  if (fallen === null) {
    input.report(
      `→ release memory: ${stands} returned at ${input.returnedAt}, and PM2 cannot be read to judge them; the record is kept (${input.record})`,
    );
    return [];
  }
  if (fallen.length === 0) {
    await rm(input.record, { force: true });
    return [];
  }
  if (input.pause.startedOnceMore) {
    await rm(input.record, { force: true });
    input.report(
      `→ release memory: ${fallen.join(', ')} left down — a release returned them at ${input.pause.returnedAt}, they fell, and one more start did not keep them up; read their pm2 logs`,
    );
    return [];
  }
  try {
    await input.control.start(fallen);
  } catch (cause) {
    await rm(input.record, { force: true });
    input.report(
      `→ release memory: ${fallen.join(', ')} left down — a release returned them at ${input.returnedAt}, they fell, and PM2 refused to start them once more (${cause instanceof Error ? cause.message : String(cause)}); read their pm2 logs`,
    );
    return [];
  }
  await writePause(input.record, {
    ...input.pause,
    stands: fallen,
    returnedAt: new Date(input.now).toISOString(),
    startedOnceMore: true,
  });
  input.report(
    `→ release memory: started ${fallen.join(', ')} once more — returned by a release at ${input.returnedAt}, and PM2 did not keep them up`,
  );
  return fallen;
}
