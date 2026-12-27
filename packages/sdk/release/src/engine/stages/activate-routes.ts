import type { ReleaseRouteUpstreams } from '../../contract/adapters.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import type { RuntimeRoute } from '../../contract/routing.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { foreignServerFiles } from '../../node/nginx/foreign-servers.ts';
import { applyDeploymentRoute } from '../../node/route/apply.ts';
import { acceptedRouteDomainPolicy } from '../../node/route/domain-policy.ts';
import {
  type NginxFragmentDriver,
  restoreDeploymentRoute,
} from '../../node/route/driver.ts';
import { foreignConfigFingerprint } from '../../node/route/fingerprint.ts';
import { routeCertificateFiles } from '../../node/route/issued-certificate.ts';
import type {
  DeploymentRouteOutcome,
  NodeRouteOwnership,
} from '../../node/route/plan.ts';
import { nodeRouteReloadLockFile } from '../../node/route/render.ts';
import { certificatePathsExpectedToChange } from '../../node/route/route-tls.ts';
import type { DeploymentRouteCheckpoint } from '../../node/route/schema.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import { operatorLine } from '../command-output.ts';
import {
  type ActivationRoutePlan,
  activationRoutePlanner,
  groupActivationRoutes,
  ungrantedRouteNotices,
} from './activation-route-plan.ts';
import { installedRouteSurface } from './activation-route-surface.ts';
import { takeoverParityRefusal } from './activation-route-takeover.ts';

/**
 * The route becomes part of the release, not a thing somebody does afterwards.
 *
 * Rendering, fencing and installing a fragment existed and were reachable only
 * from tests, so "the route is part of the release transaction" described a
 * library. Here it is on the canonical activation path: the fragment goes in
 * only once the processes are serving, which closes the window an operator sees
 * from outside — a route pointing at the new revision while the process is
 * still the old one.
 *
 * A node that declares no include root owns no part of the nginx tree and this
 * does nothing at all. That is not a silent skip: a node cannot install into a
 * tree it was never given, and saying so is the same refusal as everywhere else.
 */
interface ActivationRouteContext {
  identity: ReleaseObservationIdentity | null;
  /*
   * Only the routes are needed, and a project without a runtime manifest has
   * none: no manifest is a complete state, not a missing one.
   */
  manifest: { routes: readonly RuntimeRoute[] } | null;
  /**
   * The ports this node issued, by declared name.
   *
   * A map rather than one number, because listening is a property of a role and
   * an application has several: two HTTP roles are two routes onto two
   * reservations. A single `reservedPort` could only ever describe the first of
   * them, and in practice described none — it was passed as `null`, so every
   * fragment was rendered from the declared URL and the registry's ownership of
   * the port meant nothing at all.
   */
  issuedPorts: Readonly<Record<string, string>>;
  /** The runtime root of the deployment: a route of files serves the release its link names. */
  runtimeRoot?: string;
  /** The routes the supervisor moves itself and the address the front proxy sends them to. */
  upstreams?: ReleaseRouteUpstreams;
  ownership?: NodeRouteOwnership;
  driver?: NginxFragmentDriver;
  stateRoot?: string;
  /** The node profile to read ownership and the nginx executable from. */
  profileFile?: string;
  beforeInstall?: (checkpoint: DeploymentRouteCheckpoint) => Promise<void>;
}

