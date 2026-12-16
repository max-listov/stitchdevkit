import { beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  type ApplicationRole,
  ApplicationRoleSchema,
  resolveApplicationRoles,
} from '../src/managed-application/application-role.ts';
import { applicationRoleRefusals } from '../src/managed-application/application-role-validation.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import {
  ADMIN,
  application,
  httpProbe,
  managedBaseProject,
  threeRoleApplication,
  WEB,
  WORKER,
} from './fixtures/application-roles-world.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

let shared: Awaited<ReturnType<typeof createReleaseFixture>> | null = null;

beforeAll(async () => {
  shared = await createReleaseFixture();
});

const baseProject = () => managedBaseProject(shared);

/**
 * A role is the unit that runs, and an application has more than one.
 *
 * Everything downstream — the process, the supervised target, the readiness
 * verdict, the port the node reserves — is a property of a role. Modelled as
 * one entrypoint with one port name, an application with two HTTP roles could
 * not be expressed at all: the second role's port was unreserved, its readiness
 * was somebody else's, and its process was not in the manifest the node
 * reconciles against.
 */
describe('two HTTP roles and one role without a listener', () => {
  test('each role gets its own process, target, probe and port name', () => {
    const release = boundManagedApplicationRelease({
      application: application(threeRoleApplication()),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

    expect(release.project.processes.map((process) => process.name)).toEqual([
      'shop-web',
      'shop-admin',
      'shop-worker',
    ]);
    /* Two roles that listen hold two names; the one that does not holds none. */
    expect(release.project.environmentNames?.ports).toEqual(['WEB_PORT', 'ADMIN_PORT']);
    expect(release.project.runtimeManifest?.targets.map((target) => target.id)).toEqual([
      'web',
      'admin',
      'worker',
    ]);
    /*
     * One verdict per role that declared one — including the worker, which
     * declares the application-state form. That form used to yield nothing:
     * deriving it needs a passport and a runtime root, which belong to the
     * release rather than to the declaration, so the derivation returned null
     * and a role without an HTTP listener went through activation, restart and
     * reconcile without the shared evaluator. Losing a declared verdict is not
     * the same as respecting an absent one.
     */
    expect(release.project.probes.map((probe) => probe.id)).toEqual([
      'web-readiness',
      'admin-readiness',
      'worker-readiness',
    ]);
    expect(release.project.probes.map((probe) => probe.process)).toEqual([
      'shop-web',
      'shop-admin',
      'shop-worker',
    ]);
    const worker = release.project.runtimeManifest?.targets.find(
      (target) => target.id === 'worker',
    );
    expect(worker?.probes).toEqual(['worker-readiness']);
  });

  /**
   * The other side of the same border: a role that declares nothing still gets
   * nothing, and that stays the honest answer rather than an omission.
   * Activation's own process evidence covers it, and inventing a probe for it
   * would be inventing a verdict.
   */
  test('a role that declares no readiness still gets no probe', () => {
    /*
     * Under managed systemd a second role must declare both a unit and a
     * readiness, so the case is written where it is expressible: the supervisor keeps the
     * roles in one supervisor and a role may honestly prove nothing.
     */
    const declaration = ManagedApplicationReleaseDeclarationSchema.parse({
      ...application([]),
      roles: [
        {
          id: 'web',
          entrypoint: 'build-output/web.js',
          portEnvironmentName: 'WEB_PORT',
          readiness: httpProbe(3_000),
        },
        { id: 'sweeper', entrypoint: 'build-output/sweeper.js' },
      ],
      runtime: {
        launcher: '/usr/bin/bun',
        user: 'shop',
        group: 'shop',
      },
    });
    const release = boundManagedApplicationRelease({
      application: declaration,
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

    expect(release.project.probes.map((probe) => probe.id)).toEqual(['web-readiness']);
    expect(
      release.project.runtimeManifest?.targets.find((target) => target.id === 'sweeper')
        ?.probes,
    ).toEqual([]);
  });

  test('each role is supervised as its own unit, with its own budget and log', () => {
    const release = boundManagedApplicationRelease({
      application: application(threeRoleApplication()),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

    const units = release.project.runtimeManifest?.targets.map((target) =>
      target.kind === 'systemd' ? target.unit : null,
    );
    expect(units).toEqual([
      'shop-web.service',
      'shop-admin.service',
      'shop-worker.service',
    ]);
    /* A role that states its own budget keeps it; the rest take the application's. */
    expect(
      release.project.runtimeManifest?.targets.map((target) =>
        target.kind === 'static' ? null : target.resourceBudget,
      ),
    ).toEqual([
      { memoryMb: 256, cpuPercent: 50 },
      { memoryMb: 128, cpuPercent: 25 },
      { memoryMb: 256, cpuPercent: 50 },
    ]);
    /* Two roles writing one combined log is a log nobody can attribute. */
    expect(release.project.processes.map((process) => process.logs.combined)).toEqual([
      'runtime/shop/web/logs/combined.log',
      'runtime/shop/admin/logs/combined.log',
      'runtime/shop/worker/logs/combined.log',
    ]);
    /* The passport names every role, so a second role can read about itself. */
    expect(
      release.project.managedApplicationRuntime?.roles.map((role) => role.processName),
    ).toEqual(['shop-web', 'shop-admin', 'shop-worker']);
  });

  /**
   * The component graph is what explain, check, bundle and deploy build the deploy config from,
   * and it used to own the process of the first role only: every role after it was a project
   * process nobody owned, refused as `Component graph does not own project process`, so an
   * application with two HTTP roles could be declared and never released.
   */
  test('the component owns the process of every role, and the deploy config accepts it', () => {
    const release = boundManagedApplicationRelease({
      application: application(threeRoleApplication()),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

    expect(release.componentGraph.components.map((part) => part.processes)).toEqual([
      ['shop-web', 'shop-admin', 'shop-worker'],
    ]);
    /* Every role's verdict is the graph's, so a change to any component runs all of them. */
    expect(release.componentGraph.universalProbes).toEqual([
      'admin-readiness',
      'web-readiness',
      'worker-readiness',
    ]);
    const projectRoot = '/srv/shop-checkout';
    const config = defineReleaseDeployConfig({
      project: release.project,
      projectRoot,
      artifactRoot: path.join(projectRoot, '.release-artifacts'),
      runnerEntrypoint: path.join(projectRoot, 'scripts/release/runner.ts'),
      componentGraph: release.componentGraph,
    });
    expect(config.componentGraph?.components[0]?.processes).toHaveLength(3);
  });

  /* The shutdown budget is the application's: a role after the first used to stop under 30 s. */
  test('every role unit stops under the application shutdown budget', () => {
    const release = boundManagedApplicationRelease({
      application: application(threeRoleApplication()),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const units = createRevisionBoundSystemdUnits({
      project: release.project,
      releaseSha: shared?.sha ?? '',
      issuedPorts: { WEB_PORT: '3000', ADMIN_PORT: '3001' },
    });

    /* 10 s of grace, 5 s of force and the safety margin, for each of the three. */
    expect(units.map((unit) => unit.contents.match(/^TimeoutStopSec=.*$/m)?.[0])).toEqual(
      ['TimeoutStopSec=20000ms', 'TimeoutStopSec=20000ms', 'TimeoutStopSec=20000ms'],
    );
  });

  /*
   * One list for every role made a web role that needs a mode argument hand it to an API role
   * that only ignores it; a role that declares its own keeps it, the rest take the application's.
   */
  test('a role that declares its own launcher args gets them; the rest get the application args', () => {
    const declaration = application([{ ...WEB, args: ['production'] }, ADMIN, WORKER]);
    const release = boundManagedApplicationRelease({
      application: {
        ...declaration,
        runtime: { ...declaration.runtime, args: ['--smol'] },
      },
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const bindings = release.project.processSupervisor.runtimeBindings;
    if (bindings?.kind !== 'systemd')
      throw new Error('the roles are not supervised by systemd');
    expect(
      Object.fromEntries(
        Object.entries(bindings.processes).map(([name, binding]) => [
          name,
          binding.boot?.args,
        ]),
      ),
    ).toEqual({
      'shop-web': ['production'],
      'shop-admin': ['--smol'],
      'shop-worker': ['--smol'],
    });
  });

  test('an application that declares no roles is an application with one', () => {
    const release = boundManagedApplicationRelease({
      application: application([]),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

    /* Exactly what every declaration written before roles existed meant. */
    expect(release.project.processes.map((process) => process.name)).toEqual(['shop']);
    expect(release.project.processes[0]?.logs.combined).toBe(
      'runtime/shop/logs/combined.log',
    );
    expect(release.project.runtimeManifest?.targets.map((target) => target.id)).toEqual([
      'shop',
    ]);
    expect(release.project.probes.map((probe) => probe.id)).toEqual(['shop-readiness']);
    expect(release.project.environmentNames?.ports).toEqual([]);
  });
});

/**
 * Each of these becomes a wrong answer rather than a crash if it survives to
 * runtime: two roles on one port name get one reservation between them, two
 * roles on one unit overwrite each other's supervision, and a route pointing at
 * a role nobody declared is a domain sending traffic to nothing.
 */
describe('what a set of roles cannot be', () => {
  const refuse = (roles: readonly ApplicationRole[]) => () =>
    boundManagedApplicationRelease({
      application: application(roles),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

  test('two roles sharing one port name receive target-scoped port reservation keys', () => {
    const sharedRelease = refuse([WEB, { ...ADMIN, portEnvironmentName: 'WEB_PORT' }])();
    expect(sharedRelease.project.environmentNames?.ports).toEqual([
      'web:WEB_PORT',
      'admin:WEB_PORT',
    ]);
  });

  test('two roles cannot share one unit', () => {
    expect(refuse([WEB, { ...ADMIN, unit: 'shop-web.service' }])).toThrow(
      /is the unit of more than one role/,
    );
  });

  test('a role cannot be declared twice', () => {
    expect(refuse([WEB, { ...ADMIN, id: 'web' }])).toThrow(/role web is declared twice/);
  });

  test('a role that opens no port cannot answer an HTTP probe', () => {
    expect(() =>
      ApplicationRoleSchema.parse({
        id: 'worker',
        entrypoint: 'build-output/worker.js',
        readiness: httpProbe(3_000),
      }),
    ).toThrow(/has nothing to answer it with/);
  });

  test('an entrypoint outside declared outputs (such as a workspace binary or shared launcher) is accepted', () => {
    const external = refuse([{ ...WEB, entrypoint: 'node_modules/.bin/next' }])();
    expect(external.project.processes[0]?.executable).toBe('node_modules/.bin/next');
  });

  test('roles without explicit units derive distinct service units while duplicate units are refused', () => {
    const resolved = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: 'build-output/web.js',
      roles: [
        { id: 'web', entrypoint: 'build-output/web.js' },
        { id: 'admin', entrypoint: 'build-output/admin.js' },
      ],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    });
    expect(resolved.map((role) => role.unit)).toEqual([
      'shop-web.service',
      'shop-admin.service',
    ]);
    expect(
      applicationRoleRefusals({
        roles: [
          { id: 'web', entrypoint: 'build-output/web.js', unit: 'shop.service' },
          { id: 'admin', entrypoint: 'build-output/admin.js', unit: 'shop.service' },
        ],
        outputs: ['build-output'],
        routeTargetIds: [],
      }).map((refusal) => refusal.message),
    ).toEqual(['shop.service is the unit of more than one role']);
  });

  test('a role allows non-port args and refuses port-like args when portEnvironmentName is set', () => {
    expect(
      applicationRoleRefusals({
        roles: [{ id: 'web', entrypoint: 'build-output/web.js', args: ['production'] }],
        outputs: ['build-output'],
        routeTargetIds: [],
      }),
    ).toEqual([]);

    const refusals = applicationRoleRefusals({
      roles: [
        {
          id: 'web',
          entrypoint: 'build-output/web.js',
          portEnvironmentName: 'PORT',
          args: ['-p', '3000'],
        },
      ],
      outputs: ['build-output'],
      routeTargetIds: [],
    });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.path).toEqual(['roles']);
    expect(refusals[0]?.message).toContain('port');
  });

  test('a route pointing at no declared role is refused', () => {
    expect(
      applicationRoleRefusals({
        roles: [{ id: 'web', entrypoint: 'build-output/web.js' }],
        outputs: ['build-output'],
        routeTargetIds: ['admin'],
      }).map((refusal) => refusal.message),
    ).toEqual(['route target admin names no declared role']);
  });
});
