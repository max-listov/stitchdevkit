import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { operationalChecks } from '../../src/doctor-operational-checks.ts';
import { inspectAvailabilityMeasurementPolicy } from '../../src/release-availability-policy.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { ProductionRuntimeManifestDeclarationSchema } from '../src/contract/runtime-manifest.ts';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

describe('inspectAvailabilityMeasurementPolicy', () => {
  test('judges web apps, zero-downtime, explicit opt-outs, contradictions and background workers', () => {
    expect(
      inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: 'zero-downtime',
        hasAvailabilityMeasurement: true,
        hasHttpSurface: true,
      }),
    ).toMatchObject({ status: 'passed', reason: 'measured' });

    expect(
      inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: 'disruptive',
        hasAvailabilityMeasurement: false,
        hasHttpSurface: true,
      }),
    ).toMatchObject({ status: 'warning', reason: 'http-surface-unmeasured' });

    expect(
      inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: 'zero-downtime',
        hasAvailabilityMeasurement: false,
        hasHttpSurface: true,
      }),
    ).toMatchObject({
      status: 'failed',
      reason: 'zero-downtime-requires-measurement',
    });

    expect(
      inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: 'disruptive',
        hasAvailabilityMeasurement: false,
        availabilityMeasurementNotApplicable: 'Internal-only stand',
        hasHttpSurface: true,
      }),
    ).toMatchObject({ status: 'passed', reason: 'declared-not-applicable' });

    expect(
      inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: 'disruptive',
        hasAvailabilityMeasurement: true,
        availabilityMeasurementNotApplicable: 'Contradiction',
        hasHttpSurface: true,
      }),
    ).toMatchObject({ status: 'failed', reason: 'conflicting-declaration' });

    /* Background bot / worker without HTTP surface passes cleanly without warning. */
    expect(
      inspectAvailabilityMeasurementPolicy({
        targetBindingStrategy: 'disruptive',
        hasAvailabilityMeasurement: false,
        hasHttpSurface: false,
      }),
    ).toMatchObject({ status: 'passed', reason: 'no-http-surface' });
  });
});

