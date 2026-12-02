import path from 'node:path';
import { lstatOrNull, mkdirExactMode, withFileFence } from 'stitchdevkit';
import { withGateUmask } from '../gate-umask.ts';
import { admitTransaction } from './admission.ts';
import { createTransactionContext } from './context.ts';
import type { ReleaseOwnerProfile, ReleaseTransactionOutcome } from './contract.ts';
import { productionEnvironment, type TransactionEnvironment } from './environment.ts';
import { ensureGateWorkspaceAncestors } from './gate-workspace.ts';
import { readOwnerProfile } from './owner-profile.ts';
import { recordFencedController, recordTransactionFailure } from './terminal-records.ts';
import { driveTransaction, type TransactionOptions } from './transaction-stages.ts';

/**
 * One release transaction for the sealed owner profile, as a list of what has to hold:
 * the candidate is admitted (`admission.ts`), the version's state root is made
 * traversable by the gate account, the transaction fence is taken, and the stages
 * run from the recorded state to a verified release (`transaction-stages.ts`). A
 * throw inside the fence becomes a recorded `failed` outcome naming the stage and
 * where the evidence is; a fence held by another controller is a recorded `fenced`
 * outcome and nothing else.
 *
 * `environment` is everything the transaction takes from the machine; production
 * supplies the node's, and a test supplies a temporary layout. `options.stopAfterGates`
 * ends the run at `gates-passed`: the same transaction, resumed later, goes on from
 * there without running the gates again.
 */
/**
 * How long a controller keeps asking for its transaction's lock before it concludes that another
 * controller is running the release. Another controller holds the lock for the whole run; a reader
 * holds it for the length of one question.
 */
const CONTROLLER_FENCE_WAIT_MS = 2_000;

export async function runCanonicalRelease(
  suppliedProfile?: ReleaseOwnerProfile,
  environment: TransactionEnvironment = productionEnvironment(),
  options: TransactionOptions & { fence?: typeof withFileFence } = {},
): Promise<ReleaseTransactionOutcome> {
  return await withGateUmask(async () => {
    const profile =
      suppliedProfile ?? (await readOwnerProfile(undefined, environment.ownerUid));
    const tx = createTransactionContext(profile, environment);
    const admitted = await admitTransaction(tx, options);
    if ('status' in admitted) return admitted;
    environment.signal?.throwIfAborted();
    await mkdirExactMode(tx.root, { mode: 0o751, recursive: true });
    await ensureGateWorkspaceAncestors(
      [path.dirname(profile.stateRoot), profile.stateRoot, tx.root],
      environment.ownerUid,
    );
    const dirBefore = await lstatOrNull(tx.root);
    if (dirBefore === null || !dirBefore.isDirectory()) {
      throw new Error(
        `release-transaction-root-missing: ${tx.root} disappeared before lock acquisition`,
      );
    }
    environment.signal?.throwIfAborted();
    const fence = options.fence ?? withFileFence;
    const fenced = await fence({
      lockFile: path.join(tx.root, 'transaction.lock'),
      /* The node's reconciler and a status read ask whether this lock is free, and hold it while they ask. */
      waitMs: CONTROLLER_FENCE_WAIT_MS,
      action: async (): Promise<ReleaseTransactionOutcome> => {
        const dirLive = await lstatOrNull(tx.root);
        if (
          dirLive === null ||
          !dirLive.isDirectory() ||
          dirLive.dev !== dirBefore.dev ||
          dirLive.ino !== dirBefore.ino
        ) {
          throw new Error(
            `release-transaction-root-moved: ${tx.root} changed before lock verification`,
          );
        }
        try {
          return await driveTransaction(tx, admitted.publicKeyPem, options);
        } catch (error) {
          return await recordTransactionFailure(tx, error);
        }
      },
    });
    if (fenced.acquired) return fenced.value;
    environment.signal?.throwIfAborted();
    return await recordFencedController(tx);
  });
}
