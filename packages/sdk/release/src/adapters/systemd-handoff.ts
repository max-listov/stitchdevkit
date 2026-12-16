import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { type ReleaseProcessSnapshot, sameInstance } from '../process/process-binding.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import {
  systemdStopProcesses,
  writeSystemdUnitsAndBindings,
} from './systemd-activation.ts';
import type { SystemdUnitInstallCheckpoint } from './systemd-host-driver.ts';
import { observeUntilReadable } from './systemd-observation.ts';
import { previousBinding } from './systemd-recovery.ts';
import {
  assertBoundSnapshot,
  type SystemdRuntime,
  type SystemdTargetBindingHandoff,
} from './systemd-runtime.ts';
import {
  neededByPaused,
  restartUnderPause,
  type SystemdPauseWindow,
  startOrRestartUnit,
  systemdUnitOf,
} from './systemd-switch-pause-window.ts';
import {
  executeTargetBindingHandoff,
  type TargetBindingHandoffCapabilities,
} from './target-binding-handoff.ts';

export type SystemdTrafficGeneration = 'previous' | 'candidate' | 'final' | 'unknown';

export interface SystemdTargetBindingHandoffContext {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  runtime: SystemdRuntime;
  /** Canonically sorted distinct SHAs in the previously serving process set. */
  previousShas: readonly string[];
  targetSha: string;
  candidateSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  finalSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  restoredPreviousSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
}

/**
 * What a handoff does beyond the canonical units: the standby candidate and the traffic.
 *
 * The lifecycle owns the canonical unit lifecycle (dependency stop/start waves via
 * `processStopWaves`, revision-bound unit installation before `beforeCandidateStart`, bounded
 * `observeUntilReadable` readback, exact binding verification, and checkpoint rollback). These
 * capabilities are supplied by the node's traffic switch (`createSwitchTargetBindingHandoff`):
 * the standby units and the moves of the routes.
 */
