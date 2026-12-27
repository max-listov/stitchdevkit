import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { CodedError } from '../../src/coded-error.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { SystemdManagedBootBindingSchema } from '../src/adapters/systemd-host-driver.ts';
import { bindReleaseProject, defineReleaseProject } from '../src/contract/project.ts';
import {
  ReleaseProjectSchema,
  RepositoryReleaseProjectSchema,
} from '../src/contract/project-validation.ts';
import {
  type ProductionRuntimeManifestDeclaration,
  ProductionRuntimeManifestDeclarationSchema,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import type { SystemdIsolation } from '../src/contract/systemd-isolation.ts';
import type { SystemdManagedPolicy } from '../src/contract/systemd-policy.ts';
import {
  type SystemdScheduleBindingInput,
  SystemdScheduleBindingSchema,
} from '../src/contract/systemd-schedule.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import type { HttpAvailabilityTarget } from '../src/release/availability-http.ts';
import { loopbackProxyHeaders } from '../src/release/loopback-proxy-headers.ts';
import {
  type DeclaredPlacement,
  type PassportSiteSource,
  passportSiteDomains,
  readReleasePlacements,
  requirePassportSiteDomain,
  requirePassportSitePort,
} from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnits } from '../src/supervisor/systemd-schedule-units.ts';
import {
  portableNodeFacts,
  portableProject,
  portableRepository,
} from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const SHA = 'a'.repeat(40);
const PRODUCTION_POLICY: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

function baseManagedApplication(runtime: {
  user: string;
  group?: string;
  policy?: Record<string, unknown>;
}) {
  return {
    id: 'sample-app',
    entrypoint: 'dist/index.js',
    inputs: ['src/**'],
    outputs: ['dist'],
    scripts: { check: 'check', test: 'test', build: 'build' },
    runtime: {
      launcher: '/usr/local/bin/bun',
      ...runtime,
    },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
  };
}

function baseScheduleInput(
  overrides: { user?: string; group?: string } = {},
): SystemdScheduleBindingInput {
  return {
    unit: 'example-sweep.service',
    launcher: '/usr/local/bin/bun',
    entrypoint: 'scripts/sweep.ts',
    user: overrides.user ?? 'worker',
    ...(overrides.group === undefined ? {} : { group: overrides.group }),
    memoryMb: 256,
    cpuPercent: 50,
    run: {
      schedule: { calendar: 'hourly' },
      timeoutMs: 60_000,
    },
  };
}

