import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import {
  DEFAULT_MANAGED_LOG_LIFECYCLE,
  type ManagedLogLifecycle,
  ManagedLogLifecycleSchema,
} from '../src/contract/managed-log-lifecycle.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  type ApplicationRole,
  resolveApplicationRoles,
} from '../src/managed-application/application-role.ts';
import { applicationRoleRefusals } from '../src/managed-application/application-role-validation.ts';
import { trafficSwitchCheck } from '../src/managed-application/managed-application-first-host-switch.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { NODE_DEV_BUILD_FILE } from '../src/node/update/dev-build.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import type { NodeTrafficSwitchAnswer } from '../src/traffic-switch/node-answer.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

type DeclarationInput = z.input<typeof ManagedApplicationReleaseDeclarationSchema>;

const LOOPBACK = '127.0.0.1';
const tempRoot = temporaryRoots();

function httpProbe(port: number): ManagedBootProbe {
  return {
    kind: 'http',
    url: ['http:', '', `${LOOPBACK}:${port}`, 'health'].join('/'),
    timeoutMs: 1_000,
  };
}

function systemdDeclaration(overrides: Partial<DeclarationInput> = {}): DeclarationInput {
  return {
    id: 'shop',
    entrypoint: '.next/server.js',
    inputs: ['src/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['.next'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    runtime: {
      unit: 'shop.service',
      launcher: '/usr/bin/bun',
      user: 'shop',
      group: 'shop',
      probe: httpProbe(3_000),
    },
    ...overrides,
  };
}

let shared: Awaited<ReturnType<typeof createReleaseFixture>> | null = null;

beforeAll(async () => {
  shared = await createReleaseFixture();
});

function baseProject() {
  if (!shared) throw new Error('the shared fixture project is not built yet');
  return {
    ...shared.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
  };
}

