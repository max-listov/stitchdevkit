import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { NODE_COMMANDS } from '../src/node/commands/commands.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { readNodeDatabases } from '../src/node/read/databases-read.ts';
import { RESIDENT_READ_OPERATIONS } from '../src/node/read/plane-manifest-schema.ts';
import { readNodeTargets } from '../src/node/read/targets-read.ts';
import {
  forgetNodeRoutes,
  readNodeRouteRegistry,
  recordNodeRouteGroup,
} from '../src/node/route/registry.ts';
import type { NodeRouteFragment } from '../src/node/route/schema.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-node-read-');
  return root;
}

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-worker',
  deploymentId: 'primary',
  environment: 'production',
};

const fragment: NodeRouteFragment = {
  schema: 'node-route-fragment/v1',
  identity,
  routeId: 'web',
  file: '/etc/nginx/conf.d/example.conf',
  sha256: 'a'.repeat(64),
  exposure: 'public',
  bindAddress: '0.0.0.0',
  domains: ['example.test'],
  listeners: [{ port: 443, tls: true }],
  upstream: [['http:', '', ['127', '0', '0', '1'].join('.')].join('/'), '8080'].join(':'),
  certificate: {
    schema: 'route-certificate/v1',
    owner: 'node-owned',
    certificateFile: '/etc/letsencrypt/live/example.test/fullchain.pem',
    state: 'valid',
    notAfter: '2027-01-01T00:00:00.000Z',
    daysRemaining: 400,
  },
};

/**
 * The intent half of "what should this machine serve".
 *
 * The node writes the nginx fragment rather than observing it, and said so in
 * its own words — but the record of what it wrote existed only as the return
 * value of the render. From outside, the node's own routes were exactly as
 * invisible as anybody else's, so the drift check that catches somebody writing
 * into the shared tree behind the owner's back could not be computed at all.
 */
describe('the node writes down the routes it installed', () => {
  test('a recorded route is readable with its certificate status', async () => {
    const root = await stateRoot();

    await recordNodeRouteGroup({ stateRoot: root, fragments: [fragment] });
    const registry = await readNodeRouteRegistry(root);

    expect(registry.revision).toBe(1);
    expect(registry.routes).toHaveLength(1);
    expect(registry.routes[0]?.certificate?.owner).toBe('node-owned');
    /* Read through the same reader the contract serves, not through a command. */
    expect((await readNodeRouteRegistry(root)).routes[0]?.domains).toEqual([
      'example.test',
    ]);
  });

  /* Recording the same domain composition twice replaces it: one route, one row. */
  test('a reinstalled route replaces its row rather than duplicating it', async () => {
    const root = await stateRoot();

    await recordNodeRouteGroup({ stateRoot: root, fragments: [fragment] });
    await recordNodeRouteGroup({
      stateRoot: root,
      fragments: [{ ...fragment, sha256: 'b'.repeat(64) }],
    });
    const registry = await readNodeRouteRegistry(root);

    expect(registry.routes).toHaveLength(1);
    expect(registry.routes[0]?.sha256).toBe('b'.repeat(64));
    expect(registry.revision).toBe(2);
  });

  test('retiring a deployment drops every route it owned', async () => {
    const root = await stateRoot();
    await recordNodeRouteGroup({
      stateRoot: root,
      fragments: [fragment, { ...fragment, routeId: 'admin' }],
    });

    const registry = await forgetNodeRoutes({ stateRoot: root, identity });

    expect(registry.routes).toEqual([]);
  });

  /**
   * A damaged registry is not an empty one: read as empty, the node would
   * report that it owns no routes, and a reader comparing that against a
   * machine full of server blocks would call every one of them foreign.
   */
  test('a corrupt registry refuses rather than reporting no routes', async () => {
    const root = await stateRoot();
    await mkdir(path.join(root, 'runtime'), { recursive: true });
    await writeFile(path.join(root, 'runtime', 'routes.json'), '{ not json');

    await expect(readNodeRouteRegistry(root)).rejects.toThrow(
      'node-route-registry-corrupt',
    );
  });
});