describe('optional systemd group defaults to user across all three contracts', () => {
  test('SystemdManagedBootBindingSchema and createSystemdSupervisor default group to user with byte-identical service units and sha256', () => {
    const bootProbe: { kind: 'application-state'; timeoutMs: number } = {
      kind: 'application-state',
      timeoutMs: 5_000,
    };
    const omitted = SystemdManagedBootBindingSchema.parse({
      launcher: '/usr/local/bin/bun',
      user: 'appuser',
      probe: bootProbe,
    });
    const explicit = SystemdManagedBootBindingSchema.parse({
      launcher: '/usr/local/bin/bun',
      user: 'appuser',
      group: 'appuser',
      probe: bootProbe,
    });
    expect(omitted.group).toBe('appuser');
    expect(omitted).toEqual(explicit);

    const distinct = SystemdManagedBootBindingSchema.parse({
      launcher: '/usr/local/bin/bun',
      user: 'appuser',
      group: 'opsgroup',
      probe: bootProbe,
    });
    expect(distinct.group).toBe('opsgroup');

    expect(
      SystemdManagedBootBindingSchema.safeParse({
        launcher: '/usr/local/bin/bun',
        user: 'appuser',
        group: 'bad group!',
        probe: bootProbe,
      }).success,
    ).toBe(false);

    const supervisorOmitted = createSystemdSupervisor({
      processes: {
        'example-api': {
          unit: 'example-api.service',
          boot: { launcher: '/usr/local/bin/bun', user: 'appuser', probe: bootProbe },
        },
        'example-web': { unit: 'example-web.service' },
      },
    });
    const supervisorExplicit = createSystemdSupervisor({
      processes: {
        'example-api': {
          unit: 'example-api.service',
          boot: {
            launcher: '/usr/local/bin/bun',
            user: 'appuser',
            group: 'appuser',
            probe: bootProbe,
          },
        },
        'example-web': { unit: 'example-web.service' },
      },
    });
    expect(supervisorOmitted.runtimeBindings?.processes['example-api']?.boot?.group).toBe(
      'appuser',
    );

    const projectFor = (processSupervisor: ReturnType<typeof createSystemdSupervisor>) =>
      bindReleaseProject(
        defineReleaseProject({
          ...portableRepository,
          observation: {
            enabled: true,
            deploymentId: 'primary',
            environment: 'production',
          },
          runtimeErrorSignals: {
            errorLog: [],
            combinedLog: ['\\bHTTP/1\\.1" 5\\d{2}\\b'],
          },
          processSupervisor,
          runtimeManifest: {
            policy: PRODUCTION_POLICY,
            targets: [
              {
                kind: 'systemd',
                id: 'api',
                unit: 'example-api.service',
                lifecycle: 'continuous',
                criticality: 'critical',
                probes: [],
                resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                operator: { process: 'example-api' },
              },
              {
                kind: 'systemd',
                id: 'web',
                unit: 'example-web.service',
                lifecycle: 'continuous',
                criticality: 'critical',
                probes: [],
                resourceBudget: { memoryMb: 256, cpuPercent: 50 },
              },
            ],
          },
        }),
        portableNodeFacts,
      );

    const projectOmitted = projectFor(supervisorOmitted);
    const projectExplicit = projectFor(supervisorExplicit);
    const unitsOmitted = createRevisionBoundSystemdUnits({
      project: projectOmitted,
      releaseSha: SHA,
      issuedPorts: undefined,
    });
    const unitsExplicit = createRevisionBoundSystemdUnits({
      project: projectExplicit,
      releaseSha: SHA,
      issuedPorts: undefined,
    });
    expect(unitsOmitted).toHaveLength(1);
    expect(unitsOmitted[0]?.contents).toBe(unitsExplicit[0]?.contents);
    expect(unitsOmitted[0]?.sha256).toBe(unitsExplicit[0]?.sha256);
    expect(unitsOmitted[0]?.contents).toContain('User=appuser\nGroup=appuser\n');

    const manifestOmitted = createProductionRuntimeManifest({
      project: projectOmitted,
      repositoryId: 'owner/example-service',
      placements: [],
      releaseSha: SHA,
      previousSha: null,
    });
    const manifestExplicit = createProductionRuntimeManifest({
      project: projectExplicit,
      repositoryId: 'owner/example-service',
      placements: [],
      releaseSha: SHA,
      previousSha: null,
    });
    const bootOmitted =
      manifestOmitted?.targets[0]?.kind === 'systemd'
        ? manifestOmitted.targets[0].operator?.boot
        : undefined;
    const bootExplicit =
      manifestExplicit?.targets[0]?.kind === 'systemd'
        ? manifestExplicit.targets[0].operator?.boot
        : undefined;
    expect(bootOmitted?.unitFragmentSha256).toBe(unitsOmitted[0]?.sha256);
    expect(bootOmitted?.unitFragmentSha256).toBe(bootExplicit?.unitFragmentSha256);
  });

  /*
   * Relaxing one isolation setting once meant writing the whole policy: six defaults copied into a
   * declaration, where they stay when the defaults move.
   */
  test('a declared policy names what it changes and keeps the defaults it leaves out', () => {
    const defaults = ManagedApplicationReleaseDeclarationSchema.parse(
      baseManagedApplication({ user: 'managed-user' }),
    ).runtime.policy;
    const isolation: SystemdIsolation = {
      relax: [
        { setting: 'capabilities', reason: 'reads a directory another account owns' },
      ],
    };
    const relaxed = ManagedApplicationReleaseDeclarationSchema.parse(
      baseManagedApplication({ user: 'managed-user', policy: { isolation } }),
    ).runtime.policy;
    expect(relaxed).toEqual({ ...defaults, isolation });
    const restart: SystemdManagedPolicy['restart'] = {
      condition: 'always',
      delayMs: 1_000,
    };
    expect(
      ManagedApplicationReleaseDeclarationSchema.parse(
        baseManagedApplication({ user: 'managed-user', policy: { restart } }),
      ).runtime.policy,
    ).toEqual({ ...defaults, restart });
    expect(
      ManagedApplicationReleaseDeclarationSchema.safeParse(
        baseManagedApplication({ user: 'managed-user', policy: { tasksMax: 0 } }),
      ).success,
    ).toBe(false);
  });

  test('ManagedApplicationReleaseDeclarationSchema defaults runtime.group to runtime.user and produces identical units', () => {
    const omitted = ManagedApplicationReleaseDeclarationSchema.parse(
      baseManagedApplication({ user: 'managed-user' }),
    );
    const explicit = ManagedApplicationReleaseDeclarationSchema.parse(
      baseManagedApplication({ user: 'managed-user', group: 'managed-user' }),
    );
    expect(omitted.runtime.group).toBe('managed-user');
    expect(omitted).toEqual(explicit);

    const distinct = ManagedApplicationReleaseDeclarationSchema.parse(
      baseManagedApplication({ user: 'managed-user', group: 'shared-group' }),
    );
    expect(distinct.runtime.group).toBe('shared-group');

    expect(
      ManagedApplicationReleaseDeclarationSchema.safeParse(
        baseManagedApplication({ user: 'managed-user', group: 'invalid group' }),
      ).success,
    ).toBe(false);

    const managedProjectShorthand = {
      branch: 'main',
      stateDirectories: ['logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    };
    const readiness = { verify: async () => undefined };
    const releaseOmitted = defineManagedApplicationRelease({
      application: baseManagedApplication({ user: 'managed-user' }),
      project: managedProjectShorthand,
      readiness,
    });
    const releaseExplicit = defineManagedApplicationRelease({
      application: baseManagedApplication({
        user: 'managed-user',
        group: 'managed-user',
      }),
      project: managedProjectShorthand,
      readiness,
    });
    const boundOmitted = bindReleaseProject(releaseOmitted.project, portableNodeFacts);
    const boundExplicit = bindReleaseProject(releaseExplicit.project, portableNodeFacts);
    const unitsOmitted = createRevisionBoundSystemdUnits({
      project: boundOmitted,
      releaseSha: SHA,
      issuedPorts: undefined,
    });
    const unitsExplicit = createRevisionBoundSystemdUnits({
      project: boundExplicit,
      releaseSha: SHA,
      issuedPorts: undefined,
    });
    expect(unitsOmitted[0]?.contents).toBe(unitsExplicit[0]?.contents);
    expect(unitsOmitted[0]?.sha256).toBe(unitsExplicit[0]?.sha256);
  });

  test('SystemdScheduleBindingSchema defaults group to user with byte-identical scheduled units and sha256', () => {
    const omitted = SystemdScheduleBindingSchema.parse(baseScheduleInput());
    const explicit = SystemdScheduleBindingSchema.parse(
      baseScheduleInput({ group: 'worker' }),
    );
    expect(omitted.group).toBe('worker');
    expect(omitted).toEqual(explicit);

    const distinct = SystemdScheduleBindingSchema.parse(
      baseScheduleInput({ group: 'ops' }),
    );
    expect(distinct.group).toBe('ops');

    expect(
      SystemdScheduleBindingSchema.safeParse(baseScheduleInput({ group: 'bad group' }))
        .success,
    ).toBe(false);

    const unitsOmitted = createScheduledSystemdUnits({
      project: portableProject,
      releaseSha: SHA,
      name: 'sweep',
      binding: omitted,
    });
    const unitsExplicit = createScheduledSystemdUnits({
      project: portableProject,
      releaseSha: SHA,
      name: 'sweep',
      binding: explicit,
    });
    expect(unitsOmitted.service.contents).toBe(unitsExplicit.service.contents);
    expect(unitsOmitted.service.sha256).toBe(unitsExplicit.service.sha256);
    expect(unitsOmitted.timer.contents).toBe(unitsExplicit.timer.contents);
    expect(unitsOmitted.timer.sha256).toBe(unitsExplicit.timer.sha256);
    expect(unitsOmitted.service.contents).toContain('User=worker\nGroup=worker\n');
  });
});

describe('optional operator.app in declarations while keeping sealed manifests strict', () => {
  test('declarations accept omitted operator.app and materialize project.id without synthesizing absent operator', () => {
    const declared = ProductionRuntimeManifestDeclarationSchema.parse({
      policy: PRODUCTION_POLICY,
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'example-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: { process: 'example-api', log: { kind: 'journal' } },
        },
        {
          kind: 'systemd',
          id: 'web',
          unit: 'example-web.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        },
      ],
    });
    const firstDeclared = declared.targets[0];
    expect(firstDeclared?.kind === 'systemd' ? firstDeclared.operator?.app : null).toBe(
      undefined,
    );

    // Negative control: sealed ProductionRuntimeManifestSchema MUST reject missing operator.app.
    expect(
      ProductionRuntimeManifestSchema.safeParse({
        schema: 'runtime-manifest/v1',
        identity: {
          schemaVersion: 1,
          projectId: 'example-service',
          deploymentId: 'primary',
          environment: 'production',
        },
        releaseSha: SHA,
        rollbackIdentity: null,
        policy: PRODUCTION_POLICY,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'example-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { process: 'example-api', log: { kind: 'journal' } },
          },
        ],
      }).success,
    ).toBe(false);

    // RepositoryReleaseProjectSchema and defineReleaseProject materialize operator.app = project.id.
    const repoProject = defineReleaseProject({
      ...portableRepository,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      runtimeManifest: {
        policy: PRODUCTION_POLICY,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'example-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { process: 'example-api', log: { kind: 'journal' } },
          },
          {
            kind: 'systemd',
            id: 'web',
            unit: 'example-web.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          },
        ],
      },
    });
    const apiTarget = repoProject.runtimeManifest?.targets[0];
    const webTarget = repoProject.runtimeManifest?.targets[1];
    expect(apiTarget?.kind === 'systemd' ? apiTarget.operator?.app : null).toBe(
      'example-service',
    );
    expect(webTarget?.kind === 'systemd' ? webTarget.operator : 'wrong').toBeUndefined();
    expect(webTarget ? Object.hasOwn(webTarget, 'operator') : true).toBe(false);

    // Explicit operator.app is preserved unchanged by RepositoryReleaseProjectSchema and ReleaseProjectSchema.
    const withExplicitApp = RepositoryReleaseProjectSchema.parse({
      ...portableRepository,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      runtimeManifest: {
        policy: PRODUCTION_POLICY,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'example-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: {
              app: 'custom-alias',
              process: 'example-api',
              log: { kind: 'journal' },
            },
          },
          {
            kind: 'systemd',
            id: 'web',
            unit: 'example-web.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { process: 'example-web', log: { kind: 'journal' } },
          },
        ],
      },
    });
    const explicitFirst = withExplicitApp.runtimeManifest?.targets[0];
    const defaultedSecond = withExplicitApp.runtimeManifest?.targets[1];
    expect(explicitFirst?.kind === 'systemd' ? explicitFirst.operator?.app : null).toBe(
      'custom-alias',
    );
    expect(
      defaultedSecond?.kind === 'systemd' ? defaultedSecond.operator?.app : null,
    ).toBe('example-service');

    const boundViaSchema = ReleaseProjectSchema.parse({
      ...portableProject,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      runtimeManifest: declared,
    });
    const boundFirst = boundViaSchema.runtimeManifest?.targets[0];
    const boundSecond = boundViaSchema.runtimeManifest?.targets[1];
    expect(boundFirst?.kind === 'systemd' ? boundFirst.operator?.app : null).toBe(
      'example-service',
    );
    expect(
      boundSecond?.kind === 'systemd' ? boundSecond.operator : 'wrong',
    ).toBeUndefined();

    // createProductionRuntimeManifest seals strict manifest even when given an unnormalized declaration.
    const sealed = createProductionRuntimeManifest({
      project: {
        ...portableProject,
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
        runtimeManifest: declared,
      },
      repositoryId: 'owner/example-service',
      placements: [],
      releaseSha: SHA,
      previousSha: null,
    });
    expect(sealed).not.toBeNull();
    const sealedApi = sealed?.targets[0];
    const sealedWeb = sealed?.targets[1];
    expect(sealedApi?.kind === 'systemd' ? sealedApi.operator?.app : null).toBe(
      'example-service',
    );
    expect(sealedWeb?.kind === 'systemd' ? sealedWeb.operator : 'wrong').toBeUndefined();
  });
});

