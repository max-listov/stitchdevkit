import { expect, test } from 'bun:test';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  assertCommandResourceIdentity,
  commandResourceIdentity,
} from '../src/build/build-resource-identity.ts';
import { withBuildResources } from '../src/build/build-resource-stage.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { prewarmMarker } from '../src/engine/stages/prepare-resume.ts';
import { prepareReleaseSources } from '../src/engine/stages/prepare-sources.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { buildLimitsFixture } from './fixtures/build-resource-limits.ts';
import { createReleaseFixture } from './project-fixture.ts';

test('resource identity is absent for old declarations and detects changes in both directions', async () => {
  const f = await createReleaseFixture();
  expect(commandResourceIdentity(f.project)).toEqual({});
  const declared = boundReleaseProject({
    ...f.project,
    commands: {
      ...f.project.commands,
      install: { ...f.project.commands.install, buildResourceLimits: { memoryMb: 128 } },
    },
  });
  const identity = commandResourceIdentity(declared);
  expect(identity.commandResourceDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(() => assertCommandResourceIdentity(declared, identity)).not.toThrow();
  expect(() => assertCommandResourceIdentity(declared, {})).toThrow(
    'candidate-command-resource-limits-changed',
  );
  expect(() => assertCommandResourceIdentity(f.project, identity)).toThrow(
    'candidate-command-resource-limits-changed',
  );
});

const nativeTest = testRequiring(missingFrom(needs.linux(), needs.root()));
nativeTest(
  'same-SHA candidate reuse is invalidated by changed command limits',
  async () => {
    const f = await createReleaseFixture();
    const resources = await buildLimitsFixture();
    const declared = boundReleaseProject({
      ...f.project,
      commands: {
        ...f.project.commands,
        install: {
          ...f.project.commands.install,
          buildResourceLimits: { memoryMb: 128 },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...f.options, project: declared });
    await withBuildResources(
      { profileFile: resources.profileFile, assertNotCancelled: async () => {} },
      async () => {
        expect((await prepareRelease(f.options)).candidateReused).toBeFalse();
        expect((await prepareRelease(options)).candidateReused).toBeFalse();
        expect((await prepareRelease(options)).candidateReused).toBeTrue();
        expect((await prepareRelease(f.options)).candidateReused).toBeFalse();
      },
    );
  },
  30000,
);

nativeTest(
  'a prewarm without narrowed limits cannot satisfy the narrowed declaration',
  async () => {
    const f = await createReleaseFixture();
    const resources = await buildLimitsFixture();
    const project = boundReleaseProject({
      ...f.project,
      commands: {
        ...f.project.commands,
        install: {
          ...f.project.commands.install,
          buildResourceLimits: { memoryMb: 128 },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...f.options, project });
    await withBuildResources(
      { profileFile: resources.profileFile, assertNotCancelled: async () => {} },
      async () => {
        await prepareReleaseSources(f.options, { gates: 'defer' });
        await prepareReleaseSources(options, { gates: 'defer' });
        const marker = await Bun.file(
          prewarmMarker(createReleaseLayout(options).releaseRoot),
        ).json();
        expect(marker.commandResourceDigest).toBe(
          commandResourceIdentity(project).commandResourceDigest,
        );
        expect(marker.coldPrepare).toBeTrue();
        expect((await prepareReleaseSources(options, { gates: 'defer' })).mode).toBe(
          'sources-prewarmed',
        );
      },
    );
  },
  20000,
);
