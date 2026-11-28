import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { absentPath } from '../../../../test/fixtures/temp-root.ts';
import {
  type ConsumerUpdateLaunchIntent,
  ConsumerUpdateLaunchIntentSchema,
  type ConsumerUpdateLease,
  ConsumerUpdateLeaseSchema,
} from '../../src/consumer-update/owner-contract.ts';
import { launchRecord, leaseRecord } from '../../src/consumer-update/owner-state.ts';

const DIGEST = 'a'.repeat(64);

/** A running process's instance, then its death: the exact identity of a worker that is gone. */
export async function deadWorker() {
  const child = spawnUnderTest(['sleep', '60'], { stdout: 'ignore', stderr: 'ignore' });
  const observed = await observeProcessInstance(child.pid);
  if (observed.state !== 'observed') throw new Error('Fixture worker is unobservable');
  child.kill('SIGKILL');
  await child.exited;
  return { pid: child.pid, instance: observed.instance };
}

/** A schema-valid launch intent; only the fields a test varies are named. */
export function launchIntent(
  input: { consumerRoot: string; createdAt: number; launchId?: string },
  worker: { pid: number; instance: ConsumerUpdateLease['worker']['instance'] },
): ConsumerUpdateLaunchIntent {
  const updaterRoot = absentPath(input.consumerRoot, 'updater');
  return ConsumerUpdateLaunchIntentSchema.parse({
    schema: 'consumer-update-launch/v1',
    launchId: input.launchId ?? randomUUID(),
    nodeId: 'test-node',
    consumerRoot: input.consumerRoot,
    rootIdentity: { device: '1', inode: '1' },
    updaterRoot,
    updaterPath: path.join(updaterRoot, 'bin.js'),
    updaterDigest: DIGEST,
    workerExecutable: absentPath(input.consumerRoot, 'worker-bun'),
    workerExecutableDigest: DIGEST,
    originKeyId: DIGEST,
    suite: { version: '9.0.1', sourceSha: 'b'.repeat(40), suiteDigest: DIGEST },
    issuerNode: 'test-issuer',
    controller: worker,
    controllerExecutable: absentPath(input.consumerRoot, 'controller-devkit'),
    controllerExecutableDigest: DIGEST,
    controllerArgv: ['devkit', 'consumer-update'],
    controllerCwd: '/',
    createdAt: new Date(input.createdAt).toISOString(),
    expiresAt: new Date(input.createdAt + 270_000).toISOString(),
  });
}

export function leaseFor(
  intent: ConsumerUpdateLaunchIntent,
  worker: { pid: number; instance: ConsumerUpdateLease['worker']['instance'] },
  at: number,
  phase: ConsumerUpdateLease['phase'] = 'awaiting-admission',
): ConsumerUpdateLease {
  return ConsumerUpdateLeaseSchema.parse({
    schema: 'consumer-update-owner-lease/v1',
    leaseId: randomUUID(),
    generation: randomUUID(),
    nonce: randomUUID(),
    launch: intent,
    worker,
    lockIdentity: { device: '1', inode: '2' },
    phase,
    createdAt: new Date(at).toISOString(),
    updatedAt: new Date(at).toISOString(),
  });
}

/** Writes the lease and its launch record straight into the state directory, as a dead worker left them. */
export async function writeOrphan(
  stateRoot: string,
  lease: ConsumerUpdateLease,
): Promise<void> {
  const id = lease.launch.launchId;
  await writeFile(path.join(stateRoot, leaseRecord(id)), `${JSON.stringify(lease)}\n`);
  await writeFile(
    path.join(stateRoot, launchRecord(id)),
    `${JSON.stringify(lease.launch)}\n`,
  );
}
