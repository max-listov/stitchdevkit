import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from './observation.ts';
import { DeploymentRouteLoggingPolicySchema } from './route-logging.ts';
import { RoutePathPrefixSchema } from './route-path-prefix.ts';
import {
  StaticServingSchema,
  servedDirectory,
  servedDirectoryUrl,
} from './static-site.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const DomainSchema = z.string().regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
const LoopbackUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]') &&
    url.port !== ''
  );
}, 'routing upstream must be an explicit loopback HTTP port');

const CanonicalDomainsSchema = z
  .array(DomainSchema)
  .min(1)
  .superRefine((values, context) => {
    const canonical = [...new Set(values)].sort();
    if (
      canonical.length !== values.length ||
      canonical.some((value, index) => value !== values[index])
    ) {
      context.addIssue({
        code: 'custom',
        message: 'route domains must be unique and canonically sorted',
      });
    }
  });

const ListenersSchema = z
  .array(z.strictObject({ port: z.number().int().min(1).max(65_535), tls: z.boolean() }))
  .min(1);

/** Where a route is reachable from, which is a property of the node's tree. */
export const RouteExposureSchema = z.enum(['public', 'tailnet', 'localhost']);
export type RouteExposure = z.infer<typeof RouteExposureSchema>;

const AbsoluteFileSchema = z
  .string()
  .refine((value) => value.startsWith('/'), 'certificate paths must be absolute');
const CertificatePaths = {
  certificateFile: AbsoluteFileSchema,
  keyFile: AbsoluteFileSchema,
};

/**
 * Who owns the certificate a TLS listener points at.
 *
 * `none` is a statement that this route serves no TLS, never an omission, so a
 * TLS listener with no declared owner is undeclared rather than defaulted — and
 * `node-owned` claims the fact and not the issuance: the node points at these
 * bytes and reports their validity without becoming an ACME client.
 */
const RouteTlsDeclarationSchema = z.discriminatedUnion('owner', [
  z.strictObject({ owner: z.literal('none') }),
  z.strictObject({ owner: z.literal('node-owned'), ...CertificatePaths }),
  z.strictObject({ owner: z.literal('external'), ...CertificatePaths }),
]);
export type RouteTlsDeclaration = z.infer<typeof RouteTlsDeclarationSchema>;

/**
 * What a repository declares about a route: its role, never its place.
 *
 * The place — which names answer, which ports the node listens on, which
 * loopback port the role is behind — is the node's to supply, and the product
 * states its half in its passport: `domain.sites[]` carries the domain, the
 * environment, the role that answers on it and the port that role listens on.
 * So one declaration serves production and development alike, and the number
 * that used to be copied into an ecosystem file, an env file, two probes and two
 * hand-written nginx trees is written once.
 *
 * The three fields that moved are declared here as always-absent rather than
 * deleted: this object is strict, so a leftover would be refused as an
 * unrecognised key — a true message that does not say where the fact went, to a
 * reader holding a working configuration that stopped being accepted.
 */
export const DeploymentRouteRoleSchema = z.strictObject({
  id: IdentifierSchema,
  targetId: IdentifierSchema,
  logging: DeploymentRouteLoggingPolicySchema.optional(),
  /** The prefix this role owns. One origin per application is the default. */
  pathPrefix: RoutePathPrefixSchema.default('/'),
  /**
   * Left undeclared, exposure follows the environment: only production faces
   * the public internet. A public preview is a decision somebody made, not a
   * default somebody forgot to change.
   */
  exposure: RouteExposureSchema.nullable().default(null),
  tls: RouteTlsDeclarationSchema.default({ owner: 'none' }),
  domains: z
    .undefined({
      error:
        "route.domains moved to the passport. Declare the name in .passport.json as domain.sites[] — { domain, environment, target, port } — where target is this route's targetId; the node reads the sites of the environment being released and supplies the domains.",
    })
    .optional(),
  listeners: z
    .undefined({
      error:
        'route.listeners moved to the node. It derives them from tls: a route with a declared certificate owner listens on 80 and 443, one without listens on 80.',
    })
    .optional(),
  upstream: z
    .undefined({
      error:
        'route.upstream moved to the passport and the reservation. Declare the port in .passport.json as domain.sites[].port; the node reserves that port for this deployment and the fragment points at the reservation.',
    })
    .optional(),
  upstreamPortEnvironmentName: z
    .undefined({
      error:
        'route.upstreamPortEnvironmentName is no longer declared. The route names a targetId and the passport places that target on a port, so the reservation is found without a second name for it.',
    })
    .optional(),
});
export type DeploymentRouteRole = z.infer<typeof DeploymentRouteRoleSchema>;

