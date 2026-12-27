import { z } from 'zod';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { foreignServerFiles } from '../nginx/foreign-servers.ts';
import type { NginxFragmentDriver, NodeRouteLock } from '../route/driver.ts';
import {
  issuedCertificateName,
  routeCertificateFiles,
} from '../route/issued-certificate.ts';
import type { NodeRouteOwnership } from '../route/plan.ts';
import { type CertificateReader, inspectRouteCertificate } from '../route/route-tls.ts';
import type { CertificateRequestOutcome } from './certbot.ts';
import {
  askNames,
  type NameAnswer,
  type ReadPage,
  withChallengeServer,
} from './challenge-server.ts';
import { challengeRoot, judgeDomainGrant } from './domain-grant.ts';

/** One line for the DNS of a name, as the person who holds the domain types it. */
export const DnsRecordSchema = z.strictObject({
  name: z.string().min(1),
  type: z.enum(['A', 'AAAA']),
  value: z.string().min(1),
});
type DnsRecord = z.infer<typeof DnsRecordSchema>;

export const SiteAddressResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('site-address/v1'),
    status: z.literal('ready'),
    domains: z.array(z.string().min(1)).min(1),
    /** `kept` when a certificate that covers the names was there. */
    certificate: z.enum(['issued', 'kept']),
    notAfter: z.string().min(1).nullable(),
  }),
  z.strictObject({
    schema: z.literal('site-address/v1'),
    status: z.literal('refused'),
    domains: z.array(z.string().min(1)),
    code: z.enum([
      'site-address-nginx-undeclared',
      'site-address-served-by-hand',
      'site-address-domain-refused',
      'site-address-dns-waits',
      'site-address-certbot-missing',
      'site-address-certificate-refused',
    ]),
    reason: z.string().min(1),
    nextStep: z.string().min(1),
    /** The records to add, when the names do not lead to this node yet. */
    records: z.array(DnsRecordSchema).default([]),
  }),
]);
export type SiteAddressResult = z.infer<typeof SiteAddressResultSchema>;
type Refusal = Extract<SiteAddressResult, { status: 'refused' }>;

function dnsRecords(domain: string, addresses: readonly string[]): DnsRecord[] {
  return addresses.map((value) => ({
    name: domain,
    type: value.includes(':') ? 'AAAA' : 'A',
    value,
  }));
}

type NameElsewhere = Exclude<NameAnswer, { status: 'this-node' }>;

/**
 * The names that do not lead here. A machine behind a translated address may be unable to reach itself by
 * its own name while the internet can, so there silence says nothing: the authority asks from outside and
 * its answer decides.
 */
async function waitingNames(
  answers: readonly NameAnswer[],
  node: Pick<SiteAddressNode, 'publicAddresses' | 'resolves'>,
): Promise<NameElsewhere[]> {
  const waiting: NameElsewhere[] = [];
  for (const answer of answers) {
    if (answer.status === 'this-node') continue;
    if (
      answer.status === 'unanswered' &&
      node.publicAddresses.length === 0 &&
      (await node.resolves(answer.domain))
    )
      continue;
    waiting.push(answer);
  }
  return waiting;
}

export interface SiteAddressNode {
  readonly ownership: NodeRouteOwnership;
  readonly driver: NginxFragmentDriver;
  readonly lock: NodeRouteLock;
  readonly stateRoot: string;
  readonly profileFile: string;
  readonly zones: readonly string[];
  /** The addresses the machine has on the internet; empty behind a translated one. */
  readonly publicAddresses: readonly string[];
  readonly read: ReadPage;
  /** Whether the name has a record at all. */
  resolves(domain: string): Promise<boolean>;
  readonly certificates: CertificateReader & {
    /** Whether the certificate in this file stands for the name. */
    covers(file: string, domain: string): Promise<boolean>;
  };
  /** Ask certbot; `missing` when the machine has none. */
  issue(input: {
    readonly name: string;
    readonly domains: readonly string[];
    readonly root: string;
  }): Promise<CertificateRequestOutcome>;
  grant(): Promise<void>;
}

/**
 * Give the names of a site an address people can open: the names lead to this node, a certificate stands
 * for them, and the profile lets the deployment write its server.
 *
 * Every step is asked again at each call and what is there is kept, so a repeated call goes on from the
 * first step that is missing. The grant is written last: until then the node is as it was.
 */
