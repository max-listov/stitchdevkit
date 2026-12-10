import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import {
  type ProcessDependency,
  processStopWaves,
} from '../process/process-stop-order.ts';
import { exactEnvironment } from '../runtime/generation-read.ts';
import type { SystemdUnitInstallCheckpoint } from './systemd-host-driver.ts';
import { expectedEnvironment, observeAll } from './systemd-observation.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';

/** The binding the previous release wrote, as it has to be written back. */
export async function previousBinding(
  context: ReleaseProcessContext,
  name: string,
  previous: NonNullable<ReleaseProcessActivationInput['before'][string]>,
) {
  return previous.releaseEnvironment
    ? await exactEnvironment(context, name, {
        sha: previous.releaseSha,
        releaseRoot: previous.releaseRoot,
        releaseEnvironment: previous.releaseEnvironment,
        runtimeGeneration: previous.runtimeGeneration,
      })
    : expectedEnvironment(context, name, {
        sha: previous.releaseSha,
        releaseRoot: previous.releaseRoot,
      });
}

/**
 * Put back what a failed activation changed: the units and bindings it wrote, then (only for
 * processes whose lifecycle was actually mutated) a two-phase wave-ordered stop and start.
 */
export async function recoverSystemdActivation(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  mutated: string[],
  lifecycleMutated: ReadonlySet<string>,
  installedUnits: ReadonlyMap<string, SystemdUnitInstallCheckpoint>,
  stopProcesses: readonly ProcessDependency[],
): Promise<void> {
  const { processes, driver } = runtime;
  /*
   * Forward activation already refused any retained running dependent before mutating anything,
   * and only units in `lifecycleMutated` were touched; pass `lifecycleMutated` as the active set
   * so an inactive dependent that was never stopped cannot trigger a false retained-dependent error.
   */
  const recoveryWaves =
    lifecycleMutated.size > 0
      ? processStopWaves(stopProcesses, lifecycleMutated, lifecycleMutated)
      : [];
  /*
   * Stop lifecycle-mutated units BEFORE restoring/unlinking unit files so newly installed units
   * remain loaded during `systemctl stop` (after unlink + `daemon-reload`, systemd exits 5).
   */
  for (const wave of recoveryWaves) {
    for (const name of wave) {
      const unit = processes[name]?.unit;
      if (!unit) throw new Error(`Systemd binding is missing: ${name}`);
      await driver.stop(unit);
    }
  }
  for (const [name, checkpoint] of [...installedUnits.entries()].reverse()) {
    const unit = processes[name]?.unit;
    if (!unit || !driver.restoreUnit) {
      throw new Error(`Systemd driver cannot restore managed unit: ${unit ?? name}`);
    }
    await driver.restoreUnit(checkpoint);
    const previous = input.before[name];
    if (previous)
      await driver.writeBinding(
        context,
        name,
        await previousBinding(context, name, previous),
      );
  }
  for (const name of [...mutated].reverse()) {
    if (installedUnits.has(name)) continue;
    const previous = input.before[name];
    if (previous)
      await driver.writeBinding(
        context,
        name,
        await previousBinding(context, name, previous),
      );
  }
  for (const wave of [...recoveryWaves].reverse()) {
    for (const name of wave) {
      const unit = processes[name]?.unit;
      if (!unit) throw new Error(`Systemd binding is missing: ${name}`);
      const previous = input.before[name];
      if (!previous) continue;
      if (driver.start) {
        await driver.start(unit);
      } else {
        await driver.restart(unit);
      }
    }
  }
  const recovered = await observeAll(context, processes, driver);
  for (const name of mutated) {
    const previous = input.before[name];
    const current = recovered.snapshots[name];
    if (!previous) {
      if (current)
        throw new Error(`Systemd recovery left a new process running: ${name}`);
    } else if (
      !current ||
      current.releaseSha !== previous.releaseSha ||
      current.releaseRoot !== previous.releaseRoot ||
      current.status !== 'online'
    ) {
      throw new Error(`Systemd recovery did not restore the previous binding: ${name}`);
    }
  }
}
