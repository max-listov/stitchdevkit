import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { RuntimeRouteSchema } from '../../contract/routing.ts';
import { runtimeRouteDestination } from '../../contract/static-site.ts';
import {
  type HostAppsCatalog,
  HostAppsCatalogSchema,
  type HostAppsSnapshot,
} from '../../host-apps/contract.ts';
import {
  type NodeIdentityOutcome,
  readNodeIdentity,
} from '../../host-apps/node-identity.ts';
import {
  describeRouteCertificate,
  RouteCertificateStatusSchema,
} from '../route/route-tls.ts';
import type { HostRoutingSnapshot } from '../route/routing.ts';

/**
 * The first question a consumer has, and the one nothing could answer.
 *
 * Ports lived in an environment file on the box, domains lived in nginx, and
 * the link between a repository and a running process was inferred from process
 * names. The answer was assembled by reading files on the machine and guessing.
 *
 * This command asks for nothing in return: everything it reports already
 * exists — the host catalog, the adapter snapshot, the effective nginx config.
 * A node that wants adoption gives before it asks; the other order is a pure
 * increase in requirements with nothing offered back.
 *
 * It is also deliberately half the observation before half the authority. A
 * node cannot become the authority on port reservations without first learning
 * to see, honestly, the reality it intends to take over.
 */

/**
 * Five answers that never deployment in for one another.
 *
 * `no-listener` is the one that only exists because a deployment may legitimately
 * have no HTTP surface — a queue worker, a bot, a scheduled processor. Folding
 * it into `unknown` would make a healthy application look broken, which is
 * exactly the failure this command exists to remove.
 */
const NodeLocatorStatusSchema = z.enum([
  'confirmed',
  'divergent',
  'no-listener',
  'unknown',
  'unobserved',
]);
type NodeLocatorStatus = z.infer<typeof NodeLocatorStatusSchema>;

const NodeLocatorRouteSchema = z.strictObject({
  declaration: RuntimeRouteSchema,
  status: z.enum(['serving', 'drift', 'unbound', 'unknown']),
  reasons: z.array(z.string()),
  effectiveDomains: z.array(z.string()),
  /** An expiring certificate is visible here long before it refuses a release. */
  certificate: RouteCertificateStatusSchema.nullable().default(null),
  /** What the machine answers with, kept apart from what the declaration asks for. */
  effectiveUpstreams: z.array(z.string()).default([]),
});

const NodeLocatorDeploymentSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  targetId: z.string().min(1),
  adapter: z.enum(['operator-v1', 'static', 'unsupported']),
  releaseSha: GitShaSchema.nullable(),
  runtimeRoot: z.string().startsWith('/'),
  /** Where this deployment is declared to answer from: loopback upstreams, or the directory a route of files serves; empty without a route. */
  upstreams: z.array(z.string()),
  /** What the machine was observed answering with. Absent is not the same as none. */
  observedUpstreams: z.array(z.string()).default([]),
  routes: z.array(NodeLocatorRouteSchema),
  status: NodeLocatorStatusSchema,
  detail: z.string().nullable(),
});

const NodeLocatorAnswerSchema = z.strictObject({
  schema: z.literal('node-locator/v1'),
  node: z.strictObject({ nodeId: z.string().regex(/^[a-z0-9-]+$/) }).nullable(),
  /** Why `node` is null, when it is: a corrupt identity is not an absent one. */
  nodeIdentity: z.enum(['installed', 'not-installed', 'corrupt']).default('installed'),
  projectId: z.string().regex(/^[a-z0-9-]+$/),
  capturedAt: UtcInstantSchema,
  status: NodeLocatorStatusSchema,
  deployments: z.array(NodeLocatorDeploymentSchema),
});
export type NodeLocatorAnswer = z.infer<typeof NodeLocatorAnswerSchema>;

/**
 * "No route" and "nothing is known about routes" are different answers.
 *
 * They used to be the same empty list, so a node whose nginx could not be read
 * reported a healthy HTTP deployment as `no-listener` — telling an operator who came
 * to find out why a domain is silent that the application never wanted one.
 */
function routesObserved(routing: HostRoutingSnapshot | null): boolean {
  return routing !== null && routing.outcome !== 'unavailable';
}

function routeStatuses(
  routing: HostRoutingSnapshot | null,
  identity: z.infer<typeof ReleaseObservationIdentitySchema>,
  targetId: string,
): z.infer<typeof NodeLocatorRouteSchema>[] {
  if (!routesObserved(routing) || !routing) return [];
  return routing.rows
    .filter(
      (row) =>
        row.declaration.deployment.projectId === identity.projectId &&
        row.declaration.deployment.deploymentId === identity.deploymentId &&
        row.declaration.deployment.environment === identity.environment &&
        row.declaration.targetId === targetId,
    )
    .map((row) => {
      const {
        schema: _schema,
        deployment: _deployment,
        servedDirectory: _servedDirectory,
        ...declaration
      } = row.declaration;
      return {
        declaration: RuntimeRouteSchema.parse(declaration),
        status: row.status,
        reasons: [...row.reasons],
        effectiveDomains: [...row.effectiveDomains],
        certificate: row.certificate,
        effectiveUpstreams: [...row.effectiveUpstreams],
      };
    });
}