export async function issueSiteAddress(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly domains: readonly string[];
  readonly node: SiteAddressNode;
}): Promise<SiteAddressResult> {
  const { node, identity } = input;
  const domains = [...input.domains].sort();
  const refuse = (
    given: Pick<Refusal, 'code' | 'reason' | 'nextStep'> & Partial<Refusal>,
  ): Refusal => ({
    schema: 'site-address/v1',
    status: 'refused',
    domains,
    records: [],
    ...given,
  });
  const name = issuedCertificateName(domains);
  const { includeRoot } = node.ownership;
  const bindAddress = node.ownership.exposureAddresses.public;
  if (!includeRoot || !bindAddress)
    return refuse({
      code: 'site-address-nginx-undeclared',
      reason: `the profile of the node (${node.profileFile}) names no ${includeRoot ? 'public address of nginx' : 'directory of nginx servers it owns'}`,
      nextStep: `The owner of the node adds to ${node.profileFile}: "routes": {"includeRoot": "/etc/nginx/stitchdevkit-routes", "exposureAddresses": {"public": "0.0.0.0"}}, makes that directory and includes it from the http block of nginx: include /etc/nginx/stitchdevkit-routes/*.conf;`,
    });
  const grant = judgeDomainGrant({
    identity,
    domains,
    zones: node.zones,
    domainPolicies: node.ownership.domainPolicies ?? [],
  });
  if (grant.status === 'refused')
    return refuse({
      code: 'site-address-domain-refused',
      reason: grant.reason,
      nextStep: grant.nextStep,
    });
  const root =
    grant.status === 'granted' ? grant.challengeRoot : challengeRoot(node.stateRoot);
  if (root === null)
    return refuse({
      code: 'site-address-domain-refused',
      reason:
        'the profile of the node gives these names to the deployment and does not say where their challenges lie, so a certificate could not be renewed',
      nextStep: `The owner of the node adds to that entry of routes.domainPolicies in ${node.profileFile}: "acme": {"root": "${challengeRoot(node.stateRoot)}", "match": "prefer-prefix"}`,
    });
  const ready = async (
    certificate: 'issued' | 'kept',
    notAfter: string | null,
  ): Promise<SiteAddressResult> => {
    if (grant.status === 'open') await node.grant();
    return { schema: 'site-address/v1', status: 'ready', domains, certificate, notAfter };
  };
  const tls = routeCertificateFiles({ owner: 'node-issued' }, domains);
  const inspect = () =>
    inspectRouteCertificate({ tls, requiresTls: true, reader: node.certificates });
  const current = await inspect();
  if (
    tls.owner !== 'none' &&
    (current.state === 'valid' || current.state === 'expiring') &&
    (
      await Promise.all(
        domains.map((domain) => node.certificates.covers(tls.certificateFile, domain)),
      )
    ).every(Boolean)
  )
    return ready('kept', current.notAfter);
  const effective = await node.driver.effectiveConfig();
  if (effective.status !== 'ok')
    throw new Error(
      'site-address-nginx-unreadable: nginx -T did not print its configuration',
    );
  const foreign = await foreignServerFiles({
    driver: node.driver,
    effectiveText: effective.text,
    includeRoot,
    domains,
  });
  if (foreign.length > 0)
    return refuse({
      code: 'site-address-served-by-hand',
      reason: `${foreign.join(', ')} answers for ${domains.join(', ')} already`,
      nextStep:
        'Take the names out of that file, or keep its certificate: name the files in the declaration with tls.owner external',
    });
  const outcome = await withChallengeServer(
    { domains, bindAddress, includeRoot, root, driver: node.driver, lock: node.lock },
    async (): Promise<Refusal | null> => {
      const answers = await askNames({ domains, root, read: node.read });
      const waiting = await waitingNames(answers, node);
      if (waiting.length > 0)
        return refuse({
          code: 'site-address-dns-waits',
          reason: waiting
            .map((one) => `${one.domain} does not lead to this node: ${one.detail}`)
            .join('; '),
          nextStep:
            node.publicAddresses.length > 0
              ? 'Add the records where the domain is managed, and repeat the command when they answer'
              : 'Point the names at the internet address of this node where the domain is managed, and repeat the command. The machine has only private addresses of its own, so it cannot name that one',
          records: waiting.flatMap(({ domain }) =>
            dnsRecords(domain, node.publicAddresses),
          ),
        });
      const issued = await node.issue({ name, domains, root });
      if (issued.status === 'issued') return null;
      if (issued.status === 'missing')
        return refuse({
          code: 'site-address-certbot-missing',
          reason: 'the node has no certbot, which asks for the certificate and renews it',
          nextStep: 'Install it on the node: apt-get install certbot',
        });
      return refuse({
        code: 'site-address-certificate-refused',
        reason: `the certificate authority gave no certificate: ${issued.detail}`,
        nextStep: 'Correct what it names and repeat the command; nginx is as it was',
      });
    },
  );
  if (outcome) return outcome;
  return ready('issued', (await inspect()).notAfter);
}
