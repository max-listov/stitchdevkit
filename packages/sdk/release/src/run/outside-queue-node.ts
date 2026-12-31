import { readlink } from 'node:fs/promises';
import { darwinToolOutput } from '../../../src/consumer-update/owner-darwin-process-state.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';
import type { OutsideQueuePolicy } from '../node/settings/contract.ts';
import { readNodeSettings } from '../node/settings/node-settings.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { readResolvedNodeQueue } from './node-queue.ts';
import {
  measureOutsideQueue,
  type OutsideQueueEntry,
  type OutsideQueueFinding,
} from './outside-queue.ts';
import { measureBuildsOutsideQueue } from './outside-queue-builds.ts';

export interface MeasureWindow {
  wait?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
  /** How long to measure, when not the `windowSeconds` the node declares. */
  seconds?: number;
}

/** What a node has to declare before heavy work outside its queue can be measured. */
type OutsideQueueMissing = 'outside-queue' | 'run-slice';

/** Whether this node can tell heavy work outside its queue, and how. */
export type NodeOutsideQueue =
  | { status: 'no-queue' }
  | { status: 'not-declared'; missing: OutsideQueueMissing }
  | {
      status: 'declared';
      policy: OutsideQueuePolicy;
      measure: (window?: MeasureWindow) => Promise<OutsideQueueEntry[]>;
    };

/**
 * The node's queue and what it calls heavy outside it. A queue with cgroups is measured by cgroup;
 * a queue without them (macOS) by its process table.
 */
export async function resolveNodeOutsideQueue(
  profileFile?: string,
): Promise<NodeOutsideQueue> {
  const node = await resolveNodeQueueState(profileFile);
  if (node === null) return { status: 'no-queue' };
  const slice = node.mode === 'envelope' ? node.policy.placement?.slice : undefined;
  if (node.mode === 'envelope' && slice === undefined)
    return { status: 'not-declared', missing: 'run-slice' };
  const policy = readNodeSettings(
    node.policyDirectory,
    (settings) => settings['outside-queue'],
  );
  if (policy === undefined) return { status: 'not-declared', missing: 'outside-queue' };
  const holders = async () => {
    const queue = await readResolvedNodeQueue(node, new Date().toISOString(), {});
    if (queue.status !== 'ok')
      throw new Error(
        `outside-queue-unmeasured: the run queue is ${queue.status}${queue.status === 'unavailable' ? ` (${queue.reason})` : ''}`,
      );
    return queue.holders.map((holder) => holder.pid);
  };
  /* Whose the work is does not change while it runs, and asking costs a process. */
  const owners = new Map<string, Pick<OutsideQueueEntry, 'project' | 'directory'>>();
  return {
    status: 'declared',
    policy,
    measure: async ({ seconds, ...window } = {}) => {
      const measured =
        seconds === undefined ? policy : { ...policy, windowSeconds: seconds };
      const found =
        slice === undefined
          ? await measureBuildsOutsideQueue({ policy: measured, holders, ...window })
          : await measureOutsideQueue({
              policy: measured,
              slice,
              ...(window.wait ? { wait: window.wait } : {}),
            });
      const entries: OutsideQueueEntry[] = [];
      for (const finding of found) {
        const key = outsideQueueKey(finding);
        const owner = owners.get(key) ?? (await ownerOf(finding));
        if (owner.directory !== null) owners.set(key, owner);
        entries.push({ ...owner, ...finding });
      }
      return entries;
    },
  };
}

/** What stays the same for one piece of work from one window to the next. */
export function outsideQueueKey(finding: OutsideQueueFinding): string {
  return finding.cgroup ?? `build ${finding.build?.pid}`;
}

async function ownerOf(
  finding: OutsideQueueFinding,
): Promise<Pick<OutsideQueueEntry, 'project' | 'directory'>> {
  const pids = [
    ...(finding.build ? [finding.build.pid] : []),
    ...finding.processes.map((process) => process.pid),
  ];
  for (const pid of pids) {
    // tolerates: a process that ended or belongs to another account names no directory; the next one is asked.
    const directory = await workingDirectoryOf(pid).catch(() => null);
    if (directory === null) continue;
    // tolerates: a directory Git or its passport cannot answer for names no project; the directory stands.
    const project = await passportProjectOf(directory).catch(() => null);
    return { project, directory };
  }
  return { project: null, directory: null };
}

async function workingDirectoryOf(pid: number): Promise<string | null> {
  if (process.platform !== 'darwin') return readlink(`/proc/${pid}/cwd`);
  const listed = await darwinToolOutput(
    ['/usr/sbin/lsof', '-a', '-d', 'cwd', '-Fn', '-p', String(pid)],
    { timeoutMs: 5000, maxBytes: 64 * 1024 },
  );
  return /^n(\/.*)$/m.exec(listed.stdout)?.[1] ?? null;
}
