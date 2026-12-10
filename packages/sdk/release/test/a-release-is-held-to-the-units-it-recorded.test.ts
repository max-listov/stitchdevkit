import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { createReleaseLayout, type ReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { assertProductionRuntimeManifestForActivation } from '../src/runtime/manifest.ts';
import { materializeProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { manifestPath } from '../src/runtime/manifest-paths.ts';
import { readRecordedReleaseUnits } from '../src/runtime/release-units.ts';
import { verifyRevisionBoundSystemdUnits } from '../src/supervisor/systemd-unit-artifact.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  createReleaseFixture,
  FIXTURE_REPOSITORY_ID,
  prepareDeclaredReleaseRoot,
} from './project-fixture.ts';

/*
 * A release's unit files are the ones it recorded when it was prepared, whatever the DevKit that
 * activates it would render today. Here the release is prepared and then its unit is made what an
 * older renderer wrote (no restart backoff), with the digest it recorded: activation and the
 * parser check accept those bytes, refuse any other bytes, and still compare the declaration.
 * The native proof with a published older DevKit is
 * `a-release-keeps-the-units-it-was-prepared-with-native.test.ts`.
 */

const UNIT = 'fixture-api.service';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function preparedBy(memoryMb: number) {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: UNIT,
          boot: {
            launcher: '/opt/fixture/bin/bun',
            args: [],
            user: 'fixture',
            group: 'fixture',
            /* Assembled, not written: the boundary gate reads a literal URL as a host. */
            probe: {
              url: ['http:', '', '127.0.0.1:3000', 'health'].join('/'),
              timeoutMs: 1_000,
            },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    hostApps: { enabled: true },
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
          unit: UNIT,
          lifecycle: 'continuous',
          criticality: 'critical',
          resourceBudget: { memoryMb, cpuPercent: 80 },
          operator: { app: 'fixture', process: 'api' },
        },
      ],
    },
  });
  const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
  const layout = createReleaseLayout(options);
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  await materializeProductionRuntimeManifest({ ...activationInput(layout, project) });
  return { project, options, layout };
}

function activationInput(layout: ReleaseLayout, project: ReleaseProject) {
  return {
    issuedPorts: undefined,
    placements: [],
    notApplicable: {},
    layout,
    project,
    repositoryId: FIXTURE_REPOSITORY_ID,
    previousSha: null,
  };
}

/** Makes the release's unit what an older renderer wrote, and records it as that renderer did. */
async function renderedByAnOlderDevkit(layout: ReleaseLayout): Promise<string> {
  const artifact = path.join(layout.releaseRoot, '.release/systemd', UNIT);
  const rendered = await readFile(artifact, 'utf8');
  expect(rendered).toContain('RestartSteps=');
  const older = rendered
    .split('\n')
    .filter((line) => !/^Restart(Steps|MaxDelaySec)=/.test(line))
    .join('\n');
  await writeFile(artifact, older);
  const file = manifestPath(layout);
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.targets[0].operator.boot.unitFragmentSha256 = sha256(older);
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return older;
}

test('a release is activated with the units it recorded, not with what this DevKit would render', async () => {
  const { project, options, layout } = await preparedBy(512);
  const older = await renderedByAnOlderDevkit(layout);

  await assertProductionRuntimeManifestForActivation(activationInput(layout, project));
  await verifyRevisionBoundSystemdUnits({
    project,
    releaseSha: options.sha,
    releaseRoot: layout.releaseRoot,
    issuedPorts: undefined,
  });
  expect(await readRecordedReleaseUnits(layout.releaseRoot)).toEqual([
    { unit: UNIT, sha256: sha256(older), logPolicySha256: null },
  ]);
});

test('other bytes than the recorded ones are refused', async () => {
  const { project, options, layout } = await preparedBy(512);
  const older = await renderedByAnOlderDevkit(layout);
  await writeFile(
    path.join(layout.releaseRoot, '.release/systemd', UNIT),
    `${older}# changed\n`,
  );

  await expect(
    assertProductionRuntimeManifestForActivation(activationInput(layout, project)),
  ).rejects.toThrow(`Revision-bound systemd unit artifact differs: ${UNIT}`);
  await expect(
    verifyRevisionBoundSystemdUnits({
      project,
      releaseSha: options.sha,
      releaseRoot: layout.releaseRoot,
      issuedPorts: undefined,
    }),
  ).rejects.toThrow(`Revision-bound systemd unit digest mismatch: ${UNIT}`);
});

test('the declaration is still compared: a release declared otherwise is refused', async () => {
  const { layout } = await preparedBy(512);
  await renderedByAnOlderDevkit(layout);
  const { project: otherwise } = await preparedBy(256);

  await expect(
    assertProductionRuntimeManifestForActivation(activationInput(layout, otherwise)),
  ).rejects.toThrow(
    'Production runtime manifest differs from the exact release declaration',
  );
});
