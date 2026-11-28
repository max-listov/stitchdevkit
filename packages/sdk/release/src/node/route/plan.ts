import type { z } from 'zod';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import type { NodeRouteLoggingOwnership } from '../../contract/route-logging.ts';
import {
  type DeploymentRouteRole,
  DeploymentRouteRoleSchema,
  type RouteExposure,
} from '../../contract/routing.ts';
import type { NodeRouteDomainPolicy } from './domain-policy.ts';
import type { ForeignConfigFingerprint } from './fingerprint.ts';
import { resolveRouteExposure } from './render.ts';
import type { DeploymentRouteCheckpoint } from './schema.ts';
import {
  type DeploymentRouteBinding,
  DeploymentRouteBindingSchema,
  type NodeRouteFragment,
} from './schema.ts';
export type DeploymentRouteRefusal =
  | 'include-root-undeclared'
  | 'domain-ownership-undeclared'
  | 'exposure-address-undeclared'
  | 'fragment-unverifiable'
  | 'tls-certificate-undeclared'
  | 'tls-certificate-missing'
  | 'tls-certificate-expired'
  | 'tls-certificate-unreadable'
  | 'foreign-config-changed'
  | 'config-test-failed-ours'
  | 'config-test-failed-foreign'
  | 'effective-config-unavailable'
  | 'reload-failed'
  | 'node-lock-unavailable'
  | 'foreign-checkpoint-missing'
  | 'config-value-unsafe'
  | 'credential-path-outside-declared-root'
  | 'logging-owner-undeclared'
  | 'logging-writer-unavailable'
  | 'logging-inventory-unverified'
  | 'predecessor-parity-lost';
export type DeploymentRoutePlan =
  | { kind: 'no-route' }
  | {
      kind: 'route';
      role: DeploymentRouteRole;
      binding: DeploymentRouteBinding;
      exposure: RouteExposure;
    };

/**
 * A deployment without a route is a normal deployment.
 *
 * A queue, a bot and a scheduler hold no reservation and own no fragment. No
 * path may treat them as half-configured, wait for an upstream from them, or
 * show them as `unbound`.
 */
export function planDeploymentRoute(input: {
  identity: ReleaseObservationIdentity;
  role?: DeploymentRouteRole | null;
  binding?: z.input<typeof DeploymentRouteBindingSchema> | null;
}): DeploymentRoutePlan {
  if (!input.role || !input.binding) return { kind: 'no-route' };
  const role = DeploymentRouteRoleSchema.parse(input.role);
  const binding = DeploymentRouteBindingSchema.parse(input.binding);
  return {
    kind: 'route',
    role,
    binding,
    exposure: resolveRouteExposure({
      environment: input.identity.environment,
      declared: role.exposure,
    }),
  };
}

export type DeploymentRouteOutcome =
  | { status: 'no-route' }
  | {
      status: 'installed';
      fragment: NodeRouteFragment;
      checkpoint: DeploymentRouteCheckpoint;
      foreign: ForeignConfigFingerprint;
    }
  | {
      status: 'refused';
      reason: DeploymentRouteRefusal;
      detail: string;
      changed: string[];
    };

export interface NodeRouteOwnership {
  includeRoot: string | null;
  exposureAddresses: Partial<Record<RouteExposure, string>>;
  /**
   * The roots under which this node accepts credential paths.
   *
   * `external` still names the renewer's own path — that is what the word means
   * — but not any path on the machine. Declared none, no path is accepted, so a
   * node that never said where its certificates live cannot be talked into
   * pointing at one.
   */
  credentialRoots?: readonly string[];
  logging?: NodeRouteLoggingOwnership;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
}
/** What a node may write, read off the profile that says what it owns. */
export function nodeRouteOwnership(profile: {
  routes?: {
    includeRoot?: string;
    exposureAddresses: Partial<Record<RouteExposure, string>>;
    credentialRoots?: readonly string[];
    logging?: NodeRouteLoggingOwnership;
    domainPolicies?: readonly NodeRouteDomainPolicy[];
  };
}): NodeRouteOwnership {
  if (!profile.routes) return { includeRoot: null, exposureAddresses: {} };
  return {
    includeRoot: profile.routes.includeRoot ?? null,
    exposureAddresses: profile.routes.exposureAddresses,
    credentialRoots: profile.routes.credentialRoots ?? [],
    ...(profile.routes.logging ? { logging: profile.routes.logging } : {}),
    ...(profile.routes.domainPolicies
      ? { domainPolicies: profile.routes.domainPolicies }
      : {}),
  };
}
