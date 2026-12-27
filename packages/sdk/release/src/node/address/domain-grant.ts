import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { HostAppsProfileSchema } from '../../host-apps/profile.ts';
import {
  acceptedRouteDomainPolicy,
  type NodeRouteDomainPolicy,
} from '../route/domain-policy.ts';
import { issuedCertificateName } from '../route/issued-certificate.ts';
import { withNodeStateLock } from '../state-lock.ts';

/** Where the proofs of a certificate authority lie, for the first issue and for every renewal. */
export function challengeRoot(stateRoot: string): string {
  return path.join(stateRoot, 'acme-challenges');
}

/** The zone of the node a name lies in: the name itself, or one under it. */
function zoneOfDomain(domain: string, zones: readonly string[]): string | null {
  return zones.find((zone) => domain === zone || domain.endsWith(`.${zone}`)) ?? null;
}

export type DomainGrant =
  /**
   * The profile of the node names this deployment for exactly these names. `challengeRoot` is where
   * their server answers a certificate authority; without it nothing could renew a certificate.
   */
  | { readonly status: 'granted'; readonly challengeRoot: string | null }
  /** Nobody holds the names, and the owner of the node opened their zone. */
  | { readonly status: 'open' }
  | { readonly status: 'refused'; readonly reason: string; readonly nextStep: string };

/** Whether a deployment may take its names on this node, by what the owner of the node wrote. */
export function judgeDomainGrant(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly domains: readonly string[];
  readonly domainPolicies: readonly NodeRouteDomainPolicy[];
  readonly zones: readonly string[];
}): DomainGrant {
  const accepted = acceptedRouteDomainPolicy(input);
  if (accepted) return { status: 'granted', challengeRoot: accepted.acme?.root ?? null };
  const own = canonicalJson(input.identity);
  const holder = input.domainPolicies.find(
    (policy) =>
      canonicalJson(policy.identity) !== own &&
      policy.domains.some((domain) => input.domains.includes(domain)),
  );
  if (holder)
    return {
      status: 'refused',
      reason: `the node gave ${holder.domains.join(', ')} to ${holder.identity.projectId}/${holder.identity.environment}`,
      nextStep:
        'Choose another name in .passport.json, or have the owner of the node change routes.domainPolicies in its profile',
    };
  /* A site that adds a name or leaves one keeps the names it has, in an open zone or not. */
  const held = new Set(
    input.domainPolicies
      .filter((policy) => canonicalJson(policy.identity) === own)
      .flatMap((policy) => policy.domains),
  );
  const outside = input.domains.filter(
    (domain) => !held.has(domain) && zoneOfDomain(domain, input.zones) === null,
  );
  if (outside.length === 0) return { status: 'open' };
  return {
    status: 'refused',
    reason: `${outside.join(', ')} lies in no zone the owner of the node opened for projects`,
    nextStep: `The owner of the node opens it once: devkit settings site-zones --value '${JSON.stringify([...input.zones, ...outside])}' --why '<reason>'`,
  };
}

const ProfileDocumentSchema = z.looseObject({
  routes: z.looseObject({ domainPolicies: z.array(z.unknown()).optional() }).optional(),
});

/**
 * Change the grants of the profile and nothing else of its text: every other line stays as its owner
 * wrote it, and every DevKit that reads the profile knows the fields. `change` answers `null` when
 * there is nothing to write.
 */
async function changeDomainPolicies(
  node: { readonly profileFile: string; readonly stateRoot: string },
  change: (
    policies: readonly NodeRouteDomainPolicy[],
    written: readonly unknown[],
  ) => Promise<readonly unknown[] | null>,
): Promise<void> {
  await withNodeStateLock(
    { stateRoot: node.stateRoot, name: 'node-update' },
    async () => {
      const written: unknown = JSON.parse(await readFile(node.profileFile, 'utf8'));
      const policies = HostAppsProfileSchema.parse(written).routes?.domainPolicies;
      const document = ProfileDocumentSchema.parse(written);
      const domainPolicies = await change(
        policies ?? [],
        document.routes?.domainPolicies ?? [],
      );
      if (domainPolicies === null) return;
      const next = { ...document, routes: { ...document.routes, domainPolicies } };
      HostAppsProfileSchema.parse(next);
      await writeFileAtomic(node.profileFile, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o644,
        durability: 'directory',
      });
    },
  );
}

/** Write the grant of names in an open zone. */
export async function writeDomainGrant(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly domains: readonly string[];
  readonly profileFile: string;
  readonly stateRoot: string;
  readonly zones: readonly string[];
}): Promise<void> {
  await changeDomainPolicies(input, async (domainPolicies, written) => {
    const grant = judgeDomainGrant({ ...input, domainPolicies });
    if (grant.status === 'granted') return null;
    if (grant.status === 'refused') throw new Error(`site-domain-taken: ${grant.reason}`);
    return [
      ...written,
      {
        identity: input.identity,
        domains: [...input.domains].sort(),
        redirectHttpToHttps: true,
        acme: { root: challengeRoot(input.stateRoot), match: 'prefer-prefix' },
      },
    ];
  });
}

/**
 * Give back the names a deployment no longer serves, each with its certificate: a certificate nobody
 * answers the challenges of fails at every renewal. Only a grant this module wrote is taken back, told
 * by its place of challenges; what the owner of the node wrote is theirs. The certificate goes first, so
 * a refusal leaves the grant that says there is something to repeat.
 */
export async function withdrawDomainGrants(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly profileFile: string;
  readonly stateRoot: string;
  /** The sets of names the deployment serves or is about to; without any it leaves the node. */
  readonly keep?: readonly (readonly string[])[];
  readonly removeCertificate: (certificate: {
    readonly name: string;
    readonly root: string;
  }) => Promise<void>;
}): Promise<void> {
  const root = challengeRoot(input.stateRoot);
  const named = (domains: readonly string[]) => canonicalJson([...domains].sort());
  const kept = new Set((input.keep ?? []).map(named));
  await changeDomainPolicies(input, async (policies, written) => {
    const leaves = policies.map(
      (policy) =>
        canonicalJson(policy.identity) === canonicalJson(input.identity) &&
        policy.acme?.root === root &&
        !kept.has(named(policy.domains)),
    );
    if (!leaves.includes(true)) return null;
    /* A site that only added a name has both grants for one certificate. */
    const names = (leaving: boolean) =>
      new Set(
        policies
          .filter(
            (policy, index) => policy.acme?.root === root && leaves[index] === leaving,
          )
          .map((policy) => issuedCertificateName(policy.domains)),
      );
    const staying = names(false);
    for (const name of names(true))
      if (!staying.has(name)) await input.removeCertificate({ name, root });
    return written.filter((_, index) => !leaves[index]);
  });
}
