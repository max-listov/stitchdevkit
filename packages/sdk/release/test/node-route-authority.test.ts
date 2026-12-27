import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { RuntimeRouteSchema } from '../src/contract/routing.ts';
import {
  installActivationRoutes,
  restoreActivationRoutes,
} from '../src/engine/stages/activate-routes.ts';
import { applyDeploymentRoute } from '../src/node/route/apply.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { planDeploymentRoute } from '../src/node/route/plan.ts';
import { recordNodeRouteGroup } from '../src/node/route/registry.ts';
import { retireInstalledRoutes } from '../src/node/route/retirement.ts';
import type { NodeRouteFragment } from '../src/node/route/schema.ts';

const temporary = temporaryRoots();
const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'sample',
  deploymentId: 'primary',
  environment: 'production',
});
const route = RuntimeRouteSchema.parse({
  id: 'web',
  targetId: 'web',
  domains: ['shop.invalid'],
  listeners: [{ port: 80, tls: false }],
  upstream: 'http://127.0.0.1:3100',
});
const policy = NodeRouteDomainPolicySchema.parse({ identity, domains: route.domains });

function nginx() {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const fail = { test: false, reload: false };
  const driver: NginxFragmentDriver = {
    readFragment: async (file) => files.get(file) ?? null,
    writeFragment: async (file, text) => {
      calls.push('write');
      files.set(file, text);
    },
    removeFragment: async (file) => {
      calls.push('remove');
      files.delete(file);
    },
    effectiveConfig: async () => {
      calls.push('read');
      return { status: 'ok', text: '' };
    },
    test: async () => {
      calls.push('test');
      if (fail.test) {
        fail.test = false;
        return { ok: false, message: 'candidate refused' };
      }
      return { ok: true };
    },
    reload: async () => {
      calls.push('reload');
      if (fail.reload) {
        fail.reload = false;
        throw new Error('reload refused');
      }
    },
  };
  return { driver, files, calls, fail };
}

test('an include root, TLS owner and a declaration do not authorize generation', async () => {
  const root = await temporary('no-route-grant-');
  for (const domainPolicies of [
    undefined,
    [],
    [policy, policy],
    [
      NodeRouteDomainPolicySchema.parse({
        ...policy,
        identity: { ...identity, projectId: 'other' },
      }),
    ],
  ]) {
    const state = nginx();
    const ownership = {
      includeRoot: path.join(root, 'owned'),
      exposureAddresses: { public: '127.0.0.1' },
      domainPolicies,
    };
    const result = await applyDeploymentRoute({
      identity,
      plan: planDeploymentRoute({
        identity,
        role: {
          id: 'web',
          targetId: 'web',
          pathPrefix: '/',
          exposure: null,
          tls: {
            owner: 'node-owned',
            certificateFile: '/etc/tls/cert.pem',
            keyFile: '/etc/tls/key.pem',
          },
        },
        binding: {
          domains: route.domains,
          listeners: route.listeners,
          upstreamPort: 3100,
          upstreamHost: '127.0.0.1',
        },
      }),
      ownership,
      driver: state.driver,
    });
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'domain-ownership-undeclared',
    });
    expect(
      await installActivationRoutes({
        identity,
        manifest: { routes: [route] },
        issuedPorts: {},
        ownership,
        driver: state.driver,
        stateRoot: root,
      }),
    ).toEqual([]);
    await restoreActivationRoutes({
      checkpoints: [],
      driver: state.driver,
      stateRoot: root,
    });
    await retireInstalledRoutes({
      identity,
      stateRoot: root,
      includeRoot: ownership.includeRoot,
      domainPolicies: domainPolicies ?? [],
      driver: state.driver,
    });
    expect(state.calls).toEqual([]);
  }
});

async function installed() {
  const root = await temporary('retire-owned-route-');
  const includeRoot = path.join(root, 'owned');
  const file = path.join(includeRoot, 'composed.conf');
  const state = nginx();
  const contents = 'server { listen 80; server_name shop.invalid; }\n';
  state.files.set(file, contents);
  state.files.set(path.join(includeRoot, 'project-owned.conf'), 'project-owned bytes');
  const fragments: NodeRouteFragment[] = ['web', 'api'].map((routeId) => ({
    schema: 'node-route-fragment/v1',
    identity,
    routeId,
    file,
    sha256: createHash('sha256').update(contents).digest('hex'),
    exposure: 'public',
    bindAddress: '127.0.0.1',
    domains: route.domains,
    listeners: route.listeners,
    upstream: route.upstream ?? '',
    certificate: null,
  }));
  await recordNodeRouteGroup({ stateRoot: root, fragments });
  return { root, includeRoot, file, contents, ...state };
}

