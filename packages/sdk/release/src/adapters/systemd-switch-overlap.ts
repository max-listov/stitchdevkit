import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { barePortEnvironmentName } from '../contract/port-variable.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import { exactEnvironment } from '../runtime/generation-read.ts';
import { managedLogNamespace } from '../supervisor/systemd-boot-binding.ts';
import { standbyBindingName } from '../supervisor/systemd-standby-names.ts';
import type { TrafficSwitchClient } from '../traffic-switch/client.ts';
import {
  assertNoSwitchServiceCollision,
  backfillOwnedSwitchServiceOwners,
  migrateOwnedLegacySwitchServices,
} from '../traffic-switch/service-migration.ts';
import {
  observeSystemdStandbyUnits,
  type SystemdTargetBindingHandoffContext,
  systemdHandoffLifecycle,
} from './systemd-handoff.ts';
import type {
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
} from './systemd-host-driver.ts';
import { observeAll } from './systemd-observation.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';
import {
  enrichCandidateUnhealthyError,
  type OnCandidateUnhealthy,
} from './systemd-switch-diagnostics.ts';
import { openSwitchPauseSession } from './systemd-switch-pause-session.ts';
import type { OverlapSwitchRole, PauseSwitchRole } from './systemd-switch-roles.ts';
import {
  type SwitchCanonicalService,
  type SwitchTrafficMove,
  switchTrafficCapabilities,
} from './systemd-switch-traffic.ts';

/**
 * Whether a standby unit still holds a lingering process or live systemd job from a prior
 * interrupted activation, so a plain `systemctl start` would be a no-op or race the old binding.
 */
function isLingeringStandbyUnit(observation: SystemdUnitObservation): boolean {
  if (observation.pid > 0) return true;
  if (observation.state === 'active' || observation.state === 'activating') return true;
  return (
    observation.activeState === 'active' ||
    observation.activeState === 'activating' ||
    observation.activeState === 'reloading' ||
    observation.activeState === 'deactivating'
  );
}

/**
 * Run a dual-slot overlap handoff (plus any co-deployed single-instance pause roles) through the
 * node's traffic switch. Captures standby journal cursors before starting each standby unit so a
 * `candidate-unhealthy` failure attaches redacted logs before `cleanupCandidate` stops it.
 *
 * A single-instance role is paused only around its own stop, start and readiness
 * (`SystemdPauseWindow`): the units are written and reloaded before the pause, the overlap roles
 * stop before it and start after it, and it is resumed before overlap roles move back to canonical
 * (and before overlap traffic is restored on rollback), so overlap health checks or draining
 * requests calling a single-instance role through the switch never deadlock on a held pause.
 */
