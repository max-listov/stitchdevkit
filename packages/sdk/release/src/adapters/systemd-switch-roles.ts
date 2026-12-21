import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type DeclaredBootProbe,
  isRoleHttpBootProbe,
  normalizeManagedBootProbe,
} from '../contract/boot-probe.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { scopedPortVariableKey } from '../contract/port-variable.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../contract/runtime-manifest.ts';
import {
  type ResolvedSingleInstance,
  resolveSingleInstance,
} from '../contract/single-instance.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { createStandbySystemdUnits } from '../supervisor/systemd-standby-units.ts';
import {
  TRAFFIC_SWITCH_MAX_PAUSE_MS,
  type TrafficSwitchServiceOwner,
} from '../traffic-switch/contract.ts';
import {
  legacyUnscopedSwitchServiceName,
  switchOwnerOf,
  switchServiceName,
} from '../traffic-switch/service-name.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';
import type {
  SwitchCanonicalService,
  SwitchTrafficService,
} from './systemd-switch-traffic.ts';

/** Why a release cannot move a role through the switch, said before anything starts. */
interface SwitchRoleRefusal {
  code:
    | 'traffic-switch-needs-deployment'
    | 'traffic-switch-route-port-ambiguous'
    | 'traffic-switch-readiness-missing'
    | 'traffic-switch-role-without-route'
    | 'traffic-switch-standby-port-missing'
    | 'traffic-switch-route-port-differs'
    | 'traffic-switch-pause-exceeds-ceiling';
  detail: string;
}

/** A route that runs a process, as the declaration or the sealed manifest names it. */
type SwitchedRoute = Pick<
  ProductionRuntimeManifest['routes'][number],
  'id' | 'targetId' | 'upstreamPortEnvironmentName'
>;

/** What the switch needs of a routed role that the project states: its route, process, port name and readiness. */
interface SwitchRoleDeclaration {
  routeId: string;
  targetId: string;
  service: string;
  legacyService: string;
  owner: TrafficSwitchServiceOwner;
  process: string;
  /** The name of the port the route is behind. */
  variable: string;
  healthPath: string;
  healthTimeoutMs: number;
  drainTimeoutMs: number | undefined;
  singleInstance: ResolvedSingleInstance | null;
}

/** Process names of `project` served by at least one declared route of a systemd target. */
function routedSystemdProcessNames(
  project: Pick<
    RepositoryReleaseProject,
    'runtimeManifest' | 'processSupervisor' | 'processes'
  >,
  runtime?: Pick<SystemdRuntime, 'processes'>,
): string[] {
  const manifest = project.runtimeManifest;
  if (!manifest?.routes || manifest.routes.length === 0) return [];
  const bindings =
    runtime?.processes ??
    (project.processSupervisor.runtimeBindings?.kind === 'systemd'
      ? project.processSupervisor.runtimeBindings.processes
      : undefined);
  if (!bindings) return [];
  const found = new Set<string>();
  for (const route of manifest.routes) {
    const target = manifest.targets.find((one) => one.id === route.targetId);
    if (target?.kind !== 'systemd') continue;
    const processName = Object.entries(bindings).find(
      ([, binding]) => binding.unit === target.unit,
    )?.[0];
    if (processName) found.add(processName);
  }
  return [...found].sort();
}

/** Whether `project` declares at least one systemd process served by an HTTP route. */
export function hasRoutedSystemdRoles(
  project: Pick<ReleaseProject, 'runtimeManifest' | 'processSupervisor' | 'processes'>,
  runtime?: Pick<SystemdRuntime, 'processes'>,
): boolean {
  return routedSystemdProcessNames(project, runtime).length > 0;
}

/** Whether `project` declares at least one routed dual-slot systemd process needing a standby port. */
export function hasOverlapRoutedSystemdRoles(
  project: Pick<ReleaseProject, 'runtimeManifest' | 'processSupervisor' | 'processes'>,
  runtime?: Pick<SystemdRuntime, 'processes'>,
): boolean {
  const routed = routedSystemdProcessNames(project, runtime);
  return routed.some((name) => {
    const declaredProcess = project.processes.find((one) => one.name === name);
    return declaredProcess?.singleInstance === undefined;
  });
}

/**
 * The roles the switch serves, from what the project declares: every route of a systemd target
 * that runs a process (of `mutated`, when named), with the port name it reads and the HTTP
 * readiness the switch checks before it moves traffic. A role that cannot be moved, and a mutated
 * process no route serves, is the refusal a release would end with.
 */