describe('availability policy in defineReleaseProject, release:check and devkit-doctor', () => {
  async function createCheckProject(
    overrides: Partial<Parameters<typeof boundReleaseProject>[0]> = {},
  ) {
    const root = await tempRoot('avail-policy-check-');
    await git(root, 'init', '--quiet', '-b', 'main');
    await git(root, 'config', 'user.email', 'release@example.invalid');
    await git(root, 'config', 'user.name', 'Release');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('ok');\n");
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'example-service', version: '1.0.0' }),
    );
    await writeFile(path.join(root, 'bun.lock'), 'lock\n');
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/service' },
        domain: {
          placement: {
            ports: { notApplicable: 'fixture' },
            ...((overrides.runtimeManifest?.routes?.length ?? 0) === 0
              ? { routes: { notApplicable: 'fixture' } }
              : {}),
          },
        },
      }),
    );
    await git(root, 'add', '--all');
    await git(root, 'commit', '--quiet', '-m', 'init');
    const quietProcesses = portableProject.processes.map((proc) => ({
      ...proc,
      stopTimeoutMs: 100_000,
      runtimeStatePaths: proc.outputs.includes('services/web/.next')
        ? [...proc.runtimeStatePaths, 'services/web/.next/server/route-cache']
        : proc.runtimeStatePaths,
    }));
    const observation: Parameters<typeof boundReleaseProject>[0]['observation'] = {
      enabled: true,
      deploymentId: 'primary',
      environment: 'production',
    };
    return defineReleaseDeployConfig({
      project: boundReleaseProject({
        ...portableProject,
        observation,
        database: undefined,
        productRelease: undefined,
        productReleaseNotApplicable: 'Fixture check',
        processes: quietProcesses,
        ...overrides,
      }),
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    });
  }

  test('refuses conflicting availabilityMeasurementNotApplicable declarations at schema time', () => {
    expect(() =>
      boundReleaseProject({
        ...portableProject,
        availabilityMeasurement: httpAvailabilityMeasurement({
          probeId: 'public-web',
          targets: [{ id: 'home', url: 'https://example.invalid/' }],
          sampleIntervalMs: 500,
          preWindowMs: 1_000,
          postWindowMs: 1_000,
          timeoutMs: 10_000,
        }),
        availabilityMeasurementNotApplicable: 'Contradiction',
      }),
    ).toThrow(
      'availabilityMeasurementNotApplicable cannot be declared alongside availabilityMeasurement',
    );
    expect(() =>
      boundReleaseProject({
        ...portableProject,
        processActivation: { targetBindingStrategy: 'zero-downtime' },
        availabilityMeasurementNotApplicable: 'Not allowed on zero-downtime',
      }),
    ).toThrow(
      'availabilityMeasurementNotApplicable cannot be declared with zero-downtime targetBindingStrategy',
    );
  });

  test('runPreDeployChecks passes measured web app and clean bot, warns unmeasured web app, and fails unmeasured zero-downtime', async () => {
    const webManifest = ProductionRuntimeManifestDeclarationSchema.parse({
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'example-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        },
        {
          kind: 'systemd',
          id: 'web',
          unit: 'example-web.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        },
      ],
      routes: [
        {
          id: 'web',
          pathPrefix: '/',
          targetId: 'api',
        },
      ],
    });
    const botManifest = ProductionRuntimeManifestDeclarationSchema.parse({
      ...webManifest,
      routes: [],
    });

    /* 1. Measured web app passes cleanly. */
    const measuredLines: string[] = [];
    const measured = await createCheckProject({
      runtimeManifest: webManifest,
      processActivation: { targetBindingStrategy: 'zero-downtime' },
      availabilityMeasurement: httpAvailabilityMeasurement({
        probeId: 'public-web',
        targets: [{ id: 'home', url: 'https://app.example.invalid/' }],
        sampleIntervalMs: 500,
        preWindowMs: 1_000,
        postWindowMs: 1_000,
        timeoutMs: 10_000,
      }),
    });
    await runPreDeployChecks(measured, (line) => measuredLines.push(line));
    expect(measuredLines.filter((line) => line.startsWith('⚠'))).toEqual([]);
    expect(
      measuredLines.some((line) =>
        line.includes('✓ availabilityMeasurement is declared for zero-downtime'),
      ),
    ).toBe(true);

    /* 2. Unmeasured disruptive web app emits a warning. */
    const unmeasuredLines: string[] = [];
    const unmeasured = await createCheckProject({
      runtimeManifest: webManifest,
      processActivation: { targetBindingStrategy: 'disruptive' },
    });
    await runPreDeployChecks(unmeasured, (line) => unmeasuredLines.push(line));
    expect(
      unmeasuredLines.some(
        (line) =>
          line.startsWith('⚠') &&
          line.includes('exposes an HTTP surface without availabilityMeasurement'),
      ),
    ).toBe(true);

    /* 3. Unmeasured zero-downtime web app fails release:check. */
    const unmeasuredZeroDowntime = await createCheckProject({
      runtimeManifest: webManifest,
      processActivation: { targetBindingStrategy: 'zero-downtime' },
    });
    await expect(runPreDeployChecks(unmeasuredZeroDowntime, () => {})).rejects.toThrow(
      'availability-measurement-policy-failed',
    );

    /* 4. Background bot with no HTTP surface passes with zero warnings. */
    const botLines: string[] = [];
    const bot = await createCheckProject({
      runtimeManifest: botManifest,
      processActivation: { targetBindingStrategy: 'disruptive' },
    });
    await runPreDeployChecks(bot, (line) => botLines.push(line));
    expect(botLines.filter((line) => line.startsWith('⚠'))).toEqual([]);
  });

  test('devkit-doctor operationalChecks emits passed, non-blocking warning, and blocking failure accurately', async () => {
    const inspectFixture = async (projectObject: Record<string, unknown>) => {
      const root = await tempRoot('doctor-avail-');
      await mkdir(path.join(root, 'scripts/release'), { recursive: true });
      await writeFile(
        path.join(root, 'scripts/release/project-config.ts'),
        `export const releaseProject = ${JSON.stringify(projectObject)};\n`,
      );
      const checks = await operationalChecks(root, undefined);
      return checks.find((check) => check.id === 'availability-measurement');
    };

    const webUnmeasured = await inspectFixture({
      id: 'web-app',
      observation: { enabled: true },
      hostApps: { enabled: true },
      runtimeManifest: { routes: [{ id: 'web' }] },
      processActivation: { targetBindingStrategy: 'disruptive' },
    });
    expect(webUnmeasured).toMatchObject({
      id: 'availability-measurement',
      status: 'warning',
      blocking: false,
    });

    const zeroDowntimeUnmeasured = await inspectFixture({
      id: 'web-app',
      observation: { enabled: true },
      hostApps: { enabled: true },
      runtimeManifest: { routes: [{ id: 'web' }] },
      processActivation: { targetBindingStrategy: 'zero-downtime' },
    });
    expect(zeroDowntimeUnmeasured).toMatchObject({
      id: 'availability-measurement',
      status: 'failed',
      blocking: true,
    });

    const backgroundBot = await inspectFixture({
      id: 'worker-bot',
      observation: { enabled: true },
      hostApps: { enabled: true },
      runtimeManifest: { routes: [], targets: [{ kind: 'systemd' }] },
      processActivation: { targetBindingStrategy: 'disruptive' },
    });
    expect(backgroundBot).toMatchObject({
      id: 'availability-measurement',
      status: 'passed',
      blocking: false,
    });
  });
});
