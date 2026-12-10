import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  assertServedPortsAdoptable,
  bindDeploymentPlacement,
} from '../src/deployment/placement-binding.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';
import {
  nodeBindingEnvironment,
  resolveNodeBinding,
} from '../src/engine/node-binding.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { NodeRouteRegistrySchema } from '../src/node/route/registry.ts';
import type { DeclaredPlacement } from '../src/release/passport-read.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();
const SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle' };
const SYSTEMD: BoundManagedApplicationReleaseInput['application']['runtime'] = {
  runtimeRoot: '/srv/shop',
  environmentFile: '/etc/shop/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'shop',
  group: 'shop',
};

function shop(runtime: BoundManagedApplicationReleaseInput['application']['runtime']) {
  return boundManagedApplicationRelease({
    application: {
      id: 'shop',
      runtime,
      scripts: SCRIPTS,
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      roles: [
        bunApiRole({ id: 'api', dir: 'apps/api', unit: 'shop-api.service' }),
        nextAppRole({
          id: 'web',
          dir: 'apps/web',
          unit: 'shop-web.service',
        }),
      ],
    },
    project: {
      branch: 'main',
      stateDirectories: ['data', 'logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
    },
    observation: { deploymentId: 'primary', environment: 'production' },
  });
}

/** The probe's question, with only the half of the context it reads: the process bindings. */
function verifyWith(
  probe: object,
  processBindings: Record<string, { releaseEnvironment?: Record<string, string> }>,
): Promise<unknown> {
  return Reflect.apply(Reflect.get(probe, 'verify'), probe, [{ processBindings }]);
}

describe('a role names its health path; the node names the port it answers on', () => {
  test('a preset names no port, and one that still does is refused by name', () => {
    expect(bunApiRole({ id: 'api' }).readiness).toEqual({
      kind: 'http',
      path: '/health',
      timeoutMs: 5_000,
    });
    expect(nextAppRole({ id: 'web' }).readiness).toMatchObject({
      kind: 'http',
      path: '/api/health',
    });
    for (const preset of [bunApiRole, nextAppRole])
      expect(() => Reflect.apply(preset, undefined, [{ id: 'api', port: 3000 }])).toThrow(
        /role-port-issued-by-node: (bunApiRole|nextAppRole) names port 3000, and a role's port is issued by the node[\s\S]*Delete port from (bunApiRole|nextAppRole)\(\{ \.\.\. \}\); the port the role is served on today is kept: the first release adopts it from the passport site/,
      );
  });

  test("the readiness probe asks the port the node issued the role's process, and nothing else", async () => {
    const release = shop(SYSTEMD);
    const probe = release.project.probes.find((entry) => entry.id === 'api-readiness');
    if (!probe) throw new Error('the api role has a readiness probe');
    const asked: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        asked.push(new URL(request.url).pathname);
        return new Response('ok');
      },
    });
    try {
      await expect(
        verifyWith(probe, {
          'shop-api': { releaseEnvironment: { PORT: String(server.port) } },
        }),
      ).resolves.toBeUndefined();
      expect(asked).toEqual(['/health']);
      /* Negative control: the port of another role is not asked in its place. */
      await expect(
        verifyWith(probe, {
          'shop-web': { releaseEnvironment: { PORT: String(server.port) } },
        }),
      ).rejects.toThrow(
        /role-port-unissued: shop-api answers its readiness on \/health of the port the node issues it in PORT/,
      );
      expect(asked).toEqual(['/health']);
    } finally {
      await server.stop(true);
    }
    /* A port nobody answers on fails the probe rather than passing it. */
    await expect(
      verifyWith(probe, {
        'shop-api': { releaseEnvironment: { PORT: String(server.port) } },
      }),
    ).rejects.toThrow(`http://127.0.0.1:${server.port}/health did not answer`);
  });

  test('the unit a node keeps to bring the role back proves it on the same issued port', () => {
    const release = shop(SYSTEMD);
    const units = createRevisionBoundSystemdUnits({
      project: release.project,
      releaseSha: 'a'.repeat(40),
      issuedPorts: { 'api:PORT': '41007', 'web:PORT': '41008' },
    });
    expect(units.map((unit) => [unit.unit, unit.probe])).toEqual([
      [
        'shop-api.service',
        { kind: 'http', url: 'http://127.0.0.1:41007/health', timeoutMs: 5_000 },
      ],
      [
        'shop-web.service',
        { kind: 'http', url: 'http://127.0.0.1:41008/api/health', timeoutMs: 5_000 },
      ],
    ]);
    /* Without the issued ports there is no address, and the unit is refused, not given a guess. */
    expect(() =>
      createRevisionBoundSystemdUnits({
        project: release.project,
        releaseSha: 'a'.repeat(40),
        issuedPorts: undefined,
      }),
    ).toThrow('role-port-unissued: shop-api');
  });

  test('the port survives a release again, from the range the node profile names', async () => {
    const stateRoot = await tempRoot('issued-port-');
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'shop',
      deploymentId: 'primary',
      environment: 'production',
    };
    const bind = (projectId: string) =>
      bindDeploymentPlacement({
        stateRoot,
        identity: { ...identity, projectId },
        declaredRoot: path.join(stateRoot, projectId),
        ports: { 'api:PORT': null, 'web:PORT': null },
        range: { from: 45_100, to: 45_103 },
      });
    const first = await bind('shop');
    const filed = await readDeploymentReservations(stateRoot);
    const again = await bind('shop');
    expect(again.reservations).toEqual(first.reservations);
    /* The second release changed nothing: it reused what the node filed. */
    expect(await readDeploymentReservations(stateRoot)).toEqual(filed);
    expect(first.reservations.map((entry) => [entry.variable, entry.port])).toEqual([
      ['api:PORT', 45_100],
      ['web:PORT', 45_101],
    ]);
    /* Another deployment is issued the next ports of the range, and the range ending refuses. */
    const neighbour = await bind('neighbour');
    expect(neighbour.reservations.map((entry) => entry.port)).toEqual([45_102, 45_103]);
    await expect(bind('third')).rejects.toThrow(
      'node-binding-port-unavailable: api:PORT: range-exhausted (45100–45103)',
    );
  });
});

