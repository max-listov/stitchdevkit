import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import {
  DeploymentRouteRoleSchema,
  RuntimeRouteSchema,
} from '../src/contract/routing.ts';
import {
  installActivationRoutes,
  restoreActivationRoutes,
} from '../src/engine/stages/activate-routes.ts';
import { applyDeploymentRoute } from '../src/node/route/apply.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import {
  type NginxFragmentDriver,
  restoreDeploymentRoute,
} from '../src/node/route/driver.ts';
import { foreignConfigFingerprint } from '../src/node/route/fingerprint.ts';
import { planDeploymentRoute } from '../src/node/route/plan.ts';
import { readNodeRouteRegistry } from '../src/node/route/registry.ts';
import type { DeploymentRouteCheckpoint } from '../src/node/route/schema.ts';

const temporary = temporaryRoots();
const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'sample',
  deploymentId: 'primary',
  environment: 'production',
});
const role = DeploymentRouteRoleSchema.parse({
  id: 'api',
  targetId: 'api',
  tls: { owner: 'none' },
});

async function fixture() {
  const stateRoot = await temporary('node-route-recovery-');
  const includeRoot = path.join(stateRoot, 'nginx');
  const files = new Map<string, string>();
  const calls: string[] = [];
  let failDomain: string | undefined;
  const driver: NginxFragmentDriver = {
    readFragment: async (file) => files.get(file) ?? null,
    writeFragment: async (file, value) => {
      calls.push(`write:${file}`);
      files.set(file, value);
    },
    removeFragment: async (file) => {
      calls.push(`remove:${file}`);
      files.delete(file);
    },
    effectiveConfig: async () => ({
      status: 'ok',
      text: `# configuration file /etc/nginx/nginx.conf:\nhttp { include ${includeRoot}/*.conf; }\n${[...files].map(([file, value]) => `# configuration file ${file}:\n${value}\n`).join('')}`,
    }),
    test: async () => {
      calls.push('test');
      return failDomain &&
        [...files.values()].some((value) => value.includes(failDomain ?? ''))
        ? { ok: false, message: 'synthetic second-domain refusal' }
        : { ok: true };
    },
    reload: async () => {
      calls.push('reload');
    },
  };
  const ownership = {
    includeRoot,
    exposureAddresses: { public: '0.0.0.0' },
    domainPolicies: ['shop.invalid', 'second.invalid'].map((domain) =>
      NodeRouteDomainPolicySchema.parse({ identity, domains: [domain] }),
    ),
  };
  const install = async (port: number) => {
    const effective = await driver.effectiveConfig();
    if (effective.status !== 'ok') throw new Error('fixture unavailable');
    const outcome = await applyDeploymentRoute({
      identity,
      stateRoot,
      ownership,
      driver,
      expectedForeign: foreignConfigFingerprint(effective.text, includeRoot),
      plan: planDeploymentRoute({
        identity,
        role,
        binding: {
          domains: ['shop.invalid'],
          listeners: [{ port: 80, tls: false }],
          upstreamHost: '127.0.0.1',
          upstreamPort: port,
        },
      }),
    });
    if (outcome.status !== 'installed') throw new Error(JSON.stringify(outcome));
    return outcome;
  };
  return {
    stateRoot,
    includeRoot,
    files,
    calls,
    driver,
    ownership,
    install,
    refuseDomain: (value?: string) => {
      failDomain = value;
    },
  };
}

