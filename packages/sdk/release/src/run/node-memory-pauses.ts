import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { pausingProcess, readReleaseMemoryPause } from '../node/memory/pause-records.ts';
import { RELEASE_MEMORY_PAUSES } from '../node/memory/stand-pause.ts';
import { readNodeRunPolicy } from '../node/run-policy.ts';

/** One recorded stand pause on this node, either currently held paused or awaiting settle after return. */
export const NodeMemoryPauseEntrySchema = z.strictObject({
  pid: z.int().positive(),
  stands: z.array(z.string().min(1)).min(1),
  pausedAt: UtcInstantSchema,
  returnedAt: UtcInstantSchema.nullable(),
  state: z.enum(['active', 'returned', 'orphaned', 'unknown']),
});
export type NodeMemoryPauseEntry = z.infer<typeof NodeMemoryPauseEntrySchema>;

export const NodeMemoryPauseUnavailableReasonSchema = z.enum([
  'policy-unreadable',
  'records-unreadable',
  'record-invalid',
]);

export const NodeMemoryPauseSnapshotSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    pauses: z.array(NodeMemoryPauseEntrySchema),
  }),
  z.strictObject({ status: z.literal('unmanaged'), observedAt: UtcInstantSchema }),
  z.strictObject({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: NodeMemoryPauseUnavailableReasonSchema,
    detail: z.string().min(1),
  }),
]);
export type NodeMemoryPauseSnapshot = z.infer<typeof NodeMemoryPauseSnapshotSchema>;

/**
 * Read active and settling stand pauses recorded under this node's admission state root without
 * mutating them, so monitors can show which PM2 stands a run or release currently holds paused.
 */
export async function readNodeMemoryPauses(
  input: {
    profileFile?: string;
    recordsDirectory?: string;
    now?: () => Date;
    owner?: typeof pausingProcess;
  } = {},
): Promise<NodeMemoryPauseSnapshot> {
  const observedAt = (input.now ?? (() => new Date()))().toISOString();
  const unavailable = (
    reason: z.infer<typeof NodeMemoryPauseUnavailableReasonSchema>,
    error: unknown,
  ) =>
    NodeMemoryPauseSnapshotSchema.parse({
      status: 'unavailable',
      observedAt,
      reason,
      detail: error instanceof Error ? error.message : String(error),
    });
  let records = input.recordsDirectory;
  if (records === undefined) {
    let node: Awaited<ReturnType<typeof readNodeRunPolicy>>;
    try {
      node = await readNodeRunPolicy(input.profileFile);
    } catch (error) {
      return unavailable('policy-unreadable', error);
    }
    if (node === null)
      return NodeMemoryPauseSnapshotSchema.parse({ status: 'unmanaged', observedAt });
    records = path.join(
      node.policy.admissionRoot ?? node.stateRoot,
      RELEASE_MEMORY_PAUSES,
    );
  }
  let entries: string[] | null;
  try {
    entries = await orNullWhenAbsent(() => readdir(records));
  } catch (error) {
    return unavailable('records-unreadable', error);
  }
  const pauses: NodeMemoryPauseEntry[] = [];
  for (const name of (entries ?? []).filter((entry) => entry.endsWith('.json')).sort()) {
    let pause: Awaited<ReturnType<typeof readReleaseMemoryPause>>;
    try {
      pause = await readReleaseMemoryPause(path.join(records, name));
    } catch (error) {
      return unavailable('record-invalid', error);
    }
    let state: NodeMemoryPauseEntry['state'];
    if (pause.returnedAt !== undefined) {
      state = 'returned';
    } else {
      const owner = await (input.owner ?? pausingProcess)(pause.pid, pause.process);
      state = owner === 'running' ? 'active' : owner === 'gone' ? 'orphaned' : 'unknown';
    }
    pauses.push({
      pid: pause.pid,
      stands: pause.stands,
      pausedAt: pause.pausedAt,
      returnedAt: pause.returnedAt ?? null,
      state,
    });
  }
  return NodeMemoryPauseSnapshotSchema.parse({
    status: 'ok',
    observedAt,
    pauses,
  });
}
