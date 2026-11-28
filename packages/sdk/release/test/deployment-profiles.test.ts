import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type DeploymentProfile,
  ReleaseDeploymentDeclarationSchema,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import { expirePreviewReservations } from '../src/deployment/preview-reservation-expiry.ts';
import {
  DEFAULT_PREVIEW_TTL_MS,
  resolveDeploymentStart,
  resolveProjectDeploymentStart,
} from '../src/deployment/profile.ts';
import {
  assignDeploymentRoot,
  readDeploymentRootRegistry,
} from '../src/deployment/roots.ts';
import { resolveNodeBinding } from '../src/engine/node-binding.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import { measureFilesystemCapacity } from '../src/release/capacity.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { previewDeploymentIdentity } from './fixtures/preview-deployment-identity.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function nodeState(): Promise<string> {
  const root = await tempRoot('devkit-deployment-profiles-');
  return root;
}

/**
 * Two runs on one machine used to share fixed ports, one supervisor daemon and
 * one database, so a lane answered for a project that was not the one being
 * asked about — not a crash, a quietly wrong answer from somebody else's
 * process. And the development half of the vision belonged to nobody at all.
 *
 * Both are one construction: the launcher is the node's, and production,
 * development and a gate run are three profiles of one deployment.
 */
describe('one project, three profiles, one machine', () => {
  test('production, development and a run share no port, no root and no state', async () => {
    const node = await nodeState();
    const base = path.join(node, 'deployments');
    const identities: ReleaseObservationIdentity[] = [
      {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
      },
      {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'development',
      },
      previewDeploymentIdentity({ projectId: 'shop', runId: 'run-7' }),
    ];

    const ports: number[] = [];
    const runtimeRoots: string[] = [];
    const profiles: DeploymentProfile[] = ['production', 'development', 'preview'];
    for (const [index, identity] of identities.entries()) {
      const profile = profiles[index] ?? 'production';
      const reservation = await reserveFixtureDeploymentPort({
        stateRoot: node,
        identity,
        variable: 'PORT',
        profile,
      });
      if (reservation.status !== 'reserved') throw new Error('a port is issued');
      ports.push(reservation.reservation.port);
      const assignment = await assignDeploymentRoot({
        stateRoot: node,
        identity,
        issuedBase: base,
      });
      if (assignment.status !== 'assigned') throw new Error('a root is issued');
      runtimeRoots.push(assignment.runtimeRoot);
    }

    /*
     * Nothing had to remember to separate them: everything the node hands out
     * is keyed by the deployment, and these are three deployments.
     */
    expect(new Set(ports).size).toBe(3);
    expect(new Set(runtimeRoots).size).toBe(3);
    expect((await readDeploymentRootRegistry(node)).deployments).toHaveLength(3);

    const map = await readNodePortMap({ stateRoot: node });
    expect(map.deployments.map((entry) => entry.profile).sort()).toEqual([
      'development',
      'preview',
      'production',
    ]);
    /* The profile is visible to observation, which is the point of naming it. */
    expect(describeNodePortMapProfiles(map)).toContain('development');
  });

  test('a run that never cleaned up loses its bindings, and nothing else does', async () => {
    const node = await nodeState();
    const preview = previewDeploymentIdentity({ projectId: 'shop', runId: 'run-9' });
    const production: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'shop',
      deploymentId: 'primary',
      environment: 'production',
    };

    await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: production,
      variable: 'PORT',
    });
    const ephemeral = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: preview,
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 60_000,
    });
    if (ephemeral.status !== 'reserved') throw new Error('a port is issued');
    expect(ephemeral.reservation.expiresAt).not.toBeNull();

    /* Before the deadline nothing is taken back. */
    expect(
      (
        await expirePreviewReservations({
          stateRoot: node,
          projectId: 'shop',
          registered: [],
          now: () => new Date(Date.now() + 30_000),
        })
      ).reclaimed,
    ).toHaveLength(0);

    const { reclaimed } = await expirePreviewReservations({
      stateRoot: node,
      projectId: 'shop',
      registered: [],
      now: () => new Date(Date.now() + 120_000),
    });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]?.identity.environment).toBe('preview-run-9');

    const map = await readNodePortMap({
      stateRoot: node,
      now: () => new Date(Date.now() + 120_000),
    });
    /* The production deployment kept everything; the run kept nothing. */
    expect(map.deployments).toHaveLength(1);
    expect(map.deployments[0]?.identity.environment).toBe('production');
    expect(map.quarantined.map((entry) => entry.port)).toEqual([
      ephemeral.reservation.port,
    ]);
  });

  test('the canonical binding path issues a preview that expires', async () => {
    const node = await nodeState();
    const fixture = await createReleaseFixture();

    const binding = await resolveNodeBinding({
      placements: [],
      project: {
        ...fixture.options.project,
        runtimeRoot: undefined,
        deployment: {
          deploymentId: 'primary',
          environment: 'preview-run-11',
          profile: 'preview',
          ttlMs: 60_000,
        },
        environmentNames: { required: [], ports: ['PORT'], database: [] },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(node, 'deployments'),
    });

    /* Declared once, on the deployment, and carried by the reservation it made. */
    expect(binding.reservations[0]?.variable).toBe('PORT');
    const map = await readNodePortMap({ stateRoot: node });
    expect(map.deployments[0]).toMatchObject({ profile: 'preview' });
    expect(map.deployments[0]?.expiresAt).not.toBeNull();
    expect(
      (
        await expirePreviewReservations({
          stateRoot: node,
          projectId: fixture.options.project.id,
          registered: [],
          now: () => new Date(Date.now() + 120_000),
        })
      ).reclaimed,
    ).toHaveLength(1);
  }, 120_000);

  /*
   * Asked of `project.deployment`, which is the only place a deployment says
   * what it is. There used to be a second declaration of the same three fields
   * in a schema no file under `src/` read; the rule is the same, and now it is
   * checked where the value is actually used.
   */
  test('only a preview may expire', () => {
    expect(
      ReleaseDeploymentDeclarationSchema.parse({
        deploymentId: 'primary',
        environment: 'preview-run-7',
        profile: 'preview',
        ttlMs: 1_000,
      }).ttlMs,
    ).toBe(1_000);
    expect(() =>
      ReleaseDeploymentDeclarationSchema.parse({
        deploymentId: 'primary',
        environment: 'production',
        profile: 'production',
        ttlMs: 1_000,
      }),
    ).toThrow(/only a preview deployment expires/);
    /* A default that says what it is, rather than a number somebody has to find. */
    expect(DEFAULT_PREVIEW_TTL_MS).toBeGreaterThan(60 * 60 * 1_000);
  });
});

