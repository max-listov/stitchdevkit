import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseEphemeralDatabaseContext } from '../src/contract/database-adapters.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { issueDeploymentDatabase } from '../src/deployment/database.ts';
import { readDeploymentDatabases } from '../src/deployment/database-registry.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import {
  type DeploymentRetirementDriver,
  readDeploymentRetirement,
} from '../src/deployment/retirement.ts';
import {
  assignDeploymentRoot,
  readDeploymentRootRegistry,
} from '../src/deployment/roots.ts';
import type { ReleaseOptions } from '../src/engine/options-schema.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { sweepExpiredDeployments } from '../src/engine/stages/cleanup/deployments.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { previewDeploymentIdentity } from './fixtures/preview-deployment-identity.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

/** A release project on a real fixture; the fixture lives for the test that asked, because a cleanup pass reads its repository. */
async function releaseOptions(): Promise<ReleaseOptions> {
  return ReleaseOptionsSchema.parse(
    (await createReleaseFixture({ retainedReleases: 2 })).options,
  );
}

const LONG_AGO = () => new Date(Date.now() - 3_600_000);

/** An expired preview of a project, held in the node's reservation registry. */
/** A block of ports only this file reserves: the default block is listened on by other files of the suite, and a swept preview is kept while its port answers. */
const TEST_PORTS = { from: 47_200, to: 47_299 };

async function expiredPreview(
  stateRoot: string,
  projectId: string,
  runId: string,
  range = TEST_PORTS,
) {
  const reservation = await reserveFixtureDeploymentPort({
    range,
    stateRoot,
    identity: previewDeploymentIdentity({ projectId, runId }),
    variable: 'PORT',
    profile: 'preview',
    ttlMs: 60_000,
    now: LONG_AGO,
  });
  if (reservation.status !== 'reserved') throw new Error('a port is issued');
  return reservation.reservation.port;
}

/** The node's catalog names one deployment, as the activation of a running one would. */
async function registerInCatalog(
  stateRoot: string,
  identity: ReleaseObservationIdentity,
) {
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    path.join(stateRoot, 'catalog.json'),
    `${JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity,
            runtimeRoot: path.join(stateRoot, 'deployments', identity.environment),
            targets: [],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-10-13T00:00:00.000Z',
          },
        ],
      }),
    )}\n`,
  );
}

/** A project that names its deployment, so its previews have an identity to be collected under. */
function deploying(base: ReleaseOptions, stateRoot: string | undefined): ReleaseOptions {
  return {
    ...base,
    ...(stateRoot ? { nodeStateRoot: stateRoot } : {}),
    project: {
      ...base.project,
      deployment: { deploymentId: 'primary', environment: 'production' },
    },
  };
}

async function heldPorts(stateRoot: string): Promise<number[]> {
  const map = await readNodePortMap({ stateRoot });
  return map.deployments.map((entry) => entry.port);
}

