import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { DeploymentRouteRole } from '../src/contract/routing.ts';
import { effectiveNginxServers } from '../src/node/nginx/nginx-effective-logging.ts';
import { applyDeploymentRoute } from '../src/node/route/apply.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import {
  createDefaultNginxFragmentDriver,
  type NginxFragmentDriver,
  restoreDeploymentRoute,
} from '../src/node/route/driver.ts';
import { foreignConfigFingerprint } from '../src/node/route/fingerprint.ts';
import { nodeRouteOwnership, planDeploymentRoute } from '../src/node/route/plan.ts';
import {
  deploymentRouteFragmentFile,
  nodeRouteReloadLockFile,
  renderDeploymentRouteFragment,
  resolveRouteExposure,
  verifyDeploymentRouteFragment,
} from '../src/node/route/render.ts';
import type { CertificateReader } from '../src/node/route/route-tls.ts';
import type { DeploymentRouteBinding } from '../src/node/route/schema.ts';
import {
  describeDeploymentRouteOutcome,
  withDeploymentRoute,
} from '../src/node/route/transaction.ts';

test('one domain composes paths and preserves HTTPS redirect, ACME and node policies', () => {
  const identity = deployment('production');
  const placed = {
    ...binding('shop.invalid', 3100),
    listeners: [
      { port: 80, tls: false },
      { port: 443, tls: true },
    ],
  };
  const policy = NodeRouteDomainPolicySchema.parse({
    identity,
    domains: placed.domains,
    redirectHttpToHttps: true,
    serverIncludes: ['/etc/nginx/security.conf'],
    tlsIncludes: ['/etc/nginx/tls.conf'],
    sslDhparamFile: '/etc/tls/dhparams.pem',
    clientMaxBodySize: '100M',
    acme: { root: '/var/www/certbot' },
    connection: 'upgrade',
    forwardedFor: 'remote-address',
    proxyCacheBypass: true,
  });
  const rendered = renderDeploymentRouteFragment({
    identity,
    role,
    binding: placed,
    exposure: 'public',
    bindAddress: '0.0.0.0',
    domainPolicy: policy,
    companions: [
      {
        role: { ...role, id: 'webhook', pathPrefix: '/webhook/' },
        binding: { ...placed, upstreamPort: 3101 },
        exposure: 'public',
      },
    ],
  });
  expect(effectiveNginxServers(rendered.contents)).toHaveLength(2);
  expect(
    verifyDeploymentRouteFragment(rendered.contents, {
      domains: placed.domains,
      listeners: placed.listeners,
      upstream: rendered.upstream,
      upstreams: [rendered.upstream, 'http://127.0.0.1:3101'],
      httpRedirect: true,
    }),
  ).toEqual({ ok: true });
  for (const directive of [
    'return 301 https://$host$request_uri',
    'root /var/www/certbot',
    'client_max_body_size 100M',
    'include /etc/nginx/security.conf',
    'include /etc/nginx/tls.conf',
    'ssl_dhparam /etc/tls/dhparams.pem',
    'proxy_set_header Connection upgrade',
    'proxy_set_header X-Forwarded-For $remote_addr',
  ])
    expect(rendered.contents).toContain(directive);
  expect(() =>
    renderDeploymentRouteFragment({
      identity,
      role,
      binding: placed,
      exposure: 'public',
      bindAddress: '0.0.0.0',
      companions: [
        { role: { ...role, id: 'duplicate' }, binding: placed, exposure: 'public' },
      ],
    }),
  ).toThrow('repeat a location prefix');
});

