import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  DeploymentRouteLogInventorySchema,
  type NodeRouteLoggingOwnership,
} from '../../contract/route-logging.ts';
import {
  type HostRouteDeclaration,
  HostRouteDeclarationSchema,
} from '../../contract/routing.ts';
import { runtimeRouteDestination } from '../../contract/static-site.ts';
import {
  type HostAppRow,
  HostAppRowSchema,
  HostAppsCatalogSchema,
  HostAppsSnapshotSchema,
} from '../../host-apps/contract.ts';
import { ReleaseNodeIdSchema } from '../identity.ts';
import {
  type NginxEffectiveConfig,
  readNginxEffectiveConfig,
} from '../nginx/nginx-effective-config.ts';
import {
  type EffectiveNginxServer,
  effectiveNginxServers,
} from '../nginx/nginx-effective-logging.ts';
import { parseEffectiveNginxConfig } from '../nginx/nginx-grammar.ts';
import { type NodeRouteDomainPolicy, routeLoggingIdentity } from './domain-policy.ts';
import { inspectDeploymentRouteLogInventory } from './route-logging.ts';
import { observeDeclaredRoute } from './route-observation.ts';
import {
  type RouteCertificateStatus,
  RouteCertificateStatusSchema,
  routeCertificateKey,
} from './route-tls.ts';
import type { NodeRouteFragment } from './schema.ts';

const DomainSchema = z.string().regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
const EffectiveListenerSchema = z.strictObject({
  port: z.number().int().min(1).max(65_535),
  tls: z.boolean(),
});

export const HostRoutingRowSchema = z.strictObject({
  declaration: HostRouteDeclarationSchema,
  status: z.enum(['serving', 'drift', 'unbound', 'unknown']),
  releaseSha: GitShaSchema.nullable(),
  effectiveDomains: z.array(DomainSchema),
  effectiveListeners: z.array(EffectiveListenerSchema),
  effectiveUpstreams: z.array(z.string()),
  logging: DeploymentRouteLogInventorySchema.nullable().optional(),
  reasons: z.array(
    z.enum([
      'missing-server',
      'domain-mismatch',
      'listener-mismatch',
      'upstream-mismatch',
      'target-unavailable',
      'ambiguous-target',
      'logging-unresolved',
      'tls-mismatch',
      'path-mismatch',
      'owner-conflict',
      'effective-config-unavailable',
      'effective-config-unresolved',
    ]),
  ),
  /**
   * The certificate this route points at, when somebody looked. An expiry has
   * to be visible while it is still a warning; by the time it is a refusal it
   * is already an incident.
   */
  certificate: RouteCertificateStatusSchema.nullable().default(null),
});

export type HostRoutingRow = z.infer<typeof HostRoutingRowSchema>;

const HostRoutingSnapshotSchema = z.strictObject({
  schema: z.literal('host-routing-snapshot/v1'),
  nodeId: ReleaseNodeIdSchema,
  catalogRevision: z.number().int().nonnegative(),
  revisionSha256: Sha256HexSchema,
  capturedAt: UtcInstantSchema,
  outcome: z.enum(['ok', 'degraded', 'unavailable']),
  rows: z.array(HostRoutingRowSchema),
});
export type HostRoutingSnapshot = z.infer<typeof HostRoutingSnapshotSchema>;

interface HostRoutingDriver {
  effectiveConfig(): Promise<NginxEffectiveConfig>;
}

function createDefaultNginxRoutingDriver(): HostRoutingDriver {
  return {
    effectiveConfig: () => readNginxEffectiveConfig(),
  };
}

function targetRows(declaration: HostRouteDeclaration, rows: HostAppRow[]): HostAppRow[] {
  return rows.filter(
    (row) =>
      canonicalJson({
        schemaVersion: row.identity.schemaVersion,
        projectId: row.identity.projectId,
        deploymentId: row.identity.deploymentId,
        environment: row.identity.environment,
      }) === canonicalJson(declaration.deployment) &&
      row.identity.targetId === declaration.targetId,
  );
}

