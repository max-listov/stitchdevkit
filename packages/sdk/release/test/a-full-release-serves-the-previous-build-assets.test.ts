import { describe, expect, test } from 'bun:test';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readPreviousBuildAssetsManifest } from '../src/engine/previous-build-assets.ts';
import { runRelease } from '../src/engine/release.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const ASSETS = 'site/_assets';
const RehearsalOutputTreesSchema = z.object({
  outputTrees: z.record(z.string(), z.string()),
});
/** The fixture build, extended by a chunk whose name is the build's version, as a bundler names one. */
const CHUNK_LINE =
  "await Bun.write('site/_assets/chunk-' + (await Bun.file('chunk-name.txt').text()).trim() + '.js', 'chunk of ' + (await Bun.file('chunk-name.txt').text()).trim());";

async function commitBuild(publisherRoot: string, chunk: string): Promise<string> {
  const build = path.join(publisherRoot, 'scripts/build.ts');
  const source = await readFile(build, 'utf8');
  if (!source.includes(CHUNK_LINE)) await writeFile(build, `${source}\n${CHUNK_LINE}\n`);
  await writeFile(path.join(publisherRoot, 'chunk-name.txt'), `${chunk}\n`);
  await git(publisherRoot, 'add', 'scripts/build.ts', 'chunk-name.txt');
  await git(publisherRoot, 'commit', '-m', `build ${chunk}`);
  await git(publisherRoot, 'push', 'origin', 'main');
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

async function assetsOf(options: ReleaseOptions): Promise<Record<string, string>> {
  const root = path.join(createReleaseLayout(options).releaseRoot, ASSETS);
  const tree: Record<string, string> = {};
  for (const name of (await readdir(root)).sort())
    tree[name] = await readFile(path.join(root, name), 'utf8');
  return tree;
}

async function verifiedAttempt(options: ReleaseOptions) {
  const layout = createReleaseLayout(options);
  return ReleaseAttemptSchema.parse(await Bun.file(layout.attemptReportPath).json());
}

describe('a release through the whole engine serves the assets of the build before it', () => {
  test('the second release holds the first build chunk, the third only the second one, and every release verifies', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const fixtureProcess = fixture.project.processes.at(0);
    if (!fixtureProcess) throw new Error('Fixture process is required');
    const project = boundReleaseProject({
      ...fixture.project,
      processes: [
        {
          ...fixtureProcess,
          outputs: ['build-output', 'site'],
          previousBuildAssets: [ASSETS],
        },
      ],
    });
    const plan = ComponentReleasePlanSchema.parse({
      ...fixtureReleasePlan,
      outputs: ['build-output', 'site'],
      processOutputs: { 'fixture-api': ['build-output', 'site'] },
    });
    const release = async (chunk: string, command: 'bootstrap' | 'auto') => {
      const sha = await commitBuild(fixture.publisherRoot, chunk);
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command,
        sha,
        project,
        plan,
      });
      await runRelease(options);
      expect((await verifiedAttempt(options)).status).toBe('verified');
      return options;
    };

    const first = await release('first', 'bootstrap');
    expect(await assetsOf(first)).toEqual({
      'app.3f9a.js': 'export default 1;\n',
      'chunk-first.js': 'chunk of first',
    });

    const second = await release('second', 'auto');
    expect(await assetsOf(second)).toEqual({
      'app.3f9a.js': 'export default 1;\n',
      'chunk-first.js': 'chunk of first',
      'chunk-second.js': 'chunk of second',
    });
    const secondAssets = path.join(createReleaseLayout(second).releaseRoot, ASSETS);
    expect(await readPreviousBuildAssetsManifest(secondAssets)).toMatchObject({
      from: first.sha,
      files: [{ path: 'chunk-first.js' }],
    });

    /*
     * The kept chunk is part of the identity the candidate was sealed with and the activation
     * re-read (the rehearsal receipt's output trees): the sealed digest is the tree with it, and
     * the tree without it is another one.
     */
    const secondLayout = createReleaseLayout(second);
    const secondRoot = secondLayout.releaseRoot;
    const recorded = RehearsalOutputTreesSchema.parse(
      await Bun.file(secondLayout.rehearsalReceiptPath).json(),
    ).outputTrees.site;
    expect(recorded).toMatch(/^[0-9a-f]{64}$/);
    expect(recorded).toBe(
      (await hashOutputTrees(secondRoot, ['site'], { project })).site,
    );
    const withoutKept = await (async () => {
      const copy = path.join(fixture.root, 'site-without-kept');
      await cp(path.join(secondRoot, 'site'), copy, {
        recursive: true,
        verbatimSymlinks: true,
      });
      await rm(path.join(copy, '_assets/chunk-first.js'));
      await rm(path.join(copy, '_assets.previous-build.json'));
      return (await hashOutputTrees(fixture.root, ['site-without-kept'], { project }))[
        'site-without-kept'
      ];
    })();
    expect(withoutKept).not.toBe(recorded);

    const third = await release('third', 'auto');
    expect(await assetsOf(third)).toEqual({
      'app.3f9a.js': 'export default 1;\n',
      'chunk-second.js': 'chunk of second',
      'chunk-third.js': 'chunk of third',
    });
    expect(
      await readPreviousBuildAssetsManifest(
        path.join(createReleaseLayout(third).releaseRoot, ASSETS),
      ),
    ).toMatchObject({ from: second.sha, files: [{ path: 'chunk-second.js' }] });
  });
});
