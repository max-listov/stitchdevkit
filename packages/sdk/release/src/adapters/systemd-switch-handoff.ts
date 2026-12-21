import path from 'node:path';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import {
  type TrafficSwitchClient,
  trafficSwitchClient,
} from '../traffic-switch/client.ts';
import {
  nodeTrafficSwitchInstallAction,
  observeNodeTrafficSwitch,
} from '../traffic-switch/node-answer.ts';
import { readTrafficSwitchNodePolicy } from '../traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../traffic-switch/node-layout.ts';
import type { EffectiveNginxReader } from '../traffic-switch/node-nginx-routes.ts';
import {
  assertNoSwitchServiceCollision,
  backfillOwnedSwitchServiceOwners,
  migrateOwnedLegacySwitchServices,
} from '../traffic-switch/service-migration.ts';
import type { SystemdRuntime, SystemdTargetBindingHandoff } from './systemd-runtime.ts';
import { enrichCandidateUnhealthyError } from './systemd-switch-diagnostics.ts';
import { explainSwitchTraffic } from './systemd-switch-explain.ts';
import { runOverlapSwitchHandoff } from './systemd-switch-overlap.ts';
import { executeSystemdSwitchPause } from './systemd-switch-pause.ts';
import { createDisruptiveSwitchPause } from './systemd-switch-pause-session.ts';
import {
  hasOverlapRoutedSystemdRoles,
  hasRoutedSystemdRoles,
  type OverlapSwitchRole,
  type PauseSwitchRole,
  switchRolesOf,
} from './systemd-switch-roles.ts';
import {
  assertRoutedThroughSwitch,
  describeRoutesOutsideSwitch,
  type InstalledNodeRoutes,
  installedNodeRoutes,
  onlyVhostLeft,
  resolveSwitchRouteNginxOptions,
  routesOutsideSwitch,
  routesThroughSwitch,
  switchRoleNginxRoutes,
} from './systemd-switch-routed.ts';
import {
  type SwitchCanonicalService,
  type SwitchTrafficMove,
  settleSwitchServicesOnCanonical,
} from './systemd-switch-traffic.ts';

/**
 * The switch this node declares, answering on its control socket, or a refusal that names what to
 * do: a release through the switch never installs it, it requires it.
 */
async function nodeTrafficSwitch(
  layout: TrafficSwitchNodeLayout = trafficSwitchNodeLayout(),
): Promise<TrafficSwitchClient> {
  const observed = await observeNodeTrafficSwitch(layout);
  if (observed.status === 'undeclared' || observed.status === 'silent') {
    const action = await nodeTrafficSwitchInstallAction(layout);
    if (observed.status === 'undeclared') {
      throw new Error(
        `traffic-switch-not-installed: this node declares no traffic switch, and a zero-downtime release moves its routes through it; ${action}`,
      );
    }
    throw new Error(
      `traffic-switch-not-installed: the declared switch does not answer on ${observed.detail}; ${action}`,
    );
  }
  return trafficSwitchClient({ socketPath: layout.controlSocket });
}

