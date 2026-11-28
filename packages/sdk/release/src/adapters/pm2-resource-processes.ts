import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { readProcess } from '../../../src/index.ts';
import {
  listProcessIds,
  procStatExited,
  procStatProcessGroup,
  procStatStartTime,
} from '../system/proc-fs.ts';
import {
  ResourceDecimalSchema,
  ResourcePidSchema,
  type ResourceProcess,
  ResourceProcessSchema,
  refusePm2Resource,
} from './pm2-resource-contract.ts';

export interface ResourceProcessReaders {
  processIds?: typeof listProcessIds;
  stat?: (pid: number) => ReturnType<typeof readProcess<string>>;
}

export class ResourceForestChanged extends Error {
  constructor(readonly changed: ResourceProcess[]) {
    super('pm2-predecessor-resources-group-changed-during-capture');
  }
}

export function resourceStatReader(readers: ResourceProcessReaders) {
  return (
    readers.stat ??
    ((one: number) => readProcess(() => readFile(`/proc/${one}/stat`, 'utf8')))
  );
}

export async function resourceProcessTable(
  readers: ResourceProcessReaders,
): Promise<ResourceProcess[]> {
  try {
    const ids = z
      .array(ResourceDecimalSchema)
      .max(16384)
      .parse(await (readers.processIds ?? listProcessIds)());
    const records: ResourceProcess[] = [];
    for (const id of ids) {
      const pid = ResourcePidSchema.parse(Number(id));
      const readStat = resourceStatReader(readers);
      let result = await readStat(pid);
      if (result.state === 'gone') continue;
      if (result.state === 'refused')
        refusePm2Resource('process-table-unreadable', result.code);
      let stat = z.string().max(8192).parse(result.value);
      if (!stat.startsWith(`${pid} (`) || stat.lastIndexOf(')') < 0)
        refusePm2Resource('process-table-invalid');
      // Linux do_task_stat leaves pgid=-1 if the task loses its sighand during exit.
      // One fresh read can prove disappearance; persistent unknown identity still refuses.
      if (procStatProcessGroup(stat) === '-1') {
        result = await readStat(pid);
        if (result.state === 'gone') continue;
        if (result.state === 'refused')
          refusePm2Resource('process-table-unreadable', result.code);
        stat = z.string().max(8192).parse(result.value);
      }
      if (!stat.startsWith(`${pid} (`) || stat.lastIndexOf(')') < 0)
        refusePm2Resource('process-table-invalid');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      records.push(
        ResourceProcessSchema.parse({
          pid,
          parentPid: Number(fields[1]),
          processGroupId: Number(procStatProcessGroup(stat)),
          sessionId: Number(fields[3]),
          startId: procStatStartTime(stat),
          command: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')).slice(0, 64),
          exited: procStatExited(stat),
        }),
      );
    }
    return records;
  } catch (cause) {
    refusePm2Resource('process-table-unavailable', cause);
  }
}

function ownedRecords(records: ResourceProcess[], pid: number): ResourceProcess[] {
  const leader = records.find((record) => record.pid === pid);
  if (!leader || leader.processGroupId !== pid) refusePm2Resource('group-not-isolated');
  const descendants = new Set([pid]);
  let previousSize = 0;
  while (previousSize !== descendants.size) {
    previousSize = descendants.size;
    for (const record of records)
      if (descendants.has(record.parentPid)) descendants.add(record.pid);
  }
  const selected = records.filter(
    (record) => descendants.has(record.pid) && (!record.exited || record.pid === pid),
  );
  const groups = new Set(selected.map((record) => record.processGroupId));
  for (const group of groups) {
    const anchor = selected.find((record) => record.pid === group);
    if (
      !anchor ||
      anchor.processGroupId !== group ||
      (group !== pid && anchor.sessionId !== group)
    )
      refusePm2Resource('group-ancestry-unproven');
    if (
      records.some(
        (record) =>
          !record.exited &&
          record.processGroupId === group &&
          !descendants.has(record.pid),
      )
    )
      refusePm2Resource('foreign-group-member');
  }
  return selected.sort((a, b) => a.pid - b.pid);
}

/** The same process is still running under this PID, read from the kernel once more; a zombie is not. */
async function stillRunning(record: ResourceProcess, readers: ResourceProcessReaders) {
  const result = await resourceStatReader(readers)(record.pid);
  if (result.state === 'gone') return false;
  if (result.state === 'refused') return true;
  return (
    procStatStartTime(result.value) === record.startId && !procStatExited(result.value)
  );
}

/**
 * The group a capture proves: an exited non-leader waiting for its parent to reap it holds no
 * descriptor, socket or namespace, so it is not a member; an exited leader stays and refuses.
 */
export function liveResourceForest(
  records: ResourceProcess[],
  pid: number,
): ResourceProcess[] {
  return ownedRecords(records, pid).filter(
    (record) => record.pid === pid || !record.exited,
  );
}

/** A failed read of a non-leader that has since left is a changed group; anything else refuses. */
export async function readResourceMember<T>(
  record: ResourceProcess,
  leader: number,
  readers: ResourceProcessReaders,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    if (record.pid !== leader && !(await stillRunning(record, readers)))
      throw new ResourceForestChanged([record]);
    throw cause;
  }
}
