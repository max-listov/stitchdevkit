import path from 'node:path';
import {
  type AdmittedRoute,
  type ApplyDeploymentRouteInput,
  isRefusal,
  type RoutePlanEntry,
  type RouteRefusal,
  refusal,
} from './apply-input.ts';
import { acceptedRouteDomainPolicy, routeLoggingIdentity } from './domain-policy.ts';
import { routeCertificateFiles } from './issued-certificate.ts';
import { inspectRouteCertificate, type RouteCertificateStatus } from './route-tls.ts';
import { CredentialPathSchema, NginxAddressSchema } from './schema.ts';

type Declared = Omit<AdmittedRoute, 'certificate'> & { requiresTls: boolean };

/** The checks that read only what the node and the deployment declared. */
function admitDeclaration(
  input: ApplyDeploymentRouteInput,
  plan: RoutePlanEntry,
): Declared | RouteRefusal {
  const { role, binding, exposure } = plan;
  const domainPolicy = acceptedRouteDomainPolicy({
    identity: input.identity,
    domains: binding.domains,
    domainPolicies: input.ownership.domainPolicies,
  });
  if (input.ownership.includeRoot && !domainPolicy)
    return refusal(
      'domain-ownership-undeclared',
      'Generation requires one explicit deployment/domain policy; an include directory, TLS owner or logging owner grants no write permission.',
    );
  const includeRoot = input.ownership.includeRoot;
  if ((input.companions?.length ?? 0) > 0 && role.logging && !domainPolicy)
    return refusal(
      'domain-ownership-undeclared',
      'Composed route logging requires an accepted domain policy.',
    );
  const loggingRouteId = routeLoggingIdentity({
    identity: input.identity,
    routeId: role.id,
    domains: binding.domains,
    domainPolicies: input.ownership.domainPolicies,
  });
  if (!includeRoot)
    return refusal(
      'include-root-undeclared',
      'This node declares no route include directory, so it owns no part of the nginx tree.',
    );
  const bindAddress = input.ownership.exposureAddresses[exposure];
  if (!bindAddress)
    return refusal(
      'exposure-address-undeclared',
      `This node declares no address for exposure ${exposure}.`,
    );
  const requiresTls = binding.listeners.some((entry) => entry.tls);
  if (requiresTls && role.tls.owner === 'none')
    return refusal(
      'tls-certificate-undeclared',
      'This route listens with TLS and declares no certificate owner. A TLS listener without a certificate is undeclared, not absent.',
    );
  return { plan, domainPolicy, includeRoot, loggingRouteId, bindAddress, requiresTls };
}

/**
 * Before `nginx -t`, not through it. A fragment naming a certificate that is
 * not there fails the test for the whole tree and takes the neighbours' reload
 * down with it, so the refusal has to happen while nothing is installed.
 */
async function admitCertificate(
  input: ApplyDeploymentRouteInput,
  plan: RoutePlanEntry,
  requiresTls: boolean,
): Promise<RouteCertificateStatus | RouteRefusal> {
  const certificate = await inspectRouteCertificate({
    tls: routeCertificateFiles(plan.role.tls, plan.binding.domains),
    requiresTls,
    ...(input.certificates ? { reader: input.certificates } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (
    certificate.state === 'missing' ||
    certificate.state === 'expired' ||
    certificate.state === 'unreadable'
  )
    return refusal(
      `tls-certificate-${certificate.state}`,
      `${certificate.certificateFile ?? '(no path)'} is ${certificate.state}${
        certificate.notAfter ? ` (expired ${certificate.notAfter})` : ''
      }.${plan.role.tls.owner === 'node-issued' ? ' `devkit setup` asks the node for it.' : ''}`,
    );
  return certificate;
}

/** Credential paths and the listen address are written into the fragment, so both are fenced. */
function admitWrittenValues(
  input: ApplyDeploymentRouteInput,
  plan: RoutePlanEntry,
  bindAddress: string,
): RouteRefusal | null {
  const certificate = routeCertificateFiles(plan.role.tls, plan.binding.domains);
  const credentialRoots = input.ownership.credentialRoots ?? [];
  if (certificate.owner !== 'none') {
    for (const candidate of [certificate.certificateFile, certificate.keyFile]) {
      const safe = CredentialPathSchema.safeParse(candidate);
      if (!safe.success)
        return refusal(
          'config-value-unsafe',
          `${safe.error.issues[0]?.message ?? 'unsafe credential path'}: ${JSON.stringify(candidate)}`,
        );
      /* The node chose these files itself, by the names it granted to the deployment. */
      if (certificate.owner === 'node-issued') continue;
      const contained = credentialRoots.some(
        (root) =>
          path.resolve(candidate) === path.resolve(root) ||
          path.resolve(candidate).startsWith(`${path.resolve(root)}${path.sep}`),
      );
      if (!contained)
        return refusal(
          'credential-path-outside-declared-root',
          `${candidate} is not inside any credential root this node declares.`,
        );
    }
  }
  const address = NginxAddressSchema.safeParse(bindAddress);
  if (!address.success)
    return refusal(
      'config-value-unsafe',
      `${address.error.issues[0]?.message ?? 'unsafe listen address'}: ${JSON.stringify(bindAddress)}`,
    );
  return null;
}

function admitLogging(
  input: ApplyDeploymentRouteInput,
  plan: RoutePlanEntry,
): RouteRefusal | null {
  if (!plan.role.logging) return null;
  if (!input.ownership.logging)
    return refusal(
      'logging-owner-undeclared',
      'This node declares no dedicated logging owner.',
    );
  if (!input.driver.prepareLogSources || !input.driver.inspectLogWriters)
    return refusal(
      'logging-writer-unavailable',
      'The driver cannot prepare and verify owned writers.',
    );
  if (!input.stateRoot)
    return refusal(
      'logging-owner-undeclared',
      'Owned log generations require the node state root.',
    );
  return null;
}

/** Everything that can be refused while nothing is installed, in the order it is refused. */
export async function admitRoute(
  input: ApplyDeploymentRouteInput,
  plan: RoutePlanEntry,
): Promise<AdmittedRoute | RouteRefusal> {
  const declared = admitDeclaration(input, plan);
  if (isRefusal(declared)) return declared;
  const { requiresTls, ...admitted } = declared;
  const certificate = await admitCertificate(input, plan, requiresTls);
  if (isRefusal(certificate)) return certificate;
  const unsafe = admitWrittenValues(input, plan, admitted.bindAddress);
  if (unsafe) return unsafe;
  const logging = admitLogging(input, plan);
  if (logging) return logging;
  return { ...admitted, certificate };
}