test('rollback refuses a newer generation or foreign bytes without changing files or registry', async () => {
  const f = await fixture();
  await f.install(3100);
  const second = await f.install(3101);
  await f.install(3102);
  const newestFiles = [...f.files];
  const newestRegistry = await readNodeRouteRegistry(f.stateRoot);
  const before = f.calls.length;
  await expect(
    restoreDeploymentRoute({ driver: f.driver, checkpoint: second.checkpoint }),
  ).rejects.toThrow('deployment-route-file-restore-conflict');
  expect([...f.files]).toEqual(newestFiles);
  expect(await readNodeRouteRegistry(f.stateRoot)).toEqual(newestRegistry);
  expect(f.calls.length).toBe(before);
  const third = await f.install(3103);
  f.files.set(third.fragment.file, '# foreign edit\n');
  const foreignRegistry = await readNodeRouteRegistry(f.stateRoot);
  await expect(
    restoreDeploymentRoute({ driver: f.driver, checkpoint: third.checkpoint }),
  ).rejects.toThrow('deployment-route-file-restore-conflict');
  expect(f.files.get(third.fragment.file)).toBe('# foreign edit\n');
  expect(await readNodeRouteRegistry(f.stateRoot)).toEqual(foreignRegistry);
});

test('batch failure restores all completed groups and persisted checkpoints remain replayable', async () => {
  const f = await fixture();
  const checkpoints: DeploymentRouteCheckpoint[] = [];
  const context = {
    ...f,
    identity,
    issuedPorts: {},
    beforeInstall: async (checkpoint: DeploymentRouteCheckpoint) => {
      checkpoints.push(checkpoint);
    },
    manifest: {
      routes: ['shop.invalid', 'second.invalid'].map((domain, index) =>
        RuntimeRouteSchema.parse({
          id: `route-${index}`,
          targetId: 'api',
          domains: [domain],
          listeners: [{ port: 80, tls: false }],
          upstream: `http://127.0.0.1:${3100 + index}`,
        }),
      ),
    },
  };
  f.refuseDomain('second.invalid');
  expect(
    (await installActivationRoutes(context)).some((one) => one.status === 'refused'),
  ).toBeTrue();
  expect(checkpoints).toHaveLength(2);
  expect(f.files.size).toBe(0);
  expect((await readNodeRouteRegistry(f.stateRoot)).routes).toEqual([]);
  f.refuseDomain();
  await restoreActivationRoutes({
    checkpoints,
    driver: f.driver,
    stateRoot: f.stateRoot,
  });
  expect(f.files.size).toBe(0);
  const retry = await installActivationRoutes({ ...context, beforeInstall: undefined });
  expect(retry.filter((one) => one.status === 'installed')).toHaveLength(2);
  expect((await readNodeRouteRegistry(f.stateRoot)).routes).toHaveLength(2);
  expect(f.files.size).toBe(2);
});

test('ordinary activation cannot silently install a duplicate legacy vhost', async () => {
  const f = await fixture();
  const file = '/etc/nginx/legacy.conf';
  const original =
    'server { listen 80; server_name shop.invalid; location / { proxy_pass http://127.0.0.1:3100; } }';
  f.files.set(file, original);
  await expect(f.install(3100)).rejects.toThrow('explicit reviewed cutover');
  expect([...f.files]).toEqual([[file, original]]);
  expect(f.calls).toEqual([]);
  expect((await readNodeRouteRegistry(f.stateRoot)).routes).toEqual([]);
});

test.each(['throw', 'unavailable'])(
  'post-install effective reader %s restores the candidate before reload',
  async (failure) => {
    const f = await fixture();
    const read = f.driver.effectiveConfig;
    f.driver.effectiveConfig = async () => {
      if (f.files.size) {
        if (failure === 'throw') throw new Error('nginx reader transport failed');
        return { status: 'unavailable', detail: 'nginx reader unavailable' };
      }
      return read();
    };
    await expect(f.install(3100)).rejects.toThrow(
      failure === 'throw'
        ? 'nginx reader transport failed'
        : 'installed include closure is unavailable',
    );
    expect(f.files.size).toBe(0);
    expect(f.calls.filter((one) => one === 'reload')).toEqual([]);
    expect((await readNodeRouteRegistry(f.stateRoot)).routes).toEqual([]);
    f.driver.effectiveConfig = read;
    expect((await f.install(3100)).status).toBe('installed');
    expect(f.calls.filter((one) => one === 'reload')).toEqual(['reload']);
  },
);
