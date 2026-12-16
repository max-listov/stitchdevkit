import type { RepositoryReleaseProject } from '../contract/project.ts';
import { resolveSingleInstance } from '../contract/single-instance.ts';
import type { TrafficSwitchingExplanation } from '../contract/traffic-switching.ts';
import {
  DEPLOYMENT_TRAFFIC_READ_V2,
  type NodeTrafficAnswer,
} from '../deployment/deployment-traffic.ts';
import { trafficSwitchInstallAction } from '../traffic-switch/node-answer.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';
import { switchRoleDeclarations } from './systemd-switch-roles.ts';
import {
  describeRoutesOutsideSwitch,
  onlyVhostLeft,
  type RoutesOutsideSwitch,
} from './systemd-switch-routed.ts';

/**
 * What the next release of `project` will do with its routes' traffic, said from the same facts the
 * release reads. The project's half is what it declares: the roles behind a route, their
 * single-instance pause policy, their readiness, its strategy. The node's half is what the node
 * answered (`explain --node`, `apps deployment-traffic`): whether it declares a switch, whether
 * the switch answers, and which routes the routes it installed send through it. Without the node's
 * answer the explanation says what the declaration decides and that the rest is the node's
 * (`decided-by-node`). A zero-downtime release is explained as one that changes every role, since
 * which roles the next release changes is known only when it is built.
 */
