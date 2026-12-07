import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { canonicalJson, isMissing } from '../../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { scopedPortVariableKey } from '../../contract/port-variable.ts';
import type { DeploymentRouteRole, RuntimeRoute } from '../../contract/routing.ts';
import { servedDirectory } from '../../contract/static-site-contract.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { effectiveNginxServers } from '../../node/nginx/nginx-effective-logging.ts';
import { applyDeploymentRoute } from '../../node/route/apply.ts';
import {
  acceptedRouteDomainPolicy,
  type NodeRouteDomainPolicy,
} from '../../node/route/domain-policy.ts';
import {
  createDefaultNginxFragmentDriver,
  type NginxFragmentDriver,
  restoreDeploymentRoute,
} from '../../node/route/driver.ts';
import { foreignConfigFingerprint } from '../../node/route/fingerprint.ts';
import {
  type DeploymentRouteOutcome,
  type NodeRouteOwnership,
  nodeRouteOwnership,
  planDeploymentRoute,
} from '../../node/route/plan.ts';
import {
  type PredecessorServing,
  predecessorLosses,
  readHandWrittenVhost,
} from '../../node/route/predecessor-parity.ts';
import {
  nodeRouteReloadLockFile,
  renderDeploymentRouteFragment,
} from '../../node/route/render.ts';
import { certificatePathsExpectedToChange } from '../../node/route/route-tls.ts';
import type { DeploymentRouteCheckpoint } from '../../node/route/schema.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';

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
  ownership?: NodeRouteOwnership;
  driver?: NginxFragmentDriver;
  stateRoot?: string;
  /** The node profile to read ownership and the nginx executable from. */
  profileFile?: string;
  beforeInstall?: (checkpoint: DeploymentRouteCheckpoint) => Promise<void>;
}

/** The configuration nginx prints on the node whose profile this process reads. */
export async function installedEffectiveConfig(): ReturnType<
  NginxFragmentDriver['effectiveConfig']
> {
  return (await installedRouteSurface()).driver.effectiveConfig();
}

/**
 * What this node owns of the nginx tree, and what it runs nginx with.
 *
 * Both come from the profile, because both are the node's to state. A node with
 * no profile owns no part of the tree, which is a complete answer rather than a
 * silent skip: a node cannot install into a tree it was never given.
 */
export async function installedRouteSurface(profileFile?: string): Promise<{
  ownership: NodeRouteOwnership;
  driver: NginxFragmentDriver;
  stateRoot: string | null;
}> {
  /* No profile file is a node that owns no part of the tree; a profile that cannot be read is not that. */
  const profile = await readHostAppsProfile(profileFile ? { profileFile } : {}).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return {
    ownership: profile
      ? nodeRouteOwnership(profile)
      : { includeRoot: null, exposureAddresses: {} },
    driver: createDefaultNginxFragmentDriver(profile?.routes?.executable),
    /*
     * The reload lock belongs to the same node as the tree being reloaded.
     *
     * Ownership and the executable were read from the profile and the lock was
     * not: it fell straight through to the machine's installed path. A node
     * staged under a root — which is the whole reason a profile can be named at
     * all — therefore owned one tree and serialized against another node's
     * lock, and an unprivileged run failed on a directory it had no business
     * touching. The state root is the profile's when there is a profile.
     */
    stateRoot: profile?.stateRoot ?? null,
  };
}

/** A route of files is served from a deployment's own root; without one there is nothing to name. */
function servingRoot(runtimeRoot: string | undefined): string {
  if (runtimeRoot === undefined)
    throw new Error(
      'static-route-runtime-root-unknown: a route that serves files needs the runtime root of its deployment',
    );
  return runtimeRoot;
}