export async function runOverlapSwitchHandoff(input: {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  runtime: SystemdRuntime;
  client: TrafficSwitchClient;
  overlapRoles: readonly OverlapSwitchRole[];
  pauseRoles: readonly PauseSwitchRole[];
  answersThroughSwitch?: (
    listen: string,
    service: SwitchCanonicalService,
  ) => Promise<boolean>;
  moves: SwitchTrafficMove[];
}): Promise<ProcessActivationResult> {
  const {
    process,
    activation,
    runtime,
    client,
    overlapRoles,
    pauseRoles,
    answersThroughSwitch,
    moves,
  } = input;
  const canonicalReleaseSha = async (
    context: SystemdTargetBindingHandoffContext,
    service: SwitchCanonicalService,
  ) => {
    const observed = await observeAll(context.process, runtime.processes, runtime.driver);
    return observed.snapshots[service.process]?.releaseSha ?? null;
  };
  const standbyCursors = new Map<string, string>();
  const onCandidateUnhealthy: OnCandidateUnhealthy = (error, { service, slot }) =>
    enrichCandidateUnhealthyError(error, {
      runtime,
      process,
      processName: service.process,
      slot,
      ...(slot === 'standby' && standbyCursors.get(service.process)
        ? { journalCursor: standbyCursors.get(service.process) }
        : {}),
      privateEnvironment: activation.privateEnvironment,
    });
  const traffic = switchTrafficCapabilities<SystemdTargetBindingHandoffContext>({
    client,
    services: overlapRoles.map((role) => role.service),
    ...(pauseRoles.length > 0
      ? { excludeSiblingNames: new Set(pauseRoles.map((role) => role.service.name)) }
      : {}),
    canonicalReleaseSha,
    onCandidateUnhealthy,
    ...(answersThroughSwitch ? { answersThroughSwitch } : {}),
  });
  const pauseSession =
    pauseRoles.length > 0
      ? openSwitchPauseSession(client, pauseRoles, { onCandidateUnhealthy })
      : null;
  const pausedProcesses =
    pauseRoles.length > 0
      ? new Set(pauseRoles.map((role) => role.service.process))
      : undefined;
  const installed = new Map<string, SystemdUnitInstallCheckpoint>();
  const started = new Set<string>();
  const standbyPorts = Object.assign(
    {},
    ...overlapRoles.map((role) => role.standbyPorts),
  );
  const standbyUnits = Object.fromEntries(
    overlapRoles.map((role) => [role.service.process, role.standbyUnit]),
  );
  const pauseGenerationMatches = async (
    context: SystemdTargetBindingHandoffContext,
    generation: 'previous' | 'candidate' | 'final',
  ): Promise<boolean> => {
    if (pauseRoles.length === 0) return true;
    const status = await client.status();
    if (status.stateUnreadable) return false;
    for (const role of pauseRoles) {
      const found = status.services.find((one) => one.name === role.service.name);
      if (!found) return false;
      /* While the overlap roles serve from standby, a paused role restarts in place under its pause. */
      if (generation === 'candidate' && found.state === 'paused') continue;
      if (found.state !== 'running') return false;
      const sha = await canonicalReleaseSha(context, role.service);
      if (
        generation === 'candidate' &&
        (sha === null ||
          (sha !== context.targetSha && !context.previousShas.includes(sha)))
      )
        return false;
      if (generation === 'final' && sha !== context.targetSha) return false;
      if (
        generation === 'previous' &&
        (sha === null || !context.previousShas.includes(sha))
      )
        return false;
    }
    return true;
  };
  try {
    if (pauseRoles.length > 0) {
      await migrateOwnedLegacySwitchServices({
        client,
        services: pauseRoles.map((role) => role.service),
      });
      const pauseStatus = await client.status();
      if (!pauseStatus.stateUnreadable) {
        for (const role of pauseRoles) {
          assertNoSwitchServiceCollision({
            status: pauseStatus,
            service: role.service,
          });
        }
        await backfillOwnedSwitchServiceOwners({
          client,
          services: pauseRoles.map((role) => role.service),
          status: pauseStatus,
        });
      }
    }
    await traffic.prepare();
    return await systemdHandoffLifecycle({
      async startCandidate(context) {
        const { driver } = runtime;
        if (!driver.installUnit || !driver.restoreUnit)
          throw new Error('Systemd driver cannot install the standby units of a handoff');
        for (const role of overlapRoles) {
          const name = role.service.process;
          const binding = context.activation.bindings[name];
          if (!binding) throw new Error(`Systemd process binding is missing: ${name}`);
          installed.set(
            name,
            await driver.installUnit(
              context.process,
              role.standbyUnit,
              role.standbySha256,
            ),
          );
          const environment = await exactEnvironment(context.process, name, binding);
          for (const [key, port] of Object.entries(role.standbyPorts))
            environment[barePortEnvironmentName(key)] = port;
          await driver.writeBinding(
            context.process,
            standbyBindingName(name),
            environment,
          );
          if (isLingeringStandbyUnit(await driver.observe(role.standbyUnit))) {
            await driver.stop(role.standbyUnit);
          }
          const processBinding = runtime.processes[name];
          if (processBinding?.boot?.logLifecycle && driver.captureJournalCursor) {
            const cursor = await driver
              .captureJournalCursor(
                processBinding.unit,
                managedLogNamespace(processBinding.unit),
              )
              // tolerates: diagnostic cursor capture failure; the standby unit still starts and inspect command remains available.
              .catch(() => '');
            if (cursor) standbyCursors.set(name, cursor);
          }
          started.add(name);
          if (driver.start) await driver.start(role.standbyUnit);
          else await driver.restart(role.standbyUnit);
        }
      },
      inspectCandidate: (context) =>
        observeSystemdStandbyUnits({
          context,
          standbyUnits,
          standbyPorts,
          ...(pausedProcesses ? { pausedProcesses } : {}),
        }),
      /* The switch's deploy/resume checks the health path before traffic reaches a target. */
      async assertCandidateReady() {},
      switchTrafficToCandidate: (context) => traffic.switchTrafficToCandidate(context),
      async observeTraffic(context) {
        const overlapGeneration = await traffic.observeTraffic(context);
        if (!pauseSession || overlapGeneration === 'unknown') return overlapGeneration;
        return (await pauseGenerationMatches(context, overlapGeneration))
          ? overlapGeneration
          : 'unknown';
      },
      async assertServing(context, generation) {
        await traffic.assertServing(context, generation);
        if (pauseSession && !(await pauseGenerationMatches(context, generation)))
          throw new Error(
            `traffic-switch-pause-state-mismatch: single-instance roles did not match expected ${generation} state`,
          );
      },
      async assertFinalReady() {},
      switchTrafficToFinal: (context) => traffic.switchTrafficToFinal(context),
      async restoreTraffic(context) {
        const errors: unknown[] = [];
        if (pauseSession && pauseSession.pausedServices.size > 0) {
          try {
            await pauseSession.resumeAll({ tolerateNotPaused: true });
          } catch (error) {
            errors.push(error);
            errors.push(...(await pauseSession.forceResumeRemaining()));
          }
        }
        try {
          await traffic.restoreTraffic(context);
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(
            errors,
            'Failed to restore traffic switch state for all roles',
          );
      },
      switchedServices: (generation) =>
        traffic.moves
          .filter((move) => move.generation === generation)
          .map(({ service, target, previous, drain }) => ({
            service,
            target,
            previous,
            drain,
          })),
      ...(pauseSession && pausedProcesses
        ? {
            pausedServices: () => pauseSession.records,
            pauseWindow: {
              processes: pausedProcesses,
              hold: () => pauseSession.pauseAll(),
              release: () => pauseSession.resumeAll(),
            },
          }
        : {}),
      async cleanupCandidate() {
        const errors: unknown[] = [];
        for (const role of [...overlapRoles].reverse()) {
          const name = role.service.process;
          if (started.delete(name)) {
            try {
              await runtime.driver.stop(role.standbyUnit);
            } catch (error) {
              errors.push(error);
            }
          }
          const checkpoint = installed.get(name);
          if (checkpoint && runtime.driver.restoreUnit) {
            try {
              await runtime.driver.restoreUnit(checkpoint);
              installed.delete(name);
            } catch (error) {
              errors.push(error);
            }
          }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(
            errors,
            'One or more standby candidate units failed to clean up',
          );
      },
    })(process, activation, runtime);
  } finally {
    if (pauseSession && pauseSession.pausedServices.size > 0) {
      await pauseSession.forceResumeRemaining();
    }
    moves.push(...traffic.moves);
  }
}
