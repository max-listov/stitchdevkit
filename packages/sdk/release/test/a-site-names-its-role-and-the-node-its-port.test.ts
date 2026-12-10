import { beforeAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { DeploymentRouteRoleSchema, routeListeners } from '../src/contract/routing.ts';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import {
  assertPlacedSitesReadPorts,
  issuedPortOfPlacedTarget,
} from '../src/deployment/placement.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';
import { readReleasePlacements } from '../src/release/passport-read.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function checkout(passport: unknown): Promise<string> {
  const root = await tempRoot('devkit-placement-');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(passport, null, 2)}\n`,
  );
  return root;
}

const passport = (sites: unknown[]) => ({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/repo' },
  domain: { sites },
});

const identity = (projectId: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId,
  deploymentId: 'primary',
  environment: 'production',
});

/**
 * The declaration states the role; the passport states the place.
 *
 * Measured at one product before this: the port in nine files across one
 * repository and two machines, the domain in four. A route that names its own
 * domain and upstream is two of those nine, and the two nobody could remove while
 * the release configuration demanded them.
 */
describe('a route declares a role, and the passport places it', () => {
  test('a route that still names its domains is refused, and told where they went', () => {
    const result = DeploymentRouteRoleSchema.safeParse({
      id: 'api',
      targetId: 'backend',
      domains: ['api.example.app'],
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    const message = result.error.issues.map((issue) => issue.message).join('\n');
    expect(message).toContain('.passport.json');
    expect(message).toContain('domain.sites[]');
    expect(message).toContain('target');
  });

  test('upstream and listeners are refused the same way, each naming its new owner', () => {
    const upstream = DeploymentRouteRoleSchema.safeParse({
      id: 'api',
      targetId: 'backend',
      upstream: ['http:', '', '127.0.0.1:3061'].join('/'),
    });
    const listeners = DeploymentRouteRoleSchema.safeParse({
      id: 'api',
      targetId: 'backend',
      listeners: [{ port: 443, tls: true }],
    });

    expect(upstream.success).toBe(false);
    expect(listeners.success).toBe(false);
    if (!upstream.success)
      expect(upstream.error.issues[0]?.message).toContain('domain.sites[].port');
    if (!listeners.success)
      expect(listeners.error.issues[0]?.message).toContain('derives them from tls');
  });

  test('the role alone is a complete declaration', () => {
    const role = DeploymentRouteRoleSchema.parse({ id: 'api', targetId: 'backend' });

    expect(role).toMatchObject({
      id: 'api',
      targetId: 'backend',
      pathPrefix: '/',
      exposure: null,
      tls: { owner: 'none' },
    });
  });

  test('listeners follow the certificate owner, so the two cannot disagree', () => {
    expect(routeListeners({ owner: 'none' })).toEqual([{ port: 80, tls: false }]);
    expect(
      routeListeners({
        owner: 'node-owned',
        certificateFile: '/etc/ssl/site.pem',
        keyFile: '/etc/ssl/site.key',
      }),
    ).toEqual([
      { port: 80, tls: false },
      { port: 443, tls: true },
    ]);
  });
});

describe('what the release reads out of the passport', () => {
  test('a placement is a domain, an environment and a role; a name with no role is not one', async () => {
    const root = await checkout(
      passport([
        { domain: 'example.app', environment: 'production', target: 'frontend' },
        { domain: 'api.example.app', environment: 'production', target: 'backend' },
        { domain: 'dev.example.app', environment: 'development', target: 'frontend' },
        /* A name this fleet does not place: declared, and not a placement. */
        { domain: 'www.example.app', environment: 'production' },
      ]),
    );

    expect(readReleasePlacements(root)).toEqual([
      {
        domain: 'example.app',
        environment: 'production',
        target: 'frontend',
        servedPort: null,
      },
      {
        domain: 'api.example.app',
        environment: 'production',
        target: 'backend',
        servedPort: null,
      },
      {
        domain: 'dev.example.app',
        environment: 'development',
        target: 'frontend',
        servedPort: null,
      },
    ]);
  });

  test("a site's port is read as where its role is served today; a port with no role is refused", async () => {
    const placed = await checkout(
      passport([
        {
          domain: 'api.example.app',
          environment: 'production',
          target: 'backend',
          port: 3061,
        },
      ]),
    );
    const portOnly = await checkout(
      passport([{ domain: 'api.example.app', environment: 'production', port: 3061 }]),
    );

    expect(readReleasePlacements(placed)).toEqual([
      {
        domain: 'api.example.app',
        environment: 'production',
        target: 'backend',
        servedPort: 3061,
      },
    ]);
    expect(() => readReleasePlacements(portOnly)).toThrow(
      /runtime-route-placement-unreadable: [\s\S]*api\.example\.app port 3061 and no target, and a port with no role tells the node nothing to adopt it for/,
    );
  });

  test('a placement with no environment names no deployment, and is refused', async () => {
    const root = await checkout(
      passport([{ domain: 'api.example.app', target: 'backend' }]),
    );

    expect(() => readReleasePlacements(root)).toThrow(
      /runtime-route-placement-unreadable[\s\S]*domain\.sites\.0\.environment \(site api\.example\.app\)/,
    );
  });
});

type PlacementProject = Parameters<typeof issuedPortOfPlacedTarget>[0]['project'];

describe('the port a placed site points at is the one the node issued its role', () => {
  /*
   * The fields the placement reads, typed as it reads them: the whole project is
   * not needed to answer which issued port a role's route points at.
   */
  const project = (extra: Partial<PlacementProject>): PlacementProject => ({
    processes: [{ name: 'api', portEnv: ['PORT'] }],
    processSupervisor: {
      runtimeBindings: {
        kind: 'systemd',
        processes: { api: { unit: 'api.service' } },
      },
    },
    runtimeManifest: {
      targets: [{ id: 'backend', kind: 'systemd', unit: 'api.service' }],
    },
    ...extra,
  });
  const site = (target: string) => ({
    domain: `${target}.example.app`,
    environment: 'production',
    target,
    servedPort: null,
  });

  test('a systemd target is followed to the process that reads the port, and to its issued port', () => {
    expect(
      issuedPortOfPlacedTarget({
        project: project({}),
        placement: site('backend'),
        issuedPorts: { PORT: '41003' },
      }),
    ).toBe(41003);
  });

  test('a managed role is followed to the name it declared', () => {
    expect(
      issuedPortOfPlacedTarget({
        project: project({
          managedApplicationRuntime: {
            roles: [{ id: 'web', portEnvironmentName: 'WEB_PORT' }],
          },
        }),
        placement: site('web'),
        issuedPorts: { WEB_PORT: '41004', PORT: '41003' },
      }),
    ).toBe(41004);
  });

  test('two roles reading one name are told apart by the role', () => {
    const shared = project({
      managedApplicationRuntime: {
        roles: [
          { id: 'api', portEnvironmentName: 'PORT' },
          { id: 'web', portEnvironmentName: 'PORT' },
        ],
      },
    });
    const issuedPorts = { 'api:PORT': '41005', 'web:PORT': '41006' };
    expect(
      issuedPortOfPlacedTarget({ project: shared, placement: site('web'), issuedPorts }),
    ).toBe(41006);
    expect(
      issuedPortOfPlacedTarget({ project: shared, placement: site('api'), issuedPorts }),
    ).toBe(41005);
  });

  test('a placement nothing in the release can read is refused by name', () => {
    expect(() =>
      assertPlacedSitesReadPorts({
        project: project({}),
        placements: [site('worker')],
        environment: 'production',
      }),
    ).toThrow(/runtime-placement-unreadable-role[\s\S]*worker/);
  });

  test('a placement for another environment is not this deployment’s', () => {
    expect(() =>
      assertPlacedSitesReadPorts({
        project: project({}),
        placements: [{ ...site('worker'), environment: 'development' }],
        environment: 'production',
      }),
    ).not.toThrow();
  });

  test('a role the node issued no port to is refused by name rather than routed to a guess', () => {
    expect(() =>
      issuedPortOfPlacedTarget({
        project: project({}),
        placement: site('backend'),
        issuedPorts: {},
      }),
    ).toThrow(
      /runtime-placement-port-unissued: backend\.example\.app is placed on backend, which reads its port from PORT/,
    );
  });
});

describe('adopting a running deployment files the port it already holds, or names who holds it', () => {
  async function stateRoot(): Promise<string> {
    const root = await tempRoot('devkit-reservations-');
    return root;
  }

  test('a free port is filed to the deployment that declared it', async () => {
    const stateDirectory = await stateRoot();

    const outcome = await importDeploymentReservation({
      stateRoot: stateDirectory,
      identity: identity('app-beta'),
      variable: 'PORT',
      port: 3061,
    });

    expect(outcome.status).toBe('imported');
    if (outcome.status !== 'imported') return;
    expect(outcome.reservation.port).toBe(3061);
    expect(outcome.changed).toBe(true);
  });

  test('releasing again reuses the same reservation and changes nothing', async () => {
    const stateDirectory = await stateRoot();
    await importDeploymentReservation({
      stateRoot: stateDirectory,
      identity: identity('app-beta'),
      variable: 'PORT',
      port: 3061,
    });

    const again = await importDeploymentReservation({
      stateRoot: stateDirectory,
      identity: identity('app-beta'),
      variable: 'PORT',
      port: 3061,
    });

    expect(again).toMatchObject({ status: 'imported', changed: false });
  });

  test('a port another deployment holds is refused by that deployment’s name', async () => {
    const stateDirectory = await stateRoot();
    await importDeploymentReservation({
      stateRoot: stateDirectory,
      identity: identity('neighbour-app'),
      variable: 'PORT',
      port: 3065,
    });

    const outcome = await importDeploymentReservation({
      stateRoot: stateDirectory,
      identity: identity('app-beta'),
      variable: 'PORT',
      port: 3065,
    });

    expect(outcome.status).toBe('refused');
    if (outcome.status !== 'refused') return;
    expect(outcome.reason).toBe('port-owned-by-another-deployment');
    expect(outcome.detail).toContain('neighbour-app/primary/production');
  });

  test('a port an external occupant holds is refused by the occupant’s name', async () => {
    const stateDirectory = await stateRoot();
    await declareExternalOccupant({
      stateRoot: stateDirectory,
      occupant: {
        name: 'postgres',
        port: 5432,
        reason: 'the database has held this port since before the node arrived',
        permanence: 'permanent',
      },
    });

    const outcome = await importDeploymentReservation({
      stateRoot: stateDirectory,
      identity: identity('app-beta'),
      variable: 'PORT',
      port: 5432,
    });

    expect(outcome.status).toBe('refused');
    if (outcome.status !== 'refused') return;
    expect(outcome.reason).toBe('port-held-by-occupant');
    expect(outcome.detail).toContain('postgres');
  });
});

/**
 * The argument outlives the variable, so the two may not both be declared.
 *
 * `next start -p 3060` beside `PORT` is the last place a node-issued port stops
 * mattering: the flag wins, the registry owns one number, the process listens on
 * another, and every signal — reservation filed, route installed, process online —
 * reports success. Measured at one product, where the comment beside the argument
 * had predicted this exact failure and nothing refused it.
 */
describe('a process may not carry its port twice', () => {
  /*
   * A real project, because the rule lives in the project schema and a hand-made
   * literal would be a second, smaller declaration of what a project is.
   */
  let fixtureProject: Record<string, unknown> = {};
  beforeAll(async () => {
    const fixture = await createReleaseFixture();
    fixtureProject = fixture.options.project;
  });

  const project = (args: string[] | undefined, portEnv: string[]) =>
    ReleaseProjectSchema.safeParse({
      ...fixtureProject,
      processes: [
        {
          name: 'api',
          cwd: '.',
          executable: 'build-output',
          outputs: ['build-output'],
          stateRootEnv: ['RUNTIME_DATA_ROOT'],
          portEnv,
          ...(args ? { args } : {}),
          logs: {
            out: 'logs/out.log',
            error: 'logs/error.log',
            combined: 'logs/combined.log',
          },
        },
      ],
    });

  test('a port flag beside a declared port variable is refused, naming both', () => {
    for (const args of [
      ['start', '-p', '3060'],
      ['start', '--port', '3060'],
      ['start', '--port=3060'],
      ['start', '3060'],
    ]) {
      const result = project(args, ['PORT']);
      expect(result.success).toBe(false);
      if (result.success) continue;
      const issue = result.error.issues.find(
        (entry) => entry.path.join('.') === 'processes.0.args',
      );
      expect(issue?.message).toContain('PORT');
      expect(issue?.message).toContain('3060');
    }
  });

  test('the same arguments are fine for a process that reads no port', () => {
    /* The control: it is the pair that is refused, not the argument. */
    expect(project(['start', '-p', '3060'], []).success).toBe(true);
  });

  test('a declared port variable with ordinary arguments is fine', () => {
    expect(project(['start', '--verbose'], ['PORT']).success).toBe(true);
    /* And a number that is not a port is not one: a retry count stays legal. */
    expect(project(['start', '--retries', '3'], ['PORT']).success).toBe(true);
  });
});