export function switchRoleDeclarations(input: {
  project: Pick<
    RepositoryReleaseProject,
    'id' | 'deployment' | 'observation' | 'processes'
  >;
  routes: readonly SwitchedRoute[];
  targets: ProductionRuntimeManifest['targets'];
  runtime: Pick<SystemdRuntime, 'processes'>;
  mutated: readonly string[] | null;
  maxPauseCeilingMs?: number;
}): { roles: SwitchRoleDeclaration[]; refusal: SwitchRoleRefusal | null } {
  const roles: SwitchRoleDeclaration[] = [];
  const pauseCeilingMs = input.maxPauseCeilingMs ?? TRAFFIC_SWITCH_MAX_PAUSE_MS;
  const identity = resolveReleaseObservationIdentity(input.project);
  if (!identity)
    return {
      roles,
      refusal: {
        code: 'traffic-switch-needs-deployment',
        detail: 'a role behind the switch is named by its deployment',
      },
    };
  for (const route of input.routes) {
    const target = input.targets.find((one) => one.id === route.targetId);
    if (target?.kind !== 'systemd') continue;
    const processName = Object.entries(input.runtime.processes).find(
      ([, binding]) => binding.unit === target.unit,
    )?.[0];
    if (!processName || (input.mutated !== null && !input.mutated.includes(processName)))
      continue;
    const processDecl = input.project.processes.find((one) => one.name === processName);
    const singleInstance = resolveSingleInstance(processDecl?.singleInstance);
    if (singleInstance && singleInstance.maxPauseMs > pauseCeilingMs)
      return {
        roles,
        refusal: {
          code: 'traffic-switch-pause-exceeds-ceiling',
          detail: `${processName} declares maxPauseMs ${singleInstance.maxPauseMs} ms, which exceeds the traffic switch pause ceiling of ${pauseCeilingMs} ms`,
        },
      };
    /* The port the route is behind: the name it carries, or the one port its role reads. */
    const portEnv = processDecl?.portEnv ?? [];
    const variable =
      route.upstreamPortEnvironmentName ??
      (portEnv.length === 1 ? portEnv[0] : undefined);
    if (variable === undefined)
      return {
        roles,
        refusal: {
          code: 'traffic-switch-route-port-ambiguous',
          detail: `${processName} reads ${portEnv.length === 0 ? 'no port' : `the ports ${portEnv.join(', ')}`}, and route ${route.id} names none of them`,
        },
      };
    const binding = input.runtime.processes[processName];
    const sealedProbe = target.operator?.boot?.probe;
    const bindingProbe = binding?.boot?.probe;
    const readiness =
      (sealedProbe !== undefined ? readinessInfo(sealedProbe) : null) ??
      (bindingProbe !== undefined ? readinessInfo(bindingProbe) : null);
    if (readiness === null)
      return {
        roles,
        refusal: {
          code: 'traffic-switch-readiness-missing',
          detail: `${processName} declares no HTTP readiness, and the switch moves traffic only to a target that answers it`,
        },
      };
    roles.push({
      routeId: route.id,
      targetId: route.targetId,
      service: switchServiceName(identity, route.id),
      legacyService: legacyUnscopedSwitchServiceName(identity, route.id),
      owner: switchOwnerOf(identity),
      process: processName,
      variable,
      healthPath: readiness.path,
      healthTimeoutMs: readiness.timeoutMs,
      drainTimeoutMs: binding?.boot?.stopTimeoutMs,
      singleInstance,
    });
  }
  const served = new Set(roles.map((role) => role.process));
  const unserved = (input.mutated ?? []).filter((name) => !served.has(name));
  if (unserved.length > 0)
    return {
      roles,
      refusal: {
        code: 'traffic-switch-role-without-route',
        detail: `${unserved.join(', ')} ${unserved.length === 1 ? 'is' : 'are'} not served through the switch, so a zero-downtime release has nowhere to run ${unserved.length === 1 ? 'its' : 'their'} candidate beside the previous one`,
      },
    };
  return { roles, refusal: null };
}

/** A dual-slot role the switch overlaps through a standby unit during a release. */
export interface OverlapSwitchRole {
  mode: 'overlap';
  /** The route of the runtime manifest the service carries. */
  routeId: string;
  service: SwitchTrafficService;
  /** The standby ports keyed as the node issued them, to lay over the issued ports. */
  standbyPorts: Readonly<Record<string, string>>;
  standbyUnit: string;
  standbySha256: string;
}

/** A single-instance role the switch holds under pause while its canonical unit restarts in place. */
export interface PauseSwitchRole {
  mode: 'pause';
  /** The route of the runtime manifest the service carries. */
  routeId: string;
  service: SwitchCanonicalService;
  maxPauseMs: number;
}

/** A role the switch serves during a release: overlapped via standby or held under pause. */
export type SwitchRole = OverlapSwitchRole | PauseSwitchRole;

