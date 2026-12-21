import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import { type ReleaseProcessSnapshot, sameInstance } from '../process/process-binding.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import type { TrafficSwitchClient } from '../traffic-switch/client.ts';
import {
  assertNoSwitchServiceCollision,
  assertSiblingSwitchRoutesPreserved,
  backfillOwnedSwitchServiceOwners,
  captureSiblingSwitchSnapshot,
  migrateOwnedLegacySwitchServices,
} from '../traffic-switch/service-migration.ts';
import {
  systemdStopProcesses,
  writeSystemdUnitsAndBindings,
} from './systemd-activation.ts';
import type { SystemdUnitInstallCheckpoint } from './systemd-host-driver.ts';
import { observeUntilReadable } from './systemd-observation.ts';
import { previousBinding } from './systemd-recovery.ts';
import { assertBoundSnapshot, type SystemdRuntime } from './systemd-runtime.ts';
import { enrichCandidateUnhealthyError } from './systemd-switch-diagnostics.ts';
import {
  openSwitchPauseSession,
  type SwitchPauseSession,
} from './systemd-switch-pause-session.ts';
import { startOrRestartUnit } from './systemd-switch-pause-window.ts';
import type { PauseSwitchRole } from './systemd-switch-roles.ts';
import type { SwitchCanonicalService } from './systemd-switch-traffic.ts';
import {
  assertExactPrevious,
  assertExactTarget,
  distinctSnapshotShas,
  exactBindingSha,
} from './target-binding-handoff-helpers.ts';

async function restorePauseUnitsAndBindings(input: {
  runtime: SystemdRuntime;
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  installedUnits: Map<string, SystemdUnitInstallCheckpoint>;
  writtenMutated: string[];
}): Promise<void> {
  const { runtime, process, activation, installedUnits, writtenMutated } = input;
  for (const [name, checkpoint] of [...installedUnits.entries()].reverse()) {
    const unit = runtime.processes[name]?.unit;
    if (!unit || !runtime.driver.restoreUnit)
      throw new Error(`Systemd driver cannot restore managed unit: ${unit ?? name}`);
    await runtime.driver.restoreUnit(checkpoint);
    installedUnits.delete(name);
    const previous = activation.before[name];
    if (previous)
      await runtime.driver.writeBinding(
        process,
        name,
        await previousBinding(process, name, previous),
      );
    const index = writtenMutated.indexOf(name);
    if (index !== -1) writtenMutated.splice(index, 1);
  }
  for (const name of [...writtenMutated].reverse()) {
    const previous = activation.before[name];
    if (previous)
      await runtime.driver.writeBinding(
        process,
        name,
        await previousBinding(process, name, previous),
      );
    const index = writtenMutated.indexOf(name);
    if (index !== -1) writtenMutated.splice(index, 1);
  }
}

