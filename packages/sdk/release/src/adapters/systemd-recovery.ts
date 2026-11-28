import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { exactEnvironment } from '../runtime/generation-read.ts';
import type { SystemdUnitInstallCheckpoint } from './systemd-host-driver.ts';
import { expectedEnvironment, observeAll } from './systemd-observation.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';

/** The binding the previous release wrote, as it has to be written back. */
async function previousBinding(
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

/** Put back what a failed activation changed: the units it installed, then the processes it moved. */
export async function recoverSystemdActivation(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  mutated: string[],
  installedUnits: ReadonlyMap<string, SystemdUnitInstallCheckpoint>,
): Promise<void> {
  const { processes, driver } = runtime;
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
    const unit = processes[name]?.unit;
    if (!unit) throw new Error(`Systemd binding is missing: ${name}`);
    const previous = input.before[name];
    if (!previous) {
      await driver.stop(unit);
      continue;
    }
    if (!installedUnits.has(name))
      await driver.writeBinding(
        context,
        name,
        await previousBinding(context, name, previous),
      );
    await driver.restart(unit);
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
