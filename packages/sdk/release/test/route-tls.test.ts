import { describe, expect, test } from 'bun:test';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type {
  DeploymentRouteRole,
  RouteTlsDeclaration,
} from '../src/contract/routing.ts';
import { applyDeploymentRoute } from '../src/node/route/apply.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { foreignConfigFingerprint } from '../src/node/route/fingerprint.ts';
import {
  type RouteCertificateFiles,
  routeCertificateFiles,
} from '../src/node/route/issued-certificate.ts';
import { planDeploymentRoute } from '../src/node/route/plan.ts';
import { renderDeploymentRouteFragment } from '../src/node/route/render.ts';
import {
  type CertificateReader,
  certificatePathsExpectedToChange,
  createOpensslCertificateReader,
  describeRouteCertificate,
  inspectRouteCertificate,
  routeCertificateKey,
} from '../src/node/route/route-tls.ts';
import type { DeploymentRouteBinding } from '../src/node/route/schema.ts';

const INCLUDE_ROOT = '/etc/stitchdevkit/nginx';
const LIVE = '/etc/letsencrypt/live/shop';
const ownership = {
  includeRoot: INCLUDE_ROOT,
  exposureAddresses: { public: '0.0.0.0', tailnet: '100.64.0.1' },
  credentialRoots: [LIVE],
  domainPolicies: ['production', 'preview'].map((environment) =>
    NodeRouteDomainPolicySchema.parse({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment,
      },
      domains: [
        environment === 'production' ? 'shop.example.invalid' : 'preview.example.invalid',
      ],
    }),
  ),
};

/* Lock and fence are mandatory inputs; certificate ownership is what varies here. */
const serial = async <T>(action: () => Promise<T>): Promise<T> => await action();

async function fence(
  driver: NginxFragmentDriver,
  certificate: RouteCertificateFiles = external,
) {
  const effective = await driver.effectiveConfig();
  if (effective.status !== 'ok') throw new Error('unreachable');
  return foreignConfigFingerprint(
    effective.text,
    INCLUDE_ROOT,
    certificatePathsExpectedToChange(certificate),
  );
}
const now = () => new Date('2026-08-24T05:00:00.000Z');

const deployment = (environment: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment,
});

const external: Extract<RouteTlsDeclaration, { owner: 'external' }> = {
  owner: 'external',
  certificateFile: `${LIVE}/fullchain.pem`,
  keyFile: `${LIVE}/privkey.pem`,
};

const role = (
  tls: DeploymentRouteRole['tls'],
  exposure: DeploymentRouteRole['exposure'] = null,
): DeploymentRouteRole => ({
  id: 'api',
  targetId: 'backend',
  pathPrefix: '/',
  exposure,
  tls,
});

const binding: DeploymentRouteBinding = {
  domains: ['shop.example.invalid'],
  listeners: [{ port: 443, tls: true }],
  upstreamPort: 41_000,
  upstreamHost: '127.0.0.1',
};

function reader(
  answer: Awaited<ReturnType<CertificateReader['read']>>,
): CertificateReader {
  return { read: async () => answer };
}

function fakeNginx(foreign = 'server { listen 80; }') {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const state = { foreign, certificateBody: 'ssl stapling on;' };
  const driver: NginxFragmentDriver = {
    async readFragment(file) {
      return files.get(file) ?? null;
    },
    async writeFragment(file, contents) {
      calls.push('write');
      files.set(file, contents);
    },
    async removeFragment(file) {
      files.delete(file);
    },
    async effectiveConfig() {
      return {
        status: 'ok',
        text: [
          `# configuration file /etc/nginx/nginx.conf:\n${state.foreign}\n`,
          `# configuration file ${LIVE}/options-ssl-nginx.conf:\n${state.certificateBody}\n`,
        ].join(''),
      };
    },
    async test() {
      calls.push('test');
      return { ok: true };
    },
    async reload() {
      calls.push('reload');
    },
  };
  return { driver, files, calls, state };
}