async function recoverSystemdSwitchPause(input: {
  runtime: SystemdRuntime;
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  session: SwitchPauseSession;
  stopWaves: readonly (readonly string[])[];
  mutatedNames: readonly string[];
  installedUnits: Map<string, SystemdUnitInstallCheckpoint>;
  writtenMutated: string[];
  finalStartedNames: Set<string>;
  oldProcessStops: Record<string, string>;
  previousStopped: boolean;
  currentSwitched: boolean;
  targetReadyAt: string | null;
  error: unknown;
}): Promise<never> {
  const {
    runtime,
    process,
    activation,
    session,
    stopWaves,
    mutatedNames,
    installedUnits,
    writtenMutated,
    finalStartedNames,
    oldProcessStops,
    previousStopped,
    targetReadyAt,
    error,
  } = input;
  const recoveryErrors: unknown[] = [];
  let restoredPreviousSnapshots: Record<string, ReleaseProcessSnapshot> = {};
  if (input.currentSwitched) {
    try {
      if (!activation.restoreCurrent)
        throw new Error('Release engine supplied no current-link restore capability');
      await activation.restoreCurrent();
    } catch (recoveryError) {
      recoveryErrors.push(recoveryError);
    }
  }
  for (const wave of stopWaves) {
    for (const name of wave) {
      if (!finalStartedNames.has(name)) continue;
      const unit = runtime.processes[name]?.unit;
      if (!unit) continue;
      try {
        await runtime.driver.stop(unit);
        finalStartedNames.delete(name);
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
  }
  try {
    await restorePauseUnitsAndBindings({
      runtime,
      process,
      activation,
      installedUnits,
      writtenMutated,
    });
  } catch (recoveryError) {
    recoveryErrors.push(recoveryError);
  }
  if (previousStopped) {
    try {
      for (const wave of [...stopWaves].reverse()) {
        for (const name of wave) {
          if (!activation.before[name]) continue;
          const unit = runtime.processes[name]?.unit;
          if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
          await startOrRestartUnit(runtime, unit);
        }
      }
      const previousMutated = mutatedNames.filter(
        (name) => activation.before[name] !== undefined,
      );
      restoredPreviousSnapshots = (
        await observeUntilReadable(
          process,
          runtime.processes,
          runtime.driver,
          previousMutated,
        )
      ).snapshots;
      assertExactPrevious(activation, restoredPreviousSnapshots);
    } catch (recoveryError) {
      recoveryErrors.push(recoveryError);
    }
  }
  if (session.pausedServices.size > 0) {
    try {
      await session.resumeAll({ tolerateNotPaused: true });
    } catch (recoveryError) {
      recoveryErrors.push(recoveryError);
      recoveryErrors.push(...(await session.forceResumeRemaining()));
    }
  }
  const servingGeneration = recoveryErrors.length === 0 ? 'previous' : 'unknown';
  throw new ProcessActivationFailure(
    recoveryErrors.length === 0
      ? 'systemd switch-pause handoff failed; previous generation restored'
      : 'systemd switch-pause handoff failed; recovery was incomplete',
    {
      actions: activation.actions,
      after:
        servingGeneration === 'previous'
          ? Object.keys(restoredPreviousSnapshots).length > 0
            ? restoredPreviousSnapshots
            : activation.before
          : {},
      observation: servingGeneration === 'unknown' ? 'unknown' : 'complete',
      servingGeneration,
      interruptionMs: null,
      timeline: {
        targetReadyAt,
        trafficSwitches: [],
        ...(session.records.length > 0 ? { trafficPauses: [...session.records] } : {}),
        oldProcessStops,
      },
    },
    { cause: new AggregateError([error, ...recoveryErrors]) },
  );
}

/**
 * In-place zero-downtime replacement of single-instance roles behind the traffic switch:
 * installs the target units and reloads systemd while the previous units serve, then pauses each
 * service (holding new requests and draining in-flight ones), stops the previous unit, starts the
 * target unit, verifies its exact binding and HTTP readiness through `resume`, and rolls back to
 * the previous unit (lifting the pause) on any failure.
 */
export async function executeSystemdSwitchPause(input: {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  runtime: SystemdRuntime;
  client: TrafficSwitchClient;
  roles: readonly PauseSwitchRole[];
  answersThroughSwitch?: (
    listen: string,
    service: SwitchCanonicalService,
  ) => Promise<boolean>;
}): Promise<ProcessActivationResult> {
  const { process, activation, runtime, client, roles } = input;
  const previousShas = distinctSnapshotShas(
    'Previous process serving set',
    activation.before,
  );
  const targetSha = exactBindingSha(activation);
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
  const session = openSwitchPauseSession(client, roles, {
    onCandidateUnhealthy: (error, { service, slot }) =>
      enrichCandidateUnhealthyError(error, {
        runtime,
        process,
        processName: service.process,
        slot,
        privateEnvironment: activation.privateEnvironment,
      }),
  });
  const installedUnits = new Map<string, SystemdUnitInstallCheckpoint>();
  const writtenMutated: string[] = [];
  const finalStartedNames = new Set<string>();
  const oldProcessStops: Record<string, string> = {};
  let previousStopped = false;
  let currentSwitched = false;
  let targetReadyAt: string | null = null;

  try {
    await migrateOwnedLegacySwitchServices({
      client,
      services: roles.map((role) => role.service),
    });
    const statusBeforePause = await client.status();
    if (!statusBeforePause.stateUnreadable) {
      for (const role of roles) {
        assertNoSwitchServiceCollision({
          status: statusBeforePause,
          service: role.service,
        });
      }
      await backfillOwnedSwitchServiceOwners({
        client,
        services: roles.map((role) => role.service),
        status: statusBeforePause,
      });
    }
    const siblingSnapshot = statusBeforePause.stateUnreadable
      ? []
      : captureSiblingSwitchSnapshot({
          status: statusBeforePause,
          ownServiceNames: new Set(roles.map((role) => role.service.name)),
          ...(roles[0]?.service.owner ? { ownOwner: roles[0].service.owner } : {}),
        });
    /* Units are written and reloaded while the previous processes still serve, before the pause. */
    await writeSystemdUnitsAndBindings(runtime, process, activation, {
      mutated: writtenMutated,
      installedUnits,
    });
    await runtime.driver.commitUnits?.([...installedUnits.values()]);
    await session.pauseAll();
    previousStopped = true;
    for (const wave of stopWaves) {
      for (const name of wave) {
        if (!activation.before[name]) continue;
        const unit = runtime.processes[name]?.unit;
        if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
        await runtime.driver.stop(unit);
      }
    }
    const previousStoppedAt = new Date().toISOString();
    for (const name of mutatedNames) {
      if (activation.before[name] !== undefined)
        oldProcessStops[name] = previousStoppedAt;
    }
    if (mutatedNames.length > 0) await activation.beforeCandidateStart?.(mutatedNames);
    for (const wave of [...stopWaves].reverse()) {
      for (const name of wave) {
        const unit = runtime.processes[name]?.unit;
        if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
        finalStartedNames.add(name);
        await startOrRestartUnit(runtime, unit);
      }
    }
    const readback = await observeUntilReadable(
      process,
      runtime.processes,
      runtime.driver,
      mutatedNames,
    );
    assertExactTarget(activation, readback.snapshots, sameInstance);
    const verified = { ...readback.snapshots };
    for (const releaseProcess of getReleaseProcesses(process.project).filter(
      (one) => activation.bindings[one.name] !== undefined,
    )) {
      const name = releaseProcess.name;
      const binding = activation.bindings[name];
      if (!binding) throw new Error(`Process binding is missing: ${name}`);
      const checked = assertBoundSnapshot(name, verified[name], binding);
      if (checked) verified[name] = checked;
    }
    targetReadyAt = new Date().toISOString();
    if (!activation.sameRelease) {
      await activation.switchCurrent();
      currentSwitched = true;
    }
    await session.resumeAll();
    if (siblingSnapshot.length > 0) {
      assertSiblingSwitchRoutesPreserved({
        before: siblingSnapshot,
        after: await client.status(),
      });
    }
    if (input.answersThroughSwitch) {
      const status = await client.status();
      for (const role of roles) {
        if (
          role.service.healthPath &&
          !(await input.answersThroughSwitch(status.listen, role.service))
        )
          throw new Error(
            `traffic-switch-not-answering: ${role.service.name} did not answer ${role.service.healthPath} through ${status.listen}`,
          );
      }
    }
    return {
      actions: activation.actions,
      after: verified,
      observation: 'complete',
      servingGeneration: 'target',
      interruptionMs: null,
      timeline: {
        targetReadyAt,
        trafficSwitches: [],
        trafficPauses: [...session.records],
        oldProcessStops,
      },
      handoff: {
        mode: 'switch-pause',
        previousShas,
        targetSha,
        states: [
          'old-serving',
          'traffic-paused',
          'old-stopped',
          'target-starting',
          'target-ready',
          'traffic-resumed',
        ],
      },
    };
  } catch (error) {
    return await recoverSystemdSwitchPause({
      runtime,
      process,
      activation,
      session,
      stopWaves,
      mutatedNames,
      installedUnits,
      writtenMutated,
      finalStartedNames,
      oldProcessStops,
      previousStopped,
      currentSwitched,
      targetReadyAt,
      error,
    });
  }
}
