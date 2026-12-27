import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import type { RouteExposure } from '../contract/routing.ts';
import { staticServingOf } from '../contract/static-site.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import {
  auditFirstHostRuntimeLayout,
  formatLegacyRuntimeLayoutConflict,
} from '../node/first-host-runtime-layout.ts';
import { foreignServerFiles } from '../node/nginx/foreign-servers.ts';
import { acceptedRouteDomainPolicy } from '../node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../node/route/driver.ts';
import type { NodeRouteOwnership } from '../node/route/plan.ts';
import {
  predecessorLosses,
  proposedDomainPolicyEntry,
  readHandWrittenVhost,
} from '../node/route/predecessor-parity.ts';
import { resolveRouteExposure } from '../node/route/render.ts';
import { readProductReleaseRegistry } from '../product/product-release-registry.ts';
import { gitVersionCheck } from '../system/git-version.ts';

/**
 * Whether a node is ready for the first release of a site, asked of the node itself.
 *
 * A first release used to learn each of these one refusal at a time, each after its own gates
 * and build: no repository to receive the commit, no grant for the name, a hand-written server
 * still answering for it. Here they are read in one pass, before anything is built, and every
 * one that is missing comes with the command or the profile entry that supplies it.
 */
const StaticSiteHostCheckSchema = z.strictObject({
  id: z.enum([
    'package-manager',
    'peer-dependencies',
    'scripts',
    'gate-declaration',
    'ignored-artifacts',
    'git-lfs',
    'git-version',
    'release-tree',
    'node-tools',
    'repository',
    'runtime-root',
    'served-directory',
    'domain-grant',
    'route-logging',
    'product-release-registry',
  ]),
  status: z.enum(['ready', 'missing', 'conflicting']),
  detail: z.string().min(1),
  /** What to run or write on the node; `null` when nothing is needed. */
  remediation: z.string().min(1).nullable(),
});
export type StaticSiteHostCheck = z.infer<typeof StaticSiteHostCheckSchema>;

export const StaticSiteHostReadinessSchema = z.strictObject({
  schema: z.literal('static-site-host-readiness/v1'),
  siteId: z.string().min(1),
  status: z.enum(['ready', 'missing', 'conflicting']),
  checkedAt: UtcInstantSchema,
  checks: z.array(StaticSiteHostCheckSchema).min(1),
});
export type StaticSiteHostReadiness = z.infer<typeof StaticSiteHostReadinessSchema>;

/** What of the node's route surface the inspection reads: its ownership and nginx's own view. */
export interface SiteRouteSurface {
  ownership: NodeRouteOwnership;
  driver: Pick<NginxFragmentDriver, 'effectiveConfig' | 'canonicalFile'>;
}

async function repositoryCheck(repositoryRoot: string): Promise<StaticSiteHostCheck> {
  const create = `git init --bare --initial-branch=main ${repositoryRoot}`;
  const present = await orNullWhenAbsent(() => lstat(repositoryRoot));
  if (present === null)
    return {
      id: 'repository',
      status: 'missing',
      detail: `${repositoryRoot} does not exist: a release fetches its commit into this repository`,
      remediation: create,
    };
  const bare = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--is-bare-repository'],
    cwd: repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  return bare.exitCode === 0 && bare.stdout === 'true'
    ? {
        id: 'repository',
        status: 'ready',
        detail: `${repositoryRoot} is a bare repository`,
        remediation: null,
      }
    : {
        id: 'repository',
        status: 'conflicting',
        detail: `${repositoryRoot} exists and is not a bare repository`,
        remediation: `Move it away, then: ${create}`,
      };
}

async function runtimeRootCheck(runtimeRoot: string): Promise<StaticSiteHostCheck> {
  const present = await orNullWhenAbsent(() => stat(runtimeRoot));
  if (present === null)
    return {
      id: 'runtime-root',
      status: 'missing',
      detail: `${runtimeRoot} does not exist: releases and their state are kept under it`,
      remediation: `install -d -m 755 ${runtimeRoot}`,
    };
  // tolerates: any refusal of the question is the answer "this account cannot write here".
  const writable = await access(runtimeRoot, constants.W_OK).then(
    () => true,
    () => false,
  );
  if (!present.isDirectory() || !writable) {
    return {
      id: 'runtime-root',
      status: 'conflicting',
      detail: `${runtimeRoot} is not a directory this account can write to`,
      remediation: `chown "$(id -un)" ${runtimeRoot}`,
    };
  }
  const audit = await auditFirstHostRuntimeLayout(runtimeRoot);
  if (audit.issues.length > 0) {
    const conflict = formatLegacyRuntimeLayoutConflict(runtimeRoot, audit.issues);
    return {
      id: 'runtime-root',
      status: 'conflicting',
      detail: conflict.detail,
      remediation: conflict.remediation,
    };
  }
  return {
    id: 'runtime-root',
    status: 'ready',
    detail: `${runtimeRoot} is a directory this account writes to`,
    remediation: null,
  };
}

