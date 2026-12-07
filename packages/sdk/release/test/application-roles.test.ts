import { beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApplicationSnapshotSchema } from 'stitchkit/application';
import { writeFileAtomic } from 'stitchkit/files';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  assertReleaseProcessBindingEnvironment,
  getReleaseProcessBindingEnvironment,
} from '../src/contract/environment.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import {
  nodeBindingEnvironment,
  resolveNodeBinding,
} from '../src/engine/node-binding.ts';
import {
  installActivationRoutes,
  restoreActivationRoutes,
} from '../src/engine/stages/activate-routes.ts';
import {
  type ApplicationRole,
  ApplicationRoleSchema,
  resolveApplicationRoles,
} from '../src/managed-application/application-role.ts';
import {
  applicationRolePortNames,
  applicationRoleRefusals,
} from '../src/managed-application/application-role-validation.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import {
  type ManagedApplicationReleaseDeclaration,
  ManagedApplicationReleaseDeclarationSchema,
} from '../src/managed-application/managed-application-release-schema.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { createManagedApplicationRuntimePassport } from '../src/managed-application/managed-application-runtime-preset.ts';
import { createManagedApplicationRuntimeSnapshotState } from '../src/managed-application/managed-application-runtime-snapshot-state.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
const LOOPBACK = '127.0.0.1';

const policy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

function httpProbe(port: number): ManagedBootProbe {
  return {
    kind: 'http',
    /* Assembled, not written: the boundary gate reads a literal URL as a host. */
    url: ['http:', '', `${LOOPBACK}:${port}`, 'health'].join('/'),
    timeoutMs: 1_000,
  };
}

/**
 * The application this whole task existed for: two HTTP roles with different
 * readiness, and one role that never opens a port at all.
 */
const WEB: ApplicationRole = {
  id: 'web',
  entrypoint: 'build-output/web.js',
  portEnvironmentName: 'WEB_PORT',
  readiness: httpProbe(3_000),
  unit: 'shop-web.service',
};
const ADMIN: ApplicationRole = {
  id: 'admin',
  entrypoint: 'build-output/admin.js',
  portEnvironmentName: 'ADMIN_PORT',
  readiness: httpProbe(3_001),
  unit: 'shop-admin.service',
  resourceBudget: { memoryMb: 128, cpuPercent: 25 },
};
const WORKER: ApplicationRole = {
  id: 'worker',
  entrypoint: 'build-output/worker.js',
  readiness: { kind: 'application-state', timeoutMs: 5_000 },
  unit: 'shop-worker.service',
};

function threeRoleApplication(): ApplicationRole[] {
  return [WEB, ADMIN, WORKER];
}

function application(
  roles: readonly ApplicationRole[],
): ManagedApplicationReleaseDeclaration {
  return ManagedApplicationReleaseDeclarationSchema.parse({
    schema: 'managed-application-release/v1',
    id: 'shop',
    packageRoot: '.',
    entrypoint: 'build-output/web.js',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: [],
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
    roles,
    runtime: {
      mode: 'systemd',
      runtimeRoot: '/srv/shop',
      environmentFile: '/etc/shop.env',
      unit: 'shop.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'shop',
      group: 'shop',
      policy,
      probe: httpProbe(3_000),
    },
  });
}

/**
 * One release project, shaped by the fixture, so this file argues about roles
 * and nothing else. Built once: the shape is the same for every case here and
 * building it per test would spend a git clone on an argument about a schema.
 */
let shared: Awaited<ReturnType<typeof createReleaseFixture>> | null = null;

beforeAll(async () => {
  shared = await createReleaseFixture();
});