describe('managed application runtimeStatePaths and role dependsOn', () => {
  test('accepts single-role runtimeStatePaths on systemd and preserves passport shape', () => {
    const systemdRelease = boundManagedApplicationRelease({
      application: systemdDeclaration({
        runtimeStatePaths: ['.next/cache', '.next/server/route-cache'],
      }),
      project: baseProject(),
    });
    expect(systemdRelease.project.processes[0]?.runtimeStatePaths).toEqual([
      '.next/cache',
      '.next/server/route-cache',
    ]);
    expect('dependsOn' in (systemdRelease.project.processes[0] ?? {})).toBe(false);
    expect(
      ManagedApplicationRuntimeDeclarationSchema.safeParse(
        systemdRelease.project.managedApplicationRuntime,
      ).success,
    ).toBe(true);
  });

  test('resolves multi-role runtimeStatePaths and dependsOn through actual process names and prefix', () => {
    const roles: ApplicationRole[] = [
      {
        id: 'api',
        entrypoint: '.next/api.js',
        unit: 'shop-api.service',
        portEnvironmentName: 'API_PORT',
        readiness: httpProbe(3_001),
      },
      {
        id: 'web',
        entrypoint: '.next/web.js',
        unit: 'shop-web.service',
        portEnvironmentName: 'WEB_PORT',
        readiness: httpProbe(3_000),
        runtimeStatePaths: ['.next/cache'],
        dependsOn: ['api'],
      },
      {
        id: 'worker',
        entrypoint: '.next/worker.js',
        unit: 'shop-worker.service',
        readiness: { kind: 'application-state', timeoutMs: 5_000 },
        runtimeStatePaths: ['.next/worker-cache'],
        dependsOn: ['api'],
      },
    ];
    const release = boundManagedApplicationRelease({
      application: systemdDeclaration({ roles }),
      project: baseProject(),
    });
    const byName = new Map(release.project.processes.map((entry) => [entry.name, entry]));
    expect(byName.get('shop-api')?.runtimeStatePaths).toEqual([]);
    expect('dependsOn' in (byName.get('shop-api') ?? {})).toBe(false);
    expect(byName.get('shop-web')?.runtimeStatePaths).toEqual(['.next/cache']);
    expect(byName.get('shop-web')?.dependsOn).toEqual(['shop-api']);
    expect(byName.get('shop-worker')?.runtimeStatePaths).toEqual(['.next/worker-cache']);
    expect(byName.get('shop-worker')?.dependsOn).toEqual(['shop-api']);

    const stagedRoles = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: '.next/web.js',
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      observation: { deploymentId: 'primary', environment: 'staging' },
      roles: [
        { id: 'api', entrypoint: '.next/api.js' },
        { id: 'proxy', entrypoint: '.next/proxy.js' },
        {
          id: 'web',
          entrypoint: '.next/web.js',
          dependsOn: ['api', 'proxy'],
          runtimeStatePaths: ['.next/cache'],
        },
      ],
    });
    const stagedWeb = stagedRoles.find((role) => role.id === 'web');
    expect(stagedWeb?.dependsOnProcessNames).toEqual([
      'shop-staging-api',
      'shop-staging-proxy',
    ]);
    expect(stagedWeb?.runtimeStatePaths).toEqual(['.next/cache']);
  });

  test('keeps runtimeGenerationDeclarationDigest unchanged when dependsOn is omitted or empty', () => {
    if (!shared) throw new Error('the shared fixture project is not built yet');
    const baseRoles: ApplicationRole[] = [
      {
        id: 'api',
        entrypoint: '.next/api.js',
        unit: 'shop-api.service',
        portEnvironmentName: 'API_PORT',
        readiness: httpProbe(3_001),
      },
      {
        id: 'web',
        entrypoint: '.next/web.js',
        unit: 'shop-web.service',
        portEnvironmentName: 'WEB_PORT',
        readiness: httpProbe(3_000),
      },
    ];
    const withoutDependsOn = boundManagedApplicationRelease({
      application: systemdDeclaration({ roles: baseRoles }),
      project: baseProject(),
    });
    const withEmptyDependsOn = boundManagedApplicationRelease({
      application: systemdDeclaration({
        roles: baseRoles.map((role) => ({
          ...role,
          dependsOn: [],
          runtimeStatePaths: [],
        })),
      }),
      project: baseProject(),
    });
    const contextOf = (release: ReturnType<typeof boundManagedApplicationRelease>) => ({
      project: release.project,
      sha: shared?.sha ?? 'a'.repeat(40),
      releaseRoot: '/srv/shop/releases/a',
      currentLink: '/srv/shop/current',
      stateRoot: '/srv/shop/state',
    });
    expect(
      createRuntimeGeneration(contextOf(withEmptyDependsOn), 'shop-web')
        .declarationDigest,
    ).toBe(
      createRuntimeGeneration(contextOf(withoutDependsOn), 'shop-web').declarationDigest,
    );
    expect('dependsOn' in (withEmptyDependsOn.project.processes[1] ?? {})).toBe(false);
  });

  test('refuses top-level runtimeStatePaths when roles are declared, including explicit empty array', () => {
    const roles: ApplicationRole[] = [
      {
        id: 'web',
        entrypoint: '.next/web.js',
        unit: 'shop-web.service',
        readiness: httpProbe(3_000),
      },
    ];
    for (const runtimeStatePaths of [['.next/cache'], []]) {
      const parsed = ManagedApplicationReleaseDeclarationSchema.safeParse(
        systemdDeclaration({ roles, runtimeStatePaths }),
      );
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.map((issue) => issue.message).join('\n')).toContain(
          'declares runtimeStatePaths on each role',
        );
      }
    }
  });

  test('refuses non-canonical, equal-to-output, outside-output, entrypoint-covering, duplicate and overlapping runtimeStatePaths', () => {
    const badSingleCases: Array<{
      paths: string[];
      entrypoint?: string;
      match: RegExp;
    }> = [
      { paths: ['.next'], match: /strictly nested/ },
      { paths: ['runtime/cache'], match: /strictly nested/ },
      { paths: ['.next-other/cache'], match: /strictly nested/ },
      { paths: ['/.next/cache'], match: /inside its configured root|canonical/ },
      { paths: ['.next/cache/'], match: /canonical/ },
      { paths: ['./.next/cache'], match: /canonical/ },
      { paths: ['.next/./cache'], match: /canonical/ },
      { paths: ['.next/../cache'], match: /inside its configured root|canonical/ },
      { paths: ['.next//cache'], match: /canonical/ },
      { paths: ['.next\\cache'], match: /canonical/ },
      {
        paths: ['.next/server.js'],
        entrypoint: '.next/server.js',
        match: /entrypoint cannot be inside runtime state path/,
      },
      {
        paths: ['.next/server'],
        entrypoint: '.next/server/index.js',
        match: /entrypoint cannot be inside runtime state path/,
      },
      { paths: ['.next/cache', '.next/cache'], match: /unique/ },
      { paths: ['.next/cache', '.next/cache/images'], match: /overlap/ },
    ];
    for (const item of badSingleCases) {
      const parsed = ManagedApplicationReleaseDeclarationSchema.safeParse(
        systemdDeclaration({
          ...(item.entrypoint ? { entrypoint: item.entrypoint } : {}),
          runtimeStatePaths: item.paths,
        }),
      );
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.map((issue) => issue.message).join('\n')).toMatch(
          item.match,
        );
      }
    }

    /* Cross-role duplicate, overlap and entrypoint collision are also refused. */
    const crossRoleRefusals = applicationRoleRefusals({
      outputs: ['.next'],
      routeTargetIds: [],
      roles: [
        {
          id: 'web',
          entrypoint: '.next/web.js',
          runtimeStatePaths: ['.next/cache', '.next/shared'],
        },
        {
          id: 'admin',
          entrypoint: '.next/shared/admin.js',
          runtimeStatePaths: ['.next/cache', '.next/cache/images'],
        },
      ],
    }).map((entry) => entry.message);
    expect(crossRoleRefusals.some((msg) => msg.includes('unique'))).toBe(true);
    expect(crossRoleRefusals.some((msg) => msg.includes('overlap'))).toBe(true);
    expect(
      crossRoleRefusals.some((msg) =>
        msg.includes('entrypoint cannot be inside runtime state path'),
      ),
    ).toBe(true);
  });

  test('refuses systemd wireServices descriptor inside declared runtimeStatePaths', () => {
    const wireService = {
      id: 'shop.rpc',
      descriptor: '.next/cache/wire-descriptor.json',
      endpointPath: '/rpc',
      socketEnvironment: 'WIRE_SOCKET',
    };
    const singleRole = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        runtimeStatePaths: ['.next/cache'],
        runtime: {
          unit: 'shop.service',
          launcher: '/usr/bin/bun',
          user: 'shop',
          group: 'shop',
          probe: httpProbe(3_000),
          wireServices: [wireService],
        },
      }),
    );
    expect(singleRole.success).toBe(false);
    if (!singleRole.success) {
      expect(singleRole.error.issues.map((issue) => issue.message).join('\n')).toContain(
        'outside every runtime state path',
      );
    }

    const multiRole = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        roles: [
          {
            id: 'web',
            entrypoint: '.next/web.js',
            unit: 'shop-web.service',
            portEnvironmentName: 'WEB_PORT',
            readiness: httpProbe(3_000),
            runtimeStatePaths: ['.next/cache'],
          },
          {
            id: 'api',
            entrypoint: '.next/api.js',
            unit: 'shop-api.service',
            portEnvironmentName: 'API_PORT',
            readiness: httpProbe(3_001),
          },
        ],
        runtime: {
          unit: 'shop.service',
          launcher: '/usr/bin/bun',
          user: 'shop',
          group: 'shop',
          probe: httpProbe(3_000),
          wireServices: [{ ...wireService, role: 'api' }],
        },
      }),
    );
    expect(multiRole.success).toBe(false);
    if (!multiRole.success) {
      expect(multiRole.error.issues.map((issue) => issue.message).join('\n')).toContain(
        'outside every runtime state path',
      );
    }
  });

  test('refuses duplicate, unknown, self and cyclic role dependsOn and accepts a diamond DAG', () => {
    const mkRole = (id: string, dependsOn?: string[]): ApplicationRole => ({
      id,
      entrypoint: `.next/${id}.js`,
      unit: `shop-${id}.service`,
      readiness: { kind: 'application-state', timeoutMs: 5_000 },
      ...(dependsOn ? { dependsOn } : {}),
    });

    const duplicateDep = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        roles: [mkRole('api'), mkRole('web', ['api', 'api'])],
      }),
    );
    expect(duplicateDep.success).toBe(false);
    if (!duplicateDep.success) {
      expect(duplicateDep.error.issues.map((i) => i.message).join('\n')).toContain(
        'more than once',
      );
    }

    const unknownDep = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        roles: [mkRole('web', ['missing'])],
      }),
    );
    expect(unknownDep.success).toBe(false);
    if (!unknownDep.success) {
      expect(unknownDep.error.issues.map((i) => i.message).join('\n')).toContain(
        'unknown role missing',
      );
    }

    const selfDep = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        roles: [mkRole('web', ['web'])],
      }),
    );
    expect(selfDep.success).toBe(false);
    if (!selfDep.success) {
      expect(selfDep.error.issues.map((i) => i.message).join('\n')).toContain(
        'cannot depend on itself',
      );
    }

    const cycleDep = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        roles: [mkRole('a', ['b']), mkRole('b', ['c']), mkRole('c', ['a'])],
      }),
    );
    expect(cycleDep.success).toBe(false);
    if (!cycleDep.success) {
      expect(cycleDep.error.issues.map((i) => i.message).join('\n')).toContain(
        'role dependency cycle',
      );
    }

    /* Direct resolveApplicationRoles fails closed on unknown dependency. */
    expect(() =>
      resolveApplicationRoles({
        applicationId: 'shop',
        entrypoint: '.next/web.js',
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        roles: [{ id: 'web', entrypoint: '.next/web.js', dependsOn: ['missing'] }],
      }),
    ).toThrow('unknown role missing');

    /* Diamond DAG is valid and not misclassified as a cycle. */
    const diamond = ManagedApplicationReleaseDeclarationSchema.safeParse(
      systemdDeclaration({
        roles: [
          mkRole('shared'),
          mkRole('api', ['shared']),
          mkRole('worker', ['shared']),
          mkRole('web', ['api', 'worker']),
        ],
      }),
    );
    expect(diamond.success).toBe(true);
  });

  test('exports DEFAULT_MANAGED_LOG_LIFECYCLE, ManagedLogLifecycleSchema and ManagedLogLifecycle from release/adapters', () => {
    expect(
      ManagedLogLifecycleSchema.parse(
        DEFAULT_MANAGED_LOG_LIFECYCLE satisfies ManagedLogLifecycle,
      ),
    ).toEqual(DEFAULT_MANAGED_LOG_LIFECYCLE);
    expect(DEFAULT_MANAGED_LOG_LIFECYCLE.authority).toBe('systemd-journal-namespace');
    expect(
      ManagedLogLifecycleSchema.safeParse({
        ...DEFAULT_MANAGED_LOG_LIFECYCLE,
        maxUseBytes: 1,
      }).success,
    ).toBe(false);
  });

  test('wires multi-role systemd defineManagedApplicationRelease with runtimeStatePaths and dependsOn (After=)', () => {
    const managed = boundManagedApplicationRelease({
      application: systemdDeclaration({
        roles: [
          {
            id: 'api',
            entrypoint: '.next/api.js',
            unit: 'shop-api.service',
            readiness: { kind: 'application-state', timeoutMs: 5_000 },
            runtimeStatePaths: ['.next/api-cache'],
          },
          {
            id: 'web',
            entrypoint: '.next/server.js',
            unit: 'shop-web.service',
            portEnvironmentName: 'PORT',
            readiness: httpProbe(3100),
            runtimeStatePaths: ['.next/cache'],
            dependsOn: ['api'],
          },
        ],
      }),
      project: baseProject(),
    });
    expect(
      managed.project.processes.find((p) => p.name === 'shop-web')?.dependsOn,
    ).toEqual(['shop-api']);
    expect(
      managed.project.processes.find((p) => p.name === 'shop-web')?.runtimeStatePaths,
    ).toEqual(['.next/cache']);
    const webBinding =
      managed.project.processSupervisor.runtimeBindings?.processes['shop-web'];
    expect(webBinding).toBeDefined();
    if (webBinding) {
      const unit = createRevisionBoundSystemdUnit({
        project: managed.project,
        releaseSha: 'a'.repeat(40),
        processName: 'shop-web',
        binding: webBinding,
      });
      expect(unit?.contents).toContain('After=shop-api.service');
    }
  });
});

