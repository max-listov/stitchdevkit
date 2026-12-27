import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import {
  CredentialPathSchema,
  type DeploymentRouteBinding,
  DeploymentRouteBindingSchema,
  DeploymentRoutePredecessorSchema,
  NginxAddressSchema,
  routeBindingDestination,
} from './schema.ts';

const DurationSchema = z.string().regex(/^[0-9]+(?:ms|s|m|h|d)?$/);
const SizeSchema = z.string().regex(/^[0-9]+[kKmMgG]?$/);

/** Trusted node policy augments the role; a repository never supplies nginx text. */
export const NodeRouteProxyPolicySchema = z.strictObject({
  includes: z.array(CredentialPathSchema).default([]),
  upstreamAlias: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]*$/)
    .optional(),
  uriSuffix: z
    .string()
    .regex(/^\/(?:[A-Za-z0-9._~-]+\/?)*$/)
    .optional(),
  connectTimeout: DurationSchema.optional(),
  readTimeout: DurationSchema.optional(),
  sendTimeout: DurationSchema.optional(),
  buffering: z.boolean().optional(),
  maxTempFileSize: SizeSchema.optional(),
});
export type NodeRouteProxyPolicy = z.infer<typeof NodeRouteProxyPolicySchema>;

export function routeProxyUpstream(
  binding: DeploymentRouteBinding,
  proxy?: NodeRouteProxyPolicy,
  physical = false,
): string {
  /* Files are served, not proxied: the destination is the directory, and no alias stands for it. */
  if (binding.serving) return routeBindingDestination(binding);
  const endpoint =
    !physical && proxy?.upstreamAlias
      ? proxy.upstreamAlias
      : `${binding.upstreamHost}:${binding.upstreamPort}`;
  return `http://${endpoint}${proxy?.uriSuffix ?? ''}`;
}

/** Node-owned policy survives a release; it is not inferred from the repository. */
export const NodeRouteDomainPolicySchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  domains: DeploymentRouteBindingSchema.shape.domains,
  redirectHttpToHttps: z.boolean().default(false),
  additionalListenAddresses: z.array(NginxAddressSchema).default([]),
  http2: z.boolean().default(false),
  serverIncludes: z.array(CredentialPathSchema).default([]),
  tlsIncludes: z.array(CredentialPathSchema).default([]),
  sslDhparamFile: CredentialPathSchema.optional(),
  clientMaxBodySize: SizeSchema.optional(),
  acme: z
    .strictObject({
      root: CredentialPathSchema,
      match: z.enum(['prefix', 'prefer-prefix', 'well-known-regex']).default('prefix'),
      defaultType: z.enum(['text/plain', 'application/octet-stream']).optional(),
      placement: z.enum(['service', 'redirect', 'both']).default('both'),
    })
    .optional(),
  forwardedFor: z.enum(['append', 'remote-address']).default('append'),
  connection: z.enum(['inherited', 'upgrade']).default('inherited'),
  proxyCacheBypass: z.boolean().default(false),
  proxyPolicies: z
    .record(z.string().regex(/^[a-z0-9-]+$/), NodeRouteProxyPolicySchema)
    .default({}),
  /**
   * The vhost this grant takes the domain over from: a file somebody wrote by hand, named with
   * the digest of the bytes that were reviewed. The first release that finds a server for the
   * domain outside the node's include directory retires exactly those bytes in the same
   * transaction that installs the node's fragment, and restores them if anything after fails.
   * Once the domain is the node's the entry names nothing that is there and is not read again,
   * so it may stay in the profile as the record of what was replaced.
   */
  predecessor: DeploymentRoutePredecessorSchema.optional(),
});
export type NodeRouteDomainPolicy = z.infer<typeof NodeRouteDomainPolicySchema>;

/** Only one exact deployment/domain grant authorizes generation; omission grants nothing. */
export function acceptedRouteDomainPolicy(input: {
  identity: ReleaseObservationIdentity;
  domains: readonly string[];
  domainPolicies?: readonly NodeRouteDomainPolicy[];
}): NodeRouteDomainPolicy | null {
  const matches =
    input.domainPolicies?.filter(
      (one) =>
        canonicalJson(one.identity) === canonicalJson(input.identity) &&
        canonicalJson([...one.domains].sort()) ===
          canonicalJson([...input.domains].sort()),
    ) ?? [];
  if (matches.length !== 1) return null;
  if (
    input.domainPolicies?.some(
      (one) =>
        canonicalJson(one.identity) !== canonicalJson(input.identity) &&
        one.domains.some((domain) => input.domains.includes(domain)),
    )
  )
    return null;
  return matches[0] ?? null;
}

export function deploymentRouteGroupId(domains: readonly string[]): string {
  return `domain-${canonicalDigest([...domains].sort()).slice(0, 16)}`;
}

/** One server composition has one writer namespace; role IDs still identify locations. */
export function routeLoggingIdentity(input: {
  identity: ReleaseObservationIdentity;
  routeId: string;
  domains: readonly string[];
  domainPolicies?: readonly NodeRouteDomainPolicy[];
}): string {
  return acceptedRouteDomainPolicy(input)
    ? deploymentRouteGroupId(input.domains)
    : input.routeId;
}