test('explicit legacy vhost cutover refuses stale bytes and restores both configurations on failure', async () => {
  const state = fakeNginx();
  const legacy = '/etc/nginx/sites-available/shop.conf';
  const original =
    'server { listen 443 ssl; server_name shop.invalid; location / { proxy_pass http://127.0.0.1:3100; } }';
  state.files.set(legacy, original);
  const placed = binding('shop.invalid', 3100);
  const owned = {
    ...ownership,
    domainPolicies: [
      NodeRouteDomainPolicySchema.parse({
        identity: deployment('production'),
        domains: placed.domains,
      }),
    ],
  };
  const input = {
    identity: deployment('production'),
    plan: planDeploymentRoute({
      identity: deployment('production'),
      role,
      binding: placed,
    }),
    companions: [],
    ownership: owned,
    driver: state.driver,
    certificates,
    lock: serial,
    expectedForeign: await fence(state.driver),
    predecessor: {
      file: legacy,
      sha256: createHash('sha256').update(original).digest('hex'),
    },
  };
  expect(
    await applyDeploymentRoute({
      ...input,
      predecessor: { ...input.predecessor, sha256: '0'.repeat(64) },
    }),
  ).toMatchObject({ status: 'refused', reason: 'foreign-config-changed' });
  expect(state.files.get(legacy)).toBe(original);
  state.fail.test = 'nginx: [emerg] invalid owned fragment';
  expect(await applyDeploymentRoute(input)).toMatchObject({ status: 'refused' });
  expect(state.files.get(legacy)).toBe(original);
  expect(state.files.size).toBe(1);
  delete state.fail.test;
  const installed = await applyDeploymentRoute(input);
  if (installed.status !== 'installed') throw new Error('fixture cutover refused');
  expect(state.files.get(legacy)).toContain('ownership transferred');
  expect(state.files.has(installed.fragment.file)).toBe(true);
  await restoreDeploymentRoute({
    driver: state.driver,
    checkpoint: installed.checkpoint,
  });
  expect(state.files.get(legacy)).toBe(original);
  expect(state.files.has(installed.fragment.file)).toBe(false);
});

const INCLUDE_ROOT = '/etc/stitchdevkit/nginx';
const ownership = {
  includeRoot: INCLUDE_ROOT,
  exposureAddresses: {
    public: '0.0.0.0',
    tailnet: '100.64.0.1',
    localhost: '127.0.0.1',
  },
  credentialRoots: ['/etc/tls'],
  domainPolicies: [
    ['production', 'shop.example.invalid'],
    ['production', 'production.example.invalid'],
    ['preview', 'preview.example.invalid'],
  ].map(([environment, domain]) =>
    NodeRouteDomainPolicySchema.parse({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment,
      },
      domains: [domain],
    }),
  ),
};

/* The lock and the fence are mandatory inputs, so every call supplies them. */
const serial = async <T>(action: () => Promise<T>): Promise<T> => await action();

async function fence(driver: NginxFragmentDriver) {
  const effective = await driver.effectiveConfig();
  if (effective.status !== 'ok') throw new Error('unreachable');
  return foreignConfigFingerprint(effective.text, INCLUDE_ROOT, [
    '/etc/tls/shop/fullchain.pem',
    '/etc/tls/shop/privkey.pem',
    '/etc/tls/shop',
  ]);
}

const deployment = (environment: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment,
});

const role: DeploymentRouteRole = {
  id: 'api',
  targetId: 'backend',
  pathPrefix: '/',
  exposure: null,
  tls: {
    owner: 'external',
    certificateFile: '/etc/tls/shop/fullchain.pem',
    keyFile: '/etc/tls/shop/privkey.pem',
  },
};

