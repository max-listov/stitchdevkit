import { errorRecordText } from '../engine/error-record.ts';
import type { BatchSession } from '../run/run-batch.ts';
import { noteBatchCheckEnded } from '../run/run-batch-checks.ts';
import { type BatchVerdict, batchVerdict } from '../run/run-batch-rule.ts';
import type { RaiseWord } from '../run/run-raises.ts';
import { resolveNodeQueueState } from './run-policy.ts';

/** What a run asks the batches of its node, and what it owes them once it has worked. */
export interface BatchAsker {
  readonly ask: (waitId: string | undefined) => Promise<BatchVerdict>;
  /** The word a common check goes first by, or nothing for another run. */
  readonly goesFirst: () => { readonly goesFirst?: RaiseWord };
  /** The common check gave its place back: the others wait a little for the next one. */
  readonly ended: (report: (line: string) => void) => Promise<void>;
}

/** One run against the batches of its node: the last answer says whether it is a common check. */
export function createBatchAsker(run: {
  readonly label: string;
  readonly project: string | null;
  readonly cwd: string | null;
  readonly outOfTurn: boolean;
  readonly profileFile: string | undefined;
  readonly by: () => Promise<BatchSession>;
  readonly isShort: (node: {
    stateRoot: string;
    policyDirectory: string;
  }) => Promise<boolean>;
}): BatchAsker {
  let check: { stateRoot: string; batch: { id: string; repository: string } } | null =
    null;
  return {
    ask: async (waitId) => {
      const node = await resolveNodeQueueState(run.profileFile);
      if (node === null) return { status: 'asks', check: null };
      const verdict = await batchVerdict(node.stateRoot, run, {
        waitId,
        by: run.by,
        isShort: () => run.isShort(node),
      });
      check =
        verdict.status === 'asks' && verdict.check !== null
          ? { stateRoot: node.stateRoot, batch: verdict.check }
          : null;
      return verdict;
    },
    goesFirst: () =>
      check === null
        ? {}
        : {
            goesFirst: {
              words: `a common check of ${check.batch.repository}`,
              source: null,
            },
          },
    ended: async (report) => {
      if (check === null) return;
      try {
        await noteBatchCheckEnded(check.stateRoot, check.batch);
      } catch (error) {
        /* The run is over whatever becomes of this mark: without it the others start at once. */
        report(
          `→ the end of the common check was not written: ${errorRecordText(error)}`,
        );
      }
    },
  };
}
