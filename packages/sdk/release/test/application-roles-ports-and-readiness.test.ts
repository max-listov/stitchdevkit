import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import {
  nodeBindingEnvironment,
  resolveNodeBinding,
} from '../src/engine/node-binding.ts';
import { resolveApplicationRoles } from '../src/managed-application/application-role.ts';
import { applicationRolePortNames } from '../src/managed-application/application-role-validation.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimePassport } from '../src/managed-application/managed-application-runtime-preset.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import {
  ADMIN,
  application,
  managedBaseProject,
  WEB,
  WORKER,
} from './fixtures/application-roles-world.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
let shared: Awaited<ReturnType<typeof createReleaseFixture>> | null = null;

beforeAll(async () => {
  shared = await createReleaseFixture();
});

const baseProject = () => managedBaseProject(shared);

/**
 * The node's half: two listening roles hold two ports on one deployment,
 * because the registry files ownership by deployment *and* name.
 */
describe('a deployment with two listeners holds two ports', () => {
  test('every declared name is reserved, and the values reach the build', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'node-state');

    const binding = await resolveNodeBinding({
      placements: [],
      project: {
        ...fixture.options.project,
        runtimeRoot: undefined,
        deployment: { deploymentId: 'primary', environment: 'production' },
        environmentNames: {
          required: [],
          ports: ['WEB_PORT', 'ADMIN_PORT'],
          database: [],
        },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(fixture.root, 'deployments'),
    });

    expect(binding.reservations.map((reservation) => reservation.variable)).toEqual([
      'WEB_PORT',
      'ADMIN_PORT',
    ]);
    const ports = binding.reservations.map((reservation) => reservation.port);
    /* Two names, two ports — not one port answering for both roles. */
    expect(new Set(ports).size).toBe(2);
    expect(Object.keys(nodeBindingEnvironment(binding)).sort()).toEqual([
      'ADMIN_PORT',
      'WEB_PORT',
    ]);

    /* And the node reports both, under one deployment. */
    const map = await readNodePortMap({ stateRoot: node });
    expect(map.deployments.map((entry) => entry.variable).sort()).toEqual([
      'ADMIN_PORT',
      'WEB_PORT',
    ]);
    expect(new Set(map.deployments.map((entry) => entry.identity.projectId)).size).toBe(
      1,
    );
  }, 120_000);

  test('reserving is idempotent per name, so a re-release moves no port', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'node-state');
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: 'shop',
      deploymentId: 'primary',
      environment: 'production',
    });

    const first = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity,
      variable: 'WEB_PORT',
    });
    const again = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity,
      variable: 'WEB_PORT',
    });
    const other = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity,
      variable: 'ADMIN_PORT',
    });
    if (first.status !== 'reserved' || again.status !== 'reserved') {
      throw new Error('a port is issued');
    }
    if (other.status !== 'reserved') throw new Error('a second port is issued');

    expect(again.reservation.port).toBe(first.reservation.port);
    expect(other.reservation.port).not.toBe(first.reservation.port);
  }, 120_000);
});

describe('the shorthand and the list resolve alike', () => {
  test('no roles means one role described by the fields above', () => {
    const resolved = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: 'build-output/index.js',
      roles: [],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      unit: 'shop.service',
    });
    expect(resolved).toEqual([
      {
        id: 'shop',
        entrypoint: 'build-output/index.js',
        processName: 'shop',
        portEnvironmentName: null,
        readiness: null,
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        unit: 'shop.service',
        exclusive: null,
        args: null,
        primary: true,
      },
    ]);
    expect(applicationRolePortNames(resolved)).toEqual([]);
  });

  test('one declared role inherits the application unit; several do not', () => {
    const one = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: 'build-output/index.js',
      roles: [{ id: 'web', entrypoint: 'build-output/web.js' }],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      unit: 'shop.service',
    });
    expect(one[0]).toMatchObject({ processName: 'shop-web', unit: 'shop.service' });

    const several = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: 'build-output/index.js',
      roles: [
        { id: 'web', entrypoint: 'build-output/web.js' },
        { id: 'admin', entrypoint: 'build-output/admin.js' },
      ],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      unit: 'shop.service',
    });
    /* Two roles never inherit one shared application unit; each derives its own service name. */
    expect(several.map((role) => role.unit)).toEqual([
      'shop-web.service',
      'shop-admin.service',
    ]);
    expect(several.map((role) => role.primary)).toEqual([true, false]);
  });
});

