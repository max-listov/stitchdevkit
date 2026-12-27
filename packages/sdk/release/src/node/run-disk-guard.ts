import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { readNodeQueue } from '../run/node-queue.ts';
import { type RunDiskGuard, runDiskGuard } from './disk-guard.ts';
import { resolveNodeQueueState } from './run-policy.ts';

/** Whether a run of `project` other than this process holds a place of the node now. */
async function projectHoldsPlace(
  project: string,
  profileFile: string | undefined,
): Promise<boolean> {
  const queue = await readNodeQueue(profileFile ? { profileFile } : {});
  return (
    queue.status === 'ok' &&
    queue.holders.some(
      (holder) => holder.project === project && holder.pid !== process.pid,
    )
  );
}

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
    busy: (name) => projectHoldsPlace(name, profileFile),
    reclaim: async (report) => {
      await reclaimThisNodeDisk({
        directories: [directory],
        report,
        ...(profileFile && { profileFile }),
      });
    },
  });
}

/** Free what builds write again on this node; the walk over the stands and a refused run ask alike. */
export async function reclaimThisNodeDisk(input: {
  /** Directories whose filesystems must have room; the fullest one is judged. */
  directories: readonly string[];
  report: (line: string) => void;
  profileFile?: string;
  systemdUnitDir?: string | null;
}) {
  const { directories, report, ...where } = input;
  const node = await resolveNodeQueueState(input.profileFile);
  // load-on-demand: it reads every stand of the node, and a run on a disk with room never needs it.
  const { reclaimNodeDisk } = await loadOnDemand(() => import('./disk-reclaim.ts'));
  return await reclaimNodeDisk(
    {
      policyDirectory: node?.policyDirectory ?? null,
      stateRoot: node?.stateRoot ?? null,
      directories,
      busy: (name) => projectHoldsPlace(name, input.profileFile),
      report,
    },
    { stands: where },
  );
}
