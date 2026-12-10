import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { ProductionRuntimeManifestDeclaration } from '../src/contract/runtime-manifest.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { materializeProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  prepareDeclaredReleaseRoot,
} from './project-fixture.ts';

const productionPolicy: ProductionRuntimeManifestDeclaration['policy'] = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};

const fixtureProjectWith = async (cpuPercent: number) => {
  const fixture = await createReleaseFixture();
  const supervisor = createSystemdSupervisor({
    processes: {
      'fixture-api': {
        unit: 'fixture-api.service',
        boot: {
          launcher: process.execPath,
          args: [],
          user: 'fixture',
          group: 'fixture',
          probe: {
            url: ['http', '://', ['127', '0', '0', '1'].join('.'), ':3000/health'].join(
              '',
            ),
            timeoutMs: 1_000,
          },
        },
      },
    },
  });
  const project = boundReleaseProject({
    ...fixture.project,
    probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
    processSupervisor: supervisor,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    runtimeManifest: {
      policy: productionPolicy,
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 512, cpuPercent },
          operator: {
            app: 'fixture',
            process: 'api',
          },
        },
      ],
    },
  });
  return { fixture, project };
};

/**
 * A multi-threaded encoder inside a managed unit needs more than one core: the
 * budget bound has to admit sub-machine quotas (systemd renders CPUQuota=200%
 * as two cores), while staying a ceiling that catches a fat-fingered value.
 * The bound was 100, which pinned every managed unit to one core and left the
 * kernel throttling its encoder all day.
 */
test('a managed unit cpu budget above one core renders', async () => {
  const { fixture, project } = await fixtureProjectWith(200);
  const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
  const layout = createReleaseLayout(options);
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  await materializeProductionRuntimeManifest({
    issuedPorts: undefined,
    placements: [],
    notApplicable: {},
    layout,
    project,
    repositoryId: FIXTURE_REPOSITORY_ID,
    previousSha: null,
  });
  const unit = await readFile(
    path.join(layout.releaseRoot, '.release/systemd/fixture-api.service'),
    'utf8',
  );
  expect(unit).toContain('CPUQuota=200%');
});

test('the cpu budget stays a ceiling: 400 is admitted, 401 is refused', async () => {
  const { project: admitted } = await fixtureProjectWith(400);
  expect(admitted.runtimeManifest?.targets[0]?.kind).toBe('systemd');
  const { project: ceiling } = await fixtureProjectWith(400);
  expect(() =>
    boundReleaseProject({
      ...ceiling,
      runtimeManifest: {
        policy: productionPolicy,
        targets: [
          {
            kind: 'systemd',
            id: 'api',
            unit: 'fixture-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['health'],
            resourceBudget: { memoryMb: 512, cpuPercent: 401 },
            operator: {
              app: 'fixture',
              process: 'api',
            },
          },
        ],
      },
    }),
  ).toThrow();
});