export async function installActivationRoutes(
  context: ActivationRouteContext,
): Promise<DeploymentRouteOutcome[]> {
  const routes = context.manifest?.routes ?? [];
  if (routes.length === 0 || !context.identity) return [];
  const surface = await installedRouteSurface(context.profileFile);
  const ownership = context.ownership ?? surface.ownership;
  for (const notice of ungrantedRouteNotices({
    names: routes.map((route) => route.domains),
    identity: context.identity,
    ownership,
  }))
    operatorLine(`→ ${notice}`);
  if (!ownership.includeRoot || !ownership.domainPolicies?.length) return [];
  const includeRoot = ownership.includeRoot;
  const driver = context.driver ?? surface.driver;
  const stateRoot =
    context.stateRoot ?? surface.stateRoot ?? hostAppsPlatformPaths({}).stateRoot;
  const identity = context.identity;
  const plan = activationRoutePlanner({
    identity,
    issuedPorts: context.issuedPorts,
    nodeOwnsRouteLogs: ownership.logging !== undefined,
    ...(context.runtimeRoot !== undefined ? { runtimeRoot: context.runtimeRoot } : {}),
    ...(context.upstreams ? { upstreams: context.upstreams } : {}),
  });
  const grouped = groupActivationRoutes({ routes, identity, ownership, plan });
  if ('refused' in grouped) return [grouped.refused];
  if (grouped.groups.size === 0) return [];
  return withKernelFileLock(nodeRouteReloadLockFile(stateRoot), () =>
    installRouteGroups({
      groups: grouped.groups.values(),
      identity,
      ownership,
      includeRoot,
      driver,
      stateRoot,
      plan,
      ...(context.beforeInstall ? { beforeInstall: context.beforeInstall } : {}),
    }),
  );
}

interface RouteGroupInstall {
  identity: ReleaseObservationIdentity;
  ownership: NodeRouteOwnership;
  includeRoot: string;
  driver: NginxFragmentDriver;
  stateRoot: string;
  plan: (route: RuntimeRoute) => ActivationRoutePlan;
  beforeInstall?: (checkpoint: DeploymentRouteCheckpoint) => Promise<void>;
}

/**
 * Put back, newest first, every fragment this batch installed, then test and reload once.
 *
 * A batch is one publication: a refusal of its third vhost takes back the first two, so nginx
 * never serves half of a release's routes.
 */
async function restoreInstalled(
  driver: NginxFragmentDriver,
  outcomes: readonly DeploymentRouteOutcome[],
): Promise<void> {
  const checkpoints = outcomes
    .flatMap((outcome) => (outcome.status === 'installed' ? [outcome.checkpoint] : []))
    .reverse();
  if (checkpoints.length === 0) return;
  for (const checkpoint of checkpoints)
    await restoreDeploymentRoute({
      driver,
      checkpoint,
      reload: false,
      lock: (action) => action(),
    });
  const verdict = await driver.test();
  if (!verdict.ok)
    throw new Error(`deployment-route-restore-unverifiable: ${verdict.message}`);
  await driver.reload();
}

/** Each vhost in turn under the reload lock; the first refusal ends the batch and takes it back. */
async function installRouteGroups(
  input: RouteGroupInstall & { groups: Iterable<RuntimeRoute[]> },
): Promise<DeploymentRouteOutcome[]> {
  const outcomes: DeploymentRouteOutcome[] = [];
  try {
    for (const group of input.groups) {
      const outcome = await installRouteGroup(input, group);
      if (outcome === null) continue;
      outcomes.push(outcome);
      if (outcome.status === 'refused') {
        await restoreInstalled(input.driver, outcomes);
        return outcomes;
      }
    }
  } catch (error) {
    try {
      await restoreInstalled(input.driver, outcomes);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        'deployment-route-batch-restore-failed',
      );
    }
    throw error;
  }
  return outcomes;
}