/**
 * The server reads the site as its own account, not as the one that releases: every directory
 * above the runtime root must let others pass, or each page answers 403 after a release that
 * succeeded. The runtime root itself is the deployment's barrier, which lets the server across
 * because the deployment names it among its readers (`deploymentReaders`).
 */
async function servedDirectoryCheck(runtimeRoot: string): Promise<StaticSiteHostCheck> {
  const closed: string[] = [];
  for (
    let directory = path.dirname(path.resolve(runtimeRoot));
    directory !== path.dirname(directory);
    directory = path.dirname(directory)
  ) {
    const metadata = await orNullWhenAbsent(() => stat(directory));
    if (metadata !== null && (metadata.mode & 0o001) === 0) closed.push(directory);
  }
  return closed.length === 0
    ? {
        id: 'served-directory',
        status: 'ready',
        detail: `every directory down to ${runtimeRoot} lets the server's account pass`,
        remediation: null,
      }
    : {
        id: 'served-directory',
        status: 'conflicting',
        detail: `the server's account cannot pass ${closed.join(', ')}, so it cannot read the site`,
        remediation: `chmod o+x ${closed.join(' ')}`,
      };
}

/** The route of the site declares the node's logging, and with it the node's guard against scanners. */
function routeDeclaresLogging(project: ReleaseProject): boolean {
  return (project.runtimeManifest?.routes ?? []).some(
    (route) => route.logging !== undefined,
  );
}

/**
 * The node writes the logs of a route and guards it against scanners when the route asks it to;
 * a site on a node that declares that ownership and does not ask goes without both.
 */
function routeLoggingCheck(
  project: ReleaseProject,
  ownership: NodeRouteOwnership,
): StaticSiteHostCheck {
  if (!ownership.logging)
    return {
      id: 'route-logging',
      status: 'ready',
      detail: 'this node owns no route logs, so the site declares none',
      remediation: null,
    };
  return routeDeclaresLogging(project)
    ? {
        id: 'route-logging',
        status: 'ready',
        detail: `the route of the site is logged by the node and guarded with ${ownership.logging.securitySnippetFile}`,
        remediation: null,
      }
    : {
        id: 'route-logging',
        status: 'missing',
        detail: `this node logs the routes it writes and guards them against scanners (${ownership.logging.securitySnippetFile}), and the site's route asks for neither`,
        remediation:
          "Declare in the site declaration: route: { logging: { owner: 'node-owned', ordinary: { errorLevel: 'warn' }, security: 'node-owned' } }",
      };
}

/** Where a node with no fragments of its own is advised to keep them: beside a packaged nginx. */
const SUGGESTED_FRAGMENT_DIRECTORY = '/etc/nginx/stitchdevkit-routes';
/** The address of a private network is known to its owner alone. */
const SUGGESTED_ADDRESSES: Record<RouteExposure, string> = {
  public: '0.0.0.0',
  tailnet: '<the address of this node in the private network>',
  localhost: '127.0.0.1',
};