describe('cleanup gives back the previews that expired', () => {
  test('a node with no state root has nothing to sweep', async () => {
    const base = await releaseOptions();
    const stateRoot = await tempRoot('cleanup-sweep-');
    const port = await expiredPreview(stateRoot, base.project.id, 'run-1');
    await sweepExpiredDeployments(deploying(base, undefined));
    expect(await heldPorts(stateRoot)).toContain(port);
  });

  test('a project that names no deployment sweeps nothing on anybody’s behalf', async () => {
    const base = await releaseOptions();
    const stateRoot = await tempRoot('cleanup-sweep-');
    const port = await expiredPreview(stateRoot, base.project.id, 'run-2');
    await sweepExpiredDeployments({
      ...base,
      nodeStateRoot: stateRoot,
      project: { ...base.project, deployment: undefined, observation: undefined },
    });
    expect(await heldPorts(stateRoot)).toContain(port);
  });

  test('a deploying project reclaims its own expired previews, and keeps a live one', async () => {
    const base = await releaseOptions();
    const stateRoot = await tempRoot('cleanup-sweep-');
    const expired = await expiredPreview(stateRoot, base.project.id, 'run-3');
    const live = await reserveFixtureDeploymentPort({
      range: TEST_PORTS,
      stateRoot,
      identity: previewDeploymentIdentity({ projectId: base.project.id, runId: 'run-5' }),
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 3_600_000,
    });
    if (live.status !== 'reserved') throw new Error('a port is issued');
    await sweepExpiredDeployments(deploying(base, stateRoot));
    const held = await heldPorts(stateRoot);
    expect(held).not.toContain(expired);
    expect(held).toContain(live.reservation.port);
  });

  /*
   * A lapsed lease is not a stopped process. Another project's preview that the node's catalog
   * names may be serving, and only its own cleanup stops it. One it does not name may be serving
   * too — a release starts its process before it registers it — so it is let go only when no
   * port it holds is listened on.
   */
  test('the expired preview of another project is kept while the catalog names it or its port is listened on, and taken back otherwise', async () => {
    const base = await releaseOptions();
    const stateRoot = await tempRoot('cleanup-sweep-');
    const registered = previewDeploymentIdentity({
      projectId: 'another-project',
      runId: 'run-7',
    });
    const abandoned = previewDeploymentIdentity({
      projectId: 'another-project',
      runId: 'run-8',
    });
    /* Started and never registered: the release stopped between the two, and it serves. */
    const unregistered = previewDeploymentIdentity({
      projectId: 'another-project',
      runId: 'run-9',
    });
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = listener.address();
      if (!address || typeof address === 'string')
        throw new Error('fixture-tcp-address-unavailable');
      const servingPort = await expiredPreview(stateRoot, 'another-project', 'run-9', {
        from: address.port,
        to: address.port,
      });
      const registeredPort = await expiredPreview(stateRoot, 'another-project', 'run-7');
      const abandonedPort = await expiredPreview(stateRoot, 'another-project', 'run-8');
      for (const identity of [registered, abandoned])
        await assignDeploymentRoot({
          stateRoot,
          identity,
          issuedBase: path.join(stateRoot, 'deployments'),
        });
      await registerInCatalog(stateRoot, registered);
      await sweepExpiredDeployments(deploying(base, stateRoot));

      const held = await heldPorts(stateRoot);
      expect(held).toContain(registeredPort);
      expect(held).not.toContain(abandonedPort);
      expect(await holdings(stateRoot, registered)).toMatchObject({
        ports: 1,
        root: true,
      });
      expect(await holdings(stateRoot, abandoned)).toMatchObject({
        ports: 0,
        root: false,
      });
      /* No catalog row, and its port is listened on: a process may serve, so it is kept. */
      expect(held).toContain(servingPort);
      expect(await holdings(stateRoot, unregistered)).toMatchObject({ ports: 1 });
      /* Its owner's cleanup retires it the usual way once it runs, and nothing was said of it as retired here. */
      expect(await readDeploymentRetirement(stateRoot, registered)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  test('a cleanup pass runs the sweep after it has finished with the releases', async () => {
    const base = await releaseOptions();
    const stateRoot = await tempRoot('cleanup-sweep-');
    const expired = await expiredPreview(stateRoot, base.project.id, 'run-6');
    const report = await cleanupReleases(deploying(base, stateRoot));
    expect(report.operations.map((operation) => operation.id)).toEqual([
      'inventory',
      'release-removal',
      'interrupted-candidates',
      'temporary-link',
      'prepare-cache',
      'runtime-state',
    ]);
    expect(await heldPorts(stateRoot)).not.toContain(expired);
  });
});

/** What the node holds for one deployment: its ports, its issued root, its database. */
async function holdings(stateRoot: string, identity: ReleaseObservationIdentity) {
  const same = (other: ReleaseObservationIdentity) =>
    other.projectId === identity.projectId &&
    other.deploymentId === identity.deploymentId &&
    other.environment === identity.environment;
  return {
    ports: (await readDeploymentReservations(stateRoot)).reservations.filter((entry) =>
      same(entry.identity),
    ).length,
    root: (await readDeploymentRootRegistry(stateRoot)).deployments.some((entry) =>
      same(entry.identity),
    ),
    database: (await readDeploymentDatabases(stateRoot)).entries.some((entry) =>
      same(entry.identity),
    ),
  };
}

describe('an expired preview is retired, not only forgotten', () => {
  /** A preview holding a port, an issued root and a database, expired or not. */
  async function preview(
    stateRoot: string,
    base: string,
    identity: ReleaseObservationIdentity,
    ttlMs: number,
    issuedAt: () => Date,
  ) {
    const port = await reserveFixtureDeploymentPort({
      range: TEST_PORTS,
      stateRoot,
      identity,
      variable: 'PORT',
      profile: 'preview',
      ttlMs,
      now: issuedAt,
    });
    if (port.status !== 'reserved') throw new Error('a port is issued');
    const root = await assignDeploymentRoot({ stateRoot, identity, issuedBase: base });
    if (root.status !== 'assigned') throw new Error('a root is issued');
    const database = await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision: async () => ({ DATABASE_URL: 'postgres:///preview' }),
    });
    if (database.status !== 'issued') throw new Error('a database is issued');
  }

  /** A driver that writes down, at each step, what the node still held. */
  function recordingDriver(
    stateRoot: string,
    failAt?: keyof DeploymentRetirementDriver,
  ): { driver: DeploymentRetirementDriver; calls: string[] } {
    const calls: string[] = [];
    const step =
      (name: keyof DeploymentRetirementDriver) =>
      async (identity: ReleaseObservationIdentity): Promise<void> => {
        const held = await holdings(stateRoot, identity);
        calls.push(
          `${name} ${identity.environment} ports=${held.ports} root=${held.root} database=${held.database}`,
        );
        if (name === failAt) throw new Error(`controlled ${name} refusal`);
      };
    return {
      calls,
      driver: {
        removeRoute: step('removeRoute'),
        stopProcesses: step('stopProcesses'),
        removeUnits: step('removeUnits'),
        unregister: step('unregister'),
      },
    };
  }

  async function node() {
    const base = await releaseOptions();
    const stateRoot = await tempRoot('cleanup-retire-');
    const issuedBase = await tempRoot('cleanup-retire-roots-');
    const dropped: string[] = [];
    const options = deploying(base, stateRoot);
    const database = options.project.database;
    if (!database) throw new Error('the fixture project declares a database');
    const project: ReleaseOptions['project'] = {
      ...options.project,
      database: {
        ...database,
        ephemeral: {
          provision: async () => ({ DATABASE_URL: 'postgres:///preview' }),
          release: async (context: ReleaseEphemeralDatabaseContext) => {
            dropped.push(context.identity.environment);
          },
        },
      },
    };
    const expired = previewDeploymentIdentity({
      projectId: base.project.id,
      runId: 'gone',
    });
    const live = previewDeploymentIdentity({
      projectId: base.project.id,
      runId: 'alive',
    });
    const production: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: base.project.id,
      deploymentId: 'primary',
      environment: 'production',
    };
    await preview(stateRoot, issuedBase, expired, 60_000, LONG_AGO);
    await preview(stateRoot, issuedBase, live, 3_600_000, () => new Date());
    const held = await reserveFixtureDeploymentPort({
      range: TEST_PORTS,
      stateRoot,
      identity: production,
      variable: 'PORT',
    });
    if (held.status !== 'reserved') throw new Error('a port is issued');
    return {
      options: { ...options, project },
      stateRoot,
      expired,
      live,
      production,
      dropped,
    };
  }

  /*
   * A preview redeployed after its first time to live: the release that has just deployed it
   * runs this cleanup, and must not retire what it deployed.
   */
  test('the release being finished is never retired as its own expired preview', async () => {
    const { options, stateRoot, expired, dropped } = await node();
    const { driver, calls } = recordingDriver(stateRoot);
    const ownRelease: ReleaseOptions = {
      ...options,
      project: {
        ...options.project,
        deployment: {
          deploymentId: expired.deploymentId,
          environment: expired.environment,
        },
      },
    };

    await sweepExpiredDeployments(ownRelease, { retirementDriver: driver });

    expect(calls.filter((call) => call.includes(` ${expired.environment} `))).toEqual([]);
    expect(dropped).not.toContain(expired.environment);
    expect((await holdings(stateRoot, expired)).ports).toBeGreaterThan(0);
  });

  /* Its time to live runs from the latest deployment: reserving again renews it. */
  test('a preview reserved again is renewed from now', async () => {
    const { stateRoot, expired } = await node();
    const again = await reserveFixtureDeploymentPort({
      range: TEST_PORTS,
      stateRoot,
      identity: expired,
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 60_000,
    });
    if (again.status !== 'reserved') throw new Error('the port is kept');
    const expiresAt = again.reservation.expiresAt;
    if (expiresAt === null) throw new Error('a preview reservation expires');
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  test('route, then processes, then records, then the root and the database; the live preview and production are untouched', async () => {
    const { options, stateRoot, expired, live, production, dropped } = await node();
    const { driver, calls } = recordingDriver(stateRoot);

    await sweepExpiredDeployments(options, { retirementDriver: driver });

    /* Traffic and processes go while every record still stands; the catalog row goes after the ports. */
    const environment = expired.environment;
    expect(calls).toEqual([
      `removeRoute ${environment} ports=1 root=true database=true`,
      `stopProcesses ${environment} ports=1 root=true database=true`,
      `removeUnits ${environment} ports=1 root=true database=true`,
      `unregister ${environment} ports=0 root=true database=true`,
    ]);
    expect(await holdings(stateRoot, expired)).toEqual({
      ports: 0,
      root: false,
      database: false,
    });
    expect(dropped).toEqual([environment]);
    expect(await holdings(stateRoot, live)).toEqual({
      ports: 1,
      root: true,
      database: true,
    });
    expect((await holdings(stateRoot, production)).ports).toBe(1);
    expect(await readDeploymentRetirement(stateRoot, expired)).toMatchObject({
      stoppedAt: null,
      completed: ['route', 'processes', 'units', 'reservation', 'catalog'],
    });
  });

  test('a step that fails leaves everything after it and names the step; the next cleanup continues from it', async () => {
    const { options, stateRoot, expired, dropped } = await node();
    const failing = recordingDriver(stateRoot, 'stopProcesses');

    await sweepExpiredDeployments(options, { retirementDriver: failing.driver });

    expect(failing.calls.map((call) => call.split(' ')[0])).toEqual([
      'removeRoute',
      'stopProcesses',
    ]);
    /* Its port is not handed to the next run while its process may still listen on it. */
    expect(await holdings(stateRoot, expired)).toEqual({
      ports: 1,
      root: true,
      database: true,
    });
    expect(dropped).toEqual([]);
    expect(await readDeploymentRetirement(stateRoot, expired)).toMatchObject({
      stoppedAt: 'processes',
      completed: ['route'],
      detail: 'controlled stopProcesses refusal',
    });

    const resumed = recordingDriver(stateRoot);
    await sweepExpiredDeployments(options, { retirementDriver: resumed.driver });

    expect(resumed.calls.map((call) => call.split(' ')[0])).toEqual([
      'stopProcesses',
      'removeUnits',
      'unregister',
    ]);
    expect(await holdings(stateRoot, expired)).toEqual({
      ports: 0,
      root: false,
      database: false,
    });
    expect(dropped).toEqual([expired.environment]);
  });
});