function describeNodePortMapProfiles(map: {
  deployments: ReadonlyArray<{ profile: string }>;
}): string {
  return map.deployments.map((entry) => entry.profile).join(' ');
}

/**
 * The platform's own lanes, held to the rule they exist to make possible.
 *
 * Two agents once ran the gates on one machine at the same time and a lane on a
 * fixed port answered for somebody else's project — not a failure, a wrong
 * answer. Every listener this repository starts binds port 0 and is told its
 * port afterwards, and that is checked here rather than remembered, because the
 * next fixed port will be added by somebody who never read this comment.
 */
describe("the platform's own lanes take what they are given", () => {
  test('no test in this repository binds a port it chose itself', async () => {
    const root = path.resolve(import.meta.dir, '..');
    const offenders: string[] = [];
    const entries = await readdir(path.join(root, 'test'), {
      withFileTypes: true,
      recursive: true,
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      const file = path.join(entry.parentPath, entry.name);
      const source = await readFile(file, 'utf8');
      for (const match of source.matchAll(
        /Bun\.(?:serve|listen)\(\{[^}]*?port:\s*(\d+)/gs,
      )) {
        if (match[1] !== '0') {
          offenders.push(`${path.relative(root, file)}: port ${match[1]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * Production asks the disk, and must: retention exists to keep a real one from
 * filling. The suite states its own pressure, so the real measurement is
 * exercised here rather than nowhere.
 */
describe('what retention measures', () => {
  test('reads this filesystem, and every number it reports is usable', async () => {
    const capacity = await measureFilesystemCapacity('/');
    expect(Number.isSafeInteger(capacity.totalBytes)).toBeTrue();
    expect(Number.isSafeInteger(capacity.freeBytes)).toBeTrue();
    expect(capacity.totalBytes).toBeGreaterThan(0);
    expect(capacity.freeBytes).toBeLessThanOrEqual(capacity.totalBytes);
  });
});

/**
 * The half of this task that was a declaration and no behaviour.
 *
 * The development command lived in a schema no file under `src/` ever read, so
 * "the node lets you develop here" had a place to be written down and nothing
 * that acted on it. A process, meanwhile, was a *file*: `executable` is a path
 * inside the release and there was nowhere to put an argument, so a deployment
 * that starts differently could not be expressed at all.
 */
describe('a deployment starts the way its profile says', () => {
  const built = '/srv/shop/releases/abc/build-output/server.js';

  test('production and preview run the bytes that were built and proven', () => {
    const persistentAndEphemeral: DeploymentProfile[] = ['production', 'preview'];
    for (const profile of persistentAndEphemeral) {
      expect(
        resolveDeploymentStart({ profile, entrypoint: built, args: ['--quiet'] }),
      ).toEqual({ executable: built, args: ['--quiet'], declaredCommand: false });
    }
  });

  test('development runs the declared command instead', () => {
    expect(
      resolveDeploymentStart({
        profile: 'development',
        entrypoint: built,
        run: {
          primaryCommandId: 'dev',
          commands: [
            {
              id: 'dev',
              executable: '/usr/bin/bun',
              args: ['run', 'dev'],
              readiness: { kind: 'none' },
            },
          ],
        },
      }),
    ).toEqual({
      executable: '/usr/bin/bun',
      args: ['run', 'dev'],
      declaredCommand: true,
    });
  });

  /**
   * The refusal that keeps the profiles worth having. Falling back to the built
   * entry point would be dev and production diverging by omission — which is
   * the exact failure profiles exist to prevent, arriving as a convenience.
   */
  test('a development deployment with no declared command is refused', () => {
    expect(() =>
      resolveDeploymentStart({
        profile: 'development',
        entrypoint: built,
        deploymentId: 'shop-dev',
      }),
    ).toThrow(/deployment-development-command-undeclared: shop-dev/);
    /* And the declaration itself refuses the same thing, where it is written. */
    expect(() =>
      ReleaseDeploymentDeclarationSchema.parse({
        deploymentId: 'shop-dev',
        environment: 'development',
        profile: 'development',
      }),
    ).toThrow(/declares the stable command ids/);
    /* A command on a production deployment is refused from the other side. */
    expect(() =>
      ReleaseDeploymentDeclarationSchema.parse({
        deploymentId: 'primary',
        environment: 'production',
        profile: 'production',
        run: {
          primaryCommandId: 'dev',
          commands: [
            {
              id: 'dev',
              executable: 'bun',
              args: ['run', 'dev'],
              readiness: { kind: 'none' },
            },
          ],
        },
      }),
    ).toThrow(/only development and preview deployments/);
  });

  test('a project that declares no deployment is production, as it always was', () => {
    expect(resolveProjectDeploymentStart({ project: {}, entrypoint: built })).toEqual({
      executable: built,
      args: [],
      declaredCommand: false,
    });
  });
});

/**
 * The port half of an expired preview was already reclaimed; the root was not.
 * So a run that died left a directory the registry still called owned — adopted
 * by the next preview with the same key, which is bytes from a dead run under a
 * live deployment, or kept forever if that preview never came back.
 */
describe('an expired preview gives back its root as well as its port', () => {
  test('the issued root is released with the reservation', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'expiry-node');
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: fixture.options.project.id,
      deploymentId: 'primary',
      environment: 'preview-run-9',
    });

    const assigned = await assignDeploymentRoot({
      stateRoot: node,
      identity,
      issuedBase: path.join(fixture.root, 'previews'),
    });
    expect(assigned).toMatchObject({ status: 'assigned', origin: 'issued' });
    await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity,
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 1_000,
    });
    expect((await readDeploymentRootRegistry(node)).deployments).toHaveLength(1);

    expect(
      (
        await expirePreviewReservations({
          stateRoot: node,
          projectId: fixture.options.project.id,
          registered: [],
          now: () => new Date(Date.now() + 120_000),
        })
      ).reclaimed,
    ).toHaveLength(1);
    /* Both halves of the binding came back, not just the visible one. */
    expect((await readDeploymentRootRegistry(node)).deployments).toEqual([]);
  }, 120_000);

  test('a declared root is not taken away on a timer', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'declared-node');
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: fixture.options.project.id,
      deploymentId: 'primary',
      environment: 'preview-run-10',
    });

    await assignDeploymentRoot({
      stateRoot: node,
      identity,
      declaredRoot: fixture.runtimeRoot,
    });
    await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity,
      variable: 'PORT',
      profile: 'preview',
      ttlMs: 1_000,
    });

    await expirePreviewReservations({
      stateRoot: node,
      projectId: fixture.options.project.id,
      registered: [],
      now: () => new Date(Date.now() + 120_000),
    });
    /*
     * Importing a live placement was never meant to move it, and taking it away
     * on a timer is that in reverse.
     */
    expect((await readDeploymentRootRegistry(node)).deployments).toHaveLength(1);
  }, 120_000);
});