async function domainGrantCheck(input: {
  project: ReleaseProject;
  domains: readonly string[];
  surface: SiteRouteSurface;
  profileFile: string;
}): Promise<StaticSiteHostCheck> {
  const identity = resolveReleaseObservationIdentity(input.project);
  if (identity === null)
    throw new Error(
      'site-observation-undeclared: a route is granted to a deployment by its identity, and this project declares none',
    );
  const names = input.domains.join(', ');
  const { ownership } = input.surface;
  const exposure = resolveRouteExposure({
    environment: identity.environment,
    declared: input.project.runtimeManifest?.routes[0]?.exposure ?? null,
  });
  if (!ownership.includeRoot)
    return {
      id: 'domain-grant',
      status: 'missing',
      detail: `this node's profile (${input.profileFile}) names no directory of server fragments it owns, so it installs no route`,
      remediation: `Add to ${input.profileFile}: "routes": ${JSON.stringify({
        includeRoot: SUGGESTED_FRAGMENT_DIRECTORY,
        exposureAddresses: { [exposure]: SUGGESTED_ADDRESSES[exposure] },
        domainPolicies: [{ identity, domains: input.domains }],
      })}. Make that directory, and include it from the http block of the nginx configuration: include ${SUGGESTED_FRAGMENT_DIRECTORY}/*.conf;`,
    };
  /* nginx prints its configuration once for the check: the servers and what one of them includes. */
  const effective = await input.surface.driver.effectiveConfig();
  if (effective.status !== 'ok')
    return {
      id: 'domain-grant',
      status: 'conflicting',
      detail:
        'nginx did not print its effective configuration to this account, so the servers that answer for the site cannot be read',
      remediation:
        'Run the release as the account the node installs routes with, or let it run `nginx -T`',
    };
  const servers = await foreignServerFiles({
    driver: input.surface.driver,
    effectiveText: effective.text,
    includeRoot: ownership.includeRoot,
    domains: input.domains,
  });
  const [file, ...others] = servers;
  if (others.length > 0)
    return {
      id: 'domain-grant',
      status: 'conflicting',
      detail: `${names} is answered by servers in several hand-written files (${servers.join(', ')}); a grant takes a domain over from one`,
      remediation:
        'Bring the servers of the site into one file, or remove the stale ones',
    };
  const predecessor =
    file === undefined ? null : { file, sha256: await fileSha256(file) };
  const granted = acceptedRouteDomainPolicy({
    identity,
    domains: input.domains,
    ...(ownership.domainPolicies ? { domainPolicies: ownership.domainPolicies } : {}),
  });
  /*
   * The hand-written vhost is read for what it does, so the entry that takes it over keeps it:
   * the redirect to https, the TLS options, its includes, its listeners. What no field carries is
   * named as a loss rather than dropped with the file.
   */
  const reading =
    predecessor === null
      ? null
      : await readHandWrittenVhost({
          file: predecessor.file,
          effectiveText: effective.text,
          domains: input.domains,
          serving: staticServingOf(input.project),
          nodeSecuritySnippetFile: ownership.logging?.securitySnippetFile ?? null,
        });
  const entry = JSON.stringify(
    reading && predecessor
      ? proposedDomainPolicyEntry({
          reading,
          identity,
          domains: input.domains,
          predecessor,
        })
      : { identity, domains: input.domains, ...(predecessor ? { predecessor } : {}) },
    null,
    2,
  );
  const issuedByNode = (input.project.runtimeManifest?.routes ?? []).some(
    (route) => route.tls.owner === 'node-issued',
  );
  if (granted === null)
    return {
      id: 'domain-grant',
      status: 'missing',
      detail: `this node's profile grants ${names} to no deployment, or to another one${predecessor ? `, and ${predecessor.file} answers for it today` : ''}`,
      remediation:
        predecessor === null && issuedByNode
          ? 'devkit setup'
          : `Add to routes.domainPolicies in ${input.profileFile}:\n${entry}`,
    };
  if (
    predecessor &&
    (granted.predecessor?.file !== predecessor.file ||
      granted.predecessor.sha256 !== predecessor.sha256)
  )
    return {
      id: 'domain-grant',
      status: 'conflicting',
      detail: `${predecessor.file} answers for ${names}, and the grant ${granted.predecessor ? 'names other bytes or another file as the server it takes over' : 'names no server to take over'}`,
      remediation: `Set the predecessor of the grant in ${input.profileFile} to:\n${JSON.stringify(predecessor, null, 2)}`,
    };
  const losses =
    reading === null
      ? []
      : predecessorLosses({
          reading,
          grant: granted,
          routeLogging: routeDeclaresLogging(input.project),
          bindAddress: ownership.exposureAddresses[exposure] ?? null,
        });
  if (losses.length > 0 && predecessor)
    return {
      id: 'domain-grant',
      status: 'conflicting',
      detail: `${predecessor.file} does what the node's fragment under this grant would not: ${losses.join('; ')}`,
      remediation: `Set the entry for ${names} in routes.domainPolicies of ${input.profileFile} to:\n${entry}`,
    };
  if (!ownership.exposureAddresses[exposure])
    return {
      id: 'domain-grant',
      status: 'missing',
      detail: `the site is ${exposure}, and this node's profile names no address nginx listens on for ${exposure} sites`,
      remediation: `Add to routes.exposureAddresses in ${input.profileFile}: ${JSON.stringify({ [exposure]: SUGGESTED_ADDRESSES[exposure] })}`,
    };
  return {
    id: 'domain-grant',
    status: 'ready',
    detail: predecessor
      ? `${names} is granted to this deployment, taking over ${predecessor.file} with nothing it did lost`
      : `${names} is granted to this deployment`,
    remediation: null,
  };
}

