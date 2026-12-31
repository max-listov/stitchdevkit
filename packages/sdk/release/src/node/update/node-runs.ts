import {
  admissionProcessIsHeld,
  type ProcessInstanceProbe,
} from '../../run/admission-process.ts';
import { readRunWaiters } from '../../run/admission-queue.ts';
import { readRunAdmissions } from '../../run/admission-registry.ts';
import { resolveNodeQueueState } from '../run-policy.ts';

/** The processes of the runs the node counts, or why it cannot say which they are. */
export interface NodeRunProcesses {
  pids: ReadonlySet<number>;
  unreadable: string | null;
}

/**
 * The processes that hold a run place of the node or stand in line for one.
 *
 * The line is read before the holders: a run leaves the line in the same step in which it takes its
 * place, so one that is admitted between the two readings is found among the holders. A node that
 * declares no runs has none. Records that cannot be read name nobody, and the reason is kept: an
 * update waits then for every process, as it does for one no record knows.
 */
export async function readNodeRunProcesses(
  profileFile: string,
  probe: ProcessInstanceProbe = {},
): Promise<NodeRunProcesses> {
  try {
    const node = await resolveNodeQueueState(profileFile);
    if (node === null) return { pids: new Set(), unreadable: null };
    const waiting = await readRunWaiters(node.stateRoot, probe);
    const { admissions } = await readRunAdmissions(node.stateRoot);
    const held = await Promise.all(
      admissions.map((entry) => admissionProcessIsHeld(entry, probe)),
    );
    return {
      pids: new Set([
        ...waiting.map(({ pid }) => pid),
        ...admissions.filter((_, index) => held[index]).map(({ pid }) => pid),
      ]),
      unreadable: null,
    };
  } catch (error) {
    // tolerates: a damaged queue must not keep the node from the update that may repair it; nobody is passed over then.
    return {
      pids: new Set(),
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
}