function issuedFor(
  ports: Readonly<Record<string, string>> | undefined,
  targetId: string,
  variable: string,
): { key: string; port: string } | null {
  for (const key of [scopedPortVariableKey(targetId, variable), variable]) {
    const port = ports?.[key];
    if (port !== undefined) return { key, port };
  }
  return null;
}

const refuse = (refusal: SwitchRoleRefusal): never => {
  throw new Error(`${refusal.code}: ${refusal.detail}`);
};

/**
 * The roles of the candidate release the switch serves, read from its sealed manifest: each with
 * the deployment's port its route names, which is where the front proxy, the node's route registry
 * and `apps doctor` all expect it, and the standby port the node issued beside it.
 */
export async function switchRolesOf(
  context: ReleaseProcessContext,
  runtime: SystemdRuntime,
  mutated: readonly string[] | null,
  options?: { maxPauseCeilingMs?: number },
): Promise<SwitchRole[]> {
  const manifest = ProductionRuntimeManifestSchema.parse(
    JSON.parse(
      await readFile(
        path.join(context.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
        'utf8',
      ),
    ),
  );
  const routed = manifest.routes.filter((route) => route.upstream !== undefined);
  const declared = switchRoleDeclarations({
    project: context.project,
    routes: routed,
    targets: manifest.targets,
    runtime,
    mutated,
    ...(options?.maxPauseCeilingMs !== undefined
      ? { maxPauseCeilingMs: options.maxPauseCeilingMs }
      : {}),
  });
  if (declared.refusal) refuse(declared.refusal);
  const standbyUnits = new Map(
    createStandbySystemdUnits({
      project: context.project,
      releaseSha: context.sha,
      issuedPorts: context.issuedPorts,
      standbyPorts: context.issuedStandbyPorts,
    }).map((unit) => [unit.processName, unit]),
  );
  return declared.roles.map((role): SwitchRole => {
    const route = routed.find((one) => one.id === role.routeId);
    const upstream = new URL(route?.upstream ?? '');
    const issued = issuedFor(context.issuedPorts, role.targetId, role.variable);
    /*
     * The manifest's port is the one every reader of the node holds the route to. A port the node
     * issued under another number would have the switch move the route somewhere the front proxy,
     * the route registry and the doctor do not look, so it is refused rather than followed.
     */
    if (issued && issued.port !== upstream.port)
      refuse({
        code: 'traffic-switch-route-port-differs',
        detail: `route ${role.routeId} is sealed on port ${upstream.port} and the node issued ${role.variable} port ${issued.port}; release again so the manifest names the port the role listens on`,
      });
    const baseService: SwitchCanonicalService = {
      name: role.service,
      legacyName: role.legacyService,
      owner: role.owner,
      process: role.process,
      host: upstream.hostname,
      canonicalPort: Number(upstream.port),
      hosts: route?.domains ?? [],
      pathPrefix: route?.pathPrefix ?? '/',
      healthPath: role.healthPath,
      healthTimeoutMs: role.healthTimeoutMs,
      ...(role.drainTimeoutMs !== undefined
        ? { drainTimeoutMs: role.drainTimeoutMs }
        : {}),
    };
    if (role.singleInstance !== null) {
      return {
        mode: 'pause',
        routeId: role.routeId,
        service: baseService,
        maxPauseMs: role.singleInstance.maxPauseMs,
      };
    }
    const standby = issuedFor(context.issuedStandbyPorts, role.targetId, role.variable);
    const unit = standbyUnits.get(role.process);
    if (!standby || !unit)
      refuse({
        code: 'traffic-switch-standby-port-missing',
        detail: `${role.process} has no standby port beside ${role.variable}; the node issues one when the role is placed behind its switch`,
      });
    return {
      mode: 'overlap',
      routeId: role.routeId,
      service: {
        ...baseService,
        standbyPort: Number(standby?.port),
      },
      standbyPorts: standby ? { [standby.key]: standby.port } : {},
      standbyUnit: unit?.unit ?? '',
      standbySha256: unit?.sha256 ?? '',
    };
  });
}

/**
 * The path and timeout a role answers its HTTP readiness on, which the switch checks a target
 * with: a role's own path as declared, or the path of an addressed URL; null for a readiness
 * that is not HTTP.
 */
function readinessInfo(
  probe: DeclaredBootProbe | { url: string; timeoutMs: number },
): { path: string; timeoutMs: number } | null {
  if (isRoleHttpBootProbe(probe)) return { path: probe.path, timeoutMs: probe.timeoutMs };
  const readiness = normalizeManagedBootProbe(probe);
  return readiness.kind === 'http'
    ? { path: new URL(readiness.url).pathname, timeoutMs: readiness.timeoutMs }
    : null;
}
