import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { type HostAppsProfile, HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { recordNodeRouteGroup } from '../src/node/route/registry.ts';
import { readNodeRoutes } from '../src/node/route/routes-read.ts';
import type { NodeRouteFragment } from '../src/node/route/schema.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-node-routes-');
  return root;
}

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

const profile = (stateRoot: string, includeRoot?: string): HostAppsProfile =>
  HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'node-alpha',
    environment: 'production',
    stateRoot,
    ...(includeRoot
      ? { routes: { includeRoot, exposureAddresses: { public: '0.0.0.0' } } }
      : {}),
  });

async function catalogWithRoute(
  root: string,
  prefixes?: readonly string[],
): Promise<void> {
  await registerHostAppsDeployment({
    catalogFile: path.join(root, 'catalog.json'),
    runtimeRoot: '/srv/shop',
    manifest: ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity,
      releaseSha: 'b'.repeat(40),
      rollbackIdentity: null,
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          id: 'web',
          kind: 'systemd',
          unit: 'shop-web.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'shop',
            process: 'shop-web',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'f'.repeat(64),
              executable: 'dist/index.js',
              cwd: '.',
              environmentFile: 'runtime/systemd/shop-web.environment',
              probe: { kind: 'application-state', timeoutMs: 5_000 },
            },
          },
        },
      ],
      routes: (prefixes ?? [undefined]).map((pathPrefix, index) => ({
        id: prefixes ? `role-${index}` : 'web',
        targetId: 'web',
        ...(pathPrefix === undefined ? {} : { pathPrefix }),
        domains: ['shop.example.invalid'],
        listeners: [{ port: 80, tls: false }],
        upstream: ['http:', '', '127.0.0.1:3065'].join('/'),
      })),
    }),
    registeredAt: '2026-09-16T06:00:00.000Z',
  });
}

const fragment = (stateRoot: string): NodeRouteFragment => ({
  schema: 'node-route-fragment/v1',
  identity,
  routeId: 'web',
  file: path.join(stateRoot, 'nginx', 'shop.conf'),
  sha256: 'a'.repeat(64),
  exposure: 'public',
  bindAddress: '0.0.0.0',
  domains: ['shop.example.invalid'],
  listeners: [{ port: 80, tls: false }],
  upstream: ['http:', '', '127.0.0.1:3065'].join('/'),
  certificate: null,
});

/**
 * The empty answer that used to mean two different things.
 *
 * Measured on a production node: no `runtime/routes.json` at all, two route
 * declarations in its catalog, and a machine full of hand-written server blocks.
 * Read as "this node wrote no routes" the answer was true and useless; read as
 * "none of these blocks is declared" it was the false alarm the surface exists to
 * prevent. Neither reading was available from outside, because the answer carried
 * one of the three facts it needed.
 */