async function productReleaseRegistryCheck(
  registryFile: string,
): Promise<StaticSiteHostCheck> {
  const present = await orNullWhenAbsent(() => stat(registryFile));
  if (present === null)
    return {
      id: 'product-release-registry',
      status: 'missing',
      detail: `${registryFile} does not exist: a site declaring productRelease requires an initialized product-release-registry/v1 file`,
      remediation: `Initialize ${registryFile} with initializeProductReleaseRegistry (empty product-release-registry/v1 JSON)`,
    };
  const registry = await readProductReleaseRegistry(registryFile);
  if (registry.status === 'unknown')
    return {
      id: 'product-release-registry',
      status: 'conflicting',
      detail: `${registryFile} is not a valid product release registry: ${registry.reason}`,
      remediation: `Repair or reinitialize ${registryFile} as a valid product-release-registry/v1 document`,
    };
  return {
    id: 'product-release-registry',
    status: 'ready',
    detail: `${registryFile} is a valid product release registry (${registry.publications.length} publication(s))`,
    remediation: null,
  };
}

/** One verdict from the checks of both machines: conflicting before missing before ready. */
export function staticSiteReadinessStatus(
  checks: readonly StaticSiteHostCheck[],
): StaticSiteHostReadiness['status'] {
  return checks.some((check) => check.status === 'conflicting')
    ? 'conflicting'
    : checks.some((check) => check.status === 'missing')
      ? 'missing'
      : 'ready';
}

export async function inspectStaticSiteHost(input: {
  project: ReleaseProject;
  /** The names the site answers on, from its passport. */
  domains: readonly string[];
  profileFile?: string;
  /** In place of the node's own profile and nginx. */
  surface?: SiteRouteSurface;
  now?: () => Date;
}): Promise<StaticSiteHostReadiness> {
  const runtimeRoot = releaseRuntimeRoot(input.project);
  const surface = input.surface ?? (await installedRouteSurface(input.profileFile));
  const checks = [
    await repositoryCheck(path.resolve(input.project.repositoryRoot)),
    await gitVersionCheck(),
    await runtimeRootCheck(runtimeRoot),
    await servedDirectoryCheck(runtimeRoot),
    await domainGrantCheck({
      project: input.project,
      domains: input.domains,
      surface,
      profileFile: await resolveHostAppsProfileFile(
        input.profileFile ? { profileFile: input.profileFile } : {},
      ),
    }),
    routeLoggingCheck(input.project, surface.ownership),
    ...(input.project.productRelease
      ? [await productReleaseRegistryCheck(input.project.productRelease.registryFile)]
      : []),
  ];
  return StaticSiteHostReadinessSchema.parse({
    schema: 'static-site-host-readiness/v1',
    siteId: input.project.id,
    status: staticSiteReadinessStatus(checks),
    checkedAt: (input.now ?? (() => new Date()))().toISOString(),
    checks,
  });
}

/** The lines an operator reads: what is ready, and for the rest what to run. */
export function describeStaticSiteHostReadiness(
  readiness: StaticSiteHostReadiness,
): string[] {
  return [
    ...readiness.checks.flatMap((check) => [
      `${check.status === 'ready' ? '✓' : '✗'} ${check.id}: ${check.detail}`,
      ...(check.remediation === null
        ? []
        : check.remediation.split('\n').map((line) => `    ${line}`)),
    ]),
    readiness.status === 'ready'
      ? `✓ the node is ready for the first release of ${readiness.siteId}`
      : `✗ the node is not ready for ${readiness.siteId}: ${readiness.status}`,
  ];
}
