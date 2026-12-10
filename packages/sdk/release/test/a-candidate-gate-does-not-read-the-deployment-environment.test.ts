import { describe, expect, test } from 'bun:test';
import { mkdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createReleaseLayout,
  type ReleaseLayout,
  withoutReleaseEnvironment,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  environmentRecorder,
  readRecordedEnvironment,
} from './fixtures/environment-recorder.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * A candidate holds a link to the environment file its deployment serves with, for its builds and
 * its processes. A gate run in that tree is a test runner or a configuration module beside a
 * `.env`: it loads the file without being asked, and a test that writes to "the database" then
 * writes to the one the deployment serves from. So the link is out of the tree while gates run.
 */

/** Writes down what a command run in the candidate could read of the deployment's environment. */
const recorder = (file: string) => environmentRecorder(file, ['FIXTURE']);

describe('a gate on a candidate does not read the deployment environment', () => {
  test('the gate sees no environment file, and the build after it does', async () => {
    const fixture = await createReleaseFixture();
    const gateSaw = path.join(fixture.root, 'gate-saw');
    const buildSaw = path.join(fixture.root, 'build-saw');
    const builds = fixture.project.componentCommands?.builds ?? {};
    const build = builds['fixture-build'];
    if (!build) throw new Error('the fixture declares a build');
    const project = boundReleaseProject({
      ...fixture.project,
      componentCommands: {
        gates: {
          'fixture-gate': { ...recorder(gateSaw), phase: 'validate', dependsOn: [] },
        },
        builds: {
          ...builds,
          'fixture-build': {
            ...build,
            executable: 'bun',
            args: [
              '-e',
              `${recorder(buildSaw).args[1]}; await import(${JSON.stringify('./scripts/build.ts')})`,
            ],
          },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await prepareRelease(options);

    expect(await readRecordedEnvironment(gateSaw)).toEqual({
      FIXTURE: null,
      environmentFile: false,
    });
    expect(await readRecordedEnvironment(buildSaw)).toEqual({
      FIXTURE: 'true',
      environmentFile: true,
    });
    const layout = createReleaseLayout(options);
    expect(await readlink(path.join(layout.releaseRoot, '.env'))).toBe(
      layout.environmentFile,
    );
  }, 240_000);

  async function candidate(): Promise<ReleaseLayout> {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    await mkdir(layout.releaseRoot, { recursive: true });
    await symlink(layout.environmentFile, path.join(layout.releaseRoot, '.env'));
    return layout;
  }

  test('the link is back after a gate that fails, and after a run that left it out', async () => {
    const layout = await candidate();
    const link = path.join(layout.releaseRoot, '.env');
    await expect(
      withoutReleaseEnvironment(layout, async () => {
        expect(await Bun.file(link).exists()).toBeFalse();
        throw new Error('gate refused');
      }),
    ).rejects.toThrow('gate refused');
    expect(await readlink(link)).toBe(layout.environmentFile);

    await rm(link);
    expect(await withoutReleaseEnvironment(layout, async () => 'passed')).toBe('passed');
    expect(await readlink(link)).toBe(layout.environmentFile);
  });

  test('an environment path that is not the engine link stops the gates, before or after them', async () => {
    const layout = await candidate();
    const link = path.join(layout.releaseRoot, '.env');
    await expect(
      withoutReleaseEnvironment(layout, async () => {
        await writeFile(link, 'DATABASE_URL=written-by-a-gate\n');
      }),
    ).rejects.toThrow('A gate wrote the candidate environment link');

    let ran = false;
    await expect(
      withoutReleaseEnvironment(layout, async () => {
        ran = true;
      }),
    ).rejects.toThrow("Candidate environment link is not the engine's");
    expect(ran).toBeFalse();

    const elsewhere = path.join(await tempRoot('gate-environment-'), 'environment');
    await writeFile(elsewhere, 'FIXTURE=other\n');
    await rm(link);
    await symlink(elsewhere, link);
    await expect(withoutReleaseEnvironment(layout, async () => {})).rejects.toThrow(
      "Candidate environment link is not the engine's",
    );
  });
});
