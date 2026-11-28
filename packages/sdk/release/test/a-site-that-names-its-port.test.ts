import { beforeAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { DeploymentRouteRoleSchema, routeListeners } from '../src/contract/routing.ts';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import { declaredPortsByVariable } from '../src/deployment/placement.ts';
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
  test('a placement is a domain, an environment, a role and a port', async () => {
    const root = await checkout(
      passport([
        {
          domain: 'example.app',
          environment: 'production',
          target: 'frontend',
          port: 3060,
        },
        {
          domain: 'api.example.app',
          environment: 'production',
          target: 'backend',
          port: 3061,
        },
        {
          domain: 'dev.example.app',
          environment: 'development',
          target: 'frontend',
          port: 4060,
        },
        /* A name this fleet does not place: declared, and not a placement. */
        { domain: 'www.example.app', environment: 'production' },
      ]),
    );

    expect(readReleasePlacements(root)).toEqual([
      {
        domain: 'example.app',
        environment: 'production',
        target: 'frontend',
        port: 3060,
      },
      {
        domain: 'api.example.app',
        environment: 'production',
        target: 'backend',
        port: 3061,
      },
      {
        domain: 'dev.example.app',
        environment: 'development',
        target: 'frontend',
        port: 4060,
      },
    ]);
  });

  test('a port with no role is refused rather than skipped, and a role with no port is a role of files', async () => {
    const portOnly = await checkout(
      passport([{ domain: 'api.example.app', environment: 'production', port: 3061 }]),
    );
    const targetOnly = await checkout(
      passport([
        { domain: 'api.example.app', environment: 'production', target: 'backend' },
      ]),
    );

    expect(() => readReleasePlacements(portOnly)).toThrow(
      /runtime-route-placement-incomplete[\s\S]*port 3061 and no target/,
    );
    /* Which of the two a role is, the release that seals the route knows; the reader does not. */
    expect(readReleasePlacements(targetOnly)).toEqual([
      {
        domain: 'api.example.app',
        environment: 'production',
        target: 'backend',
        port: null,
      },
    ]);
  });

  test('a placement with no environment names no deployment, and is refused', async () => {
    const root = await checkout(
      passport([{ domain: 'api.example.app', target: 'backend', port: 3061 }]),
    );

    expect(() => readReleasePlacements(root)).toThrow(
      /runtime-route-placement-unreadable[\s\S]*domain\.sites\.0\.environment \(site api\.example\.app\)/,
    );
  });
});

type PlacementProject = Parameters<typeof declaredPortsByVariable>[0]['project'];

describe('the variable a placed port arrives in', () => {
  /*
   * The two fields `declaredPortsByVariable` reads, typed as it reads them: the
   * whole project is not needed to answer which variable carries a role's port.
   */
  const project = (extra: Partial<PlacementProject>): PlacementProject => ({
    processes: [
      {
        name: 'api',
        portEnv: ['PORT'],
      },
    ],
    runtimeManifest: {
      targets: [{ id: 'backend', kind: 'pm2', processName: 'api' }],
    },
    ...extra,
  });

  test('a pm2 target is followed to the process that reads the port', () => {
    const variables = declaredPortsByVariable({
      project: project({}),
      placements: [
        {
          domain: 'api.example.app',
          environment: 'production',
          target: 'backend',
          port: 3061,
        },
      ],
      environment: 'production',
    });

    expect([...variables]).toEqual([['PORT', 3061]]);
  });

  test('a managed role is followed to the name it declared', () => {
    const variables = declaredPortsByVariable({
      project: project({
        managedApplicationRuntime: {
          roles: [{ id: 'web', portEnvironmentName: 'WEB_PORT' }],
        },
      }),
      placements: [
        {
          domain: 'example.app',
          environment: 'production',
          target: 'web',
          port: 3060,
        },
      ],
      environment: 'production',
    });

    expect([...variables]).toEqual([['WEB_PORT', 3060]]);
  });

  test('a placement nothing in the release can read is refused by name', () => {
    expect(() =>
      declaredPortsByVariable({
        project: project({}),
        placements: [
          {
            domain: 'jobs.example.app',
            environment: 'production',
            target: 'worker',
            port: 3070,
          },
        ],
        environment: 'production',
      }),
    ).toThrow(/runtime-placement-unreadable-role[\s\S]*worker/);
  });

  test('a placement for another environment is not this deployment’s', () => {
    const variables = declaredPortsByVariable({
      project: project({}),
      placements: [
        {
          domain: 'dev.api.example.app',
          environment: 'development',
          target: 'backend',
          port: 4061,
        },
      ],
      environment: 'production',
    });

    expect(variables.size).toBe(0);
  });
});

describe('the node reserves the declared port, or names who holds it', () => {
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