/**
 * The verdict for a role that opens no port, taken from the probe the canonical
 * derivation produced rather than from one assembled in a test.
 */
describe('a role without a listener is judged by the shared evaluator', () => {
  const SHA = 'a'.repeat(40);

  function releaseAt(runtimeRoot: string) {
    /*
     * The same three roles, with the worker's declared wait shortened: the
     * timeout is a declaration, and waiting five real seconds to observe an
     * absent file would be paying for nothing this test is about.
     */
    const declared = application([
      WEB,
      ADMIN,
      { ...WORKER, readiness: { kind: 'application-state', timeoutMs: 100 } },
    ]);
    return boundManagedApplicationRelease(
      {
        application: ManagedApplicationReleaseDeclarationSchema.parse({
          ...declared,
          /* The worker publishes an application snapshot; that is what it proves with. */
          stateExporter: 'stitchkit-application-snapshot/v1',
        }),
        project: baseProject(),
        observation: { deploymentId: 'primary', environment: 'production' },
      },
      { runtimeRoot },
    );
  }

  async function runtimeRoot(): Promise<string> {
    return tempRoot('devkit-role-readiness-');
  }

  function workerProbe(root: string) {
    const release = releaseAt(root);
    const probe = release.project.probes.find((entry) => entry.id === 'worker-readiness');
    if (!probe) throw new Error('the worker declares readiness, so it has a probe');
    return {
      probe,
      context: {
        project: release.project,
        sha: SHA,
        releaseRoot: path.join(root, 'releases', SHA),
        stateRoot: path.join(root, 'state'),
        environment: {},
        processBindings: {},
      },
    };
  }

  async function publishReadyState(root: string): Promise<void> {
    const declaration = releaseAt(root).project.managedApplicationRuntime;
    if (!declaration) throw new Error('the preset declares a managed runtime');
    const state = createManagedApplicationRuntimeSnapshotState({
      passport: createManagedApplicationRuntimePassport({
        identity: ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          projectId: releaseAt(root).project.id,
          deploymentId: 'primary',
          environment: 'production',
        }),
        releaseSha: SHA,
        declaration,
      }),
      snapshot: ApplicationSnapshotSchema.parse({
        id: declaration.applicationId,
        epoch: '00000000-0000-4000-8000-000000000007',
        revision: 1,
        lifecycle: 'ready',
        health: 'healthy',
        ready: true,
        capturedAt: '2026-08-25T05:00:00.000Z',
        changedAt: '2026-08-25T05:00:00.000Z',
        admission: { accepting: true, accepted: 1, completed: 1, pending: 0 },
        restarting: [],
        resources: [],
      }),
      reportedAt: '2026-08-25T05:00:01.000Z',
    });
    const file = path.join(root, MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(state));
  }

  test('a published ready state passes, with nothing handed in up front', async () => {
    const root = await runtimeRoot();
    await publishReadyState(root);

    const { probe, context } = workerProbe(root);
    await probe.verify(context);
  });

  test('no published state refuses activation rather than reading as unknown', async () => {
    const { probe, context } = workerProbe(await runtimeRoot());

    await expect(probe.verify(context)).rejects.toThrow(/managed-application-not-ready/);
  });

  test('state published under another revision is refused, not taken as fresh', async () => {
    const root = await runtimeRoot();
    await publishReadyState(root);

    const { probe, context } = workerProbe(root);
    /* Same bytes, judged for a different release: the passport no longer matches. */
    await expect(probe.verify({ ...context, sha: 'c'.repeat(40) })).rejects.toThrow(
      /state-identity-mismatch/,
    );
  });
});
