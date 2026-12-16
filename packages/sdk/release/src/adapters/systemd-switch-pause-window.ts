import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { ProcessDependency } from '../process/process-stop-order.ts';
import { observeUntilReadable } from './systemd-observation.ts';
import { assertBoundSnapshot, type SystemdRuntime } from './systemd-runtime.ts';
import { assertTargetProcess } from './target-binding-handoff-helpers.ts';

/** What holds the requests of the processes a handoff restarts in place, and lets them go. */
export interface SystemdPauseWindow {
  /** The single-instance processes restarted in place instead of overlapping through a standby. */
  readonly processes: ReadonlySet<string>;
  /** Holds their new requests and drains the ones in flight. */
  hold(): Promise<void>;
  /** Lets their requests through once the restarted processes answer their health check. */
  release(): Promise<void>;
}

export function systemdUnitOf(runtime: SystemdRuntime, name: string): string {
  const unit = runtime.processes[name]?.unit;
  if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
  return unit;
}

export async function startOrRestartUnit(
  runtime: SystemdRuntime,
  unit: string,
): Promise<void> {
  if (runtime.driver.start) await runtime.driver.start(unit);
  else await runtime.driver.restart(unit);
}

/**
 * The stopping processes the paused ones need, directly or through another. A dependent stops
 * before what its final drain needs (`processStopWaves`), so these stop after the paused ones have
 * restarted, outside the pause, and never while the paused ones still serve.
 */
export function neededByPaused(
  processes: readonly ProcessDependency[],
  stopping: readonly string[],
  paused: ReadonlySet<string>,
): Set<string> {
  const dependsOn = new Map(processes.map((one) => [one.name, one.dependsOn ?? []]));
  const needed = new Set<string>();
  const visit = (name: string): void => {
    for (const dependency of dependsOn.get(name) ?? []) {
      if (needed.has(dependency)) continue;
      needed.add(dependency);
      visit(dependency);
    }
  };
  for (const name of paused) visit(name);
  return new Set(stopping.filter((name) => needed.has(name) && !paused.has(name)));
}

/**
 * The pause of the single-instance processes, and inside it only what is theirs: they stop, mark
 * their log boundary (`beforeCandidateStart`), start, are read back as the exact target, and are
 * released through the window, whose release checks their health. The units they start were written
 * and reloaded before the pause began; the overlapping processes stop and start outside it.
 */
export async function restartUnderPause(input: {
  runtime: SystemdRuntime;
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  window: SystemdPauseWindow;
  stopWaves: readonly (readonly string[])[];
  started: Set<string>;
  stopped: (name: string) => void;
}): Promise<void> {
  const { runtime, process, activation, window, stopWaves, started, stopped } = input;
  const restarted = stopWaves.flat().filter((name) => window.processes.has(name));
  await window.hold();
  for (const wave of stopWaves) {
    for (const name of wave) {
      if (!window.processes.has(name) || !activation.before[name]) continue;
      await runtime.driver.stop(systemdUnitOf(runtime, name));
      stopped(name);
    }
  }
  if (restarted.length > 0)
    await activation.beforeCandidateStart?.([...restarted].sort());
  for (const wave of [...stopWaves].reverse()) {
    for (const name of wave) {
      if (!window.processes.has(name)) continue;
      started.add(name);
      await startOrRestartUnit(runtime, systemdUnitOf(runtime, name));
    }
  }
  const readback = await observeUntilReadable(
    process,
    runtime.processes,
    runtime.driver,
    restarted,
  );
  for (const name of restarted) {
    const binding = activation.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);
    assertTargetProcess(name, readback.snapshots[name], binding);
    assertBoundSnapshot(name, readback.snapshots[name], binding);
  }
  await window.release();
}