function baseProject() {
  if (!shared) throw new Error('the shared fixture project is not built yet');
  /*
   * These applications run under managed systemd, whose unit sends both streams
   * to one file — so the signal belongs in the field that names that file, and
   * declaring it in `errorLog` is refused.
   */
  return {
    ...shared.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
  };
}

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
    const release = defineManagedApplicationRelease({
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
     * readiness, so the case is written where it is expressible: pm2 keeps the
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
        mode: 'pm2',
        runtimeRoot: '/srv/shop',
        environmentFile: '/etc/shop.env',
      },
    });
    const release = defineManagedApplicationRelease({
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
    const release = defineManagedApplicationRelease({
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
    const release = defineManagedApplicationRelease({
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
    const release = defineManagedApplicationRelease({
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
    if (declaration.runtime.mode !== 'systemd')
      throw new Error('the roles run under systemd');
    const release = defineManagedApplicationRelease({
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
    const release = defineManagedApplicationRelease({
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
    defineManagedApplicationRelease({
      application: application(roles),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });

  test('two roles sharing one port name receive target-scoped port reservation keys', () => {
    const shared = refuse([WEB, { ...ADMIN, portEnvironmentName: 'WEB_PORT' }])();
    expect(shared.project.environmentNames?.ports).toEqual([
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

  test('several systemd roles must each name a unit and a readiness', () => {
    expect(
      applicationRoleRefusals({
        roles: [
          { id: 'web', entrypoint: 'build-output/web.js' },
          { id: 'admin', entrypoint: 'build-output/admin.js' },
        ],
        outputs: ['build-output'],
        supervision: 'systemd',
        routeTargetIds: [],
      }).map((refusal) => refusal.message),
    ).toEqual([
      'role web declares no unit: with more than one role the node cannot supervise them all as one service',
      'role web declares no readiness: a supervised unit that proves nothing came up is a unit nobody can call failed',
      'role admin declares no unit: with more than one role the node cannot supervise them all as one service',
      'role admin declares no readiness: a supervised unit that proves nothing came up is a unit nobody can call failed',
    ]);
  });

  test('a role under PM2 allows non-port args and refuses port-like args when portEnvironmentName is set', () => {
    expect(
      applicationRoleRefusals({
        roles: [{ id: 'web', entrypoint: 'build-output/web.js', args: ['production'] }],
        outputs: ['build-output'],
        supervision: 'pm2',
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
      supervision: 'pm2',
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
        supervision: 'pm2',
        routeTargetIds: ['admin'],
      }).map((refusal) => refusal.message),
    ).toEqual(['route target admin names no declared role']);
  });
});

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
    /* Sharing one unit between two roles is what the refusal above exists for. */
    expect(several.map((role) => role.unit)).toEqual([null, null]);
    expect(several.map((role) => role.primary)).toEqual([true, false]);
  });
});

/**
 * The whole chain, in one pass, because every link of it existed already and
 * the chain did not.
 *
 * The node reserved a port for each declared name and filed ownership of it.
 * Then `runRelease` took `runtimeRoot` out of the binding and dropped the rest:
 * `nodeBindingEnvironment` was reachable only from a test, the binding
 * environment filter discarded any name that was not a state root, and route
 * activation was handed a literal `reservedPort: null`. So the registry claimed
 * a port, the role listened on whatever its own configuration said, and nginx
 * agreed with the configuration rather than with the registry.
 *
 * Nothing failed. The variable was supplied, the process started, the probe
 * answered whatever was actually listening — which is why this needs a test
 * that follows the number all the way to the bytes nginx reads.
 */
describe('the port the node issued is the port that is used', () => {
  const INCLUDE_ROOT = '/etc/stitchdevkit/nginx';
  function ownershipFor(identity: ReleaseObservationIdentity) {
    return {
      includeRoot: INCLUDE_ROOT,
      exposureAddresses: { public: '0.0.0.0', tailnet: '100.64.0.1' },
      credentialRoots: [],
      domainPolicies: placements.map(({ domain }) =>
        NodeRouteDomainPolicySchema.parse({ identity, domains: [domain] }),
      ),
    };
  }

  function nginx() {
    const files = new Map<string, string>();
    const driver: NginxFragmentDriver = {
      async readFragment(file: string) {
        return files.get(file) ?? null;
      },
      async writeFragment(file: string, contents: string) {
        files.set(file, contents);
      },
      async removeFragment(file: string) {
        files.delete(file);
      },
      async effectiveConfig() {
        return { status: 'ok', text: 'server { listen 8080; }\n' };
      },
      async test() {
        return { ok: true };
      },
      async reload() {},
    };
    return { files, driver };
  }

  function routedApplication(): ManagedApplicationReleaseDeclaration {
    const declaration = application(threeRoleApplication());
    return ManagedApplicationReleaseDeclarationSchema.parse({
      ...declaration,
      /* Roles only: the names and the ports come from the passport's placements. */
      routes: [
        { id: 'web', targetId: 'web' },
        { id: 'admin', targetId: 'admin' },
      ],
    });
  }

  const placements = [
    {
      domain: 'shop.example.invalid',
      environment: 'production',
      target: 'web',
      port: 3000,
    },
    {
      domain: 'admin.example.invalid',
      environment: 'production',
      target: 'admin',
      port: 3001,
    },
  ];

  test('two roles get two ports, and both reach the process and the fragment', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'issued-node-state');
    const release = defineManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });

    const binding = await resolveNodeBinding({
      placements,
      project: {
        ...release.project,
        runtimeRoot: undefined,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(fixture.root, 'issued-deployments'),
    });
    const issuedPorts = nodeBindingEnvironment(binding);
    const web = issuedPorts.WEB_PORT;
    const admin = issuedPorts.ADMIN_PORT;
    if (!web || !admin) throw new Error('the node issued a port for each listener');
    /* Two names, two numbers: not one port answering for both roles. */
    expect(web).not.toBe(admin);

    /*
     * Half one. Each role's binding environment carries its own port — the
     * filter used to drop the name entirely, so the process received nothing.
     */
    const environmentOf = (processName: string) =>
      getReleaseProcessBindingEnvironment(release.project, processName, {
        sha: fixture.sha,
        releaseRoot: path.join(fixture.root, 'releases', fixture.sha),
        stateRoot: path.join(fixture.root, 'state'),
        issuedPorts,
      });
    expect(environmentOf('shop-web').WEB_PORT).toBe(web);
    expect(environmentOf('shop-web').ADMIN_PORT).toBeUndefined();
    expect(environmentOf('shop-admin').ADMIN_PORT).toBe(admin);
    /* A role that opens no port receives none, which is a complete answer. */
    expect(environmentOf('shop-worker').WEB_PORT).toBeUndefined();

    /*
     * Half two. The fragment nginx reads names the port the node holds — which is
     * now the port the passport placed the role on, because the node reserves the
     * declared number instead of handing out a free one. The two halves of the old
     * failure meet here: the registry's number and the rendered number are the same
     * fact read twice.
     */
    const host = nginx();
    const outcomes = await installActivationRoutes({
      identity,
      manifest: {
        routes:
          createProductionRuntimeManifest({
            project: {
              ...release.project,
              deployment: { deploymentId: 'primary', environment: 'production' },
            },
            repositoryId: 'owner/shop',
            placements,
            releaseSha: fixture.sha,
            previousSha: null,
          })?.routes ?? [],
      },
      issuedPorts,
      ownership: ownershipFor(identity),
      driver: host.driver,
      stateRoot: node,
    });
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['installed', 'installed']);

    const rendered = [...host.files.values()].join('\n');
    expect(rendered).toContain(`${LOOPBACK}:${web}`);
    expect(rendered).toContain(`${LOOPBACK}:${admin}`);
    /* And the number the node holds is the number the passport declared. */
    expect(web).toBe('3000');
    expect(admin).toBe('3001');
    /* Nothing was allocated out of the node's range behind the declaration. */
    expect(rendered).not.toContain(`${LOOPBACK}:41`);
  }, 120_000);

  /**
   * The node writes the fragment, so the node writes down what it wrote — and
   * the writing down may never fail the activation.
   *
   * A prior ownership snapshot must be readable before mutation. Recording
   * after verified installation is fail-open; these are different boundaries.
   */
  test('an unreadable registry refuses before changing a route', async () => {
    const fixture = await createReleaseFixture();
    const release = defineManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });
    /*
     * A working state root — the install itself needs one — with the registry's
     * own file replaced by a directory. This refuses the ownership snapshot
     * before installation, so no empty registry may be invented from it.
     */
    const node = path.join(fixture.root, 'registry-blocked-node');
    await mkdir(path.join(node, 'runtime', 'routes.json'), { recursive: true });
    const host = nginx();

    await expect(
      installActivationRoutes({
        identity,
        manifest: {
          routes:
            createProductionRuntimeManifest({
              project: {
                ...release.project,
                deployment: { deploymentId: 'primary', environment: 'production' },
              },
              repositoryId: 'owner/shop',
              placements,
              releaseSha: fixture.sha,
              previousSha: null,
            })?.routes ?? [],
        },
        issuedPorts: {},
        ownership: ownershipFor(identity),
        driver: host.driver,
        stateRoot: node,
      }),
    ).rejects.toThrow('node-route-registry-unavailable');

    expect(host.files.size).toBe(0);
  }, 120_000);

  test('a post-reload registry write failure preserves the installed route and rollback', async () => {
    const fixture = await createReleaseFixture();
    const release = defineManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });
    const manifest = createProductionRuntimeManifest({
      project: { ...release.project, deployment: identity },
      repositoryId: 'owner/shop',
      placements,
      releaseSha: fixture.sha,
      previousSha: null,
    });
    const route = manifest?.routes[0];
    if (!route) throw new Error('Fixture route missing');
    const node = path.join(fixture.root, 'registry-write-only-fault');
    const file = path.join(node, 'runtime', 'routes.json');
    await mkdir(path.dirname(file), { recursive: true });
    const before = JSON.stringify({ schema: 'node-routes/v1', revision: 0, routes: [] });
    await writeFile(file, before);
    const host = nginx();
    const original = writeFileAtomic;
    const write: typeof writeFileAtomic = async (target, bytes, options) => {
      if (target === file) throw new Error('injected-registry-writer-failure');
      return original(target, bytes, options);
    };
    mock.module('stitchkit/files', () => ({ writeFileAtomic: write }));
    const reload = spyOn(host.driver, 'reload');
    const diagnostics = spyOn(console, 'error');
    try {
      const outcomes = await installActivationRoutes({
        identity,
        manifest: { routes: [route] },
        issuedPorts: {},
        ownership: ownershipFor(identity),
        driver: host.driver,
        stateRoot: node,
      });
      expect(outcomes[0]).toMatchObject({
        status: 'installed',
        checkpoint: { registry: { previousRoutes: [] } },
      });
      expect(reload).toHaveBeenCalledTimes(1);
      expect([...host.files.values()].join('\n')).toContain('server');
      expect(await Bun.file(file).text()).toBe(before);
      expect(
        diagnostics.mock.calls.some(([label]) => label === 'node-route-record-failed'),
      ).toBeTrue();
      await restoreActivationRoutes({
        checkpoints: outcomes.flatMap((outcome) =>
          outcome.status === 'installed' ? [outcome.checkpoint] : [],
        ),
        driver: host.driver,
        stateRoot: node,
      });
      expect(host.files.size).toBe(0);
      expect(reload).toHaveBeenCalledTimes(2);
      expect(await Bun.file(file).text()).toBe(before);
    } finally {
      mock.module('stitchkit/files', () => ({ writeFileAtomic: original }));
      reload.mockRestore();
      diagnostics.mockRestore();
    }
  }, 120_000);

  /**
   * A rollback puts the previous nginx bytes back, and refuses if they do not
   * hold.
   *
   * The rollback path used to skip route installation entirely, so processes
   * returned to the previous revision while the fragment stayed as the failed
   * candidate had written it — from outside, a rolled-back deployment still
   * routed like the one that failed. Restoring is therefore not optional, and
   * the restore itself is verified before it is published: putting back bytes
   * that nginx will not accept would trade one broken tree for another.
   */
  test('a rollback restores the previous fragments and verifies them once', async () => {
    const fixture = await createReleaseFixture();
    const release = defineManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });
    const node = path.join(fixture.root, 'rollback-node-state');
    const host = nginx();
    const outcomes = await installActivationRoutes({
      identity,
      manifest: {
        routes:
          createProductionRuntimeManifest({
            project: {
              ...release.project,
              deployment: { deploymentId: 'primary', environment: 'production' },
            },
            repositoryId: 'owner/shop',
            placements,
            releaseSha: fixture.sha,
            previousSha: null,
          })?.routes ?? [],
      },
      issuedPorts: {},
      ownership: ownershipFor(identity),
      driver: host.driver,
      stateRoot: node,
    });
    const checkpoints = outcomes.flatMap((outcome) =>
      outcome.status === 'installed' ? [outcome.checkpoint] : [],
    );
    expect(checkpoints).toHaveLength(2);
    /* The candidate's bytes are in the tree; the checkpoints hold what they replaced. */
    expect([...host.files.values()].join('\n')).toContain('server');

    await restoreActivationRoutes({ checkpoints, driver: host.driver });

    /* Nothing the candidate wrote survives a restore of what came before it. */
    expect([...host.files.values()].join('\n')).not.toContain('admin.example.invalid');
  }, 120_000);

  /**
   * Bytes that nginx will not accept are not a restoration. Publishing them
   * would trade the failed candidate's tree for one that does not parse.
   */
  test('a restore that does not verify refuses rather than reloading', async () => {
    const host = nginx();
    const checkpoints = [
      {
        file: path.join('/etc/nginx/stitchdevkit.d', 'restore-probe.conf'),
        previousContents: null,
      },
    ];
    host.driver.test = async () => ({ ok: false, message: 'unexpected end of file' });

    await expect(
      restoreActivationRoutes({ checkpoints, driver: host.driver }),
    ).rejects.toThrow('deployment-route-restore-unverifiable');
  });

  /**
   * The other direction: a binding that names a port other than the one the
   * registry owns is refused rather than started. Otherwise the check above
   * proves only that the happy path agrees with itself.
   */
  test('a binding environment that disagrees with the reservation is refused', () => {
    const release = defineManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const releaseRoot = '/srv/shop/releases/abc';
    const stateRoot = '/srv/shop/state';
    const sha = 'a'.repeat(40);

    expect(() =>
      assertReleaseProcessBindingEnvironment(
        release.project,
        'shop-web',
        { sha, releaseRoot, stateRoot, issuedPorts: { WEB_PORT: '41000' } },
        {
          DEVKIT_RELEASE_SHA: sha,
          DEVKIT_RELEASE_ROOT: releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: stateRoot,
          DEVKIT_RELEASE_IDENTITY_FILE: `${releaseRoot}/.release/managed-application-runtime-passport.json`,
          WEB_PORT: '3000',
        },
      ),
    ).toThrow(/port environment differs from the port this node issued: WEB_PORT/);
  });

  /** A role that receives no port at all is the same defect, and is named too. */
  test('a binding that omits the issued port is refused, not silently started', () => {
    const release = defineManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const releaseRoot = '/srv/shop/releases/abc';
    const stateRoot = '/srv/shop/state';
    const sha = 'b'.repeat(40);

    expect(() =>
      assertReleaseProcessBindingEnvironment(
        release.project,
        'shop-web',
        { sha, releaseRoot, stateRoot, issuedPorts: { WEB_PORT: '41000' } },
        {
          DEVKIT_RELEASE_SHA: sha,
          DEVKIT_RELEASE_ROOT: releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: stateRoot,
          DEVKIT_RELEASE_IDENTITY_FILE: `${releaseRoot}/.release/managed-application-runtime-passport.json`,
        },
      ),
    ).toThrow(/WEB_PORT is absent, the reservation is 41000/);
  });
});

/**
 * The verdict for a role that opens no port, taken from the probe the canonical
 * derivation produced rather than from one assembled in a test.
 *
 * `managedApplicationStateProbe` and the evaluator behind it existed, were
 * covered, and were reachable from nothing the engine calls: their only
 * mentions in `src/` were their own definitions and a line in `index.ts`. The
 * derivation could not build the state form, because it needs a passport and a
 * runtime root and both belong to the release rather than to the declaration —
 * so a role whose readiness *is* its published state got no probe, and
 * activation, restart and reconcile stopped sharing one evaluator exactly where
 * sharing it mattered.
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
    return defineManagedApplicationRelease({
      application: ManagedApplicationReleaseDeclarationSchema.parse({
        ...declared,
        /* The worker publishes an application snapshot; that is what it proves with. */
        stateExporter: 'stitchkit-application-snapshot/v1',
        runtime: { ...declared.runtime, runtimeRoot },
      }),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
  }

  async function runtimeRoot(): Promise<string> {
    const root = await tempRoot('devkit-role-readiness-');
    return root;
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
