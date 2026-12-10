import { readRunAdmissions } from '../admission.ts';
import { measureRunDisk, type RunDiskMeasurement } from '../admission-disk.ts';
import { withAdmissionLock } from '../admission-lock.ts';
import { admissionProcessIsHeld } from '../admission-process.ts';
import { writeRunAdmissions } from '../admission-registry.ts';
import type { RunWorkloadManifest } from './contract.ts';
import { RunWorkloadError } from './errors.ts';
import type { AcquiredFence } from './guard-fence.ts';
import { diskReserveExceeded, scratchExceeded } from './guard-limits.ts';
import { closeRunWorkloadScope, type RunWorkloadScope } from './scope.ts';

/** What the monitor asks of the machine between passes; a test supplies its own. */
export interface MonitorDeps {
  isHeld(entry: AcquiredFence['entry']): Promise<boolean>;
  closeScope(scope: RunWorkloadScope): Promise<void>;
  measureDisk(root: string): Promise<RunDiskMeasurement>;
  sleep(ms: number): Promise<void>;
}

const realMonitorDeps: MonitorDeps = {
  isHeld: (entry) => admissionProcessIsHeld(entry, {}),
  closeScope: closeRunWorkloadScope,
  measureDisk: measureRunDisk,
  sleep: (ms) => Bun.sleep(ms),
};

/** Pause between two monitor passes. */
const MONITOR_PASS_MS = 50;

interface WorkloadMonitorInput {
  manifest: RunWorkloadManifest;
  acquired: AcquiredFence;
  /** Aborted with the reason the payload must stop for. */
  controller: AbortController;
  measureScratch(): Promise<number>;
  deps?: MonitorDeps;
}

export interface WorkloadMonitor {
  /** Ends the loop after the pass in flight; the payload's own end calls it. */
  stop(): void;
  /** Settles when the loop ends; rejects with a failure of the monitor itself. */
  settled: Promise<void>;
}

/** The admission left `running`, or the supervisor that owns it is gone. */
async function supervisionEnded(
  input: WorkloadMonitorInput,
  deps: MonitorDeps,
): Promise<boolean> {
  const registry = await readRunAdmissions(input.manifest.stateRoot);
  const current = registry.admissions.find(
    (entry) => entry.admissionId === input.manifest.admissionId,
  );
  return (
    current?.workload?.phase !== 'running' || !(await deps.isHeld(input.acquired.entry))
  );
}

/** The closing fence is persisted under the admission lock before the scope is killed. */
async function persistClosingFence(manifest: RunWorkloadManifest): Promise<void> {
  await withAdmissionLock({ stateRoot: manifest.stateRoot }, async () => {
    const registry = await readRunAdmissions(manifest.stateRoot);
    const entry = registry.admissions.find(
      (item) => item.admissionId === manifest.admissionId,
    );
    if (entry?.workload) {
      entry.workload.phase = 'closing';
      await writeRunAdmissions(manifest.stateRoot, registry.admissions);
    }
  });
}

/** The first breached limit, scratch before disk reserve; the disk is read only when a reserve is declared. */
async function limitBreach(
  input: WorkloadMonitorInput,
  deps: MonitorDeps,
): Promise<Error | null> {
  const { manifest } = input;
  const scratch = scratchExceeded(await input.measureScratch(), manifest.scratchMb);
  if (scratch) return scratch;
  if (manifest.diskReserveBytes === undefined) return null;
  const disk = await deps.measureDisk(manifest.scratchRoot);
  return diskReserveExceeded(disk.freeBytes, manifest.diskReserveBytes);
}

/**
 * Watches the running payload until it is stopped or the guard has to stop it.
 *
 * A pass ends supervision first: a vanished supervisor aborts the payload, persists the
 * closing fence and empties the cgroup, because nothing else is left to do it. Otherwise a
 * breached scratch budget or disk reserve aborts the payload with that refusal. A failure of
 * the loop itself aborts the payload too, and stays on `settled` so the outcome reports it.
 */
export function startWorkloadMonitor(input: WorkloadMonitorInput): WorkloadMonitor {
  const deps = input.deps ?? realMonitorDeps;
  let finished = false;
  const settled = (async () => {
    while (!finished) {
      if (await supervisionEnded(input, deps)) {
        input.controller.abort(new RunWorkloadError('run-workload-supervisor-ended'));
        await persistClosingFence(input.manifest);
        await deps.closeScope(input.acquired.scope);
        return;
      }
      const breach = await limitBreach(input, deps);
      if (breach) {
        input.controller.abort(breach);
        return;
      }
      if (!finished) await deps.sleep(MONITOR_PASS_MS);
    }
  })();
  void settled.catch((error: unknown) => input.controller.abort(error));
  return {
    stop: () => {
      finished = true;
    },
    settled,
  };
}
