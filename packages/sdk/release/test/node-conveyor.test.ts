import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import { installedRouteLogging } from '../src/contract/route-logging.ts';
import type { RouteTlsDeclaration } from '../src/contract/routing.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { runDeploymentRetireCli } from '../src/deployment/retire-cli.ts';
import { readDeploymentRetirement } from '../src/deployment/retirement.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import {
  nodeBindingEnvironment,
  resolveNodeBinding,
} from '../src/engine/node-binding.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  describeActivationRouteRefusal,
  installActivationRoutes,
} from '../src/engine/stages/activate-routes.ts';
import { ungrantedRouteNotices } from '../src/engine/stages/activation-route-plan.ts';
import { effectiveNginxServers } from '../src/node/nginx/nginx-effective-logging.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { createReleaseFixture } from './project-fixture.ts';

/* The declared absence of TLS, typed once: `none` is a statement, not an omission. */
const NO_TLS: RouteTlsDeclaration = { owner: 'none' };

const tempRoot = temporaryRoots();

async function nodeStateRoot(): Promise<string> {
  const root = await tempRoot('devkit-node-conveyor-');
  return root;
}

const deployment = { deploymentId: 'primary', environment: 'production' };

/**
 * The conveyor, through the entrypoints an operator actually reaches.
 *
 * Every piece of this existed and was reachable only from tests, which made
 * "the node owns the runtime root" a statement about a library rather than
 * about a release. These tests fail if any of it stops being called from the
 * canonical path.
 */
describe('node conveyor through real entrypoints', () => {
  test('issues a root and a port to a project that declares neither', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    const binding = await resolveNodeBinding({
      placements: [],
      project: {
        ...fixture.options.project,
        runtimeRoot: undefined,
        deployment,
        environmentNames: { required: [], ports: ['PORT'], database: [] },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(node, 'deployments'),
    });

    expect(binding.origin).toBe('issued');
    expect(binding.runtimeRoot).toContain('fixture');
    expect(binding.reservations[0]?.variable).toBe('PORT');
    expect((await readDeploymentRootRegistry(node)).deployments).toHaveLength(1);
    expect((await readDeploymentReservations(node)).reservations).toHaveLength(1);
  });

  /* Importing a live placement was never meant to move it. */
  test('imports a declared root byte for byte and records the ownership', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    const binding = await resolveNodeBinding({
      placements: [],
      project: { ...fixture.options.project, deployment },
      sha: fixture.sha,
      nodeStateRoot: node,
    });

    expect(binding.origin).toBe('declared');
    expect(binding.runtimeRoot).toBe(fixture.runtimeRoot);
    expect((await readDeploymentRootRegistry(node)).deployments[0]).toMatchObject({
      runtimeRoot: fixture.runtimeRoot,
      origin: 'declared',
    });
  });

  test('refuses a root another deployment already owns', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();
    await resolveNodeBinding({
      placements: [],
      project: { ...fixture.options.project, deployment },
      sha: fixture.sha,
      nodeStateRoot: node,
    });

    await expect(
      resolveNodeBinding({
        placements: [],
        /* A different deployment of a different project, pointed at the same root. */
        project: { ...fixture.options.project, id: 'neighbour', deployment },
        sha: fixture.sha,
        nodeStateRoot: node,
      }),
    ).rejects.toThrow(/root-owned-by-another-deployment/);
  });

  /*
   * Without a registry there is nothing to own anything in, and pretending
   * otherwise would be the claim-without-mechanism this exists to remove.
   */
  test('needs a node state root before it can issue anything', async () => {
    const fixture = await createReleaseFixture();

    await expect(
      resolveNodeBinding({
        placements: [],
        project: { ...fixture.options.project, runtimeRoot: undefined, deployment },
        sha: fixture.sha,
      }),
    ).rejects.toThrow(/node-binding-unavailable/);
  });

  test('binds on the canonical release path, not only in a helper', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...fixture.options.project,
        deployment,
        environmentNames: { required: [], ports: ['FIXTURE_PORT'], database: [] },
        processes: fixture.project.processes.map((process) => ({
          ...process,
          outputs: [...process.outputs, 'port-reader.js'],
        })),
      },
      nodeStateRoot: node,
      plan: {
        ...fixture.options.plan,
        processOutputs: Object.fromEntries(
          fixture.project.processes.map((process) => [
            process.name,
            [...process.outputs, 'port-reader.js'],
          ]),
        ),
      },
    });
    await runRelease(options);

    /* The release ran, and the node recorded what it handed out. */
    expect((await readDeploymentRootRegistry(node)).deployments).toMatchObject([
      { runtimeRoot: fixture.runtimeRoot, origin: 'declared' },
    ]);
    expect((await readDeploymentReservations(node)).reservations).toMatchObject([
      {
        variable: 'FIXTURE_PORT',
        port: 41_000,
        identity: { projectId: fixture.project.id },
      },
    ]);
    const layout = createReleaseLayout(options);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...options,
          command: 'prewarm',
          project: { ...options.project, id: 'neighbour' },
        }),
      ),
    ).rejects.toThrow('root-owned-by-another-deployment');
    expect((await readDeploymentReservations(node)).reservations).toHaveLength(1);
  }, 120_000);

  test('installs nothing when the node owns no part of the nginx tree', async () => {
    const outcomes = await installActivationRoutes({
      identity: {
        schemaVersion: 1,
        projectId: 'fixture',
        deploymentId: 'primary',
        environment: 'production',
      },
      manifest: {
        routes: [
          {
            id: 'api',
            targetId: 'api',
            pathPrefix: '/',
            exposure: null,
            tls: NO_TLS,
            domains: ['shop.example.invalid'],
            listeners: [{ port: 443, tls: true }],
            upstream: ['http:', '', '127.0.0.1:41000'].join('/'),
          },
        ],
      },
      issuedPorts: {},
      ownership: { includeRoot: null, exposureAddresses: {} },
    });

    expect(outcomes).toEqual([]);
  });

  test('retires a deployment through the operator command', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: fixture.options.project.id,
      deploymentId: 'primary',
      environment: 'production',
    };
    await resolveNodeBinding({
      placements: [],
      project: {
        ...fixture.options.project,
        deployment,
        environmentNames: { required: [], ports: ['PORT'], database: [] },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
    });
    const calls: string[] = [];
    const driver = {
      removeRoute: async () => {
        calls.push('route');
      },
      stopProcesses: async () => {
        calls.push('processes');
      },
      removeUnits: async () => {
        calls.push('units');
      },
      unregister: async () => {
        calls.push('catalog');
      },
    };

    const code = await runDeploymentRetireCli({
      args: [
        '--project',
        identity.projectId,
        '--deployment',
        'primary',
        '--environment',
        'production',
        '--reason',
        'preview no longer needed',
      ],
      driver,
      stateRoot: node,
      write: () => undefined,
    });

    expect(code).toBe(0);
    expect(calls).toEqual(['route', 'processes', 'units', 'catalog']);
    expect((await readDeploymentReservations(node)).reservations).toHaveLength(0);
    expect(await readDeploymentRetirement(node, identity)).toMatchObject({
      stoppedAt: null,
      releasedPorts: [41_000],
    });
  });
});

