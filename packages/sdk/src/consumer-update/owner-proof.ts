import { createManagedFileBoundary } from 'stitchkit/files';
import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { canonicalDigest } from '../canonical-json.ts';
import { fileSha256 } from '../file-sha256.ts';
import {
  LAUNCH_VALIDITY_MS,
  OWNER_METADATA_MAX_BYTES,
  PENDING_LEASES_MAX,
} from './budgets.ts';
import {
  type ConsumerUpdateLease,
  type ConsumerUpdateOwnerProof,
  ConsumerUpdateOwnerStatusSchema,
  ownerProofOf,
} from './owner-contract.ts';
import { assertConsumerUpdaterEntrypoint } from './owner-launch.ts';
import {
  assertConsumerHeldLock,
  assertConsumerProcessInstance,
  assertConsumerRootIdentity,
  readNativeConsumerProcess,
} from './owner-native.ts';
import { launchOwnerContract } from './owner-protocol.ts';
import {
  assertConsumerUpdatePolicy,
  CONSUMER_UPDATE_LOCK_FILE,
  type ConsumerUpdateOwnerContext,
  listConsumerUpdateLeases,
  readConsumerUpdateLaunchIntent,
  readConsumerUpdateLease,
  readInstalledConsumerUpdateController,
} from './owner-state.ts';

const LockOwnerSchema = z.object({
  pid: z.number().int().positive(),
  process: ProcessInstanceSchema,
});

export async function assertConsumerUpdateLaunchWorker(
  lease: ConsumerUpdateLease,
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  const intent = lease.launch;
  const fixedIntent = await readConsumerUpdateLaunchIntent(intent.launchId, context);
  if (canonicalDigest(fixedIntent) !== canonicalDigest(intent))
    throw new Error('Consumer update launch intent drift refused');
  if (
    Date.parse(intent.createdAt) > Date.now() ||
    Date.parse(intent.expiresAt) <= Date.now() ||
    Date.parse(intent.expiresAt) - Date.parse(intent.createdAt) > LAUNCH_VALIDITY_MS
  )
    throw new Error('Consumer update launch intent validity refused');
  await assertConsumerRootIdentity(intent);
  await assertConsumerUpdatePolicy(intent, context);
  await assertConsumerProcessInstance(intent.controller);
  await assertConsumerProcessInstance(lease.worker);
  const controller = await readInstalledConsumerUpdateController(context);
  const parent = await readNativeConsumerProcess(intent.controller.pid);
  const worker = await readNativeConsumerProcess(lease.worker.pid);
  const hashOptions = context.signal ? { signal: context.signal } : undefined;
  if (
    controller.executable !== intent.controllerExecutable ||
    controller.digest !== intent.controllerExecutableDigest ||
    controller.workerExecutable !== intent.workerExecutable ||
    controller.workerExecutableDigest !== intent.workerExecutableDigest ||
    parent.executable !== controller.executable ||
    (await fileSha256(parent.executable, hashOptions)) !== controller.digest ||
    canonicalDigest(parent.argv) !== canonicalDigest(intent.controllerArgv) ||
    parent.cwd !== intent.controllerCwd
  )
    throw new Error('Consumer update installed native controller ownership refused');
  const expected = [
    intent.workerExecutable,
    intent.updaterPath,
    intent.consumerRoot,
    '--owner-launch',
    intent.launchId,
    '--json',
  ];
  if (
    worker.parentPid !== intent.controller.pid ||
    worker.cwd !== intent.consumerRoot ||
    canonicalDigest(worker.argv) !== canonicalDigest(expected) ||
    worker.executable !== intent.workerExecutable ||
    (await fileSha256(worker.executable, hashOptions)) !== intent.workerExecutableDigest
  )
    throw new Error('Consumer update worker true parent or complete invocation refused');
  await assertConsumerUpdaterEntrypoint(intent);
}