/**
 * Ports do not change under a running product.
 *
 * A deployment the node holds no reservation for yet may already be served: its passport site
 * names the port, or the node holds a route to it. Its first release adopts that port, refuses by
 * name when somebody else holds it, and issues a port from the range only to a role served nowhere.
 */
describe('a running product keeps the port it is served on', () => {
  const SHOP: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'shop',
    deploymentId: 'primary',
    environment: 'production',
  };
  const site = (
    domain: string,
    target: string,
    servedPort: number | null,
  ): DeclaredPlacement => ({ domain, environment: 'production', target, servedPort });

  async function node(): Promise<string> {
    return await tempRoot('adopted-port-');
  }

  function release(stateRoot: string, placements: readonly DeclaredPlacement[]) {
    const { project } = shop(SYSTEMD);
    return resolveNodeBinding({
      project: { ...project, runtimeRoot: path.join(stateRoot, 'shop') },
      placements,
      sha: 'a'.repeat(40),
      nodeStateRoot: stateRoot,
      nodePortRange: { from: 45_110, to: 45_110 },
    });
  }

  /* A route the node holds for this deployment and name, as the route stage records it. */
  async function routed(stateRoot: string, domain: string, port: number): Promise<void> {
    const registry = NodeRouteRegistrySchema.parse({
      schema: 'node-routes/v1',
      revision: 1,
      routes: [
        {
          schema: 'node-route-fragment/v1',
          identity: SHOP,
          routeId: 'web',
          file: '/etc/nginx/devkit/shop-web.conf',
          sha256: 'b'.repeat(64),
          exposure: 'public',
          bindAddress: '0.0.0.0',
          domains: [domain],
          listeners: [{ port: 80, tls: false }],
          upstream: `http://127.0.0.1:${port}`,
        },
      ],
    });
    await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
    await writeFile(
      path.join(stateRoot, 'runtime', 'routes.json'),
      `${JSON.stringify(registry)}\n`,
    );
  }

  test('the passport port is reserved, a role served nowhere is issued one, and the reservation then wins', async () => {
    const stateRoot = await node();
    const first = await release(stateRoot, [
      site('api.shop.example', 'api', 3071),
      site('shop.example', 'web', null),
    ]);
    expect(nodeBindingEnvironment(first)).toEqual({
      'api:PORT': '3071',
      'web:PORT': '45110',
    });
    const filed = await readDeploymentReservations(stateRoot);
    expect(
      filed.reservations.map((entry) => [
        entry.identity.projectId,
        entry.variable,
        entry.port,
      ]),
    ).toEqual([
      ['shop', 'api:PORT', 3071],
      ['shop', 'web:PORT', 45_110],
    ]);
    /* The passport says another port later: the reservation is the port, and nothing moves. */
    const again = await release(stateRoot, [
      site('api.shop.example', 'api', 3099),
      site('shop.example', 'web', null),
    ]);
    expect(nodeBindingEnvironment(again)).toEqual(nodeBindingEnvironment(first));
    expect(await readDeploymentReservations(stateRoot)).toEqual(filed);
  });

  test("the port of the node's own route is adopted when the passport names none", async () => {
    const stateRoot = await node();
    await routed(stateRoot, 'shop.example', 3073);
    const binding = await release(stateRoot, [
      site('api.shop.example', 'api', 3071),
      site('shop.example', 'web', null),
    ]);
    expect(nodeBindingEnvironment(binding)).toEqual({
      'api:PORT': '3071',
      'web:PORT': '3073',
    });
  });

  test('a port somebody else holds is refused by both names, and nothing is filed', async () => {
    const stateRoot = await node();
    const neighbour = { ...SHOP, projectId: 'neighbour' };
    await importDeploymentReservation({
      stateRoot,
      identity: neighbour,
      variable: 'PORT',
      port: 3071,
    });
    const before = await readDeploymentReservations(stateRoot);
    await expect(
      release(stateRoot, [
        site('api.shop.example', 'api', 3071),
        site('shop.example', 'web', null),
      ]),
    ).rejects.toThrow(
      /deployment-port-adoption-refused: shop\/primary\/production is served on 3071 \(passport site api\.shop\.example\) for api:PORT, and port 3071 is held by neighbour\/primary\/production\. Ports do not change under a running product, so the node issues no other port in its place[\s\S]*`apps ports-reconcile`/,
    );
    /* No silent new port: neither role of the refused release holds anything. */
    expect(await readDeploymentReservations(stateRoot)).toEqual(before);
  });

  test('a role issued a port from the range is never issued the port another role of the deployment adopts', async () => {
    const stateRoot = await node();
    const bound = await bindDeploymentPlacement({
      stateRoot,
      identity: SHOP,
      declaredRoot: path.join(stateRoot, 'shop'),
      /* `api` sorts first and is served nowhere; `web` is served on the first port of the range. */
      ports: {
        'api:PORT': null,
        'web:PORT': { port: 45_110, source: 'passport', domain: 'shop.example' },
      },
      range: { from: 45_110, to: 45_111 },
    });
    expect(bound.reservations.map((entry) => [entry.variable, entry.port])).toEqual([
      ['api:PORT', 45_111],
      ['web:PORT', 45_110],
    ]);
  });

  test("a port another role of the same deployment holds is refused by that role's name, and nothing is filed", async () => {
    const stateRoot = await node();
    await importDeploymentReservation({
      stateRoot,
      identity: SHOP,
      variable: 'api:PORT',
      port: 3071,
    });
    const before = await readDeploymentReservations(stateRoot);
    await expect(
      release(stateRoot, [
        site('api.shop.example', 'api', null),
        site('shop.example', 'web', 3071),
      ]),
    ).rejects.toThrow(
      /deployment-port-adoption-refused: shop\/primary\/production is served on 3071 \(passport site shop\.example\) for web:PORT, and port 3071 is already held by api:PORT of this deployment\. Ports do not change under a running product/,
    );
    expect(await readDeploymentReservations(stateRoot)).toEqual(before);
  });

  test('an install plan refuses a port it could not adopt before its digest is confirmed, and writes nothing', async () => {
    const stateRoot = await node();
    const served = (
      port: number,
      domain: string,
    ): { port: number; source: 'passport'; domain: string } => ({
      port,
      source: 'passport',
      domain,
    });
    await expect(
      assertServedPortsAdoptable({
        stateRoot,
        identity: SHOP,
        ports: {
          'api:PORT': served(3071, 'api.shop.example'),
          'web:PORT': served(3071, 'shop.example'),
        },
      }),
    ).rejects.toThrow(
      'for web:PORT, and port 3071 is already held by api:PORT of this deployment',
    );
    /* Two ports, each free, pass; the role served nowhere is the range's, which a plan does not draw from. */
    await expect(
      assertServedPortsAdoptable({
        stateRoot,
        identity: SHOP,
        ports: {
          'api:PORT': served(3071, 'api.shop.example'),
          'web:PORT': served(3072, 'shop.example'),
          'worker:PORT': null,
        },
      }),
    ).resolves.toBeUndefined();
    expect((await readDeploymentReservations(stateRoot)).reservations).toEqual([]);
  });

  test('a passport port and a route port that disagree are refused, not chosen between', async () => {
    const stateRoot = await node();
    await routed(stateRoot, 'shop.example', 3074);
    await expect(
      release(stateRoot, [
        site('api.shop.example', 'api', null),
        site('shop.example', 'web', 3072),
      ]),
    ).rejects.toThrow(
      "deployment-port-adoption-ambiguous: web:PORT is served on 3074 (the node's route for shop.example) and 3072 (passport site shop.example)",
    );
    expect((await readDeploymentReservations(stateRoot)).reservations).toEqual([]);
  });
});