describe('activation installs the route it declared', () => {
  const INCLUDE_ROOT = '/etc/stitchdevkit/nginx';
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'fixture',
    deploymentId: 'primary',
    environment: 'production',
  };
  const ownership = {
    includeRoot: INCLUDE_ROOT,
    exposureAddresses: { public: '0.0.0.0', tailnet: '100.64.0.1' },
    credentialRoots: [],
    domainPolicies: [
      NodeRouteDomainPolicySchema.parse({
        identity,
        domains: ['shop.example.invalid'],
      }),
    ],
  };
  const route = (port: number) => ({
    id: 'api',
    targetId: 'api',
    pathPrefix: '/',
    exposure: null,
    tls: NO_TLS,
    domains: ['shop.example.invalid'],
    listeners: [{ port: 80, tls: false }],
    upstream: ['http:', '', `127.0.0.1:${port}`].join('/'),
    upstreamPortEnvironmentName: 'PORT',
  });

  function nginx(fail?: string) {
    const files = new Map<string, string>();
    const calls: string[] = [];
    const driver: NginxFragmentDriver = {
      async readFragment(file: string) {
        return files.get(file) ?? null;
      },
      async writeFragment(file: string, contents: string) {
        calls.push('write');
        files.set(file, contents);
      },
      async removeFragment(file: string) {
        files.delete(file);
      },
      async effectiveConfig() {
        return {
          status: 'ok',
          text: '# configuration file /etc/nginx/nginx.conf:\nserver { listen 8080; }\n',
        };
      },
      async test() {
        calls.push('test');
        return fail ? { ok: false, message: fail } : { ok: true };
      },
      async reload() {
        calls.push('reload');
      },
    };
    return { files, calls, driver };
  }

  test('writes the fragment on the activation path', async () => {
    const node = await nodeStateRoot();
    const host = nginx();

    const outcomes = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: {},
      ownership,
      driver: host.driver,
      stateRoot: node,
    });

    expect(outcomes[0]).toMatchObject({ status: 'installed' });
    expect(host.calls).toContain('reload');
    expect([...host.files.values()][0]).toContain('shop.example.invalid');
  });

  test('a name the node grants to no deployment of the project is said, with the grant to add', () => {
    const domains = [...route(41_000).domains].sort();
    const asked = { names: [domains], identity, ownership };
    expect(ungrantedRouteNotices(asked)).toEqual([]);
    const [notice, ...others] = ungrantedRouteNotices({
      ...asked,
      names: [domains, [...domains].reverse()],
      ownership: { ...ownership, domainPolicies: [] },
    });
    /* Two routes of one server are one name. */
    expect(others).toEqual([]);
    expect(notice).toContain(`no route is written for ${domains.join(', ')}`);
    expect(notice).toEndWith(JSON.stringify({ identity, domains }));
    /* A node that writes no routes has nothing to grant. */
    expect(
      ungrantedRouteNotices({
        ...asked,
        ownership: { includeRoot: null, exposureAddresses: {} },
      }),
    ).toEqual([]);
  });

  test('a route that would like the logs of the node goes without them where the node keeps none', async () => {
    const logging = {
      owner: 'node-owned',
      ordinary: { errorLevel: 'warn' },
      security: 'node-owned',
    } as const;
    const install = async (
      policy: NonNullable<Parameters<typeof installedRouteLogging>[0]>,
    ) => {
      const host = nginx();
      const [outcome] = await installActivationRoutes({
        identity,
        manifest: { routes: [{ ...route(41_000), logging: policy }] },
        issuedPorts: {},
        ownership,
        driver: host.driver,
        stateRoot: await nodeStateRoot(),
      });
      return { outcome, text: [...host.files.values()][0] };
    };
    const wished = await install({ ...logging, optional: true });
    expect(wished.outcome).toMatchObject({ status: 'installed' });
    expect(wished.text).not.toContain('access_log');
    /* Asked for outright, the logs are a condition of the route. */
    expect((await install(logging)).outcome).toMatchObject({
      status: 'refused',
      detail: 'route logging requires node ownership',
    });
    /* Where the node keeps them, the route is installed with what it asked, without the asking. */
    expect(installedRouteLogging({ ...logging, optional: true }, true)).toEqual(logging);
    expect(installedRouteLogging(logging, false)).toEqual(logging);
  });

  /* The reservation is the authority on the port, when the node issued one. */
  test('prefers the reserved port over the one the declaration names', async () => {
    const node = await nodeStateRoot();
    const host = nginx();

    const outcomes = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: { PORT: '41007' },
      ownership,
      driver: host.driver,
      stateRoot: node,
    });

    if (outcomes[0]?.status !== 'installed') throw new Error('unreachable');
    expect(outcomes[0].fragment.upstream).toContain('41007');
  });

  test('reports a refusal instead of installing it', async () => {
    const node = await nodeStateRoot();
    const host = nginx('nginx: [emerg] invalid parameter in /etc/nginx/other:1');

    const outcomes = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: {},
      ownership,
      driver: host.driver,
      stateRoot: node,
    });

    const outcome = outcomes[0];
    if (!outcome) throw new Error('unreachable');
    expect(outcome).toMatchObject({ reason: 'config-test-failed-foreign' });
    expect(host.files.size).toBe(0);
    expect(describeActivationRouteRefusal(outcome)).toContain('deployment-route-refused');
  });

  test('does nothing for a deployment with no name and for a project with no manifest', async () => {
    const host = nginx();

    expect(
      await installActivationRoutes({
        identity: null,
        manifest: { routes: [route(41_000)] },
        issuedPorts: {},
        ownership,
        driver: host.driver,
      }),
    ).toEqual([]);
    expect(
      await installActivationRoutes({
        identity,
        manifest: null,
        issuedPorts: {},
        ownership,
        driver: host.driver,
      }),
    ).toEqual([]);
    expect(host.calls).toEqual([]);
  });

  test('says so when nginx cannot be read at all', async () => {
    const host = nginx();
    const unavailable: NginxFragmentDriver['effectiveConfig'] = async () => ({
      status: 'unavailable',
    });
    host.driver.effectiveConfig = unavailable;

    const outcomes = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: {},
      ownership,
      driver: host.driver,
    });

    expect(outcomes[0]).toMatchObject({ reason: 'effective-config-unavailable' });
  });
});

