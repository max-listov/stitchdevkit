import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { AtomicFilePublicationError, writeFileAtomic } from 'stitchkit/files';
import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { measureRunDisk } from '../run/admission-disk.ts';
import {
  claimFile,
  newReservation,
  outstandingReservedBytes,
  type ReapedReservations,
  readClaim,
  reapDeadReservations,
  registryRoot,
} from './release-disk-registry.ts';

interface ClaimReference {
  stateRoot: string;
  claimId: string;
  attemptId: string;
  projectId: string;
  filesystem: string;
  sha: string;
}
interface DiskLifecycle {
  attemptId: string;
  claims: ClaimReference[];
}
const lifetime = new AsyncLocalStorage<DiskLifecycle>();

/** Every completed invocation settles its own claims, even when its process remains resident. */
export async function withReleaseDiskClaimLifecycle<T>(
  action: () => Promise<T>,
): Promise<T> {
  if (lifetime.getStore()) return action();
  const scope: DiskLifecycle = { attemptId: randomUUID(), claims: [] };
  return lifetime.run(scope, async () => {
    const result = await action().then(
      (value) => ({ status: 'ok', value }) satisfies { status: 'ok'; value: T },
      (cause: unknown) =>
        ({ status: 'failed', cause }) satisfies { status: 'failed'; cause: unknown },
    );
    const failures: unknown[] = [];
    for (const claim of scope.claims) {
      try {
        await settleReleaseDisk(claim);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length)
      throw new AggregateError(
        result.status === 'failed' ? [result.cause, ...failures] : failures,
        'release-disk-claim-settlement-failed',
      );
    if (result.status === 'failed') throw result.cause;
    return result.value;
  });
}
/**
 * The lock covers reclaiming dead claims, the measurement, neighbour claims, judgment and
 * durable publication. `journal` receives what the reclaim removed, when it removed anything.
 */
export async function admitReleaseDisk<T>(input: {
  stateRoot: string;
  writeRoot: string;
  projectId: string;
  sha: string;
  decide: (
    freeBytes: number,
    reservedBytes: number,
  ) => Promise<{ result: T; bytes: number | null }>;
  journal?: (reaped: ReapedReservations) => void;
}): Promise<T> {
  if (!path.isAbsolute(input.stateRoot))
    throw new Error('release-disk-node-authority-required');
  const initial = await measureRunDisk(input.writeRoot);
  const name = `release-disk-${sha256Hex(initial.filesystem)}`;
  return withNodeStateLock({ stateRoot: input.stateRoot, name }, async () => {
    const measured = await measureRunDisk(input.writeRoot);
    if (measured.filesystem !== initial.filesystem)
      throw new Error('release-disk-filesystem-changed');
    const scope = lifetime.getStore();
    const existing = scope?.claims.find(
      (claim) =>
        claim.projectId === input.projectId &&
        claim.filesystem === measured.filesystem &&
        claim.sha === input.sha,
    );
    const reaped = await reapDeadReservations(input.stateRoot);
    if (reaped.claims.length || reaped.staging.length) input.journal?.(reaped);
    const held = await outstandingReservedBytes({
      stateRoot: input.stateRoot,
      filesystem: measured.filesystem,
      ...(existing ? { excludeClaimId: existing.claimId } : {}),
    });
    const decision = await input.decide(
      Math.max(0, measured.freeBytes - held.bytes),
      held.bytes,
    );
    if (decision.bytes !== null && existing) {
      const current = await readClaim(claimFile(input.stateRoot, existing.claimId));
      if (
        current.claimId !== existing.claimId ||
        current.attemptId !== existing.attemptId ||
        current.projectId !== existing.projectId ||
        current.filesystem !== existing.filesystem ||
        current.sha !== existing.sha ||
        current.pid !== process.pid ||
        (await probeProcessOwner(current.pid, current.process)).identity !== 'matched' ||
        decision.bytes > current.bytes
      )
        throw new Error('release-disk-retry-claim-mismatch');
      return decision.result;
    }
    if (decision.bytes !== null) {
      const observed = await observeProcessInstance(process.pid);
      if (observed.state !== 'observed')
        throw new Error('release-disk-reservation-owner-unidentifiable', {
          cause: observed.cause,
        });
      if (!scope) throw new Error('release-disk-invocation-lifetime-required');
      const claim = newReservation({
        claimId: randomUUID(),
        attemptId: scope.attemptId,
        projectId: input.projectId,
        sha: input.sha,
        filesystem: measured.filesystem,
        bytes: decision.bytes,
        pid: process.pid,
        process: observed.instance,
        reservedAt: new Date().toISOString(),
      });
      await mkdirExactMode(registryRoot(input.stateRoot), {
        mode: 0o750,
        recursive: true,
      });
      const reference = {
        stateRoot: input.stateRoot,
        claimId: claim.claimId,
        attemptId: claim.attemptId,
        projectId: input.projectId,
        filesystem: measured.filesystem,
        sha: input.sha,
      };
      try {
        await writeFileAtomic(
          claimFile(input.stateRoot, claim.claimId),
          `${JSON.stringify(claim)}\n`,
          { mode: 0o600, durability: 'directory' },
        );
      } catch (cause) {
        if (cause instanceof AtomicFilePublicationError && cause.published)
          scope.claims.push(reference);
        throw cause;
      }
      scope.claims.push(reference);
    }
    return decision.result;
  });
}

/** A claim UUID and process lifetime fence settlement; another invocation cannot release it. */
async function settleReleaseDisk(input: ClaimReference): Promise<void> {
  const file = claimFile(input.stateRoot, input.claimId);
  await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: `release-disk-${sha256Hex(input.filesystem)}`,
    },
    async () => {
      const current = await readClaim(file);
      if (
        current.claimId !== input.claimId ||
        current.attemptId !== input.attemptId ||
        current.projectId !== input.projectId ||
        current.filesystem !== input.filesystem ||
        current.sha !== input.sha ||
        current.pid !== process.pid ||
        (await probeProcessOwner(current.pid, current.process)).identity !== 'matched'
      )
        throw new Error('release-disk-claim-superseded');
      await unlink(file);
    },
  );
}