export function createHostRoutingInventoryReader(input: {
  nodeId: z.input<typeof ReleaseNodeIdSchema>;
  catalogRevision: number;
  declarations: z.input<typeof HostRouteDeclarationSchema>[];
  appRows: z.input<typeof HostAppRowSchema>[];
  driver?: HostRoutingDriver;
  /** Keyed by `routeCertificateKey`; a route nobody inspected reads as null. */
  certificates?: Record<string, RouteCertificateStatus>;
  now?: () => Date;
  loggingOwnership?: NodeRouteLoggingOwnership;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
}) {
  const nodeId = ReleaseNodeIdSchema.parse(input.nodeId);
  const catalogRevision = z.number().int().nonnegative().parse(input.catalogRevision);
  const declarations = input.declarations.map((value) =>
    HostRouteDeclarationSchema.parse(value),
  );
  const appRows = input.appRows.map((value) => HostAppRowSchema.parse(value));
  const driver = input.driver ?? createDefaultNginxRoutingDriver();
  return {
    async read(): Promise<HostRoutingSnapshot> {
      const capturedAt = (input.now ?? (() => new Date()))().toISOString();
      const effective = await driver.effectiveConfig();
      let servers: EffectiveNginxServer[] = [];
      let unresolved = false;
      if (effective.status === 'ok') {
        try {
          unresolved = parseEffectiveNginxConfig(effective.text).unresolved.length > 0;
          servers = effectiveNginxServers(effective.text);
        } catch {
          // tolerates: malformed or incomplete effective configuration; every declared route remains unknown.
          unresolved = true;
        }
      }
      const rows = declarations.map((declaration) => {
        const logging =
          declaration.logging &&
          input.loggingOwnership &&
          effective.status === 'ok' &&
          !unresolved
            ? inspectDeploymentRouteLogInventory({
                identity: declaration.deployment,
                routeId: routeLoggingIdentity({
                  identity: declaration.deployment,
                  routeId: declaration.id,
                  domains: declaration.domains,
                  domainPolicies: input.domainPolicies,
                }),
                domains: declaration.domains,
                policy: declaration.logging,
                ownership: input.loggingOwnership,
                effectiveConfig: effective.text,
                capturedAt,
              })
            : null;
        const observed = observeDeclaredRoute({
          declaration,
          declarations,
          servers,
          text: effective.status === 'ok' ? effective.text : '',
        });
        const targets = targetRows(declaration, appRows);
        const reasons = [...observed.reasons];
        if (effective.status === 'unavailable')
          reasons.push('effective-config-unavailable');
        else if (unresolved && !reasons.includes('effective-config-unresolved'))
          reasons.push('effective-config-unresolved');
        if (
          targets.length === 0 ||
          (targets.length === 1 && targets[0]?.state !== 'running')
        )
          reasons.push('target-unavailable');
        else if (targets.length > 1) reasons.push('ambiguous-target');
        if (declaration.logging && logging?.status !== 'verified')
          reasons.push('logging-unresolved');
        const target = targets.length === 1 ? targets[0] : undefined;
        return {
          declaration,
          status:
            effective.status === 'unavailable' || unresolved || observed.unknown
              ? 'unknown'
              : targets.length !== 1
                ? 'unbound'
                : reasons.length === 0 && target?.state === 'running'
                  ? 'serving'
                  : 'drift',
          releaseSha: target?.releaseSha ?? null,
          effectiveDomains: observed.effectiveDomains,
          effectiveListeners: observed.effectiveListeners,
          effectiveUpstreams: observed.effectiveUpstreams,
          reasons,
          ...(declaration.logging ? { logging } : {}),
          certificate:
            input.certificates?.[
              routeCertificateKey({
                projectId: declaration.deployment.projectId,
                deploymentId: declaration.deployment.deploymentId,
                environment: declaration.deployment.environment,
                routeId: declaration.id,
              })
            ] ?? null,
        };
      });
      const revisionSha256 = canonicalDigest({ nodeId, catalogRevision, rows });
      return HostRoutingSnapshotSchema.parse({
        schema: 'host-routing-snapshot/v1',
        nodeId,
        catalogRevision,
        revisionSha256,
        capturedAt,
        outcome:
          effective.status === 'unavailable'
            ? 'unavailable'
            : rows.every((row) => row.status === 'serving')
              ? 'ok'
              : 'degraded',
        rows,
      });
    },
  };
}

/** What the node knows of the routes it sent through its traffic switch. */
export interface SwitchedRouteEvidence {
  /** The address the node's switch listens on, `<host>:<port>`. */
  listen: string;
  /** The fragments the node installed, as its route registry records them. */
  installed: readonly NodeRouteFragment[];
}

const switchedRouteKey = (identity: ReleaseObservationIdentity, routeId: string) =>
  `${canonicalJson(identity)} ${routeId}`;

/**
 * A route the node installed to its switch is answered by the switch, so nginx proxying it there
 * is the route as installed, not a mismatch with the port of its process.
 */
function switchedRouteUpstreams(evidence: SwitchedRouteEvidence | undefined) {
  const switched = new Map<string, string>();
  if (!evidence) return switched;
  const origin = new URL(`http://${evidence.listen}`).origin;
  for (const fragment of evidence.installed)
    if (new URL(fragment.upstream).origin === origin)
      switched.set(switchedRouteKey(fragment.identity, fragment.routeId), origin);
  return switched;
}

/** Resolve routes only from the trusted installed catalog; callers select no domain or path. */
export function createCatalogHostRoutingInventoryReader(input: {
  nodeId: z.input<typeof ReleaseNodeIdSchema>;
  catalog: z.input<typeof HostAppsCatalogSchema>;
  apps: z.input<typeof HostAppsSnapshotSchema>;
  driver?: HostRoutingDriver;
  certificates?: Record<string, RouteCertificateStatus>;
  now?: () => Date;
  loggingOwnership?: NodeRouteLoggingOwnership;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  /** The routes the node installed and the address of its traffic switch, when it has one. */
  throughSwitch?: SwitchedRouteEvidence | undefined;
}) {
  const catalog = HostAppsCatalogSchema.parse(input.catalog);
  const switched = switchedRouteUpstreams(input.throughSwitch);
  const apps = HostAppsSnapshotSchema.parse(input.apps);
  if (apps.catalogRevision !== catalog.revision) {
    throw new Error('Routing inventory requires the exact host apps catalog revision');
  }
  const declarations = catalog.deployments.flatMap((deployment) =>
    deployment.routes.map((route) =>
      HostRouteDeclarationSchema.parse({
        schema: 'host-route-declaration/v1',
        deployment: deployment.identity,
        ...route,
        ...(route.upstream !== undefined &&
        switched.has(switchedRouteKey(deployment.identity, route.id))
          ? { upstream: switched.get(switchedRouteKey(deployment.identity, route.id)) }
          : {}),
        ...(route.serving
          ? { servedDirectory: runtimeRouteDestination(route, deployment.runtimeRoot) }
          : {}),
      }),
    ),
  );
  return createHostRoutingInventoryReader({
    nodeId: input.nodeId,
    catalogRevision: catalog.revision,
    declarations,
    appRows: apps.rows,
    ...(input.driver ? { driver: input.driver } : {}),
    ...(input.certificates ? { certificates: input.certificates } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.loggingOwnership ? { loggingOwnership: input.loggingOwnership } : {}),
    ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
  });
}