describe('a managed systemd application with routes', () => {
  test('wires traffic switching automatically on every systemd supervisor, and an unrouted project places no standby ports or switch upstreams', async () => {
    const release = (routes: boolean) =>
      boundManagedApplicationRelease({
        application: systemdDeclaration(
          routes ? { routes: [{ id: 'site', targetId: 'shop' }] } : {},
        ),
        project: baseProject(),
      });
    const routed = release(true);
    expect(routed.project.processSupervisor.capabilities).toEqual({
      targetBindingHandoff: true,
    });
    expect(routed.project.processSupervisor.preflightTargetBindingHandoff).toBeFunction();
    expect(routed.project.processSupervisor.placesStandbyPorts).toBeFunction();
    expect(routed.project.processSupervisor.routeUpstreams).toBeFunction();

    const unrouted = release(false);
    expect(unrouted.project.processSupervisor.capabilities).toEqual({
      targetBindingHandoff: true,
    });
    expect(
      await unrouted.project.processSupervisor.placesStandbyPorts?.(unrouted.project),
    ).toBe(false);
    expect(
      await unrouted.project.processSupervisor.routeUpstreams?.({
        project: unrouted.project,
        sha: 'a'.repeat(40),
        releaseRoot: '/tmp/unrouted',
        currentLink: '/tmp/unrouted/current',
        stateRoot: '/tmp/unrouted/state',
      }),
    ).toBeNull();
  });
});

