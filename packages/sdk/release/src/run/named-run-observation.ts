import type { probeProcessOwner } from 'stitchkit/process';
import type { NodeNamedRun, NodeNamedRunSnapshot } from './named-run-contract.ts';
import {
  NamedRunFailure,
  type NamedRunRecord,
  namedRunDirectory,
  namedRunIds,
  namedRunLeaseHeld,
  namedRunOwnerStatus,
  namedRunSupported,
  readNamedRunRecord,
} from './named-run-store.ts';

// On Darwin the owner probe can start ps. Bound the fan-out and share it across one PID's stages.
const PROBE_BATCH = 8;
const MAX_LIVE_RUNS = 256;

function processKey({ run, process }: NamedRunRecord): string {
  return JSON.stringify([
    run.pid,
    process.platform,
    process.bootId,
    process.namespace,
    process.startId,
  ]);
}

function rootedRuns(active: ReadonlyMap<string, NodeNamedRun>): NodeNamedRun[] {
  const rooted = new Map<string, boolean>();
  const visiting = new Set<string>();
  const hasRoot = (run: NodeNamedRun): boolean => {
    const prior = rooted.get(run.id);
    if (prior !== undefined) return prior;
    if (visiting.has(run.id)) throw new NamedRunFailure('record-invalid');
    visiting.add(run.id);
    const parent = run.parentId === null ? undefined : active.get(run.parentId);
    const answer = run.parentId === null || (parent !== undefined && hasRoot(parent));
    visiting.delete(run.id);
    rooted.set(run.id, answer);
    return answer;
  };
  return [...active.values()]
    .filter(hasRoot)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
}

export async function observeNamedRunDirectory(
  directory: string,
  probe?: typeof probeProcessOwner,
): Promise<NodeNamedRun[]> {
  const ids = await namedRunIds(directory);
  const examined = new Map<
    string,
    { run: NodeNamedRun; owner: 'live' | 'gone' | 'unknown' }
  >();
  const probes = new Map<string, ReturnType<typeof namedRunOwnerStatus>>();
  for (let offset = 0; offset < ids.length; offset += PROBE_BATCH) {
    await Promise.all(
      ids.slice(offset, offset + PROBE_BATCH).map(async (id) => {
        const record = await readNamedRunRecord(directory, id);
        if (record === null) return;
        const key = processKey(record);
        const status = probes.get(key) ?? namedRunOwnerStatus(record, probe);
        probes.set(key, status);
        examined.set(id, { run: record.run, owner: await status });
      }),
    );
  }
  // Recheck after the complete census. A parent can end while we examine a later child.
  const active = new Map<string, NodeNamedRun>();
  for (const [id, { run, owner }] of examined) {
    if (owner === 'gone' || !(await namedRunLeaseHeld(directory, id))) continue;
    if (owner === 'unknown') throw new NamedRunFailure('process-unavailable');
    active.set(id, run);
    if (active.size > MAX_LIVE_RUNS) throw new NamedRunFailure('registry-limit');
  }
  return rootedRuns(active);
}

/** Read the current account's locally registered runs without reading argv or environment. */
export async function readNamedRunSnapshot(
  directory?: string,
): Promise<NodeNamedRunSnapshot> {
  if (!namedRunSupported())
    return {
      status: 'unavailable',
      observedAt: new Date().toISOString(),
      reason: 'unsupported-platform',
    };
  try {
    const runs = await observeNamedRunDirectory(directory ?? (await namedRunDirectory()));
    return { status: 'ok', observedAt: new Date().toISOString(), runs };
  } catch (error) {
    return {
      status: 'unavailable',
      observedAt: new Date().toISOString(),
      reason: error instanceof NamedRunFailure ? error.reason : 'store-unreadable',
    };
  }
}
