import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { barePortEnvironmentName } from '../contract/port-variable.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import { exactEnvironment } from '../runtime/generation-read.ts';
import { standbyBindingName } from '../supervisor/systemd-standby-names.ts';
import {
  type TrafficSwitchClient,
  trafficSwitchClient,
} from '../traffic-switch/client.ts';
import {
  observeNodeTrafficSwitch,
  trafficSwitchInstallAction,
} from '../traffic-switch/node-answer.ts';
import { readTrafficSwitchNodePolicy } from '../traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../traffic-switch/node-layout.ts';
import {
  observeSystemdStandbyUnits,
  type SystemdTargetBindingHandoffContext,
  systemdHandoffLifecycle,
} from './systemd-handoff.ts';
import type { SystemdUnitInstallCheckpoint } from './systemd-host-driver.ts';
import { observeAll } from './systemd-observation.ts';
import type { SystemdRuntime, SystemdTargetBindingHandoff } from './systemd-runtime.ts';
import { explainSwitchTraffic } from './systemd-switch-explain.ts';
import { executeSystemdSwitchPause } from './systemd-switch-pause.ts';
import {
  createDisruptiveSwitchPause,
  openSwitchPauseSession,
} from './systemd-switch-pause-session.ts';
import {
  hasOverlapRoutedSystemdRoles,
  hasRoutedSystemdRoles,
  type OverlapSwitchRole,
  type PauseSwitchRole,
  switchRolesOf,
} from './systemd-switch-roles.ts';
import {
  assertRoutedThroughSwitch,
  type InstalledNodeRoutes,
  installedNodeRoutes,
  routesThroughSwitch,
} from './systemd-switch-routed.ts';
import {
  type SwitchCanonicalService,
  type SwitchTrafficMove,
  settleSwitchServicesOnCanonical,
  switchTrafficCapabilities,
} from './systemd-switch-traffic.ts';

/**
 * The switch this node declares, answering on its control socket, or a refusal that names what to
 * do: a release through the switch never installs it, it requires it.
 */
export async function nodeTrafficSwitch(
  layout: TrafficSwitchNodeLayout = trafficSwitchNodeLayout(),
): Promise<TrafficSwitchClient> {
  const observed = await observeNodeTrafficSwitch(layout);
  if (observed.status === 'undeclared')
    throw new Error(
      `traffic-switch-not-installed: this node declares no traffic switch, and a zero-downtime release moves its routes through it; ${trafficSwitchInstallAction(layout)}`,
    );
  if (observed.status === 'silent')
    throw new Error(
      `traffic-switch-not-installed: the declared switch does not answer on ${observed.detail}; ${trafficSwitchInstallAction(layout)}`,
    );
  return trafficSwitchClient({ socketPath: layout.controlSocket });
}

/** What a switch handoff hands the release as its evidence of where the traffic went. */
export interface SwitchTargetBindingHandoff {
  handoff: SystemdTargetBindingHandoff;
  /** Every move of every handoff this value ran, in order. */
  readonly moves: readonly SwitchTrafficMove[];
}