describe('the first host of a routed systemd application', () => {
  const release = (zeroDowntime: boolean, routes = true) =>
    boundManagedApplicationRelease({
      application: systemdDeclaration(
        routes ? { routes: [{ id: 'site', targetId: 'shop' }] } : {},
      ),
      project: {
        ...baseProject(),
        processActivation: {
          targetBindingStrategy: zeroDowntime ? 'zero-downtime' : 'disruptive',
        },
      },
    });
  const answering = async (): Promise<NodeTrafficSwitchAnswer> => ({
    status: 'answering',
    listen: '127.0.0.1:39283',
    version: '1.0.0',
    services: [],
  });

  test('is told what the node switch means for its release', async () => {
    const undeclared = async (): Promise<NodeTrafficSwitchAnswer> => ({
      status: 'undeclared',
    });
    const silent = async (): Promise<NodeTrafficSwitchAnswer> => ({
      status: 'silent',
      detail: 'no socket',
    });
    const signed = await tempRoot('first-host-switch-signed-');
    expect(await trafficSwitchCheck(release(true), answering, signed)).toMatchObject({
      id: 'traffic-switch',
      status: 'ready',
    });
    expect(await trafficSwitchCheck(release(true), undeclared, signed)).toMatchObject({
      status: 'missing',
      remediation: expect.stringContaining('run `devkit update`'),
    });
    expect(await trafficSwitchCheck(release(false), undeclared, signed)).toMatchObject({
      status: 'ready',
    });
    expect(await trafficSwitchCheck(release(false), silent, signed)).toMatchObject({
      status: 'conflicting',
      remediation: expect.stringContaining('run `devkit update`'),
    });
    expect(await trafficSwitchCheck(release(true, false), answering, signed)).toBeNull();
  });

  test('names the way in the node takes DevKit: the tree on a dev build, both when unknown', async () => {
    const undeclared = async (): Promise<NodeTrafficSwitchAnswer> => ({
      status: 'undeclared',
    });
    const silent = async (): Promise<NodeTrafficSwitchAnswer> => ({
      status: 'silent',
      detail: 'no socket',
    });
    const dev = await tempRoot('first-host-switch-dev-');
    const devPaths = hostAppsPlatformPaths({ targetRoot: dev });
    await mkdir(devPaths.libraryRoot, { recursive: true });
    await symlink('0.317.0-dev.0123456789ab', path.join(devPaths.libraryRoot, 'current'));
    for (const observe of [undeclared, silent]) {
      const check = await trafficSwitchCheck(release(true), observe, dev);
      expect(check?.remediation).toContain('bun run dev:deliver');
      expect(check?.remediation).not.toContain('run `devkit update`');
    }
    const unknown = await tempRoot('first-host-switch-unknown-');
    const unknownPaths = hostAppsPlatformPaths({ targetRoot: unknown });
    await mkdir(unknownPaths.stateRoot, { recursive: true });
    await writeFile(path.join(unknownPaths.stateRoot, NODE_DEV_BUILD_FILE), '{corrupt');
    const check = await trafficSwitchCheck(release(true), undeclared, unknown);
    expect(check?.remediation).toContain('cannot be read');
    expect(check?.remediation).toContain('`devkit update` on a signed release');
    expect(check?.remediation).toContain('bun run dev:deliver');
  });
});
