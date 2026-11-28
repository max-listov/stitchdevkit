import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { applyLockedConsumerUpdate } from '../../src/consumer-update/locked-transaction.ts';
import {
  CONSUMER_UPDATE_LOCK_OPTIONS,
  consumerUpdateLockPath,
} from '../../src/consumer-update/owner-state.ts';
import {
  type ConsumerUpdateApplyOutcome,
  type ConsumerUpdatePlan,
  ConsumerUpdatePlanSchema,
  type ConsumerUpdateResult,
  consumerUpdateResult,
  type StaleReference,
  writtenLockfiles,
} from '../../src/consumer-update/schemas.ts';
import { inspectConsumerUpdateAdoptionRequirement } from '../../src/consumer-update/transaction.ts';

/**
 * Applies a plan through the transaction engine directly, the way the owner worker does after
 * native admission. Tests that exercise the engine (staging, install, rollback, receipt
 * placement) need an applied tree, not the owner protocol around it.
 */
export async function applyPlanUnderTest(
  plan: ConsumerUpdatePlan,
  staleReferences: readonly StaleReference[] = [],
  digestScan: ConsumerUpdateResult['digestScan'] = 'skipped-no-prior-suite',
  /** Beside the consumer, outside its tree, the way the node's own state is. */
  stagingBase = path.join(path.dirname(plan.consumerRoot), 'update-stages'),
): Promise<ConsumerUpdateApplyOutcome> {
  const validated = ConsumerUpdatePlanSchema.parse(plan);
  const requirement = await inspectConsumerUpdateAdoptionRequirement(
    validated.consumerRoot,
  );
  if (requirement) return requirement;
  const lockPath = consumerUpdateLockPath(validated.consumerRoot);
  await mkdir(path.dirname(lockPath), { recursive: true });
  await withExclusiveLock(
    lockPath,
    () => applyLockedConsumerUpdate(validated, stagingBase),
    CONSUMER_UPDATE_LOCK_OPTIONS,
  );
  return consumerUpdateResult(
    validated,
    'applied',
    staleReferences,
    digestScan,
    await writtenLockfiles(validated),
  );
}