/** What a switch handoff hands the release as its evidence of where the traffic went. */
interface SwitchTargetBindingHandoff {
  handoff: SystemdTargetBindingHandoff;
  /** Every move of every handoff this value ran, in order. */
  readonly moves: readonly SwitchTrafficMove[];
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
    /** Effective nginx reader for ungranted project-owned routes; defaults to the node's driver when `installedRoutes` is absent. */
    effectiveNginx?: EffectiveNginxReader;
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
    const nginxOptions = await resolveSwitchRouteNginxOptions({
      nodeProfileFile: process.nodeProfileFile,
      usesDefaultInstalled: input.installedRoutes === undefined,
      ...(input.effectiveNginx ? { effectiveNginx: input.effectiveNginx } : {}),
    });
    await assertRoutedThroughSwitch({
      client,
      roles,
      process,
      installed: input.installedRoutes ?? installedNodeRoutes,
      ...nginxOptions,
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
  const preflightSwitchCollisions = async (
    client: TrafficSwitchClient,
    roles: readonly (OverlapSwitchRole | PauseSwitchRole)[],
    process: ReleaseProcessContext,
  ) => {
    if (roles.length === 0) return;
    const status = await client.status();
    if (status.stateUnreadable) return;
    let catalog: Awaited<ReturnType<typeof readHostAppsCatalog>> | null = null;
    if (process.nodeProfileFile !== undefined || input.installedRoutes === undefined) {
      try {
        const surface = await installedRouteSurface(process.nodeProfileFile);
        const stateRoot = surface.stateRoot ?? hostAppsPlatformPaths({}).stateRoot;
        catalog = await readHostAppsCatalog(path.join(stateRoot, 'catalog.json'));
      } catch {
        // tolerates: absent or unreadable catalog in isolated tests; direct switch-state collision checks still run.
        catalog = null;
      }
    }
    for (const role of roles) {
      assertNoSwitchServiceCollision({
        status,
        service: role.service,
        catalog,
        allowMigratableLegacy: true,
      });
    }
  };
  const declared: Pick<
    SystemdTargetBindingHandoff,
    | 'standbyPorts'
    | 'preflight'
    | 'routesBypassSwitch'
    | 'routeUpstreams'
    | 'explain'
    | 'prepareDisruptivePause'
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
    async routesBypassSwitch(process, runtime) {
      if (!hasRoutedSystemdRoles(process.project, runtime)) return null;
      if (!(await declares())) return null;
      let client = input.client;
      if (client === undefined) {
        const layout = input.layout ?? trafficSwitchNodeLayout();
        /* A switch that does not answer is the zero-downtime release's own refusal to make. */
        if ((await observeNodeTrafficSwitch(layout)).status !== 'answering') return null;
        client = trafficSwitchClient({ socketPath: layout.controlSocket });
      }
      const roles = await switchRolesOf(process, runtime, null, ceilingOptions);
      const outside = await routesOutsideSwitch({
        client,
        roles,
        process,
        installed: input.installedRoutes ?? installedNodeRoutes,
        ...(await resolveSwitchRouteNginxOptions({
          nodeProfileFile: process.nodeProfileFile,
          usesDefaultInstalled: input.installedRoutes === undefined,
          ...(input.effectiveNginx ? { effectiveNginx: input.effectiveNginx } : {}),
        })),
      });
      return outside === null || onlyVhostLeft(outside)
        ? null
        : describeRoutesOutsideSwitch(outside);
    },
    async preflight(process, activation, runtime) {
      if (activation.targetBindingStrategy === 'zero-downtime') {
        const { client, roles } = await resolve(process, activation.actions, runtime);
        await preflightSwitchCollisions(client, roles, process);
        return;
      }
      /*
       * A release that restarts its processes puts its routes behind the switch once they run
       * (`routeUpstreams`): the roles must be routable and the switch must answer before anything
       * restarts, or the release learns it only after its processes stopped.
       */
      const target = await resolveDisruptive(process, runtime);
      if (target) await preflightSwitchCollisions(target.client, target.roles, process);
    },
    async routeUpstreams(process, runtime) {
      const target = await resolveDisruptive(process, runtime);
      if (!target) return null;
      const settled = await settleSwitchServicesOnCanonical({
        client: target.client,
        services: target.roles.map((role) => role.service),
        onCandidateUnhealthy: (error, { service, slot }) =>
          enrichCandidateUnhealthyError(error, {
            runtime,
            process,
            processName: service.process,
            slot,
          }),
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
      const nginxOptions = await resolveSwitchRouteNginxOptions({
        nodeProfileFile: process.nodeProfileFile,
        usesDefaultInstalled: input.installedRoutes === undefined,
        ...(input.effectiveNginx ? { effectiveNginx: input.effectiveNginx } : {}),
      });
      const through = await routesThroughSwitch({
        identity: resolveReleaseObservationIdentity(process.project),
        listen: status.listen,
        installed: input.installedRoutes ?? installedNodeRoutes,
        nodeProfileFile: process.nodeProfileFile,
        routes: switchRoleNginxRoutes(pauseRoles),
        includeRoot: nginxOptions.includeRoot,
        ...(nginxOptions.domainPolicies
          ? { domainPolicies: nginxOptions.domainPolicies }
          : {}),
        ...(nginxOptions.effectiveNginx
          ? { effectiveNginx: nginxOptions.effectiveNginx }
          : {}),
      });
      const throughPauseRoles = pauseRoles.filter((role) => through.has(role.routeId));
      await migrateOwnedLegacySwitchServices({
        client: target.client,
        services: throughPauseRoles.map((role) => role.service),
      });
      const freshStatus =
        throughPauseRoles.length > 0 ? await target.client.status() : status;
      const activePauseRoles = throughPauseRoles.filter((role) =>
        freshStatus.services.some((service) => service.name === role.service.name),
      );
      if (activePauseRoles.length === 0) return null;
      for (const role of activePauseRoles) {
        assertNoSwitchServiceCollision({
          status: freshStatus,
          service: role.service,
        });
      }
      await backfillOwnedSwitchServiceOwners({
        client: target.client,
        services: activePauseRoles.map((role) => role.service),
        status: freshStatus,
      });
      return createDisruptiveSwitchPause(target.client, activePauseRoles, {
        onCandidateUnhealthy: (error, { service, slot }) =>
          enrichCandidateUnhealthyError(error, {
            runtime,
            process,
            processName: service.process,
            slot,
          }),
      });
    },
  };
  const handoff: SystemdTargetBindingHandoff = Object.assign(run, declared);
  return { handoff, moves };
}
