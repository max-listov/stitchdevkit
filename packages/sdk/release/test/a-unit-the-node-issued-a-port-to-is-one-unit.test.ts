import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { assertProductionRuntimeManifestForActivation } from '../src/runtime/manifest.ts';
import { materializeProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  createRevisionBoundSystemdUnits,
  revisionBoundSystemdUnitArtifactPath,
} from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  prepareDeclaredReleaseRoot,
} from './project-fixture.ts';

const issuedPorts = { FIXTURE_PORT: '3061' };

async function managedFixture() {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    environmentNames: { required: [], ports: ['FIXTURE_PORT'], database: [] },
    processes: fixture.project.processes.map((entry) => ({
      ...entry,
      portEnv: ['FIXTURE_PORT'],
    })),
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/opt/fixture/bin/bun',
            user: 'fixture',
            group: 'fixture',
            policy: {
              memoryHigh: 'memory-max',
              memorySwap: 'disabled',
              tasksMax: 128,
              oomPolicy: 'stop',
              killMode: 'control-group',
              restart: { condition: 'on-failure', delayMs: 5_000 },
              startLimit: { intervalMs: 10_000, burst: 5 },
            },
            probe: {
              url: ['http', '://', '127.0.0.1', ':3061/health'].join(''),
              timeoutMs: 1_000,
            },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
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
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 512, cpuPercent: 80 },
          operator: { app: 'fixture', process: 'api' },
        },
      ],
    },
  });
  const layout = createReleaseLayout(
    ReleaseOptionsSchema.parse({ ...fixture.options, project }),
  );
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  return { fixture, project, layout };
}

test('the unit prepared for a node-issued port is the unit activation installs', async () => {
  const { fixture, project, layout } = await managedFixture();
  await materializeProductionRuntimeManifest({
    issuedPorts,
    placements: [],
    notApplicable: {},
    layout,
    project,
    repositoryId: FIXTURE_REPOSITORY_ID,
    previousSha: null,
  });
  const [activation] = createRevisionBoundSystemdUnits({
    project,
    releaseSha: fixture.sha,
    issuedPorts,
  });
  if (!activation) throw new Error('the fixture renders no unit');
  const artifact = await readFile(
    revisionBoundSystemdUnitArtifactPath(layout.releaseRoot, activation.unit),
  );
  expect(createHash('sha256').update(artifact).digest('hex')).toBe(activation.sha256);
  expect(artifact.toString('utf8')).toContain('FIXTURE_PORT=3061');
  await assertProductionRuntimeManifestForActivation({
    issuedPorts,
    placements: [],
    notApplicable: {},
    layout,
    project,
    repositoryId: FIXTURE_REPOSITORY_ID,
    previousSha: null,
  });
  /* The rendering that left the port out is a different unit: the digest activation refused. */
  const [portless] = createRevisionBoundSystemdUnits({
    project,
    releaseSha: fixture.sha,
    issuedPorts: undefined,
  });
  expect(portless?.sha256).not.toBe(activation.sha256);
});