test('retirement removes the recorded composed file once and leaves a project-owned file alone', async () => {
  const state = await installed();
  await retireInstalledRoutes({
    identity,
    stateRoot: state.root,
    includeRoot: state.includeRoot,
    domainPolicies: [policy],
    driver: state.driver,
  });
  expect(state.files.has(state.file)).toBe(false);
  expect(state.files.get(path.join(state.includeRoot, 'project-owned.conf'))).toBe(
    'project-owned bytes',
  );
  expect(state.calls.filter((one) => one !== 'read')).toEqual([
    'remove',
    'test',
    'reload',
  ]);
});

test('retirement refuses a changed hash and a canonical path outside the owned root before mutation', async () => {
  const state = await installed();
  state.files.set(state.file, 'a foreign edit');
  await expect(
    retireInstalledRoutes({
      identity,
      stateRoot: state.root,
      includeRoot: state.includeRoot,
      domainPolicies: [policy],
      driver: state.driver,
    }),
  ).rejects.toThrow('route-file-changed');
  expect(state.calls.filter((one) => one !== 'read')).toEqual([]);
  state.files.set(state.file, state.contents);
  state.driver.canonicalFile = async (file) =>
    file === state.file ? '/outside/foreign.conf' : file;
  await expect(
    retireInstalledRoutes({
      identity,
      stateRoot: state.root,
      includeRoot: state.includeRoot,
      domainPolicies: [policy],
      driver: state.driver,
    }),
  ).rejects.toThrow('route-ownership-conflict');
  expect(state.calls.filter((one) => one !== 'read')).toEqual([]);
});

test('retirement restores exact bytes after a failed test or reload', async () => {
  for (const failure of ['test', 'reload']) {
    const state = await installed();
    if (failure === 'test') state.fail.test = true;
    else state.fail.reload = true;
    await expect(
      retireInstalledRoutes({
        identity,
        stateRoot: state.root,
        includeRoot: state.includeRoot,
        domainPolicies: [policy],
        driver: state.driver,
      }),
    ).rejects.toThrow();
    expect(state.files.get(state.file)).toBe(state.contents);
    expect(state.calls).toContain('write');
    expect(state.calls.at(-1)).toBe('reload');
  }
});

test('a foreign edit after removal is preserved rather than overwritten by restoration', async () => {
  const state = await installed();
  state.driver.test = async () => {
    state.files.set(state.file, 'a concurrent writer');
    return { ok: false, message: 'refused' };
  };
  await expect(
    retireInstalledRoutes({
      identity,
      stateRoot: state.root,
      includeRoot: state.includeRoot,
      domainPolicies: [policy],
      driver: state.driver,
    }),
  ).rejects.toThrow('route-file-restore-conflict');
  expect(state.files.get(state.file)).toBe('a concurrent writer');
});

test('the only site of a node leaves it, although the last file nginx prints is then another one', async () => {
  const state = await installed();
  const neighbour =
    '# configuration file /etc/nginx/snippets/guard.conf:\nif ($scanner) { return 444; }\n';
  /* As the node reads it: the sections of nginx -T in order, without the end of the text. */
  state.driver.effectiveConfig = async () => {
    const own = state.files.get(state.file);
    return {
      status: 'ok',
      text: `${neighbour}\n${own === undefined ? '' : `# configuration file ${state.file}:\n${own}\n`}`.trim(),
    };
  };
  await retireInstalledRoutes({
    identity,
    stateRoot: state.root,
    includeRoot: state.includeRoot,
    domainPolicies: [policy],
    driver: state.driver,
  });
  expect(state.files.has(state.file)).toBe(false);
  expect(state.calls.at(-1)).toBe('reload');
});

test('a foreign nginx change during retirement refuses reload and restores only owned bytes', async () => {
  const state = await installed();
  let foreign = 'server { listen 8080; }';
  state.driver.effectiveConfig = async () => ({
    status: 'ok',
    text: `# configuration file /etc/nginx/nginx.conf:\n${foreign}`,
  });
  state.driver.test = async () => {
    foreign = 'server { listen 8081; }';
    return { ok: true };
  };
  await expect(
    retireInstalledRoutes({
      identity,
      stateRoot: state.root,
      includeRoot: state.includeRoot,
      domainPolicies: [policy],
      driver: state.driver,
    }),
  ).rejects.toThrow('route-foreign-changed');
  expect(state.files.get(state.file)).toBe(state.contents);
  expect(foreign).toBe('server { listen 8081; }');
  expect(state.calls).not.toContain('reload');
});
