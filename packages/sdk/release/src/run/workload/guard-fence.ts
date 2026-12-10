import { ownCgroup } from '../../system/cgroup-memory.ts';
import { readRunAdmissions } from '../admission.ts';
import {
  measureRunCache,
  measureRunDisk,
  type RunCacheAccess,
  type RunDiskMeasurement,
} from '../admission-disk.ts';
import { withAdmissionLock } from '../admission-lock.ts';
import { admissionProcessIsHeld } from '../admission-process.ts';
import { type RunAdmission, writeRunAdmissions } from '../admission-registry.ts';
import type { RunWorkloadManifest } from './contract.ts';
import { RunWorkloadError } from './errors.ts';
import { diskReserveExceeded } from './guard-limits.ts';
import type { RunWorkloadScope } from './scope.ts';

/** What the fence asks of the machine; production binds the real ones, a test supplies its own. */
export interface FenceDeps {
  platform: NodeJS.Platform;
  ownCgroup(): string | null;
  isHeld(entry: RunAdmission): Promise<boolean>;
  measureDisk(root: string): Promise<RunDiskMeasurement>;
  measureCache(access: RunCacheAccess): Promise<RunCacheAccess>;
}

const realFenceDeps: FenceDeps = {
  platform: process.platform,
  ownCgroup,
  isHeld: (entry) => admissionProcessIsHeld(entry, {}),
  measureDisk: measureRunDisk,
  measureCache: measureRunCache,
};

/** The admission the guard holds and the scope it persisted as running. */
export interface AcquiredFence {
  entry: RunAdmission;
  scope: RunWorkloadScope;
}

/**
 * The measured disk against the admission's reservation. A different filesystem refuses the
 * launch; a reserve already broken at the fence refuses it with the measured numbers.
 */
async function assertDiskFence(
  manifest: RunWorkloadManifest,
  reservation: NonNullable<RunAdmission['disk']>,
  deps: FenceDeps,
): Promise<void> {
  const disk = await deps.measureDisk(manifest.scratchRoot);
  if (disk.root !== reservation.root || disk.filesystem !== reservation.filesystem)
    throw new RunWorkloadError(
      'run-workload-launch-fenced',
      'reserved filesystem changed',
    );
  const broken = diskReserveExceeded(disk.freeBytes, manifest.diskReserveBytes);
  if (broken) throw broken;
}

/** The install cache named by the manifest must be the leased directory, with the leased identity. */
async function assertCacheFence(
  manifest: RunWorkloadManifest,
  lease: NonNullable<RunAdmission['cache']>,
  deps: FenceDeps,
): Promise<void> {
  if (manifest.installCacheRoot !== lease.root)
    throw new RunWorkloadError('run-workload-launch-fenced', 'cache lease differs');
  const cache = await deps.measureCache(lease);
  if (cache.filesystem !== lease.filesystem || cache.inode !== lease.inode)
    throw new RunWorkloadError('run-workload-launch-fenced', 'cache identity changed');
}

/**
 * The fence between "the supervisor admitted a payload" and "the payload may run".
 *
 * Under the admission lock the guard proves it is the process the admission waited for: the
 * entry is still pending for its unit, the guard sits in that unit's cgroup on Linux, the
 * supervisor that owns the admission is alive, and the disk and cache it leased are the ones
 * it measures now. Only then is the phase persisted as `running` with the measured cgroup; a
 * refusal leaves the registry as the supervisor wrote it.
 */
export async function acquireWorkloadFence(
  manifest: RunWorkloadManifest,
  deps: FenceDeps = realFenceDeps,
): Promise<AcquiredFence> {
  return withAdmissionLock({ stateRoot: manifest.stateRoot }, async () => {
    const registry = await readRunAdmissions(manifest.stateRoot);
    const entry = registry.admissions.find(
      (item) => item.admissionId === manifest.admissionId,
    );
    if (
      !entry?.workload ||
      entry.workload.unit !== manifest.unit ||
      entry.workload.phase !== 'pending'
    )
      throw new RunWorkloadError(
        'run-workload-launch-fenced',
        'admission is no longer pending',
      );
    const cgroup = deps.ownCgroup();
    if (deps.platform !== 'linux' || !cgroup?.endsWith(`/${manifest.unit}`))
      throw new RunWorkloadError(
        'run-workload-launch-unbounded',
        'guard is outside its declared scope',
      );
    if (!(await deps.isHeld(entry)))
      throw new RunWorkloadError(
        'run-workload-launch-fenced',
        'supervisor lifetime ended',
      );
    if (entry.budget || manifest.budget) {
      const actual = manifest.budget;
      const reserved = entry.budget;
      if (
        !actual ||
        !reserved ||
        actual.memoryMb !== reserved.memoryMb ||
        actual.cpuPercent !== reserved.cpuPercent ||
        actual.scratchMb !== reserved.scratchMb ||
        manifest.scratchMb !== reserved.scratchMb
      )
        throw new RunWorkloadError(
          'run-workload-launch-fenced',
          'budget reservation differs',
        );
    }
    if (entry.disk) await assertDiskFence(manifest, entry.disk, deps);
    if (entry.cache) await assertCacheFence(manifest, entry.cache, deps);
    entry.workload.cgroup = cgroup;
    entry.workload.phase = 'running';
    await writeRunAdmissions(manifest.stateRoot, registry.admissions);
    return { entry, scope: entry.workload };
  });
}