describe('node binding refuses what it cannot own', () => {
  test('needs a deployment name before a node can own anything on its behalf', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    await expect(
      resolveNodeBinding({
        placements: [],
        project: {
          ...fixture.options.project,
          deployment: undefined,
          observation: undefined,
        },
        sha: fixture.sha,
        nodeStateRoot: node,
      }),
    ).rejects.toThrow(/node-binding-requires-deployment/);
  });

  test('issues no port to a deployment that declared no name to put one in', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    const binding = await resolveNodeBinding({
      placements: [],
      project: {
        ...fixture.options.project,
        deployment,
        environmentNames: { required: [], ports: [], database: [] },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
    });

    /* A queue or a bot is a complete deployment with no listener and no reservation. */
    expect(binding.reservations).toEqual([]);
    expect(nodeBindingEnvironment(binding)).toEqual({});
  });

  test('supplies the reserved port into the name the repository declared', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    const binding = await resolveNodeBinding({
      placements: [],
      project: {
        ...fixture.options.project,
        deployment,
        environmentNames: { required: [], ports: ['PORT'], database: [] },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      buildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });

    expect(nodeBindingEnvironment(binding)).toEqual({ PORT: '41000' });
    /* Release identity is computed only when the inputs to compute it were given. */
    expect(binding.releaseIdentity?.sha).toBe(fixture.sha);
  });

  test('refuses when the node owns no port left in its range', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();
    const range = { from: 41_000, to: 41_001 };
    for (const port of [range.from, range.to]) {
      const occupied = await reserveFixtureDeploymentPort({
        stateRoot: node,
        range,
        identity: {
          schemaVersion: 1,
          projectId: 'filler',
          deploymentId: 'primary',
          environment: `e${port}`,
        },
        variable: 'PORT',
      });
      expect(occupied).toMatchObject({ status: 'reserved', reservation: { port } });
    }

    await expect(
      resolveNodeBinding({
        placements: [],
        project: {
          ...fixture.options.project,
          deployment,
          environmentNames: { required: [], ports: ['PORT'], database: [] },
        },
        sha: fixture.sha,
        nodeStateRoot: node,
      }),
    ).rejects.toThrow(/node-binding-port-unavailable: PORT: range-exhausted/);
  });
});