async function runOverlapSwitchHandoff(input: {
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
  const traffic = switchTrafficCapabilities<SystemdTargetBindingHandoffContext>({
    client,
    services: overlapRoles.map((role) => role.service),
    canonicalReleaseSha,
    ...(answersThroughSwitch ? { answersThroughSwitch } : {}),
  });
  const pauseSession =
    pauseRoles.length > 0 ? openSwitchPauseSession(client, pauseRoles) : null;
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
      if (generation === 'candidate') {
        if (found.state !== 'paused') return false;
        continue;
      }
      if (found.state !== 'running') return false;
      const sha = await canonicalReleaseSha(context, role.service);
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
      async switchTrafficToCandidate(context) {
        await traffic.switchTrafficToCandidate(context);
        if (pauseSession) await pauseSession.pauseAll();
      },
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
      async switchTrafficToFinal(context) {
        await traffic.switchTrafficToFinal(context);
        if (pauseSession) await pauseSession.resumeAll();
      },
      async restoreTraffic(context) {
        const errors: unknown[] = [];
        try {
          await traffic.restoreTraffic(context);
        } catch (error) {
          errors.push(error);
        }
        if (pauseSession && pauseSession.pausedServices.size > 0) {
          try {
            await pauseSession.resumeAll({ tolerateNotPaused: true });
          } catch (error) {
            errors.push(error);
            errors.push(...(await pauseSession.forceResumeRemaining()));
          }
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
      ...(pauseSession ? { pausedServices: () => pauseSession.records } : {}),
      ...(pausedProcesses ? { deferredCandidateProcesses: pausedProcesses } : {}),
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
    moves.push(...traffic.moves);
  }
}

/**
 * Internal traffic-switch handoff wired automatically by `createSystemdSupervisor`.
 *
 * Dual-slot roles overlap through a standby unit on a standby port; single-instance roles pause
 * incoming requests at the traffic switch while their canonical unit restarts in place, verify
 * readiness through `resume`, and roll back cleanly on failure without leaving a pause stuck.
 */
export function createSwitchTargetBindingHandoff(
  input: {
    /** The switch to move traffic through; the one this node declares and runs when absent. */
    client?: TrafficSwitchClient;
    /** Where the node's switch is; the node's own layout when absent. */
    layout?: TrafficSwitchNodeLayout;
    /** Where the node's front proxy sends each route; the node's own route registry when absent. */
    installedRoutes?: InstalledNodeRoutes;
    /** Maximum pause ceiling enforced against `singleInstance.maxPauseMs`. */
    maxPauseCeilingMs?: number;
    /** One request through the switch to a service's health path; true when it answered 2xx. */
    answersThroughSwitch?(
      listen: string,
      service: SwitchCanonicalService,
    ): Promise<boolean>;
  } = {},
): SwitchTargetBindingHandoff {
  const moves: SwitchTrafficMove[] = [];
  const ceilingOptions =
    input.maxPauseCeilingMs !== undefined
      ? { maxPauseCeilingMs: input.maxPauseCeilingMs }
      : undefined;
  const resolve = async (
    process: ReleaseProcessContext,
    actions: ReleaseProcessActivationInput['actions'],
    runtime: SystemdRuntime,
  ) => {
    const mutated = Object.entries(actions)
      .filter(([, action]) => action !== 'skip')
      .map(([name]) => name)
      .sort();
    const client = input.client ?? (await nodeTrafficSwitch(input.layout));
    const roles = await switchRolesOf(process, runtime, mutated, ceilingOptions);
    await assertRoutedThroughSwitch({
      client,
      roles,
      process,
      installed: input.installedRoutes ?? installedNodeRoutes,
    });
    return { client, roles };
  };
  const run = async (
    process: ReleaseProcessContext,
    activation: ReleaseProcessActivationInput,
    runtime: SystemdRuntime,
  ): Promise<ProcessActivationResult> => {
    const { client, roles } = await resolve(process, activation.actions, runtime);
    const overlapRoles = roles.filter(
      (role): role is OverlapSwitchRole => role.mode === 'overlap',
    );
    const pauseRoles = roles.filter(
      (role): role is PauseSwitchRole => role.mode === 'pause',
    );
    if (overlapRoles.length === 0 && pauseRoles.length > 0) {
      return await executeSystemdSwitchPause({
        process,
        activation,
        runtime,
        client,
        roles: pauseRoles,
        ...(input.answersThroughSwitch
          ? { answersThroughSwitch: input.answersThroughSwitch }
          : {}),
      });
    }
    return await runOverlapSwitchHandoff({
      process,
      activation,
      runtime,
      client,
      overlapRoles,
      pauseRoles,
      ...(input.answersThroughSwitch
        ? { answersThroughSwitch: input.answersThroughSwitch }
        : {}),
      moves,
    });
  };
  const declares = async () =>
    input.client !== undefined ||
    (await readTrafficSwitchNodePolicy(
      (input.layout ?? trafficSwitchNodeLayout()).policyFile,
    )) !== null;
  const resolveDisruptive = async (
    process: ReleaseProcessContext,
    runtime: SystemdRuntime,
  ) => {
    if (!hasRoutedSystemdRoles(process.project, runtime)) return null;
    if (!(await declares())) return null;
    const roles = await switchRolesOf(process, runtime, null, ceilingOptions);
    if (roles.length === 0) return null;
    const client = input.client ?? (await nodeTrafficSwitch(input.layout));
    return { client, roles };
  };
  const declared: Pick<
    SystemdTargetBindingHandoff,
    'standbyPorts' | 'preflight' | 'routeUpstreams' | 'explain' | 'prepareDisruptivePause'
  > = {
    async standbyPorts(project, runtime) {
      if (project && !hasOverlapRoutedSystemdRoles(project, runtime)) return false;
      return await declares();
    },
    explain: async (project, runtime, node) =>
      explainSwitchTraffic({
        project,
        runtime,
        ...(node ? { node } : {}),
        ...(ceilingOptions ?? {}),
      }),
    async preflight(process, activation, runtime) {
      if (activation.targetBindingStrategy === 'zero-downtime') {
        await resolve(process, activation.actions, runtime);
        return;
      }
      /*
       * A release that restarts its processes puts its routes behind the switch once they run
       * (`routeUpstreams`): the roles must be routable and the switch must answer before anything
       * restarts, or the release learns it only after its processes stopped.
       */
      await resolveDisruptive(process, runtime);
    },
    async routeUpstreams(process, runtime) {
      const target = await resolveDisruptive(process, runtime);
      if (!target) return null;
      const settled = await settleSwitchServicesOnCanonical({
        client: target.client,
        services: target.roles.map((role) => role.service),
      });
      moves.push(...settled.moves);
      return {
        listen: settled.listen,
        routes: target.roles.map((role) => role.routeId),
      };
    },
    async prepareDisruptivePause(process, activation, runtime) {
      const target = await resolveDisruptive(process, runtime);
      if (!target) return null;
      const pauseRoles = target.roles.filter(
        (role): role is PauseSwitchRole =>
          role.mode === 'pause' && activation.actions[role.service.process] !== 'skip',
      );
      if (pauseRoles.length === 0) return null;
      const status = await target.client.status();
      if (status.stateUnreadable)
        throw new Error(
          `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
        );
      const through = await routesThroughSwitch({
        identity: resolveReleaseObservationIdentity(process.project),
        listen: status.listen,
        installed: input.installedRoutes ?? installedNodeRoutes,
        nodeProfileFile: process.nodeProfileFile,
      });
      const activePauseRoles = pauseRoles.filter(
        (role) =>
          through.has(role.routeId) &&
          status.services.some((service) => service.name === role.service.name),
      );
      if (activePauseRoles.length === 0) return null;
      return createDisruptiveSwitchPause(target.client, activePauseRoles);
    },
  };
  const handoff: SystemdTargetBindingHandoff = Object.assign(run, declared);
  return { handoff, moves };
}