/**
 * A route as a manifest carries it: the declared role with the place filled in.
 *
 * Materialization writes this — domains from the passport's sites for the
 * environment being released, the upstream from the port the node reserved — so a
 * sealed manifest still reads on its own, and a node activating it needs nothing
 * but the manifest and its own registry. A rollback generation sealed before the
 * passport carried placements parses here unchanged, which is why the role's
 * fields are optional-with-defaults rather than required.
 */
export const RuntimeRouteSchema = z
  .strictObject({
    id: IdentifierSchema,
    targetId: IdentifierSchema,
    logging: DeploymentRouteLoggingPolicySchema.optional(),
    pathPrefix: RoutePathPrefixSchema.default('/'),
    exposure: RouteExposureSchema.nullable().default(null),
    tls: RouteTlsDeclarationSchema.default({ owner: 'none' }),
    domains: CanonicalDomainsSchema,
    listeners: ListenersSchema,
    /** The loopback port a role that runs is behind; absent for a role of files. */
    upstream: LoopbackUrlSchema.optional(),
    /**
     * The directory of the release the node serves on this route, and how: the target's own
     * `serving`, sealed here so that the manifest reads on its own. Absent for a role that runs.
     */
    serving: StaticServingSchema.optional(),
    /**
     * The declared name whose issued port is this route's real upstream.
     *
     * The URL above still carries a port, because a manifest has to be readable
     * on its own and a deployment that brought its own placement keeps it. But
     * when the node issued a port under this name, that number is the one the
     * role is listening on, and rendering the declared one instead is how a
     * fragment came to point somewhere nothing answers.
     */
    upstreamPortEnvironmentName: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/)
      .optional(),
  })
  .superRefine((route, context) => {
    if ((route.upstream === undefined) === (route.serving === undefined))
      context.addIssue({
        code: 'custom',
        path: ['upstream'],
        message:
          'a route points at exactly one thing: the loopback upstream of a role that runs, or the directory of a role of files',
      });
    if (route.serving !== undefined && route.upstreamPortEnvironmentName !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['upstreamPortEnvironmentName'],
        message: 'a route that serves files has no port, issued or declared',
      });
    if (route.serving !== undefined && route.pathPrefix !== '/')
      context.addIssue({
        code: 'custom',
        path: ['pathPrefix'],
        message:
          'a route that serves files owns its whole origin: the site is addressed from /, and a prefix would put every page at an address its own links do not name',
      });
  });
export type RuntimeRoute = z.infer<typeof RuntimeRouteSchema>;

/**
 * Which listeners a route gets, derived from who owns its certificate.
 *
 * The repository used to declare this, which made a TLS listener and a
 * certificate two independent statements free to disagree — and they did: a
 * fragment with `listen 443 ssl` and no declared owner names a file nobody
 * promised, fails `nginx -t` and takes the whole reload down with it. Derived,
 * the two cannot disagree: a declared owner means 80 and 443, no owner means 80,
 * and `none` stays a statement rather than an omission.
 */
export function routeListeners(
  tls: RouteTlsDeclaration,
): { port: number; tls: boolean }[] {
  return tls.owner === 'none'
    ? [{ port: 80, tls: false }]
    : [
        { port: 80, tls: false },
        { port: 443, tls: true },
      ];
}

/**
 * Where a sealed route leads on the node that holds its deployment at `runtimeRoot`, as one URL:
 * the loopback upstream, or the directory the node serves.
 */
export function runtimeRouteDestination(
  route: RuntimeRoute,
  runtimeRoot: string,
): string {
  if (route.serving)
    return servedDirectoryUrl(servedDirectory(runtimeRoot, route.serving));
  if (route.upstream === undefined) throw new Error(`route ${route.id} leads nowhere`);
  return route.upstream;
}

export const HostRouteDeclarationSchema = RuntimeRouteSchema.safeExtend({
  schema: z.literal('host-route-declaration/v1'),
  deployment: ReleaseObservationIdentitySchema,
  /**
   * The directory the node serves for a route of files, as a `file://` URL: the catalog knows the
   * runtime root a manifest does not. Absent for a route with an upstream, which is its own answer.
   */
  servedDirectory: z.string().startsWith('file:///').optional(),
}).strict();
export type HostRouteDeclaration = z.infer<typeof HostRouteDeclarationSchema>;
