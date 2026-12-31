import { type NodeRelease, NodeReleaseSchema } from './contract.ts';
import type { ReleaseLaunch } from './copy.ts';
import { changeReleaseHistory } from './store.ts';
import { saidBy } from './transfer.ts';

/**
 * Write a copy, and how to ask for its main record until that one has ended. A release this machine recorded
 * itself is not touched: it was launched here onto this machine, and its own record is the main one.
 */
export async function keepReleaseCopy(
  root: string,
  release: NodeRelease,
  launch: ReleaseLaunch | null,
): Promise<void> {
  /* One record that does not read back would take the whole page with it. */
  NodeReleaseSchema.parse(release);
  await changeReleaseHistory(root, (history) => {
    const present = history.find(release.id, release.identity);
    if (present !== null && !present.copy) {
      history.ask(release, null);
      return;
    }
    if (present === null || saidBy(present) !== saidBy(release)) history.keep(release);
    history.ask(release, launch);
  });
}