/**
 * The eighth step, and the one that made "seven of eight" honest.
 *
 * Observation is opt-in by declaration, which is right — but a conveyor whose
 * last step is never walked is a conveyor with a last step nobody has seen
 * work. This walks it: a deployment that declares observation leaves a journal
 * record on the canonical release path, read back through the public reader.
 */
describe('the eighth step leaves a record', () => {
  test('a deployment that declares observation is observable after its release', async () => {
    const node = await nodeStateRoot();
    const fixture = await createReleaseFixture();

    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: {
        ...fixture.options.project,
        deployment,
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
      },
      invocationId: '20000000-0000-4000-8000-000000000001',
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(node, 'deployments'),
    });
    await runRelease(options);

    const page = await readObservationJournal({
      runtimeRoot: releaseRuntimeRoot(options.project),
      limit: 100,
    });
    if (page.status !== 'ok') throw new Error('the journal reads back');
    /*
     * Asserted through the reader an operator uses, not by looking at the file:
     * the step is "this deployment is observable", not "a write happened".
     */
    expect(page.records.length).toBeGreaterThan(0);
    expect(page.records.some((record) => record.sha === options.sha)).toBeTrue();
  }, 120_000);
});

/**
 * What "one transaction" has to mean from outside.
 *
 * The route and the process move together, and the only thing the world can
 * observe is what a reload published. This records every published state and
 * requires each one to be wholly the old route or wholly the new one — a
 * mixture, at any point, is the failure this claim exists to exclude. A failed
 * reload is included on purpose: that is when a half-applied route would show.
 */