/**
 * Assemble the answer from what already exists. Nothing here mutates, starts,
 * reloads or restarts anything — the guarantee is the point of the command.
 */
export async function locateProjectDeployments(input: {
  projectId: string;
  catalog: HostAppsCatalog | z.input<typeof HostAppsCatalogSchema>;
  apps: HostAppsSnapshot;
  routing?: HostRoutingSnapshot | null;
  nodeStateRoot?: string;
  identity?: NodeIdentityOutcome;
  now?: () => Date;
}): Promise<NodeLocatorAnswer> {
  const catalog = HostAppsCatalogSchema.parse(input.catalog);
  const routing = input.routing ?? null;
  const nodeIdentity =
    input.identity ??
    (input.nodeStateRoot
      ? await readNodeIdentity(input.nodeStateRoot)
      : ({ status: 'not-installed', identityFile: '' } satisfies NodeIdentityOutcome));
  const capturedAt = (input.now ?? (() => new Date()))().toISOString();
  const deployments: z.infer<typeof NodeLocatorDeploymentSchema>[] = [];
  for (const deployment of catalog.deployments) {
    if (deployment.identity.projectId !== input.projectId) continue;
    for (const target of deployment.targets) {
      const row = input.apps.rows.find(
        (candidate) =>
          candidate.identity.projectId === deployment.identity.projectId &&
          candidate.identity.deploymentId === deployment.identity.deploymentId &&
          candidate.identity.environment === deployment.identity.environment &&
          candidate.identity.targetId === target.id,
      );
      const routes = routeStatuses(routing, deployment.identity, target.id);
      const upstreams = routes.map((route) =>
        runtimeRouteDestination(route.declaration, deployment.runtimeRoot),
      );
      const status: NodeLocatorStatus = !row
        ? 'unobserved'
        : row.state === 'observer-unknown'
          ? 'unobserved'
          : !routesObserved(routing) || routes.some((route) => route.status === 'unknown')
            ? 'unobserved'
            : routes.length === 0
              ? 'no-listener'
              : routes.every((route) => route.status === 'serving')
                ? 'confirmed'
                : 'divergent';
      deployments.push({
        identity: deployment.identity,
        targetId: target.id,
        adapter: row?.contract ?? 'unsupported',
        releaseSha: row?.releaseSha ?? null,
        runtimeRoot: deployment.runtimeRoot,
        upstreams,
        observedUpstreams: routes.flatMap((route) => route.effectiveUpstreams),
        routes,
        status,
        detail:
          status === 'divergent'
            ? routes
                .flatMap((route) => route.reasons)
                .filter((reason, index, all) => all.indexOf(reason) === index)
                .join(', ') || null
            : status === 'unobserved'
              ? (row?.incident ??
                (!routesObserved(routing) ||
                routes.some((route) => route.status === 'unknown')
                  ? 'routing evidence is unavailable, so this deployment cannot be confirmed'
                  : 'no adapter row for this target'))
              : null,
      });
    }
  }
  /*
   * A project the node has never heard of is `unknown`, never an empty success:
   * the difference between "nothing is deployed here" and "I looked and found
   * nothing to say" is the whole reason an operator runs this.
   */
  const status: NodeLocatorStatus =
    deployments.length === 0
      ? 'unknown'
      : deployments.some((deployment) => deployment.status === 'divergent')
        ? 'divergent'
        : deployments.some((deployment) => deployment.status === 'unobserved')
          ? 'unobserved'
          : deployments.every((deployment) => deployment.status === 'no-listener')
            ? 'no-listener'
            : 'confirmed';
  return NodeLocatorAnswerSchema.parse({
    schema: 'node-locator/v1',
    node:
      nodeIdentity.status === 'installed'
        ? { nodeId: nodeIdentity.identity.nodeId }
        : null,
    nodeIdentity: nodeIdentity.status === 'installed' ? 'installed' : nodeIdentity.status,
    projectId: input.projectId,
    capturedAt,
    status,
    deployments,
  });
}

/** One screen for a person; the JSON is what a projection reads. */
export function describeNodeLocatorAnswer(answer: NodeLocatorAnswer): string[] {
  const lines = [
    `node ${answer.node?.nodeId ?? '(no identity installed)'} · ${answer.projectId} · ${answer.status}`,
  ];
  if (answer.deployments.length === 0) {
    lines.push('  this node hosts no deployment of that project');
    return lines;
  }
  for (const deployment of answer.deployments) {
    lines.push(
      `  ${deployment.identity.deploymentId}/${deployment.identity.environment} · ${deployment.targetId} · ${deployment.adapter} · ${deployment.status}`,
    );
    for (const route of deployment.routes) {
      lines.push(
        `    ${route.declaration.domains.join(', ')} → ${runtimeRouteDestination(route.declaration, deployment.runtimeRoot)} · ${route.status}${
          route.reasons.length > 0 ? ` (${route.reasons.join(', ')})` : ''
        }`,
      );
      if (route.certificate && route.certificate.state !== 'not-required') {
        lines.push(`      tls ${describeRouteCertificate(route.certificate)}`);
      }
    }
    if (deployment.routes.length === 0)
      lines.push('    no route: this deployment serves no HTTP');
    if (deployment.detail) lines.push(`    ${deployment.detail}`);
  }
  return lines;
}