/* These deployments terminate TLS; certificate ownership is exercised on its own. */
const certificates: CertificateReader = {
  read: async () => ({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
};

const binding = (domain: string, port: number): DeploymentRouteBinding => ({
  domains: [domain],
  listeners: [{ port: 443, tls: true }],
  upstreamPort: port,
  upstreamHost: '127.0.0.1',
});

function foreignSection(file: string, body: string): string {
  return `# configuration file ${file}:\n${body}\n`;
}

interface FakeNginx {
  driver: NginxFragmentDriver;
  files: Map<string, string>;
  calls: string[];
  foreign: string;
  fail: { test?: string; onWrite?: () => void };
}

function fakeNginx(
  initialForeign = 'server { listen 80; server_name other.invalid; }',
): FakeNginx {
  const state: FakeNginx = {
    files: new Map<string, string>(),
    calls: [],
    foreign: initialForeign,
    fail: {},
    driver: {
      async readFragment(file) {
        return state.files.get(file) ?? null;
      },
      async writeFragment(file, contents) {
        state.calls.push(`write ${file}`);
        state.fail.onWrite?.();
        state.files.set(file, contents);
      },
      async removeFragment(file) {
        if (state.files.delete(file)) state.calls.push(`remove ${file}`);
      },
      async effectiveConfig() {
        const own = [...state.files.entries()]
          .map(([file, contents]) => foreignSection(file, contents))
          .join('');
        return {
          status: 'ok',
          text: `${foreignSection('/etc/nginx/nginx.conf', state.foreign)}${own}`,
        };
      },
      async test() {
        state.calls.push('test');
        return state.fail.test ? { ok: false, message: state.fail.test } : { ok: true };
      },
      async reload() {
        state.calls.push('reload');
      },
    },
  };
  return state;
}

describe('deployment route fragment', () => {
  test('serves one revision on two domains of one machine through two deployments', async () => {
    const nginx = fakeNginx();
    const production = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });
    const preview = await applyDeploymentRoute({
      identity: deployment('preview'),
      plan: planDeploymentRoute({
        identity: deployment('preview'),
        role,
        binding: binding('preview.example.invalid', 41_001),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });

    if (production.status !== 'installed' || preview.status !== 'installed') {
      throw new Error(describeDeploymentRouteOutcome(production));
    }
    expect(production.fragment.file).not.toBe(preview.fragment.file);
    expect(production.fragment.upstream).not.toBe(preview.fragment.upstream);
    expect(nginx.files.size).toBe(2);
  });

  /*
   * `serving` is allowed to mean "listening to what was declared" only because
   * our own bytes are read back by the same grammar that reads the machine.
   */
  test('parses its own bytes back into exactly what it declared', () => {
    const rendered = renderDeploymentRouteFragment({
      identity: deployment('production'),
      role,
      binding: binding('shop.example.invalid', 41_000),
      exposure: 'public',
      bindAddress: '0.0.0.0',
    });

    expect(
      verifyDeploymentRouteFragment(rendered.contents, {
        domains: ['shop.example.invalid'],
        listeners: [{ port: 443, tls: true }],
        upstream: rendered.upstream,
      }),
    ).toEqual({ ok: true });
    expect(
      verifyDeploymentRouteFragment(rendered.contents, {
        domains: ['shop.example.invalid'],
        listeners: [{ port: 443, tls: true }],
        upstream: rendered.upstream.replace('41000', '41001'),
      }),
    ).toMatchObject({ ok: false });
  });

  /* A preview the whole internet can reach is an incident, not an inconvenience. */
  test('does not publish a preview to the public without an explicit decision', () => {
    expect(resolveRouteExposure({ environment: 'preview', declared: null })).toBe(
      'tailnet',
    );
    expect(resolveRouteExposure({ environment: 'production', declared: null })).toBe(
      'public',
    );
    expect(resolveRouteExposure({ environment: 'preview', declared: 'public' })).toBe(
      'public',
    );
  });

  test('refuses when the node declares no address for the exposure class', async () => {
    const nginx = fakeNginx();

    const outcome = await applyDeploymentRoute({
      identity: deployment('preview'),
      plan: planDeploymentRoute({
        identity: deployment('preview'),
        role,
        binding: binding('preview.example.invalid', 41_001),
      }),
      ownership: { ...ownership, exposureAddresses: { public: '0.0.0.0' } },
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });

    expect(outcome).toMatchObject({ reason: 'exposure-address-undeclared' });
    expect(nginx.files.size).toBe(0);
  });

  test('refuses on a node that declares no include directory of its own', async () => {
    const nginx = fakeNginx();

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership: { includeRoot: null, exposureAddresses: {} },
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });

    expect(outcome).toMatchObject({ reason: 'include-root-undeclared' });
    expect(nginx.calls).toEqual([]);
  });

  /*
   * A reload rereads the whole tree by definition and no fragment can opt out.
   * What is achievable is refusing before the reload and naming what moved.
   */
  test('refuses before reload when a foreign part of the tree changed', async () => {
    const nginx = fakeNginx();
    const captured = await nginx.driver.effectiveConfig();
    if (captured.status !== 'ok') throw new Error('unreachable');
    const before = foreignConfigFingerprint(captured.text, INCLUDE_ROOT);
    nginx.foreign = 'server { listen 80; server_name someone-else.invalid; }';

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: before,
    });

    expect(outcome).toMatchObject({ reason: 'foreign-config-changed' });
    if (outcome.status !== 'refused') throw new Error('unreachable');
    expect(outcome.changed).toEqual(['changed /etc/nginx/nginx.conf']);
    expect(nginx.files.size).toBe(0);
    expect(nginx.calls).not.toContain('reload');
  });

  test('leaves a stranger out of its own fingerprint but keeps it visible', async () => {
    const nginx = fakeNginx();
    await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });
    const effective = await nginx.driver.effectiveConfig();
    if (effective.status !== 'ok') throw new Error('unreachable');

    const fingerprint = foreignConfigFingerprint(effective.text, INCLUDE_ROOT);

    expect(fingerprint.files.map((entry) => entry.file)).toEqual([
      '/etc/nginx/nginx.conf',
    ]);
    expect(effective.text).toContain(INCLUDE_ROOT);
  });

  test('tells a config test we broke apart from one somebody else broke', async () => {
    const ours = fakeNginx();
    ours.fail.test = `nginx: [emerg] invalid parameter in ${INCLUDE_ROOT}/shop__primary__production__api.conf:6`;
    const theirs = fakeNginx();
    theirs.fail.test =
      'nginx: [emerg] invalid parameter in /etc/nginx/sites-enabled/other:12';
    const plan = planDeploymentRoute({
      identity: deployment('production'),
      role,
      binding: binding('shop.example.invalid', 41_000),
    });

    const mine = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: ours.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(ours.driver),
    });
    const stranger = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: theirs.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(theirs.driver),
    });

    expect(mine).toMatchObject({ reason: 'config-test-failed-ours' });
    expect(stranger).toMatchObject({ reason: 'config-test-failed-foreign' });
    /* A refused install leaves no bytes behind and never reloads. */
    expect(ours.files.size).toBe(0);
    expect(theirs.calls).not.toContain('reload');
  });

  test('restores the previous bytes when the new fragment fails the test', async () => {
    const nginx = fakeNginx();
    const file = deploymentRouteFragmentFile(
      INCLUDE_ROOT,
      deployment('production'),
      'api',
    );
    nginx.files.set(file, '# the fragment that was serving\n');
    nginx.fail.test = `nginx: [emerg] bad ${INCLUDE_ROOT}/x.conf`;

    await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });

    expect(nginx.files.get(file)).toBe('# the fragment that was serving\n');
  });

  /*
   * The window this closes is the one seen from outside: a route pointing at the
   * new revision while the process is still the old one.
   */
  test('activates before it routes and unwinds both when the route is refused', async () => {
    const nginx = fakeNginx();
    nginx.fail.test = 'nginx: [emerg] invalid parameter in /etc/nginx/foreign.conf:1';
    const order: string[] = [];

    await expect(
      withDeploymentRoute({
        identity: deployment('production'),
        plan: planDeploymentRoute({
          identity: deployment('production'),
          role,
          binding: binding('shop.example.invalid', 41_000),
        }),
        ownership,
        driver: nginx.driver,
        certificates,
        lock: serial,
        expectedForeign: await fence(nginx.driver),
        activate: async () => {
          order.push('activate');
          return 'activated';
        },
        rollback: async () => {
          order.push('rollback');
        },
      }),
    ).rejects.toThrow(/deployment-route-refused: config-test-failed-foreign/);

    expect(order).toEqual(['activate', 'rollback']);
    expect(nginx.files.size).toBe(0);
  });

  test('routes only after activation succeeded', async () => {
    const nginx = fakeNginx();
    const order: string[] = [];
    const originalWrite = nginx.driver.writeFragment;
    nginx.driver.writeFragment = async (file, contents) => {
      order.push('route');
      await originalWrite(file, contents);
    };

    const result = await withDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
      activate: async () => {
        order.push('activate');
        return 'activated';
      },
      rollback: async () => {
        order.push('rollback');
      },
    });

    expect(result.activation).toBe('activated');
    expect(order).toEqual(['activate', 'route']);
  });

  /*
   * A queue, a bot and a scheduler hold no reservation and own no fragment.
   * That is a complete state, not a missing one.
   */
  test('never touches nginx for a deployment that declares no route', async () => {
    const nginx = fakeNginx();
    const plan = planDeploymentRoute({ identity: deployment('production') });

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });

    expect(plan).toEqual({ kind: 'no-route' });
    expect(outcome).toEqual({ status: 'no-route' });
    expect(nginx.calls).toEqual([]);
    expect(describeDeploymentRouteOutcome(outcome)).toContain('complete state');
  });

  /*
   * The release lock is taken per runtime root and a reload is global, so two
   * deployments with different roots would otherwise reload in parallel and each
   * would be applying the other's half-written tree.
   */
  test('does not let two releases on one node reload in parallel', async () => {
    async function race(serialize: boolean): Promise<boolean> {
      const nginx = fakeNginx();
      let holders = 0;
      let overlapped = false;
      const originalReload = nginx.driver.reload;
      nginx.driver.reload = async () => {
        // sleeps: widens the reload so a missing lock would let two holders overlap.
        await Bun.sleep(5);
        await originalReload();
      };
      const lock = async <T>(action: () => Promise<T>): Promise<T> => {
        if (holders > 0) overlapped = true;
        holders += 1;
        try {
          return await action();
        } finally {
          holders -= 1;
        }
      };
      let held = Promise.resolve();
      const foreign = await fence(nginx.driver);
      await Promise.all(
        ['production', 'preview'].map((environment) => {
          const run = () =>
            applyDeploymentRoute({
              identity: deployment(environment),
              plan: planDeploymentRoute({
                identity: deployment(environment),
                role,
                binding: binding(`${environment}.example.invalid`, 41_000),
              }),
              ownership,
              driver: nginx.driver,
              certificates,
              expectedForeign: foreign,
              lock,
            });
          if (!serialize) return run();
          const next = held.then(run);
          held = next.then(() => undefined);
          return next;
        }),
      );
      expect(nginx.calls.filter((call) => call === 'reload')).toHaveLength(2);
      return overlapped;
    }

    /* Concurrent without a node-level lock: both are inside at once. */
    expect(await race(false)).toBe(true);
    /* Serialized by it: never. */
    expect(await race(true)).toBe(false);
  });
});