describe('the route transaction publishes no intermediate state', () => {
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'fixture',
    deploymentId: 'primary',
    environment: 'production',
  };
  const ownership = {
    includeRoot: '/etc/stitchdevkit/nginx',
    exposureAddresses: { public: '0.0.0.0' },
    credentialRoots: [],
    domainPolicies: [
      NodeRouteDomainPolicySchema.parse({
        identity,
        domains: ['shop.example.invalid'],
      }),
    ],
  };
  const route = (port: number) => ({
    id: 'api',
    targetId: 'api',
    pathPrefix: '/',
    exposure: null,
    tls: NO_TLS,
    domains: ['shop.example.invalid'],
    listeners: [{ port: 80, tls: false }],
    upstream: ['http:', '', `127.0.0.1:${port}`].join('/'),
    upstreamPortEnvironmentName: 'PORT',
  });

  /** A driver that remembers every configuration it was ever asked to serve. */
  function recordingNginx(input: { failReloadOn?: string } = {}) {
    const files = new Map<string, string>();
    const published: string[] = [];
    const driver: NginxFragmentDriver = {
      async readFragment(file) {
        return files.get(file) ?? null;
      },
      async writeFragment(file, contents) {
        files.set(file, contents);
      },
      async removeFragment(file) {
        files.delete(file);
      },
      async effectiveConfig() {
        return {
          status: 'ok',
          text:
            '# configuration file /etc/nginx/nginx.conf:\nhttp { include /etc/stitchdevkit/nginx/*.conf; }\n' +
            [...files.entries()]
              .map(([file, contents]) => `# configuration file ${file}:\n${contents}\n`)
              .join(''),
        };
      },
      async test() {
        return { ok: true };
      },
      async reload() {
        const serving = [...files.values()].join('\n');
        if (input.failReloadOn && serving.includes(input.failReloadOn)) {
          throw new Error('nginx: reload failed');
        }
        published.push(serving);
      },
    };
    return { files, published, driver };
  }

  function upstreamsOf(configuration: string): string[] {
    return effectiveNginxServers(configuration).flatMap((server) => server.upstreams);
  }

  test('every published configuration is wholly one release or wholly the other', async () => {
    const node = await nodeStateRoot();
    const host = recordingNginx();

    const first = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: { PORT: '41000' },
      ownership,
      driver: host.driver,
      stateRoot: node,
    });
    const second = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_001)] },
      issuedPorts: { PORT: '41001' },
      ownership,
      driver: host.driver,
      stateRoot: node,
    });
    /* And back again: a rollback is the same transaction in the other direction. */
    const back = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: { PORT: '41000' },
      ownership,
      driver: host.driver,
      stateRoot: node,
    });

    expect([first[0]?.status, second[0]?.status, back[0]?.status]).toEqual([
      'installed',
      'installed',
      'installed',
    ]);
    expect(host.published).toHaveLength(3);
    for (const configuration of host.published) {
      const upstreams = upstreamsOf(configuration);
      expect(upstreams).toHaveLength(1);
      /* Never both ports at once — the mixture is what nobody may observe. */
      expect(
        upstreams[0]?.includes('41000') || upstreams[0]?.includes('41001'),
      ).toBeTrue();
    }
    expect(upstreamsOf(host.published[0] ?? '')[0]).toContain('41000');
    expect(upstreamsOf(host.published[1] ?? '')[0]).toContain('41001');
    expect(upstreamsOf(host.published[2] ?? '')[0]).toContain('41000');
  });

  test('a reload that fails leaves the previous route serving, verified', async () => {
    const node = await nodeStateRoot();
    const host = recordingNginx({ failReloadOn: '41001' });

    await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_000)] },
      issuedPorts: { PORT: '41000' },
      ownership,
      driver: host.driver,
      stateRoot: node,
    });
    const refused = await installActivationRoutes({
      identity,
      manifest: { routes: [route(41_001)] },
      issuedPorts: { PORT: '41001' },
      ownership,
      driver: host.driver,
      stateRoot: node,
    });

    expect(refused[0]).toMatchObject({ status: 'refused', reason: 'reload-failed' });
    const outcome = refused[0];
    if (!outcome) throw new Error('one route was attempted');
    expect(describeActivationRouteRefusal(outcome)).toContain('restored');
    /* Nothing new was ever published, and what is on disk is the old route. */
    expect(host.published).toHaveLength(1);
    expect(upstreamsOf([...host.files.values()].join('\n'))[0]).toContain('41000');
  });
});