/** One vhost: fenced against the effective configuration, its takeover judged, then installed. */
async function installRouteGroup(
  input: RouteGroupInstall,
  group: RuntimeRoute[],
): Promise<DeploymentRouteOutcome | null> {
  const { identity, ownership, driver } = input;
  group.sort((a, b) => a.id.localeCompare(b.id));
  const route = group[0];
  if (!route) return null;
  const plan = input.plan(route);
  if (plan.kind !== 'route') return null;
  const role = plan.role;
  const companions = group
    .slice(1)
    .map(input.plan)
    .filter((one) => one.kind === 'route');
  const effective = await driver.effectiveConfig();
  if (effective.status !== 'ok')
    return {
      status: 'refused',
      reason: 'effective-config-unavailable',
      detail: 'nginx did not produce an effective configuration to fence against.',
      changed: [],
    };
  /*
   * A server for these names outside the node's include directory is somebody's own
   * vhost. The node replaces it only when its grant for the domain names that file and
   * the bytes that were reviewed; otherwise the installation below refuses by name.
   */
  const grant = acceptedRouteDomainPolicy({
    identity,
    domains: route.domains,
    domainPolicies: ownership.domainPolicies,
  });
  const takeover = grant?.predecessor;
  const handWritten =
    (
      await foreignServerFiles({
        driver,
        includeRoot: input.includeRoot,
        effectiveText: effective.text,
        domains: route.domains,
      })
    ).length > 0;
  if (takeover && handWritten && plan.binding.serving) {
    const refused = await takeoverParityRefusal({
      driver,
      takeover,
      effectiveText: effective.text,
      domains: route.domains,
      serving: plan.binding.serving,
      grant,
      routeLogging: role.logging !== undefined,
      nodeSecuritySnippetFile: ownership.logging?.securitySnippetFile ?? null,
      bindAddress: ownership.exposureAddresses[plan.exposure] ?? null,
    });
    if (refused) return refused;
  }
  return applyDeploymentRoute({
    identity,
    plan,
    companions,
    ownership,
    driver,
    stateRoot: input.stateRoot,
    ...(takeover && handWritten ? { predecessor: takeover } : {}),
    lock: (action) => action(),
    ...(input.beforeInstall ? { beforeInstall: input.beforeInstall } : {}),
    expectedForeign: foreignConfigFingerprint(
      effective.text,
      input.includeRoot,
      certificatePathsExpectedToChange(
        routeCertificateFiles(role.tls, plan.binding.domains),
      ),
    ),
  });
}

/**
 * Put back exactly the nginx bytes a failed activation replaced.
 *
 * The rollback path used to *skip* route installation entirely — the condition
 * that guards it is `!automaticRecovery`, and automatic recovery is precisely
 * the caller that passes it — so processes returned to the previous revision
 * while the fragment stayed as the failed candidate wrote it. From outside that
 * reads as a working rollback: the operator command shows the previous SHA and
 * live processes, and traffic goes to the route of a dead candidate.
 *
 * Skipping was not arbitrary. Re-deriving the previous release's routes means
 * re-parsing a retained manifest with the candidate's schema, which is the
 * reinterpretation the recovery path forbids. So this restores recorded bytes
 * instead of deriving anything: they are bytes this node wrote, and putting
 * them back asserts nothing about a contract it may no longer understand.
 */
export async function restoreActivationRoutes(input: {
  checkpoints: readonly DeploymentRouteCheckpoint[];
  driver?: NginxFragmentDriver;
  profileFile?: string;
  stateRoot?: string;
}): Promise<void> {
  if (input.checkpoints.length === 0) return;
  const surface = await installedRouteSurface(input.profileFile);
  const driver = input.driver ?? surface.driver;
  const stateRoot =
    input.stateRoot ??
    input.checkpoints.find((one) => one.registry)?.registry?.stateRoot ??
    surface.stateRoot ??
    hostAppsPlatformPaths({}).stateRoot;
  await withKernelFileLock(nodeRouteReloadLockFile(stateRoot), async () => {
    /* Written first, reloaded once: a reload per fragment publishes intermediates. */
    for (const checkpoint of [...input.checkpoints].reverse()) {
      await restoreDeploymentRoute({
        driver,
        checkpoint,
        reload: false,
        lock: (action) => action(),
      });
    }
    const verdict = await driver.test();
    if (!verdict.ok) {
      throw new Error(
        `deployment-route-restore-unverifiable: the previous fragments do not pass nginx -t: ${verdict.message}`,
      );
    }
    await driver.reload();
  });
}

/** What an operator reads when activation refused to publish a route. */
export function describeActivationRouteRefusal(outcome: DeploymentRouteOutcome): string {
  if (outcome.status !== 'refused') return '';
  return `deployment-route-refused: ${outcome.reason}: ${outcome.detail}${
    outcome.changed.length > 0 ? `\n  ${outcome.changed.join('\n  ')}` : ''
  }`;
}