describe('the node reports the databases it issued without their credentials', () => {
  test('names and states cross the boundary and values do not', async () => {
    const root = await stateRoot();
    await writeFile(
      path.join(root, 'deployment-databases.json'),
      JSON.stringify({
        schema: 'deployment-databases/v2',
        revision: 4,
        entries: [
          {
            identity,
            environmentNames: ['DATABASE_URL'],
            state: 'issued',
            environment: {
              DATABASE_URL: 'postgres://example-user:example-password@localhost/db',
            },
            holder: null,
            issuedAt: '2026-08-24T00:00:00.000Z',
            updatedAt: '2026-08-24T00:00:00.000Z',
          },
        ],
      }),
    );

    const result = await readNodeDatabases(root);

    expect(result.revision).toBe(4);
    expect(result.databases[0]).toEqual({
      identity,
      environmentNames: ['DATABASE_URL'],
      state: 'issued',
      held: false,
      issuedAt: '2026-08-24T00:00:00.000Z',
      updatedAt: '2026-08-24T00:00:00.000Z',
    });
    /* The value never appears anywhere in what this surface prints. */
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  /* A debt keeps its row, and the reader can see that nobody is working on it. */
  test('a failed release is reported as an uncollected debt', async () => {
    const root = await stateRoot();
    await writeFile(
      path.join(root, 'deployment-databases.json'),
      JSON.stringify({
        schema: 'deployment-databases/v2',
        revision: 9,
        entries: [
          {
            identity,
            environmentNames: ['DATABASE_URL'],
            state: 'release-failed',
            holder: null,
            issuedAt: '2026-08-24T00:00:00.000Z',
            updatedAt: '2026-08-24T01:00:00.000Z',
            detail: 'drop refused while the deployment was still serving',
          },
        ],
      }),
    );

    const result = await readNodeDatabases(root);

    expect(result.databases[0]?.state).toBe('release-failed');
    expect(result.databases[0]?.held).toBe(false);
    expect(result.databases[0]?.detail).toContain('drop refused');
  });
});

/**
 * The desired half of "is everything that should be running actually running".
 *
 * The catalog always knew it and nothing could read it, so the consumer that
 * needed the comparison kept a hand-written list of a machine it does not own.
 */
describe('the node exports the targets it is supposed to be running', () => {
  test('every declared target is readable with the revision it came from', async () => {
    const root = await stateRoot();
    const catalogFile = path.join(root, 'catalog.json');
    await writeFile(
      catalogFile,
      `${JSON.stringify(
        HostAppsCatalogSchema.parse({
          schema: 'host-apps-catalog/v1',
          revision: 7,
          deployments: [
            {
              identity,
              runtimeRoot: '/srv/example-worker',
              targets: [
                {
                  id: 'api',
                  kind: 'systemd',
                  unit: 'example-worker.service',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: ['example-worker-readiness'],
                  resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                  operator: {
                    app: 'example-worker',
                    process: 'api',
                    log: { kind: 'journal' },
                  },
                },
              ],
              routes: [],
              releases: [],
              ownedSystemdTargets: [],
              registeredAt: '2026-08-24T00:00:00.000Z',
            },
          ],
        }),
      )}\n`,
    );

    const result = await readNodeTargets(catalogFile);

    expect(result.revision).toBe(7);
    expect(result.deployments[0]?.targets[0]).toMatchObject({
      id: 'api',
      criticality: 'critical',
      lifecycle: 'continuous',
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    });
  });

  /**
   * Which repository each of those targets came out of.
   *
   * The deployment identity names the release's project, and a reader joining
   * processes to products needs the repository — so it kept the mapping itself,
   * by hand, for machines its own repository does not own. Two such dictionaries
   * existed at one consumer and had already drifted: one held a project the other
   * did not.
   *
   * Registered from a manifest here rather than written into the catalog
   * directly, because the path is the claim: the key is sealed into the manifest
   * at release time and everything downstream carries that one value.
   */
  test('a released deployment names its repository, and one registered before the field does not', async () => {
    const root = await stateRoot();
    const catalogFile = path.join(root, 'catalog.json');
    const manifest = ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity,
      repositoryId: 'example-org/example-worker',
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
          id: 'api',
          kind: 'systemd',
          unit: 'example-worker-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: {
            app: 'example-worker',
            process: 'example-worker-api',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'f'.repeat(64),
              executable: 'dist/index.js',
              cwd: '.',
              environmentFile: 'runtime/systemd/example-worker-api.environment',
              probe: { kind: 'application-state', timeoutMs: 5_000 },
            },
          },
        },
      ],
      routes: [],
    });
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: '/srv/example-worker',
      manifest,
      registeredAt: '2026-09-15T10:00:00.000Z',
    });

    const named = await readNodeTargets(catalogFile);

    expect(named.deployments[0]?.repositoryId).toBe('example-org/example-worker');

    /*
     * The control: the same registration by a manifest sealed before the field
     * existed. Absent, not invented — a reader can act on "the node has not been
     * told", while a key reconstructed from the project name is the dictionary
     * again with nobody keeping it.
     */
    const { repositoryId: _sealed, ...unnamed } = manifest;
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: '/srv/example-worker',
      manifest: unnamed,
      registeredAt: '2026-09-15T10:01:00.000Z',
    });

    expect((await readNodeTargets(catalogFile)).deployments[0]?.repositoryId).toBe(
      undefined,
    );
  });
});

/**
 * A command in source and on no machine is the failure this list exists to
 * prevent: it shipped once, and the consumer that needed it found out by trying
 * to run it.
 */
describe('every node read is declared once', () => {
  /*
   * The same invariant, moved to where these reads now live. Ports, routes,
   * databases and targets were installed commands, and this asserted that a
   * command in source reached a machine. They are service operations now, so
   * the declaration that matters is the contract's — and a node publishes the
   * operations its reader serves, which is what a consumer discovers.
   */
  test('the read surfaces this suite ships are declared by the contract', () => {
    const declared = NODE_OBSERVATION_DESCRIPTOR.operations.map((entry) => entry.id);

    for (const operation of [
      'node-ports-read',
      'node-routes-read',
      'node-databases-read',
      'node-targets-read',
    ]) {
      expect(declared).toContain(operation);
      expect(RESIDENT_READ_OPERATIONS.map(String)).toContain(operation);
    }
  });

  /* And none of them is still installed as a command, which was the point of moving them. */
  test('none of them is still an installed command', () => {
    const commands = Object.values(NODE_COMMANDS).map((entry) => entry.command);

    expect(new Set(commands).size).toBe(commands.length);
    for (const removed of [
      'node-ports-read',
      'node-routes-read',
      'node-databases-read',
      'node-targets-read',
      'node-surface-read',
      'node-release-observation-read',
      'node-release-receipt-read',
      'node-release-log-read',
      'node-publications-read',
    ]) {
      expect(commands).not.toContain(removed);
    }
  });
});
