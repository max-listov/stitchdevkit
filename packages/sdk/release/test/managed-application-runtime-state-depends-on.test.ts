import { beforeAll, describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  createSystemdTargetBindingHandoff,
  DEFAULT_MANAGED_LOG_LIFECYCLE,
  type ManagedLogLifecycle,
  ManagedLogLifecycleSchema,
} from '../src/adapters/index.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import {
  type ApplicationRole,
  resolveApplicationRoles,
} from '../src/managed-application/application-role.ts';
import { applicationRoleRefusals } from '../src/managed-application/application-role-validation.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import { createReleaseFixture } from './project-fixture.ts';

type DeclarationInput = z.input<typeof ManagedApplicationReleaseDeclarationSchema>;

const LOOPBACK = '127.0.0.1';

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
      mode: 'systemd',
      runtimeRoot: '/srv/shop',
      environmentFile: '/etc/shop.env',
      unit: 'shop.service',
      launcher: '/usr/bin/bun',
      user: 'shop',
      group: 'shop',
      probe: httpProbe(3_000),
    },
    ...overrides,
  };
}

function pm2Declaration(overrides: Partial<DeclarationInput> = {}): DeclarationInput {
  return {
    id: 'shop',
    entrypoint: '.next/server.js',
    inputs: ['src/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['.next'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    runtime: {
      mode: 'pm2',
      runtimeRoot: '/srv/shop',
      environmentFile: '/etc/shop.env',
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
  test('accepts single-role runtimeStatePaths on systemd and pm2 and preserves passport shape', () => {
    const systemdRelease = defineManagedApplicationRelease({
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

    const pm2Release = defineManagedApplicationRelease({
      application: pm2Declaration({
        runtimeStatePaths: ['.next/cache', '.next/cache-v2'],
      }),
      project: baseProject(),
      readiness: { verify: async () => undefined },
    });
    expect(pm2Release.project.processes[0]?.runtimeStatePaths).toEqual([
      '.next/cache',
      '.next/cache-v2',
    ]);
  });

  test('resolves multi-role runtimeStatePaths and dependsOn through actual process names and prefix', () => {
    const roles: ApplicationRole[] = [
      {
        id: 'api',
        entrypoint: '.next/api.js',
        processName: 'custom-api',
        portEnvironmentName: 'API_PORT',
        readiness: httpProbe(3_001),
      },
      {
        id: 'web',
        entrypoint: '.next/web.js',
        portEnvironmentName: 'WEB_PORT',
        readiness: httpProbe(3_000),
        runtimeStatePaths: ['.next/cache'],
        dependsOn: ['api'],
      },
      {
        id: 'worker',
        entrypoint: '.next/worker.js',
        runtimeStatePaths: ['.next/worker-cache'],
        dependsOn: ['api'],
      },
    ];
    const release = defineManagedApplicationRelease({
      application: pm2Declaration({ roles }),
      project: baseProject(),
    });
    const byName = new Map(release.project.processes.map((entry) => [entry.name, entry]));
    expect(byName.get('custom-api')?.runtimeStatePaths).toEqual([]);
    expect('dependsOn' in (byName.get('custom-api') ?? {})).toBe(false);
    expect(byName.get('shop-web')?.runtimeStatePaths).toEqual(['.next/cache']);
    expect(byName.get('shop-web')?.dependsOn).toEqual(['custom-api']);
    expect(byName.get('shop-worker')?.runtimeStatePaths).toEqual(['.next/worker-cache']);
    expect(byName.get('shop-worker')?.dependsOn).toEqual(['custom-api']);

    const stagedRoles = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: '.next/web.js',
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      observation: { deploymentId: 'primary', environment: 'staging' },
      roles: [
        { id: 'api', entrypoint: '.next/api.js' },
        {
          id: 'proxy',
          entrypoint: '.next/proxy.js',
          processName: 'shop-staging-custom-proxy',
        },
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
      'shop-staging-custom-proxy',
    ]);
    expect(stagedWeb?.runtimeStatePaths).toEqual(['.next/cache']);
  });

  test('keeps runtimeGenerationDeclarationDigest unchanged when dependsOn is omitted or empty', () => {
    if (!shared) throw new Error('the shared fixture project is not built yet');
    const baseRoles: ApplicationRole[] = [
      {
        id: 'api',
        entrypoint: '.next/api.js',
        portEnvironmentName: 'API_PORT',
        readiness: httpProbe(3_001),
      },
      {
        id: 'web',
        entrypoint: '.next/web.js',
        portEnvironmentName: 'WEB_PORT',
        readiness: httpProbe(3_000),
      },
    ];
    const withoutDependsOn = defineManagedApplicationRelease({
      application: pm2Declaration({ roles: baseRoles }),
      project: baseProject(),
    });
    const withEmptyDependsOn = defineManagedApplicationRelease({
      application: pm2Declaration({
        roles: baseRoles.map((role) => ({
          ...role,
          dependsOn: [],
          runtimeStatePaths: [],
        })),
      }),
      project: baseProject(),
    });
    const contextOf = (release: ReturnType<typeof defineManagedApplicationRelease>) => ({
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
      supervision: 'pm2',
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
          mode: 'systemd',
          runtimeRoot: '/srv/shop',
          environmentFile: '/etc/shop.env',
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
          mode: 'systemd',
          runtimeRoot: '/srv/shop',
          environmentFile: '/etc/shop.env',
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
    const preset: ManagedLogLifecycle = DEFAULT_MANAGED_LOG_LIFECYCLE;
    expect(ManagedLogLifecycleSchema.parse(preset)).toEqual(
      DEFAULT_MANAGED_LOG_LIFECYCLE,
    );
    expect(preset.authority).toBe('systemd-journal-namespace');
    expect(
      ManagedLogLifecycleSchema.safeParse({ ...preset, maxUseBytes: 1 }).success,
    ).toBe(false);
  });

  test('wires multi-role systemd defineManagedApplicationRelease with runtimeStatePaths, dependsOn (After=), and optional systemdTargetBindingHandoff (refusing pm2)', () => {
    const handoff = createSystemdTargetBindingHandoff({
      async startCandidate() {},
      async inspectCandidate() {
        return {};
      },
      async assertCandidateReady() {},
      async switchTrafficToCandidate() {},
      async observeTraffic() {
        return 'previous';
      },
      async assertServing() {},
      async assertFinalReady() {},
      async switchTrafficToFinal() {},
      async restoreTraffic() {},
      async cleanupCandidate() {},
    });
    const managed = defineManagedApplicationRelease({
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
      systemdTargetBindingHandoff: handoff,
    });
    expect(managed.project.processSupervisor.capabilities?.targetBindingHandoff).toBe(
      true,
    );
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

    /* Negative control: systemdTargetBindingHandoff is refused under pm2 runtime mode. */
    expect(() =>
      defineManagedApplicationRelease({
        application: pm2Declaration(),
        project: baseProject(),
        systemdTargetBindingHandoff: handoff,
      }),
    ).toThrow('systemdTargetBindingHandoff cannot be used with pm2 runtime mode');
  });
});