export async function installActivationRoutes(
  context: ActivationRouteContext,
): Promise<DeploymentRouteOutcome[]> {
  const routes = context.manifest?.routes ?? [];
  if (routes.length === 0 || !context.identity) return [];
  const surface = await installedRouteSurface(context.profileFile);
  const ownership = context.ownership ?? surface.ownership;
  if (!ownership.includeRoot || !ownership.domainPolicies?.length) return [];
  const includeRoot = ownership.includeRoot;
  const driver = context.driver ?? surface.driver;
  const stateRoot =
    context.stateRoot ?? surface.stateRoot ?? hostAppsPlatformPaths({}).stateRoot;
  const identity = context.identity;
  const makePlan = (route: RuntimeRoute) => {
    const upstream = route.upstream === undefined ? null : new URL(route.upstream);
    const issued = route.upstreamPortEnvironmentName
      ? (context.issuedPorts[
          scopedPortVariableKey(route.targetId, route.upstreamPortEnvironmentName)
        ] ?? context.issuedPorts[route.upstreamPortEnvironmentName])
      : undefined;
    const role: DeploymentRouteRole = {
      id: route.id,
      targetId: route.targetId,
      pathPrefix: route.pathPrefix,
      exposure: route.exposure,
      tls: route.tls,
      ...(route.logging ? { logging: route.logging } : {}),
    };
    return planDeploymentRoute({
      identity,
      role,
      binding: {
        domains: [...route.domains],
        listeners: route.listeners.map((one) => ({ ...one })),
        ...(upstream
          ? {
              upstreamPort: Number(issued ?? upstream.port),
              upstreamHost: upstream.hostname,
            }
          : {}),
        ...(route.serving
          ? {
              serving: {
                directory: servedDirectory(
                  servingRoot(context.runtimeRoot),
                  route.serving,
                ),
                cleanUrls: route.serving.cleanUrls,
                immutablePrefixes: [...route.serving.immutablePrefixes],
                ...(route.serving.notFoundPage
                  ? { notFoundPage: route.serving.notFoundPage }
                  : {}),
              },
            }
          : {}),
      },
    });
  };
  const outcomes: DeploymentRouteOutcome[] = [];
  const groups = new Map<string, RuntimeRoute[]>();
  for (const route of routes) {
    if (
      !acceptedRouteDomainPolicy({
        identity,
        domains: route.domains,
        domainPolicies: ownership.domainPolicies,
      })
    )
      continue;
    const key = canonicalJson([...route.domains].sort());
    const group = groups.get(key) ?? [];
    group.push(route);
    groups.set(key, group);
  }
  if (groups.size === 0) return [];
  const domainGroups = new Map<string, string>();
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    for (const domain of first.domains) {
      const previous = domainGroups.get(domain);
      if (previous !== undefined && previous !== key)
        return [
          {
            status: 'refused',
            reason: 'fragment-unverifiable',
            detail: 'Overlapping domain sets cannot be installed as separate vhosts',
            changed: [],
          },
        ];
      domainGroups.set(domain, key);
    }
    const plan = makePlan(first);
    if (plan.kind !== 'route') continue;
    const companions = group
      .slice(1)
      .map(makePlan)
      .filter((one) => one.kind === 'route');
    const policy =
      acceptedRouteDomainPolicy({
        identity,
        domains: first.domains,
        domainPolicies: ownership.domainPolicies,
      }) ?? undefined;
    try {
      renderDeploymentRouteFragment({
        identity,
        role: plan.role,
        binding: plan.binding,
        exposure: plan.exposure,
        bindAddress: ownership.exposureAddresses[plan.exposure] ?? '',
        companions,
        domainPolicy: policy,
        loggingOwnership: ownership.logging,
      });
    } catch (cause) {
      return [
        {
          status: 'refused',
          reason: 'fragment-unverifiable',
          detail: cause instanceof Error ? cause.message : String(cause),
          changed: [],
        },
      ];
    }
  }
  return withKernelFileLock(nodeRouteReloadLockFile(stateRoot), async () => {
    const restoreCompleted = async () => {
      const checkpoints = outcomes
        .flatMap((outcome) =>
          outcome.status === 'installed' ? [outcome.checkpoint] : [],
        )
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
    };
    try {
      for (const group of groups.values()) {
        group.sort((a, b) => a.id.localeCompare(b.id));
        const route = group[0];
        if (!route) continue;
        const plan = makePlan(route);
        if (plan.kind !== 'route') continue;
        const role = plan.role;
        const companions = group
          .slice(1)
          .map(makePlan)
          .filter((one) => one.kind === 'route');
        const effective = await driver.effectiveConfig();
        if (effective.status !== 'ok') {
          outcomes.push({
            status: 'refused',
            reason: 'effective-config-unavailable',
            detail: 'nginx did not produce an effective configuration to fence against.',
            changed: [],
          });
          await restoreCompleted();
          return outcomes;
        }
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
        /*
         * By the files as they are on disk: nginx names a server by the path its include was
         * written with, and an include directory reached through a link or written with a
         * trailing slash is the same directory.
         */
        const onDisk = async (file: string) =>
          driver.canonicalFile ? await driver.canonicalFile(file) : path.resolve(file);
        const ownedRoot = await onDisk(includeRoot);
        let handWritten = false;
        for (const server of effectiveNginxServers(effective.text)) {
          if (!server.domains.some((domain) => route.domains.includes(domain))) continue;
          const inside = path.relative(ownedRoot, await onDisk(server.file));
          if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside))
            handWritten = true;
        }
        /*
         * A route of files that takes a hand-written vhost over keeps what the vhost did, or says
         * what it drops: the same reading `first-host` prints, refused here before a byte changes.
         * Only the vhost that still holds its reviewed bytes is read so; one changed since is
         * refused by the install below for that cause.
         */
        if (
          takeover &&
          handWritten &&
          plan.binding.serving &&
          (await holdsReviewedBytes(driver, takeover))
        ) {
          const losses = await takeoverLosses({
            file: takeover.file,
            effectiveText: effective.text,
            domains: route.domains,
            serving: plan.binding.serving,
            grant,
            routeLogging: role.logging !== undefined,
            nodeSecuritySnippetFile: ownership.logging?.securitySnippetFile ?? null,
            bindAddress: ownership.exposureAddresses[plan.exposure] ?? null,
          });
          if (losses.length > 0) {
            outcomes.push({
              status: 'refused',
              reason: 'predecessor-parity-lost',
              detail: `${takeover.file} does what the node's fragment would not: ${losses.join('; ')}. Run first-host for the entry that keeps it`,
              changed: [],
            });
            await restoreCompleted();
            return outcomes;
          }
        }
        const outcome = await applyDeploymentRoute({
          identity,
          plan,
          companions,
          ownership,
          driver,
          stateRoot,
          ...(takeover && handWritten ? { predecessor: takeover } : {}),
          lock: (action) => action(),
          ...(context.beforeInstall ? { beforeInstall: context.beforeInstall } : {}),
          expectedForeign: foreignConfigFingerprint(
            effective.text,
            includeRoot,
            certificatePathsExpectedToChange(role.tls),
          ),
        });
        outcomes.push(outcome);
        if (outcome.status === 'refused') {
          await restoreCompleted();
          return outcomes;
        }
      }
    } catch (error) {
      try {
        await restoreCompleted();
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          'deployment-route-batch-restore-failed',
        );
      }
      throw error;
    }
    return outcomes;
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

/** What a takeover of a hand-written vhost by a route of files would drop, as `first-host` says it. */
/** Whether the vhost a takeover was reviewed by still holds those bytes. */
async function holdsReviewedBytes(
  driver: NginxFragmentDriver,
  takeover: { file: string; sha256: string },
): Promise<boolean> {
  const file = driver.canonicalFile
    ? await driver.canonicalFile(takeover.file)
    : takeover.file;
  const bytes = await driver.readFragment(file);
  return bytes !== null && sha256Hex(bytes) === takeover.sha256;
}

async function takeoverLosses(input: {
  file: string;
  effectiveText: string;
  domains: readonly string[];
  serving: PredecessorServing;
  grant: NodeRouteDomainPolicy | null;
  routeLogging: boolean;
  nodeSecuritySnippetFile: string | null;
  bindAddress: string | null;
}): Promise<string[]> {
  return predecessorLosses({
    reading: await readHandWrittenVhost({
      file: input.file,
      effectiveText: input.effectiveText,
      domains: input.domains,
      serving: input.serving,
      nodeSecuritySnippetFile: input.nodeSecuritySnippetFile,
    }),
    grant: input.grant,
    routeLogging: input.routeLogging,
    bindAddress: input.bindAddress,
  });
}
