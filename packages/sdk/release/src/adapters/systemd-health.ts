import type {
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { sameInstance } from '../process/process-binding.ts';
import { observeAll } from './systemd-observation.ts';
import { assertBoundSnapshot, type SystemdRuntime } from './systemd-runtime.ts';

type HealthInput = Parameters<ReleaseProcessSupervisor['assertHealthy']>[1];

/**
 * Healthy is bound, not restarted since activation, and not restarting now: the same
 * instance for the whole stability window.
 */
export async function assertSystemdHealthy(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: HealthInput,
): Promise<void> {
  const { processes, driver, stabilityWindowMs, pollIntervalMs } = runtime;
  const first = (await observeAll(context, processes, driver)).snapshots;
  const bound = getReleaseProcesses(context.project).filter(
    (one) => input.evidence.bindings[one.name] !== undefined,
  );
  for (const process of bound) {
    const name = process.name;
    const binding = input.evidence.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);
    assertBoundSnapshot(name, first[name], binding);
    if (input.expectedSnapshots || input.evidence.actions[name] === 'skip') {
      const activated = input.expectedSnapshots
        ? input.expectedSnapshots[name]
        : input.evidence.after[name];
      if (!activated || !first[name] || !sameInstance(activated, first[name])) {
        throw new Error(`Skipped systemd process restarted after activation: ${name}`);
      }
    }
  }
  const deadline = Date.now() + stabilityWindowMs;
  while (Date.now() < deadline) {
    await Bun.sleep(Math.min(pollIntervalMs, deadline - Date.now()));
    const current = (await observeAll(context, processes, driver)).snapshots;
    for (const process of bound) {
      const before = first[process.name];
      const after = current[process.name];
      if (!before || !after || !sameInstance(before, after)) {
        throw new Error(`Systemd process restart loop detected: ${process.name}`);
      }
    }
  }
}