describe('route certificate ownership', () => {
  test('refuses a TLS listener that declares no certificate owner', async () => {
    const nginx = fakeNginx();

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role: role({ owner: 'none' }),
        binding,
      }),
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      now,
    });

    expect(outcome).toMatchObject({ reason: 'tls-certificate-undeclared' });
    expect(nginx.calls).toEqual([]);
  });

  /*
   * The refusal has to happen while nothing is installed: a fragment naming a
   * certificate that is not there fails `nginx -t` for the whole tree and takes
   * the neighbours' reload down with it.
   */
  test('refuses a missing certificate before nginx tests anything', async () => {
    const nginx = fakeNginx();

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role: role(external),
        binding,
      }),
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      certificates: reader({ status: 'missing' }),
      now,
    });

    expect(outcome).toMatchObject({ reason: 'tls-certificate-missing' });
    expect(nginx.calls).toEqual([]);
    expect(nginx.files.size).toBe(0);
  });

  test('refuses an expired certificate and tells an unreadable one apart', async () => {
    const nginx = fakeNginx();
    const plan = planDeploymentRoute({
      identity: deployment('production'),
      role: role(external),
      binding,
    });

    const expired = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      certificates: reader({ status: 'ok', notAfter: '2026-08-01T00:00:00.000Z' }),
      now,
    });
    const unreadable = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      certificates: reader({ status: 'unreadable' }),
      now,
    });

    expect(expired).toMatchObject({ reason: 'tls-certificate-expired' });
    expect(unreadable).toMatchObject({ reason: 'tls-certificate-unreadable' });
  });

  test('installs a valid certificate and writes it into the fragment', async () => {
    const nginx = fakeNginx();

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role: role(external),
        binding,
      }),
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      certificates: reader({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
      now,
    });

    if (outcome.status !== 'installed') throw new Error('unreachable');
    expect(outcome.fragment.certificate).toMatchObject({ state: 'valid' });
    expect(nginx.files.get(outcome.fragment.file)).toContain(
      `ssl_certificate ${LIVE}/fullchain.pem;`,
    );
  });

  /* An expiry has to be a warning before it is a refusal. */
  test('finds the certificate it issued by the names of the route', async () => {
    const nginx = fakeNginx();
    const read: string[] = [];
    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role: role({ owner: 'node-issued' }),
        binding,
      }),
      /* The node chose the file, so no root has to be declared for it. */
      ownership: { ...ownership, credentialRoots: [] },
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(
        nginx.driver,
        routeCertificateFiles({ owner: 'node-issued' }, binding.domains),
      ),
      certificates: {
        read: async (file) => {
          read.push(file);
          return { status: 'ok', notAfter: '2026-12-01T00:00:00.000Z' };
        },
      },
      now,
    });

    const issued = '/etc/letsencrypt/live/shop.example.invalid';
    expect(outcome).toMatchObject({
      status: 'installed',
      fragment: { certificate: { owner: 'node-issued', state: 'valid' } },
    });
    expect(read).toEqual([`${issued}/fullchain.pem`]);
    expect([...nginx.files.values()].join('')).toContain(
      `ssl_certificate ${issued}/fullchain.pem;\n    ssl_certificate_key ${issued}/privkey.pem;`,
    );
  });

  test('asks for no certificate a web server cannot prove', () => {
    const files = (domains: string[]) =>
      routeCertificateFiles({ owner: 'node-issued' }, domains);
    expect(files(['www.example.invalid', 'example.invalid'])).toMatchObject({
      certificateFile: '/etc/letsencrypt/live/example.invalid/fullchain.pem',
    });
    expect(() => files(['*.example.invalid'])).toThrow('route-certificate-not-issuable');
    expect(routeCertificateFiles(external, ['*.example.invalid'])).toBe(external);
  });

  test('reports an expiring certificate without refusing it', async () => {
    const status = await inspectRouteCertificate({
      tls: external,
      requiresTls: true,
      reader: reader({ status: 'ok', notAfter: '2026-09-01T00:00:00.000Z' }),
      now,
    });

    expect(status).toMatchObject({ state: 'expiring', daysRemaining: 7 });
    expect(describeRouteCertificate(status)).toContain('expiring');
  });

  test('says no TLS for a route that declares none', async () => {
    const status = await inspectRouteCertificate({
      tls: { owner: 'none' },
      requiresTls: false,
    });

    expect(status).toMatchObject({ state: 'not-required', certificateFile: null });
    expect(describeRouteCertificate(status)).toBe('no TLS');
  });

  /*
   * A renewer is a second writer to the same global resource, on its own
   * schedule. Its legitimate change must not read as a stranger editing the tree.
   */
  test('lets a renewal move the certificate without blocking the reload', async () => {
    const nginx = fakeNginx();
    const captured = await nginx.driver.effectiveConfig();
    if (captured.status !== 'ok') throw new Error('unreachable');
    const before = foreignConfigFingerprint(
      captured.text,
      INCLUDE_ROOT,
      certificatePathsExpectedToChange(external),
    );
    nginx.state.certificateBody = 'ssl stapling on; # renewed';

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role: role(external),
        binding,
      }),
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: before,
      certificates: reader({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
      now,
    });

    expect(outcome).toMatchObject({ status: 'installed' });
    expect(nginx.calls).toContain('reload');
  });

  test('still blocks the reload for an edit outside the known paths', async () => {
    const nginx = fakeNginx();
    const captured = await nginx.driver.effectiveConfig();
    if (captured.status !== 'ok') throw new Error('unreachable');
    const before = foreignConfigFingerprint(
      captured.text,
      INCLUDE_ROOT,
      certificatePathsExpectedToChange(external),
    );
    nginx.state.foreign = 'server { listen 80; server_name someone-else.invalid; }';

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role: role(external),
        binding,
      }),
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: before,
      certificates: reader({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
      now,
    });

    expect(outcome).toMatchObject({ reason: 'foreign-config-changed' });
    if (outcome.status !== 'refused') throw new Error('unreachable');
    expect(outcome.changed).toEqual(['changed /etc/nginx/nginx.conf']);
  });

  /*
   * A public preview becomes a decision. Before ownership existed it was
   * impossible for the wrong reason — not privacy, but the absence of a
   * certificate — and the two are not the same answer.
   */
  test('makes a public preview possible with a certificate and refuses it without', async () => {
    const nginx = fakeNginx();
    const published = await applyDeploymentRoute({
      identity: deployment('preview'),
      plan: planDeploymentRoute({
        identity: deployment('preview'),
        role: role(external, 'public'),
        binding: { ...binding, domains: ['preview.example.invalid'] },
      }),
      ownership,
      driver: nginx.driver,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      certificates: reader({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
      now,
    });
    const refused = await applyDeploymentRoute({
      identity: deployment('preview'),
      plan: planDeploymentRoute({
        identity: deployment('preview'),
        role: role(external, 'public'),
        binding: { ...binding, domains: ['preview.example.invalid'] },
      }),
      ownership,
      driver: fakeNginx().driver,
      certificates: reader({ status: 'missing' }),
      now,
    });

    if (published.status !== 'installed') throw new Error('unreachable');
    expect(published.fragment.exposure).toBe('public');
    expect(published.fragment.bindAddress).toBe('0.0.0.0');
    /* Not a silent fall back to tailnet: a refusal that names the certificate. */
    expect(refused).toMatchObject({ reason: 'tls-certificate-missing' });
  });

  test('keeps issuance outside the boundary it claims', () => {
    expect(certificatePathsExpectedToChange({ owner: 'none' })).toEqual([]);
    expect(certificatePathsExpectedToChange(external)).toEqual([
      `${LIVE}/fullchain.pem`,
      `${LIVE}/privkey.pem`,
      LIVE,
    ]);
  });

  test('renders no ssl directives for a route that serves no TLS', () => {
    const rendered = renderDeploymentRouteFragment({
      identity: deployment('preview'),
      role: role({ owner: 'none' }),
      binding: { ...binding, listeners: [{ port: 80, tls: false }] },
      exposure: 'tailnet',
      bindAddress: '100.64.0.1',
    });

    expect(rendered.contents).not.toContain('ssl_certificate');
  });

  test('keys one route certificate the same way everywhere', () => {
    expect(
      routeCertificateKey({
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
        routeId: 'api',
      }),
    ).toBe('shop/primary/production/api');
  });

  test('has a reader that asks the real openssl', () => {
    expect(typeof createOpensslCertificateReader().read).toBe('function');
  });
});
