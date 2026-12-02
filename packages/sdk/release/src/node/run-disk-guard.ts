import { passportProjectOf } from '../product/passport-project.ts';
import { readNodeQueue } from '../run/node-queue.ts';
import { type RunDiskGuard, runDiskGuard } from './disk-guard.ts';
import { resolveNodeQueueState } from './run-policy.ts';

/** The disk guard of a run of this process on this node; `null` on a node that declares no run policy. */
export async function nodeRunDiskGuard(
  projectId: string | null,
  profileFile?: string,
): Promise<RunDiskGuard | null> {
  const node = await resolveNodeQueueState(profileFile);
  if (node === null) return null;
  const directory = process.cwd();
  const project = projectId ?? (await passportProjectOf(directory));
  return runDiskGuard({
    policyDirectory: node.policyDirectory,
    stateRoot: node.stateRoot,
    directory,
    project,
    busy: async (name) => {
      const queue = await readNodeQueue(profileFile ? { profileFile } : {});
      return (
        queue.status === 'ok' &&
        queue.holders.some(
          (holder) => holder.project === name && holder.pid !== process.pid,
        )
      );
    },
  });
}