describe('node route ownership', () => {
  test('reads what the node owns off its profile, and owns nothing without one', () => {
    expect(
      nodeRouteOwnership({
        routes: { includeRoot: INCLUDE_ROOT, exposureAddresses: { public: '0.0.0.0' } },
      }),
    ).toEqual({
      includeRoot: INCLUDE_ROOT,
      exposureAddresses: { public: '0.0.0.0' },
      credentialRoots: [],
    });
    expect(nodeRouteOwnership({})).toEqual({ includeRoot: null, exposureAddresses: {} });
  });

  test('locks the reload at node level, not at runtime root level', () => {
    expect(nodeRouteReloadLockFile('/var/lib/stitchdevkit/apps')).toBe(
      '/var/lib/stitchdevkit/apps/runtime/nginx-reload.lock',
    );
    expect(() => nodeRouteReloadLockFile('apps')).toThrow(/absolute/);
    expect(() =>
      deploymentRouteFragmentFile('nginx', deployment('production'), 'api'),
    ).toThrow(/absolute/);
  });

  test('has a driver that speaks to the real nginx', () => {
    const driver = createDefaultNginxFragmentDriver();

    expect(typeof driver.test).toBe('function');
    expect(typeof driver.reload).toBe('function');
  });

  /* Restoring an absence is restoring: a fragment that was not there goes away. */
  test('restores the absence that was there before', async () => {
    const nginx = fakeNginx();
    const file = deploymentRouteFragmentFile(
      INCLUDE_ROOT,
      deployment('production'),
      'api',
    );
    await nginx.driver.writeFragment(file, '# installed\n');

    await restoreDeploymentRoute({
      driver: nginx.driver,
      checkpoint: {
        file,
        previousContents: null,
        installedSha256: createHash('sha256').update('# installed\n').digest('hex'),
      },
    });

    expect(nginx.files.has(file)).toBe(false);
    expect(nginx.calls).toContain('reload');
  });
});