describe('a node says what it was given, what it wrote and what was declared', () => {
  test('a node with no router names the declarations it never installed', async () => {
    const root = await stateRoot();
    await catalogWithRoute(root);

    const answer = await readNodeRoutes({ profile: profile(root) });

    expect(answer.router).toEqual({ owns: false, includeRoot: null });
    expect(answer.registry.routes).toEqual([]);
    expect(answer.declared).toEqual([
      {
        identity,
        routeId: 'web',
        targetId: 'web',
        domains: ['shop.example.invalid'],
        upstream: ['http:', '', '127.0.0.1:3065'].join('/'),
        installed: false,
        pathPrefix: '/',
        writer: 'project',
        healthProbe: {
          kind: 'application-state',
          path: null,
          url: null,
        },
        switchBinding: {
          status: 'switch-absent',
          service: 'shop-primary-production-web',
          expectedTarget: '127.0.0.1:3065',
          activeTarget: null,
          hosts: [],
          detail: 'node declares no devkit-switch',
        },
      },
    ]);
  });

  test('a route the node wrote is declared and installed at once', async () => {
    const root = await stateRoot();
    await catalogWithRoute(root);
    await recordNodeRouteGroup({ stateRoot: root, fragments: [fragment(root)] });

    const answer = await readNodeRoutes({
      profile: profile(root, path.join(root, 'nginx')),
    });

    expect(answer.router.owns).toBe(true);
    expect(answer.registry.routes).toHaveLength(1);
    expect(answer.declared[0]?.installed).toBe(true);
    expect(answer.declared[0]?.writer).toBe('project');
  });

  test('an explicit domain grant names the node writer before anything is installed', async () => {
    const root = await stateRoot();
    await catalogWithRoute(root);
    const nodeProfile = profile(root, path.join(root, 'nginx'));
    const answer = await readNodeRoutes({
      profile: HostAppsProfileSchema.parse({
        ...nodeProfile,
        routes: {
          ...nodeProfile.routes,
          domainPolicies: [{ identity, domains: ['shop.example.invalid'] }],
        },
      }),
    });
    expect(answer.declared[0]).toMatchObject({ writer: 'node', installed: false });
  });

  test('a damaged registry refuses by name instead of answering empty', async () => {
    const root = await stateRoot();
    await catalogWithRoute(root);
    await mkdir(path.join(root, 'runtime'), { recursive: true });
    await writeFile(path.join(root, 'runtime', 'routes.json'), '{ "schema": ');

    await expect(readNodeRoutes({ profile: profile(root) })).rejects.toThrow(
      /node-route-registry-corrupt[\s\S]*routes\.json/,
    );
  });

  test('a node with nothing declared and nothing written says so without ambiguity', async () => {
    const root = await stateRoot();
    await writeFile(
      path.join(root, 'catalog.json'),
      `${JSON.stringify({ schema: 'host-apps-catalog/v1', revision: 0, deployments: [] })}\n`,
    );

    const answer = await readNodeRoutes({ profile: profile(root) });

    expect(answer.declared).toEqual([]);
    expect(answer.registry.routes).toEqual([]);
    expect(answer.router.owns).toBe(false);
  });

  test('keeps three exact prefixes on one domain and upstream independently of route names', async () => {
    const root = await stateRoot();
    await catalogWithRoute(root, ['/api', '/api/', '/socket.io/']);
    const answer = await readNodeRoutes({ profile: profile(root) });

    expect(answer.declared.map((route) => route.pathPrefix)).toEqual([
      '/api',
      '/api/',
      '/socket.io/',
    ]);
    expect(answer.declared.map((route) => route.routeId)).toEqual([
      'role-0',
      'role-1',
      'role-2',
    ]);
    expect(new Set(answer.declared.map((route) => route.upstream)).size).toBe(1);
    expect(
      answer.declared.every((route) => route.writer === 'project' && !route.installed),
    ).toBe(true);
    expect(answer.registry.routes).toEqual([]);
    const request = nodeReadRequest({ operation: 'node-routes-read' });
    const response = ResidentNodeReadResponseSchema.parse({
      schema: 'resident-node-read-response/v1',
      requestId: request.requestId,
      status: 'ok',
      operation: request.operation,
      result: answer,
    });
    const client = createNodeReadOnlyClient({
      delivery: async () => JSON.parse(JSON.stringify(response)),
    });
    const decoded = await client.call(request);
    if (
      decoded.status !== 'supported' ||
      decoded.response.status !== 'ok' ||
      decoded.response.operation !== 'node-routes-read'
    )
      throw new Error('route read refused');
    expect(decoded.response.result.declared?.map((route) => route.pathPrefix)).toEqual([
      '/api',
      '/api/',
      '/socket.io/',
    ]);
  });

  test('an old catalog without a prefix uses its owner schema default, not a route-name guess', async () => {
    const root = await stateRoot();
    await catalogWithRoute(root);
    const file = path.join(root, 'catalog.json');
    const source = await readFile(file, 'utf8');
    const legacy = source.replace('"pathPrefix": "/",', '');
    expect(legacy).not.toBe(source);
    await writeFile(file, legacy);
    expect(
      (await readNodeRoutes({ profile: profile(root) })).declared[0]?.pathPrefix,
    ).toBe('/');
  });
});
