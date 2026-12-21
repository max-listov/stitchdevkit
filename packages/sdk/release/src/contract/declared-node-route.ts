import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from './observation.ts';
import { RoutePathPrefixSchema } from './route-path-prefix.ts';

/** Declared boot readiness probe of the target serving a route. */
export const DeclaredRouteHealthProbeSchema = z.strictObject({
  kind: z.enum(['http', 'application-state', 'process']),
  /** Normalized HTTP readiness path (e.g. `/health`, `/`), or `null` for non-HTTP probes. */
  path: z.string().min(1).nullable(),
  /** Full HTTP readiness URL as declared, or `null` when absent or non-HTTP. */
  url: z.string().min(1).nullable(),
});
export type DeclaredRouteHealthProbe = z.infer<typeof DeclaredRouteHealthProbeSchema>;

/** Live binding state of one declared route in `devkit-switch`. */
const DeclaredRouteSwitchBindingStatusSchema = z.enum([
  'bound',
  'missing',
  'target-mismatch',
  'host-conflict',
  'switch-absent',
  'not-measured',
]);

/** Read-only projection of a declared route against the node's live `devkit-switch`. */
export const DeclaredRouteSwitchBindingSchema = z.strictObject({
  status: DeclaredRouteSwitchBindingStatusSchema,
  /** Canonical project-scoped switch service key, or `null` for routes without an HTTP upstream. */
  service: z.string().min(1).nullable(),
  /** Active target (`host:port`) currently served by `devkit-switch`, or `null`. */
  activeTarget: z.string().min(1).nullable(),
  /** Expected deployment loopback target (`host:port`), or `null` for static routes. */
  expectedTarget: z.string().min(1).nullable(),
  /** Active hosts matched by the bound/conflicting switch service. */
  hosts: z.array(z.string().min(1)),
  /** Conflicting or legacy switch service name when relevant. */
  conflictService: z.string().min(1).nullable().optional(),
  /** Operator diagnostic explaining non-`bound` states. */
  detail: z.string().min(1).nullable().optional(),
});
export type DeclaredRouteSwitchBinding = z.infer<typeof DeclaredRouteSwitchBindingSchema>;

/** Catalog facts projected by the node, independently of effective nginx observation. */
export const DeclaredNodeRouteSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  routeId: z.string().min(1),
  targetId: z.string().min(1),
  domains: z.array(z.string().min(1)),
  upstream: z.string().min(1),
  /** Required in a current producer response; never inferred from routeId. */
  pathPrefix: RoutePathPrefixSchema,
  /** Certificate and log ownership do not grant vhost writing. */
  writer: z.enum(['project', 'node']),
  /** Registry membership does not prove serving. */
  installed: z.boolean(),
  /** Boot readiness probe declared on the target serving this route, when available. */
  healthProbe: DeclaredRouteHealthProbeSchema.nullable().optional(),
  /** Live read-only binding state of this route in `devkit-switch`. */
  switchBinding: DeclaredRouteSwitchBindingSchema.optional(),
});