describe('route transaction safety', () => {
  /*
   * The worst window available: a reload that throws used to leave our bytes on
   * disk with nothing restored, so the route applied at whatever reload somebody
   * else triggered next — new route, old process, moment chosen by a stranger.
   */
  test('restores the previous bytes when the reload itself fails', async () => {
    const nginx = fakeNginx();
    const file = deploymentRouteFragmentFile(
      INCLUDE_ROOT,
      deployment('production'),
      'api',
    );
    nginx.files.set(file, '# the fragment that was serving\n');
    const foreign = await fence(nginx.driver);
    nginx.driver.reload = async () => {
      throw new Error('nginx: [emerg] reload refused');
    };

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: foreign,
    });

    expect(outcome).toMatchObject({ reason: 'reload-failed' });
    if (outcome.status !== 'refused') throw new Error('unreachable');
    expect(outcome.detail).toContain('restored and verified');
    expect(nginx.files.get(file)).toBe('# the fragment that was serving\n');
  });

  /* A guarantee the caller can decline is not a guarantee. */
  test('refuses without a node-level lock and without a foreign checkpoint', async () => {
    const nginx = fakeNginx();
    const plan = planDeploymentRoute({
      identity: deployment('production'),
      role,
      binding: binding('shop.example.invalid', 41_000),
    });

    const unlocked = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: nginx.driver,
      certificates,
      expectedForeign: await fence(nginx.driver),
    });
    const unfenced = await applyDeploymentRoute({
      identity: deployment('production'),
      plan,
      ownership,
      driver: nginx.driver,
      certificates,
      lock: serial,
    });

    expect(unlocked).toMatchObject({ reason: 'node-lock-unavailable' });
    expect(unfenced).toMatchObject({ reason: 'foreign-checkpoint-missing' });
    expect(nginx.files.size).toBe(0);
    expect(nginx.calls).toEqual([]);
  });

  /*
   * Parser-verifying our own bytes cannot catch this: an injected directive *is*
   * valid nginx, so it survives the parser exactly as well as the one it
   * displaced. The value has to be stopped before the render.
   */
  test('refuses a listen address carrying nginx punctuation', async () => {
    const nginx = fakeNginx();

    const outcome = await applyDeploymentRoute({
      identity: deployment('production'),
      plan: planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: binding('shop.example.invalid', 41_000),
      }),
      ownership: {
        ...ownership,
        exposureAddresses: { public: '0.0.0.0;\nlocation /admin { proxy_pass http' },
      },
      driver: nginx.driver,
      certificates,
      lock: serial,
      expectedForeign: await fence(nginx.driver),
    });

    expect(outcome).toMatchObject({ reason: 'config-value-unsafe' });
    expect(nginx.files.size).toBe(0);
  });

  test('refuses an upstream host carrying nginx punctuation', () => {
    expect(() =>
      planDeploymentRoute({
        identity: deployment('production'),
        role,
        binding: {
          ...binding('shop.example.invalid', 41_000),
          upstreamHost: '127.0.0.1; }\nserver { listen 80',
        },
      }),
    ).toThrow();
  });

  test('refuses a credential path with punctuation or outside a declared root', async () => {
    const nginx = fakeNginx();
    const plan = (certificateFile: string) =>
      planDeploymentRoute({
        identity: deployment('production'),
        role: {
          ...role,
          tls: {
            owner: 'external',
            certificateFile,
            keyFile: '/etc/tls/shop/privkey.pem',
          },
        },
        binding: binding('shop.example.invalid', 41_000),
      });
    const apply = async (certificateFile: string) =>
      await applyDeploymentRoute({
        identity: deployment('production'),
        plan: plan(certificateFile),
        ownership,
        driver: nginx.driver,
        certificates,
        lock: serial,
        expectedForeign: await fence(nginx.driver),
      });

    const punctuated = await apply('/etc/tls/shop/full.pem;\nssl_verify_client off');
    const foreign = await apply('/home/example-user/fullchain.pem');
    const declared = await apply('/etc/tls/shop/fullchain.pem');

    expect(punctuated).toMatchObject({ reason: 'config-value-unsafe' });
    expect(foreign).toMatchObject({ reason: 'credential-path-outside-declared-root' });
    expect(declared).toMatchObject({ status: 'installed' });
  });
});