export async function readConsumerUpdateOwnerProof(
  lease: ConsumerUpdateLease,
  context: ConsumerUpdateOwnerContext = {},
): Promise<ConsumerUpdateOwnerProof> {
  if (lease.phase !== 'awaiting-admission')
    throw new Error('Consumer update owner is not awaiting admission');
  return observeConsumerUpdateOwner(lease, context);
}

export async function assertFinalConsumerUpdateOwner(
  lease: ConsumerUpdateLease,
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  if (lease.phase !== 'applying')
    throw new Error('Consumer update worker is outside its applying scope');
  await observeConsumerUpdateOwner(lease, context);
}

async function observeConsumerUpdateOwner(
  lease: ConsumerUpdateLease,
  context: ConsumerUpdateOwnerContext,
): Promise<ConsumerUpdateOwnerProof> {
  const before = await readConsumerUpdateLease(lease.launch.launchId, context);
  if (canonicalDigest(before) !== canonicalDigest(lease))
    throw new Error('Consumer update lease generation drift refused');
  await assertConsumerUpdateLaunchWorker(lease, context);
  await assertConsumerHeldLock(lease);
  const boundary = await createManagedFileBoundary({
    root: lease.launch.consumerRoot,
    maxReadBytes: OWNER_METADATA_MAX_BYTES,
  });
  // The heartbeat changes timestamps. Exact owner bytes are read twice while both pathname and held FD stay bound to the lease inode.
  const readOptions = {
    rejectSymlinks: true,
    singleLink: true,
    stable: false,
    ...(context.signal ? { signal: context.signal } : {}),
  };
  const bytes = await boundary.read(CONSUMER_UPDATE_LOCK_FILE, readOptions);
  const owner = LockOwnerSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.bytes)),
  );
  if (
    owner.pid !== lease.worker.pid ||
    canonicalDigest(owner.process) !== canonicalDigest(lease.worker.instance)
  )
    throw new Error('Consumer update lock owner record disagrees with worker lifetime');
  await assertConsumerHeldLock(lease);
  const reread = await boundary.read(CONSUMER_UPDATE_LOCK_FILE, readOptions);
  if (!Buffer.from(reread.bytes).equals(Buffer.from(bytes.bytes)))
    throw new Error(
      'Consumer update lock owner bytes changed during native proof capture',
    );
  await assertConsumerProcessInstance(lease.launch.controller);
  await assertConsumerProcessInstance(lease.worker);
  await assertConsumerRootIdentity(lease.launch);
  const after = await readConsumerUpdateLease(lease.launch.launchId, context);
  if (canonicalDigest(after) !== canonicalDigest(before))
    throw new Error('Consumer update lease changed during native proof capture');
  /* The proof is written for the worker that will read it, in the form the target's own release declares. */
  return ownerProofOf((await launchOwnerContract(lease.launch)).ownerProtocol, {
    lease,
    capturedAt: new Date().toISOString(),
    supportedMutatorRevision: lease.launch.updaterDigest,
  });
}

/** Fixed native state is the inventory, while native observation alone admits a proof. */
export async function readConsumerUpdateOwnerStatus(
  context: ConsumerUpdateOwnerContext = {},
) {
  context.signal?.throwIfAborted();
  const proofs: ConsumerUpdateOwnerProof[] = [];
  const refusals: Array<{ leaseId: string; reason: string }> = [];
  const pending = (await listConsumerUpdateLeases(context)).filter(
    (lease) => lease.phase === 'awaiting-admission',
  );
  if (pending.length > PENDING_LEASES_MAX)
    throw new Error('Consumer update pending owner inventory exceeds bounded status');
  for (const lease of pending) {
    context.signal?.throwIfAborted();
    try {
      proofs.push(await readConsumerUpdateOwnerProof(lease, context));
    } catch (error) {
      if (context.signal?.aborted) throw error;
      refusals.push({
        leaseId: lease.leaseId,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 1024),
      });
    }
  }
  return ConsumerUpdateOwnerStatusSchema.parse({
    schema: 'consumer-update-owner-status/v1',
    capturedAt: new Date().toISOString(),
    proofs,
    refusals,
  });
}