export function explainSwitchTraffic(input: {
  project: RepositoryReleaseProject;
  runtime: Pick<SystemdRuntime, 'processes'>;
  node?: NodeTrafficAnswer;
  maxPauseCeilingMs?: number;
}): TrafficSwitchingExplanation {
  const strategy = input.project.processActivation?.targetBindingStrategy ?? 'disruptive';
  const zeroDowntime = strategy === 'zero-downtime';
  const declaration = input.project.runtimeManifest;
  const declared = switchRoleDeclarations({
    project: input.project,
    routes: declaration?.routes ?? [],
    targets: declaration?.targets ?? [],
    runtime: input.runtime,
    mutated: zeroDowntime ? Object.keys(input.runtime.processes).sort() : null,
    ...(input.maxPauseCeilingMs !== undefined
      ? { maxPauseCeilingMs: input.maxPauseCeilingMs }
      : {}),
  });
  const routedUnits = new Set(
    (declaration?.routes ?? []).flatMap((route) => {
      const target = (declaration?.targets ?? []).find(
        (one) => one.id === route.targetId,
      );
      return target?.kind === 'systemd' ? [target.unit] : [];
    }),
  );
  const roles: TrafficSwitchingExplanation['roles'] = Object.keys(input.runtime.processes)
    .sort()
    .map((processName): TrafficSwitchingExplanation['roles'][number] => {
      const unit = input.runtime.processes[processName]?.unit;
      const routed = unit !== undefined && routedUnits.has(unit);
      const processDecl = input.project.processes.find((one) => one.name === processName);
      const single = resolveSingleInstance(processDecl?.singleInstance);
      if (!routed) {
        return {
          process: processName,
          singleInstance: single !== null,
          mode: 'unrouted',
          ...(single ? { maxPauseMs: single.maxPauseMs } : {}),
        };
      }
      return single
        ? {
            process: processName,
            singleInstance: true,
            mode: 'pause',
            maxPauseMs: single.maxPauseMs,
          }
        : {
            process: processName,
            singleInstance: false,
            mode: 'overlap',
          };
    });
  const read = input.node?.status === 'answered' ? input.node.read : null;
  const node = nodeOf(input.node);
  const through =
    read?.routesThroughSwitch === null || read === null
      ? null
      : new Set(read.routesThroughSwitch);
  const routes = declared.roles.map((role) => ({
    route: role.routeId,
    process: role.process,
    service: role.service,
    throughSwitch: through === null ? null : through.has(role.routeId),
  }));
  const said = (
    release: TrafficSwitchingExplanation['release'],
    refusal: TrafficSwitchingExplanation['refusal'] = null,
    detail?: string,
  ): TrafficSwitchingExplanation => ({
    strategy,
    node,
    routes,
    roles,
    release,
    refusal,
    ...(detail === undefined ? {} : { detail }),
  });
  /* A node older than the v2 read cannot say; it runs the signed release the advice names. */
  const devBuild = read?.schema === DEPLOYMENT_TRAFFIC_READ_V2 ? read.devBuild : false;
  const notInstalled = (detail: string) =>
    said('refused', {
      code: 'traffic-switch-not-installed',
      detail: `${detail}; ${trafficSwitchInstallAction(undefined, { devBuild })}`,
    });
  if (node.status === 'not-asked' || read === null)
    return declared.refusal ? said('refused', declared.refusal) : said('decided-by-node');
  if (node.status === 'unavailable' && node.reason === 'switch-undeclared')
    return zeroDowntime
      ? notInstalled(
          'this node declares no traffic switch, and a zero-downtime release moves its routes through it',
        )
      : said('restarts-direct');
  if (node.status === 'unavailable')
    return notInstalled(`the declared switch does not answer on ${node.detail}`);
  if (declared.refusal) return said('refused', declared.refusal);
  if (routes.length === 0) return said('restarts-direct');
  const behind = routes.every((route) => route.throughSwitch);
  const hasPause = roles.some((role) => role.mode === 'pause');
  const hasOverlap = roles.some((role) => role.mode === 'overlap');
  const routeWriters =
    read.schema === DEPLOYMENT_TRAFFIC_READ_V2 ? read.routeWriters : undefined;
  const hasNodeRouteGrants =
    read.schema === DEPLOYMENT_TRAFFIC_READ_V2 ? read.hasNodeRouteGrants : undefined;
  const isProjectOwned = (routeId: string): boolean => {
    if (routeWriters !== undefined && Object.hasOwn(routeWriters, routeId)) {
      return routeWriters[routeId] === 'project';
    }
    return hasNodeRouteGrants === false;
  };
  if (zeroDowntime) {
    if (behind)
      return said(
        hasPause && !hasOverlap ? 'pauses-through-switch' : 'moves-through-switch',
      );
    const missing = routes.filter((route) => !route.throughSwitch);
    const projectRoutes = missing.filter((route) => isProjectOwned(route.route));
    const held = new Set(read.switch.status === 'answering' ? read.switch.services : []);
    const outside: RoutesOutsideSwitch = {
      listen: node.listen,
      nodeManaged: missing
        .filter((route) => !isProjectOwned(route.route))
        .map((route) => route.route),
      projectOwned: projectRoutes.map((route) => route.route),
      projectServices: projectRoutes.map((route) => route.service),
      projectServicesHeld:
        projectRoutes.length > 0 &&
        projectRoutes.every((route) => held.has(route.service)),
    };
    const detail = describeRoutesOutsideSwitch(outside);
    if (onlyVhostLeft(outside))
      return said('refused', { code: 'traffic-switch-routes-not-behind-switch', detail });
    return said(
      outside.nodeManaged.length === 0 ? 'restarts-direct' : 'puts-routes-behind-switch',
      null,
      detail,
    );
  }
  if (!behind) {
    const missing = routes.filter((route) => !route.throughSwitch);
    return said(
      missing.every((route) => isProjectOwned(route.route))
        ? 'restarts-direct'
        : 'puts-routes-behind-switch',
    );
  }
  return said(hasPause ? 'pauses-through-switch' : 'restarts-behind-switch');
}

/** The node's switch as the explanation names it: answering, or unavailable with the reason. */
function nodeOf(
  answer: NodeTrafficAnswer | undefined,
): TrafficSwitchingExplanation['node'] {
  if (answer === undefined) return { status: 'not-asked', ask: 'explain --node' };
  if (answer.status === 'unavailable')
    return { status: 'unavailable', reason: answer.reason, detail: answer.detail };
  const observed = answer.read.switch;
  if (observed.status === 'answering')
    return { status: 'answering', listen: observed.listen, version: observed.version };
  if (observed.status === 'silent')
    return {
      status: 'unavailable',
      reason: 'switch-not-answering',
      detail: observed.detail,
    };
  return {
    status: 'unavailable',
    reason: 'switch-undeclared',
    detail: 'this node declares no traffic switch',
  };
}