describe('passport site domain and loopback proxy header helpers', () => {
  async function writePassport(content: unknown): Promise<string> {
    const root = await tempRoot('devkit-passport-helpers-');
    await writeFile(
      path.join(root, '.passport.json'),
      `${JSON.stringify(content, null, 2)}\n`,
    );
    return root;
  }

  test('passportSiteDomains filters by environment and target, excludes www redirect aliases by default, and supports canonicalOnly: false', async () => {
    const root = await writePassport({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/sample' },
      domain: {
        sites: [
          { domain: 'sample.test', environment: 'production', target: 'web' },
          { domain: 'www.sample.test', environment: 'production', target: 'web' },
          { domain: 'api.sample.test', environment: 'production', target: 'api' },
          { domain: 'www.only-www.test', environment: 'production', target: 'landing' },
          { domain: 'www.sample.test', environment: 'development', target: 'web' },
          { domain: 'redirect-only.test', environment: 'production' },
        ],
      },
    });

    const placements: readonly DeclaredPlacement[] = readReleasePlacements(root);
    expect(placements).toHaveLength(5);

    // Default canonicalOnly = true excludes www.sample.test for (production, web) because sample.test matches the same pair.
    expect(
      passportSiteDomains(root, { environment: 'production', target: 'web' }),
    ).toEqual(['sample.test']);

    // canonicalOnly: false returns both apex and www alias, sorted.
    expect(
      passportSiteDomains(root, {
        environment: 'production',
        target: 'web',
        canonicalOnly: false,
      }),
    ).toEqual(['sample.test', 'www.sample.test']);

    // www-only domain without a matching apex in the same (environment, target) is kept.
    expect(
      passportSiteDomains(root, { environment: 'production', target: 'landing' }),
    ).toEqual(['www.only-www.test']);

    // Apex in production does NOT hide www in development (different environment).
    expect(
      passportSiteDomains(root, { environment: 'development', target: 'web' }),
    ).toEqual(['www.sample.test']);

    // Environment-only filter keeps canonical domains across all targets in production.
    expect(passportSiteDomains(root, { environment: 'production' })).toEqual([
      'api.sample.test',
      'sample.test',
      'www.only-www.test',
    ]);
  });

  test('requirePassportSiteDomain returns the single canonical domain and throws CodedError on missing or ambiguous matches', async () => {
    const root = await writePassport({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/sample' },
      domain: {
        sites: [
          { domain: 'sample.test', environment: 'production', target: 'web' },
          { domain: 'www.sample.test', environment: 'production', target: 'web' },
          { domain: 'a.sample.test', environment: 'production', target: 'multi' },
          { domain: 'b.sample.test', environment: 'production', target: 'multi' },
        ],
      },
    });

    expect(
      requirePassportSiteDomain(root, { environment: 'production', target: 'web' }),
    ).toBe('sample.test');

    let missingError: unknown = null;
    try {
      requirePassportSiteDomain(root, { environment: 'production', target: 'absent' });
    } catch (error) {
      missingError = error;
    }
    expect(missingError).toBeInstanceOf(CodedError);
    if (missingError instanceof CodedError) {
      expect(missingError.code).toBe('passport-site-domain-missing');
    }

    let ambiguousError: unknown = null;
    try {
      requirePassportSiteDomain(root, { environment: 'production', target: 'multi' });
    } catch (error) {
      ambiguousError = error;
    }
    expect(ambiguousError).toBeInstanceOf(CodedError);
    if (ambiguousError instanceof CodedError) {
      expect(ambiguousError.code).toBe('passport-site-domain-ambiguous');
      expect(ambiguousError.message).toContain('a.sample.test');
      expect(ambiguousError.message).toContain('b.sample.test');
    }
  });

  test('passportSiteDomains, requirePassportSiteDomain and requirePassportSitePort accept embedded passport objects and enforce port uniqueness', async () => {
    const embedded: PassportSiteSource = {
      schemaVersion: 1,
      identity: { repositoryId: 'owner/sample' },
      domain: {
        sites: [
          {
            domain: 'sample.test',
            environment: 'production',
            target: 'web',
            port: 4100,
          },
          { domain: 'www.sample.test', environment: 'production', target: 'web' },
          {
            domain: 'a.shared.test',
            environment: 'production',
            target: 'shared',
            port: 4150,
          },
          {
            domain: 'b.shared.test',
            environment: 'production',
            target: 'shared',
            port: 4150,
          },
          { domain: 'noport.test', environment: 'production', target: 'noport' },
          {
            domain: 'one.multi.test',
            environment: 'production',
            target: 'multi-port',
            port: 4200,
          },
          {
            domain: 'two.multi.test',
            environment: 'production',
            target: 'multi-port',
            port: 4201,
          },
        ],
      },
    };
    const root = await writePassport(embedded);

    expect(
      passportSiteDomains(embedded, { environment: 'production', target: 'web' }),
    ).toEqual(['sample.test']);
    expect(
      passportSiteDomains(embedded, {
        environment: 'production',
        target: 'web',
        canonicalOnly: false,
      }),
    ).toEqual(['sample.test', 'www.sample.test']);
    expect(
      requirePassportSiteDomain(embedded, { environment: 'production', target: 'web' }),
    ).toBe('sample.test');

    // www alias without port alongside apex with port resolves cleanly to apex's port for both embedded and directory sources.
    expect(
      requirePassportSitePort(embedded, { environment: 'production', target: 'web' }),
    ).toBe(4100);
    expect(
      requirePassportSitePort(root, { environment: 'production', target: 'web' }),
    ).toBe(4100);

    // Distinct canonical domains sharing one port resolve cleanly to that port.
    expect(
      requirePassportSitePort(embedded, { environment: 'production', target: 'shared' }),
    ).toBe(4150);

    const expectCoded = (fn: () => unknown, code: string, messageParts: string[]) => {
      let caught: unknown = null;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CodedError);
      if (caught instanceof CodedError) {
        expect(caught.code).toBe(code);
        for (const part of messageParts) expect(caught.message).toContain(part);
      }
    };

    // Negative controls on embedded object label, missing domain, ambiguous domain, missing port, ambiguous ports.
    expectCoded(
      () =>
        requirePassportSiteDomain(embedded, {
          environment: 'production',
          target: 'absent',
        }),
      'passport-site-domain-missing',
      ['<embedded .passport.json>', 'absent'],
    );
    expectCoded(
      () =>
        requirePassportSiteDomain(embedded, {
          environment: 'production',
          target: 'multi-port',
        }),
      'passport-site-domain-ambiguous',
      ['<embedded .passport.json>', 'one.multi.test', 'two.multi.test'],
    );
    expectCoded(
      () =>
        requirePassportSitePort(embedded, {
          environment: 'production',
          target: 'noport',
        }),
      'passport-site-port-missing',
      ['<embedded .passport.json>', 'noport'],
    );
    expectCoded(
      () =>
        requirePassportSitePort(embedded, {
          environment: 'production',
          target: 'absent',
        }),
      'passport-site-port-missing',
      ['<embedded .passport.json>', 'absent'],
    );
    expectCoded(
      () =>
        requirePassportSitePort(root, {
          environment: 'production',
          target: 'noport',
        }),
      'passport-site-port-missing',
      [path.join(root, '.passport.json'), 'noport'],
    );
    expectCoded(
      () =>
        requirePassportSitePort(embedded, {
          environment: 'production',
          target: 'multi-port',
        }),
      'passport-site-port-ambiguous',
      ['<embedded .passport.json>', '4200', '4201'],
    );

    // Negative control: malformed embedded passport fails closed with <embedded .passport.json>.
    expect(() => passportSiteDomains({ domain: { sites: 'not-an-array' } })).toThrow(
      'runtime-route-placement-unreadable: <embedded .passport.json>',
    );
  });

  test('standalone Bun.build bundle with statically imported .passport.json runs from an empty directory with no .passport.json on disk', async () => {
    const buildDir = await tempRoot('devkit-passport-bundle-src-');
    const emptyRunDir = await tempRoot('devkit-passport-bundle-run-');
    const outDir = path.join(emptyRunDir, 'dist');
    await mkdir(outDir, { recursive: true });

    const passportPath = path.join(buildDir, '.passport.json');
    await writeFile(
      passportPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: { repositoryId: 'owner/bundled-sample' },
          domain: {
            sites: [
              {
                domain: 'bundled.sample.test',
                environment: 'production',
                target: 'web',
                port: 4321,
              },
              {
                domain: 'www.bundled.sample.test',
                environment: 'production',
                target: 'web',
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    const releaseEntry = Bun.resolveSync('../src/index.ts', import.meta.dir);
    const entryPath = path.join(buildDir, 'runner.ts');
    await writeFile(
      entryPath,
      [
        "import passport from './.passport.json';",
        `import { requirePassportSiteDomain, requirePassportSitePort } from ${JSON.stringify(releaseEntry)};`,
        "const filter = { environment: 'production', target: 'web' };",
        'const domain = requirePassportSiteDomain(passport, filter);',
        'const port = requirePassportSitePort(passport, filter);',
        'let diskError = null;',
        'try {',
        '  requirePassportSiteDomain(process.cwd(), filter);',
        '} catch (error) {',
        '  diskError = error instanceof Error ? error.message : String(error);',
        '}',
        'console.log(JSON.stringify({ domain, port, diskError }));',
        '',
      ].join('\n'),
    );

    const builderScript = [
      'const result = await Bun.build({',
      `  entrypoints: [${JSON.stringify(entryPath)}],`,
      `  outdir: ${JSON.stringify(outDir)},`,
      "  target: 'bun',",
      '});',
      'if (!result.success) {',
      '  console.error(result.logs);',
      '  process.exit(1);',
      '}',
    ].join('\n');

    const built = await runProcess([process.execPath, '-e', builderScript], buildDir, {
      timeoutMs: 60_000,
    });
    expect(built.exitCode, built.stderr).toBe(0);

    // Delete source .passport.json before executing the bundle from an empty directory.
    await rm(passportPath);
    const bundlePath = path.join(outDir, 'runner.js');
    const ran = await runProcess([process.execPath, bundlePath], emptyRunDir, {
      timeoutMs: 30_000,
    });
    expect(ran.exitCode, ran.stderr).toBe(0);
    expect(JSON.parse(ran.stdout)).toEqual({
      domain: 'bundled.sample.test',
      port: 4321,
      diskError: expect.stringContaining('runtime-manifest-repository-undeclared'),
    });
  }, 120_000);

  test('loopbackProxyHeaders builds validated headers assignable to HttpAvailabilityTarget and refuses invalid domains', () => {
    const defaultHeaders = loopbackProxyHeaders('api.sample.test');
    expect(defaultHeaders).toEqual({
      Host: 'api.sample.test',
      'X-Forwarded-Proto': 'http',
    });

    const httpsHeaders = loopbackProxyHeaders('api.sample.test', { protocol: 'https' });
    expect(httpsHeaders).toEqual({
      Host: 'api.sample.test',
      'X-Forwarded-Proto': 'https',
    });

    const target: HttpAvailabilityTarget = {
      id: 'api',
      url: 'http://127.0.0.1:4000/health',
      headers: defaultHeaders,
    };
    expect(target.headers?.Host).toBe('api.sample.test');

    for (const invalid of [
      '',
      '*.sample.test',
      'https://sample.test',
      'sample.test/path',
      'sample.test\r\nX-Evil: 1',
      '-bad.sample.test',
      'bad..sample.test',
    ]) {
      let thrown: unknown = null;
      try {
        loopbackProxyHeaders(invalid);
      } catch (error) {
        thrown = error;
      }
      expect(
        thrown,
        `expected invalid domain ${JSON.stringify(invalid)} to fail`,
      ).toBeInstanceOf(CodedError);
      if (thrown instanceof CodedError) {
        expect(thrown.code).toBe('loopback-proxy-host-invalid');
      }
    }
  });
});
