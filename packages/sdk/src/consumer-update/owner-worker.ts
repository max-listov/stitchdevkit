import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import type { z } from 'zod';
import { canonicalDigest } from '../canonical-json.ts';
import { awaitConsumerUpdateAdmission } from './owner-admission.ts';
import { type ConsumerUpdateLease, ConsumerUpdateLeaseSchema } from './owner-contract.ts';
import { beginConsumerUpdateLockHeartbeat } from './owner-heartbeat.ts';
import { ConsumerUpdateTargetRecordSchema } from './owner-launch.ts';
import { consumerProcessInstance } from './owner-native.ts';
import {
  assertConsumerUpdateLaunchWorker,
  assertFinalConsumerUpdateOwner,
} from './owner-proof.ts';
import {
  CONSUMER_UPDATE_LOCK_OPTIONS,
  type ConsumerUpdateOwnerContext,
  consumerUpdateLockPath,
  leaseRecord,
  ownerFileIdentity,
  readConsumerUpdateLaunchIntent,
  readOwnerRecord,
  targetRecord,
  writeOwnerRecord,
} from './owner-state.ts';
import { verifyConsumerUpdateAuthority } from './update-authority.ts';
import { consumerUpdaterRuntimeDigest } from './updater-runtime-digest.ts';

/** Internal owning scope: admission, prepare, apply and rollback share the same exclusive lock. */
export async function withConsumerUpdateOwnerLease<T>(
  launchId: string,
  action: (input: {
    lease: ConsumerUpdateLease;
    target: z.infer<typeof ConsumerUpdateTargetRecordSchema>;
    assertFinal(): Promise<void>;
  }) => Promise<T>,
  context: ConsumerUpdateOwnerContext = {},
): Promise<T> {
  const intent = await readConsumerUpdateLaunchIntent(launchId, context);
  const worker = await consumerProcessInstance(process.pid);
  const placeholder = ConsumerUpdateLeaseSchema.parse({
    schema: 'consumer-update-owner-lease/v1',
    leaseId: randomUUID(),
    generation: randomUUID(),
    nonce: randomUUID(),
    launch: intent,
    worker,
    lockIdentity: { device: '0', inode: '0' },
    phase: 'awaiting-admission',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await assertConsumerUpdateLaunchWorker(placeholder, context);
  if ((await consumerUpdaterRuntimeDigest()) !== intent.updaterDigest)
    throw new Error(
      'Consumer update worker is not executing the admitted target runtime',
    );
  const target = ConsumerUpdateTargetRecordSchema.parse(
    await readOwnerRecord(targetRecord(launchId), context),
  );
  if (
    target.launchId !== launchId ||
    canonicalDigest({
      version: target.suite.version,
      sourceSha: target.suite.sourceSha,
      suiteDigest: target.suite.suiteDigest,
    }) !== canonicalDigest(intent.suite)
  )
    throw new Error('Consumer update fixed target identity refused');
  let cancelled = false;
  const onSignal = () => {
    cancelled = true;
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, onSignal);
  try {
    const lockPath = consumerUpdateLockPath(intent.consumerRoot);
    await mkdir(path.dirname(lockPath), { recursive: true });
    return await withExclusiveLock(
      lockPath,
      async () => {
        let lease = ConsumerUpdateLeaseSchema.parse({
          ...placeholder,
          lockIdentity: await ownerFileIdentity(lockPath),
        });
        const publish = async (phase: ConsumerUpdateLease['phase']) => {
          lease = ConsumerUpdateLeaseSchema.parse({
            ...lease,
            phase,
            updatedAt: new Date().toISOString(),
          });
          await writeOwnerRecord(leaseRecord(launchId), lease, context);
        };
        await writeOwnerRecord(leaseRecord(launchId), lease, context, false);
        const heartbeat = await beginConsumerUpdateLockHeartbeat(
          lease,
          context.heartbeatIntervalMs,
        ).catch(async (error: unknown) => {
          await publish('refused');
          throw error;
        });
        let outcome: { ok: true; value: T } | { ok: false; error: unknown };
        try {
          const admitted = await awaitConsumerUpdateAdmission(
            lease,
            context,
            () => cancelled,
          );
          await publish('applying');
          const value = await action({
            lease,
            target,
            async assertFinal() {
              heartbeat.assert();
              verifyConsumerUpdateAuthority(admitted.authority, {
                consumerRoot: intent.consumerRoot,
                updaterDigest: intent.updaterDigest,
              });
              await assertFinalConsumerUpdateOwner(lease, context);
            },
          });
          outcome = { ok: true, value };
        } catch (error) {
          outcome = { ok: false, error };
        }
        const cleanupErrors: unknown[] = [];
        const failedCleanup = (error: unknown) => {
          cleanupErrors.push(error);
        };
        await publish('settling').catch(failedCleanup);
        await heartbeat.close().catch(failedCleanup);
        await publish(
          outcome.ok && cleanupErrors.length === 0 ? 'completed' : 'refused',
        ).catch(failedCleanup);
        if (!outcome.ok) {
          if (cleanupErrors.length > 0)
            throw new AggregateError(
              [outcome.error, ...cleanupErrors],
              'Consumer update failed and owner settlement reported additional failures',
            );
          throw outcome.error;
        }
        if (cleanupErrors.length > 0)
          throw new AggregateError(
            cleanupErrors,
            'Consumer update owner settlement failed',
          );
        return outcome.value;
      },
      CONSUMER_UPDATE_LOCK_OPTIONS,
    );
  } finally {
    for (const signal of signals) process.removeListener(signal, onSignal);
  }
}
