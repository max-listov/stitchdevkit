import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { deployLockFile } from '../engine/layout.ts';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';
import type { EpochOpenRequest, EpochOpenResult } from './baseline-contract.ts';
import { openBaseline, readActiveBaseline } from './baseline-store.ts';
import { EpochOpenRefusal } from './open-refusal.ts';
import type { EpochSubject } from './subject.ts';

/** The deploy lock is a refusal when held, never a queue: a release can run for minutes. */
const NO_WAIT_MS = 0;

/**
 * Records a baseline on the node. Three requests differ by fields they already carry:
 *
 * - a repeat names the epoch that is already active: `openBaseline` answers `unchanged` or
 *   a conflict by field, and the serving release is not compared;
 * - an adoption states `startedAt`: its release is historical, and the CLI that proved it
 *   against the journal owns that proof;
 * - a new open has neither: the release it names must be the one serving now, checked under
 *   the deployment's `.deploy.lock` so no activation moves it before the record is written
 *   (lock order: deploy lock, then the epoch store's own lock).
 */
export async function writeEpochBaseline(input: {
  resolveSubject: (identity: ReleaseObservationIdentity) => Promise<EpochSubject>;
  request: EpochOpenRequest;
  now: () => Date;
}): Promise<EpochOpenResult> {
  const { request } = input;
  const subject = await input.resolveSubject(request.subject);
  const write = () =>
    openBaseline({ runtimeRoot: subject.runtimeRoot, request, now: input.now });
  if (request.startedAt !== undefined) return write();
  const active = await readActiveBaseline(subject.runtimeRoot);
  if (active?.epochId === request.epochId) return write();

  let holdsDeployLock = false;
  try {
    return await withKernelFileLock(
      deployLockFile(subject.runtimeRoot),
      async () => {
        holdsDeployLock = true;
        const serving = await input.resolveSubject(request.subject);
        if (serving.releaseSha !== request.releaseSha)
          throw new EpochOpenRefusal(
            'epoch-serving-release-changed',
            `the open was prepared for release ${request.releaseSha}, the node serves ${serving.releaseSha}`,
          );
        return write();
      },
      undefined,
      NO_WAIT_MS,
    );
  } catch (error) {
    if (!holdsDeployLock && error instanceof KernelFileLockTimeoutError)
      throw new EpochOpenRefusal(
        'epoch-open-deploy-lock-held',
        'a release or maintenance run owns this deployment',
      );
    throw error;
  }
}