interface SystemdTargetBindingHandoffCapabilities {
  startCandidate(context: SystemdTargetBindingHandoffContext): Promise<void>;
  inspectCandidate(
    context: SystemdTargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertCandidateReady(context: SystemdTargetBindingHandoffContext): Promise<void>;
  /** Optional project-owned cache/JIT warmup. Always runs before traffic switch. */
  warmCandidate?(context: SystemdTargetBindingHandoffContext): Promise<void>;
  switchTrafficToCandidate(context: SystemdTargetBindingHandoffContext): Promise<void>;
  observeTraffic(
    context: SystemdTargetBindingHandoffContext,
  ): Promise<SystemdTrafficGeneration>;
  assertServing(
    context: SystemdTargetBindingHandoffContext,
    generation: 'previous' | 'candidate' | 'final',
  ): Promise<void>;
  assertFinalReady(context: SystemdTargetBindingHandoffContext): Promise<void>;
  warmFinal?(context: SystemdTargetBindingHandoffContext): Promise<void>;
  switchTrafficToFinal(context: SystemdTargetBindingHandoffContext): Promise<void>;
  restoreTraffic(context: SystemdTargetBindingHandoffContext): Promise<void>;
  cleanupCandidate(context: SystemdTargetBindingHandoffContext): Promise<void>;
  /** The services a traffic switch moved to a generation (`TargetBindingHandoffCapabilities`). */
  switchedServices?: TargetBindingHandoffCapabilities<SystemdTargetBindingHandoffContext>['switchedServices'];
  /** Single-instance services held under pause alongside an overlap handoff. */
  pausedServices?: TargetBindingHandoffCapabilities<SystemdTargetBindingHandoffContext>['pausedServices'];
  /** Single-instance processes restarted in place under a pause rather than through a standby. */
  pauseWindow?: SystemdPauseWindow;
  /** Optional readiness probe run after restoring previous canonical units before restoring traffic. */
  assertPreviousReady?(context: SystemdTargetBindingHandoffContext): Promise<void>;
}

/**
 * Observe standby systemd candidate units using the supervisor's own driver, verifying the exact
 * candidate `releaseSha`, `releaseRoot`, `cwd`, `executable`, and `stateRoot` while allowing the
 * caller's declared standby port overrides on `portEnv` variables.
 *
 * Skipped processes are observed on their canonical units untouched.
 */
export async function observeSystemdStandbyUnits(input: {
  context: SystemdTargetBindingHandoffContext;
  standbyUnits: Readonly<Record<string, string>>;
  standbyPorts?: Readonly<Record<string, string>>;
  /** Single-instance processes deferred to switch-pause; observed untouched on their canonical unit. */
  pausedProcesses?: ReadonlySet<string>;
}): Promise<Record<string, ReleaseProcessSnapshot>> {
  const { process: releaseContext, activation, runtime } = input.context;
  const standbyContext: ReleaseProcessContext = input.standbyPorts
    ? {
        ...releaseContext,
        issuedPorts: { ...(releaseContext.issuedPorts ?? {}), ...input.standbyPorts },
      }
    : releaseContext;
  const mutated: string[] = [];
  const effectiveBindings = Object.fromEntries(
    Object.entries(runtime.processes).map(([name, binding]) => {
      if (activation.actions[name] === 'skip' || input.pausedProcesses?.has(name))
        return [name, binding];
      mutated.push(name);
      const standbyUnit = input.standbyUnits[name];
      if (!standbyUnit) {
        throw new Error(`Systemd standby unit is missing for mutated process: ${name}`);
      }
      return [name, { ...binding, unit: standbyUnit }];
    }),
  );
  const readback = await observeUntilReadable(
    standbyContext,
    effectiveBindings,
    runtime.driver,
    mutated,
  );
  return readback.snapshots;
}

/**
 * The strict zero-downtime lifecycle a systemd handoff runs, given its standby and traffic halves.
 *
 * Keeps the project's canonical systemd units, `runtimeManifest`, `LogNamespace`, `host-apps`
 * boot proofs, and reboot enablement intact while traffic overlaps through a standby candidate.
 */
export function systemdHandoffLifecycle(
  capabilities: SystemdTargetBindingHandoffCapabilities,
): SystemdTargetBindingHandoff {
  return async (process, activation, runtime) => {
    const mutatedNames = Object.entries(activation.actions)
      .filter(([, action]) => action !== 'skip')
      .map(([name]) => name)
      .sort();
    const stopProcesses = systemdStopProcesses(process.project, activation.before);
    const stopWaves = processStopWaves(
      stopProcesses,
      new Set(mutatedNames),
      new Set(mutatedNames),
    );
    const installedUnits = new Map<string, SystemdUnitInstallCheckpoint>();
    const writtenMutated: string[] = [];
    const finalStartedNames = new Set<string>();
    const { pauseWindow } = capabilities;
    const paused = pauseWindow?.processes ?? new Set<string>();
    const afterPause = neededByPaused(stopProcesses, mutatedNames, paused);
    /* Whether the paused processes' requests are held now; a rollback holds them again before it stops them. */
    let pauseState: 'none' | 'held' | 'released' = 'none';
    const stopPreviousOf = async (
      selected: (name: string) => boolean,
      stopped: (name: string) => void,
    ) => {
      for (const wave of stopWaves) {
        for (const name of wave) {
          if (!activation.before[name] || !selected(name)) continue;
          await runtime.driver.stop(systemdUnitOf(runtime, name));
          stopped(name);
        }
      }
    };

    const restoreUnitCheckpointsAndBindings = async () => {
      for (const [name, checkpoint] of [...installedUnits.entries()].reverse()) {
        const unit = runtime.processes[name]?.unit;
        if (!unit || !runtime.driver.restoreUnit) {
          throw new Error(`Systemd driver cannot restore managed unit: ${unit ?? name}`);
        }
        await runtime.driver.restoreUnit(checkpoint);
        installedUnits.delete(name);
        const previous = activation.before[name];
        if (previous) {
          await runtime.driver.writeBinding(
            process,
            name,
            await previousBinding(process, name, previous),
          );
        }
        const mutatedIndex = writtenMutated.indexOf(name);
        if (mutatedIndex !== -1) writtenMutated.splice(mutatedIndex, 1);
      }
      for (const name of [...writtenMutated].reverse()) {
        const previous = activation.before[name];
        if (previous) {
          await runtime.driver.writeBinding(
            process,
            name,
            await previousBinding(process, name, previous),
          );
        }
        const mutatedIndex = writtenMutated.indexOf(name);
        if (mutatedIndex !== -1) writtenMutated.splice(mutatedIndex, 1);
      }
    };

    return executeTargetBindingHandoff<SystemdTargetBindingHandoffContext>(
      process,
      activation,
      {
        startCandidate: capabilities.startCandidate,
        inspectCandidate: capabilities.inspectCandidate,
        assertCandidateReady: capabilities.assertCandidateReady,
        ...(capabilities.warmCandidate
          ? { warmCandidate: capabilities.warmCandidate }
          : {}),
        switchTrafficToCandidate: capabilities.switchTrafficToCandidate,
        observeTraffic: capabilities.observeTraffic,
        assertServing: capabilities.assertServing,
        /* The processes the paused ones need stop after them (`restartDeferred`). */
        stopPrevious: (_context, stopped) =>
          stopPreviousOf((name) => !paused.has(name) && !afterPause.has(name), stopped),
        ...(pauseWindow
          ? {
              async restartDeferred(_context, stopped) {
                pauseState = 'held';
                await restartUnderPause({
                  runtime,
                  process,
                  activation,
                  window: pauseWindow,
                  stopWaves,
                  started: finalStartedNames,
                  stopped,
                });
                pauseState = 'released';
                await stopPreviousOf((name) => afterPause.has(name), stopped);
              },
            }
          : {}),
        /* Units are written and reloaded once, before anything stops or a pause begins. */
        async prepareFinal() {
          await writeSystemdUnitsAndBindings(runtime, process, activation, {
            mutated: writtenMutated,
            installedUnits,
          });
          await runtime.driver.commitUnits?.([...installedUnits.values()]);
        },
        async startFinal() {
          for (const wave of [...stopWaves].reverse()) {
            for (const name of wave) {
              if (paused.has(name)) continue;
              finalStartedNames.add(name);
              await startOrRestartUnit(runtime, systemdUnitOf(runtime, name));
            }
          }
        },
        async inspectFinal() {
          const readback = await observeUntilReadable(
            process,
            runtime.processes,
            runtime.driver,
            mutatedNames,
          );
          return readback.snapshots;
        },
        assertFinalReady: capabilities.assertFinalReady,
        ...(capabilities.warmFinal ? { warmFinal: capabilities.warmFinal } : {}),
        switchTrafficToFinal: capabilities.switchTrafficToFinal,
        restoreTraffic: capabilities.restoreTraffic,
        cleanupCandidate: capabilities.cleanupCandidate,
        ...(capabilities.switchedServices
          ? { switchedServices: capabilities.switchedServices }
          : {}),
        ...(capabilities.pausedServices
          ? { pausedServices: capabilities.pausedServices }
          : {}),
        async cleanupFinal() {
          if (
            pauseWindow &&
            pauseState === 'released' &&
            [...paused].some((name) => finalStartedNames.has(name))
          ) {
            pauseState = 'held';
            await pauseWindow
              .hold()
              // tolerates: best-effort re-pause before rollback stops the restarted single-instance units; recovery proceeds and `restoreTraffic` lifts whatever was held.
              .catch(() => undefined);
          }
          for (const wave of stopWaves) {
            for (const name of wave) {
              if (!finalStartedNames.has(name)) continue;
              const unit = runtime.processes[name]?.unit;
              if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
              await runtime.driver.stop(unit);
              finalStartedNames.delete(name);
            }
          }
          await restoreUnitCheckpointsAndBindings();
        },
        async restorePrevious() {
          await restoreUnitCheckpointsAndBindings();
          for (const wave of [...stopWaves].reverse()) {
            for (const name of wave) {
              if (!activation.before[name]) continue;
              const unit = runtime.processes[name]?.unit;
              if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
              await startOrRestartUnit(runtime, unit);
            }
          }
        },
        async inspectPrevious() {
          const previousMutated = mutatedNames.filter(
            (name) => activation.before[name] !== undefined,
          );
          const readback = await observeUntilReadable(
            process,
            runtime.processes,
            runtime.driver,
            previousMutated,
          );
          return readback.snapshots;
        },
        async assertPreviousReady(ctx) {
          if (capabilities.assertPreviousReady) {
            await capabilities.assertPreviousReady(ctx);
          }
        },
      },
      {
        supervisorLabel: 'systemd',
        createContext: (base) => ({ ...base, runtime }),
        sameSkippedInstance: sameInstance,
        ...(pauseWindow ? { deferredCandidateProcesses: paused } : {}),
        assertFinalSnapshots(input, snapshots) {
          const verified = { ...snapshots };
          for (const releaseProcess of getReleaseProcesses(process.project).filter(
            (one) => input.bindings[one.name] !== undefined,
          )) {
            const name = releaseProcess.name;
            const binding = input.bindings[name];
            if (!binding) throw new Error(`Process binding is missing: ${name}`);
            const checked = assertBoundSnapshot(name, verified[name], binding);
            if (checked) verified[name] = checked;
          }
          return verified;
        },
      },
    );
  };
}
