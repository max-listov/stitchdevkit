import { z } from 'zod';
import { AbsolutePathSchema, absolutePath } from '../../../../src/absolute-path.ts';
import { Sha256HexSchema } from '../../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { DeploymentRouteLogInventorySchema } from '../../contract/route-logging.ts';
import { RouteExposureSchema } from '../../contract/routing.ts';
import { servedDirectoryUrl } from '../../contract/static-site.ts';
import { RouteCertificateStatusSchema } from './route-tls.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);

/*
 * Everything that reaches the config text passes a grammar for its own kind.
 *
 * Parser-verifying our own bytes does not help here: an injected directive *is*
 * valid nginx, so it survives the parser exactly as well as the directive it
 * displaced. The place to stop it is before the render, on the value. `$` is refused with the
 * rest: it starts a variable, and a value that names one lets a request choose what the directive
 * says.
 */
const CONFIG_PUNCTUATION = /[\s;{}"'#\\$]/;

/** Written as a scan rather than a character class: control chars in a regex are lint-forbidden. */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function directiveSafe(what: string) {
  return z
    .string()
    .min(1)
    .refine(
      (value) => !CONFIG_PUNCTUATION.test(value) && !hasControlCharacter(value),
      `${what} cannot contain whitespace, quotes, control characters or nginx directive punctuation`,
    );
}

/** A listen address: what an exposure class resolves to on this node. */
export const NginxAddressSchema = directiveSafe('a listen address');
/** The loopback host a reservation is served on. */
export const NginxUpstreamHostSchema = directiveSafe('an upstream host');
/** A certificate or key path, absolute and free of directive punctuation. */
export const CredentialPathSchema = directiveSafe('a credential path').pipe(
  absolutePath('credential paths must be absolute'),
);
const DomainSchema = z.string().regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);

/*
 * The role and the shapes it is made of live in `contract/routing`, with every
 * other declaration a repository writes. They were defined here while this module
 * was the only reader; the release configuration declares the same role now, and
 * one shape declared in two modules is the second name this suite refuses.
 */

/**
 * A directory the node serves on a route, and how. The directory is the node's: the canonical
 * release link of the deployment and the directory of the release under it, so the bytes served
 * change when the link does and the fragment never has to.
 */
export const StaticRouteServingSchema = z.strictObject({
  directory: directiveSafe('a served directory').pipe(
    absolutePath('a served directory must be absolute'),
  ),
  cleanUrls: z.boolean(),
  immutablePrefixes: z.array(directiveSafe('an immutable prefix')).max(16),
  notFoundPage: directiveSafe('a not-found page').optional(),
});
export type StaticRouteServing = z.infer<typeof StaticRouteServingSchema>;

/** What the node supplies: the place. */
export const DeploymentRouteBindingSchema = z
  .strictObject({
    domains: z.array(DomainSchema).min(1),
    listeners: z
      .array(
        z.strictObject({ port: z.number().int().min(1).max(65_535), tls: z.boolean() }),
      )
      .min(1),
    /** The loopback port the reservation issued to this deployment; absent for files. */
    upstreamPort: z.number().int().min(1).max(65_535).optional(),
    upstreamHost: NginxUpstreamHostSchema.default('127.0.0.1'),
    /** The directory served instead of an upstream. */
    serving: StaticRouteServingSchema.optional(),
  })
  .refine(
    (binding) => (binding.upstreamPort === undefined) !== (binding.serving === undefined),
    {
      error:
        'a route binding points at exactly one thing: an upstream port or a served directory',
    },
  );
export type DeploymentRouteBinding = z.infer<typeof DeploymentRouteBindingSchema>;

/** Where a binding leads, as one URL: the loopback endpoint, or the served directory. */
export function routeBindingDestination(binding: DeploymentRouteBinding): string {
  return binding.serving
    ? servedDirectoryUrl(binding.serving.directory)
    : `http://${binding.upstreamHost}:${binding.upstreamPort}`;
}

export const NodeRouteFragmentSchema = z.strictObject({
  schema: z.literal('node-route-fragment/v1'),
  identity: ReleaseObservationIdentitySchema,
  routeId: IdentifierSchema,
  /** Derived by the node from the include directory it owns; never declared. */
  file: absolutePath('route fragment path must be absolute'),
  sha256: Sha256HexSchema,
  exposure: RouteExposureSchema,
  bindAddress: z.string().min(1),
  domains: z.array(DomainSchema).min(1),
  listeners: z
    .array(
      z.strictObject({ port: z.number().int().min(1).max(65_535), tls: z.boolean() }),
    )
    .min(1),
  upstream: z.string().min(1),
  certificate: RouteCertificateStatusSchema.nullable().default(null),
  logging: DeploymentRouteLogInventorySchema.optional(),
});
export type NodeRouteFragment = z.infer<typeof NodeRouteFragmentSchema>;

export const RETIRED_NODE_ROUTE_CONTENTS =
  '# route ownership transferred to the node fragment\n';

export const DeploymentRoutePredecessorSchema = z.strictObject({
  file: CredentialPathSchema,
  sha256: Sha256HexSchema,
  scope: z.enum(['whole-file', 'domain-servers']).optional(),
  /**
   * Directives of the reviewed file that no field of the grant carries and that its owner accepts
   * to lose, by their text as the refusal names them. Without it a takeover that would drop one
   * is refused. Written only for a node whose DevKit reads it: an older one refuses the key.
   */
  acceptedLosses: z.array(z.string().min(1)).optional(),
});
export type DeploymentRoutePredecessor = z.infer<typeof DeploymentRoutePredecessorSchema>;

export const DeploymentRouteCheckpointSchema = z.strictObject({
  file: AbsolutePathSchema,
  previousContents: z.string().nullable(),
  /** null records an intentional removal; omitted means an older checkpoint. */
  installedSha256: Sha256HexSchema.nullable().optional(),
  retired: z
    .array(
      z.strictObject({
        file: AbsolutePathSchema,
        previousContents: z.string(),
        installedContents: z.string().optional(),
      }),
    )
    .optional(),
  registry: z
    .strictObject({
      stateRoot: AbsolutePathSchema,
      identity: ReleaseObservationIdentitySchema,
      domains: z.array(DomainSchema).min(1),
      installedSha256: Sha256HexSchema,
      previousRoutes: z.array(NodeRouteFragmentSchema),
    })
    .optional(),
});
export type DeploymentRouteCheckpoint = z.infer<typeof DeploymentRouteCheckpointSchema>;
