import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  caseCollisions,
  directoryIsCaseInsensitive,
} from '../src/artifact/artifact-case-collisions.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  adoptReleaseArtifact,
  packReleaseArtifact,
} from '../src/engine/release-artifact.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

/*
 * An artifact built on Linux can hold `README.md` beside `Readme.md`. On a case-insensitive
 * filesystem — APFS by default — the two are one file, so the copy the verifier checks has lost
 * one of them and the refusal was a digest mismatch: safe, and saying nothing a reader could act
 * on. The filesystem is asked, not the platform's name, and here its answer is injected so a
 * Linux run can ask both questions.
 */

const tempRoot = temporaryRoots();
const fingerprints = { lockfile: 'f'.repeat(64) };
const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'a'.repeat(40),
    buildInputFingerprints: fingerprints,
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

async function artifactWithTwoSpellings(): Promise<string> {
  const builder = await createReleaseFixture();
  await prepareRelease(builder.options);
  const releaseRoot = createReleaseLayout(builder.options).releaseRoot;
  await mkdir(path.join(releaseRoot, 'case-output'), { recursive: true });
  await writeFile(path.join(releaseRoot, 'case-output', 'README.md'), 'upper\n');
  await writeFile(path.join(releaseRoot, 'case-output', 'Readme.md'), 'mixed\n');
  const artifactRoot = path.join(await tempRoot('devkit-case-artifact-'), 'artifact');
  await packReleaseArtifact({
    identity,
    artifactRoot,
    buildInputFingerprints: fingerprints,
    gates: await executedGatesFor({
      outputs: ['build-output', 'case-output'],
      project: builder.options.project,
      releaseRoot,
      plan: builder.options.plan,
    }),
  });
  return artifactRoot;
}

async function adopt(artifactRoot: string, caseInsensitive: boolean) {
  const receiver = await createReleaseFixture();
  return adoptReleaseArtifact({
    artifactRoot,
    releaseRoot: createReleaseLayout(receiver.options).releaseRoot,
    platform: process.platform,
    arch: process.arch,
    runtimeVersion: `bun-${Bun.version}`,
    expected: identity.release,
    expectedBuildInputFingerprints: fingerprints,
    caseInsensitive: async () => caseInsensitive,
  });
}

describe('an artifact whose paths differ only by case', () => {
  test('is refused by name where the filesystem folds case, and adopted where it does not', async () => {
    const artifactRoot = await artifactWithTwoSpellings();
    expect(await adopt(artifactRoot, true)).toEqual({
      status: 'refused',
      reason: 'case-colliding-paths',
      detail: expect.stringContaining('case-output/README.md / case-output/Readme.md'),
    });
    expect(await adopt(artifactRoot, false)).toMatchObject({ status: 'adopted' });
  }, 180_000);

  test('what a folding copy leaves behind was refused with a reason nobody could act on', async () => {
    const artifactRoot = await artifactWithTwoSpellings();
    /* What a case-insensitive transfer leaves: one file under the first name, holding the second's bytes. */
    await rm(path.join(artifactRoot, 'case-output', 'Readme.md'));
    await writeFile(path.join(artifactRoot, 'case-output', 'README.md'), 'mixed\n');
    const unreadable = await adopt(artifactRoot, false);
    expect(unreadable.status).toBe('refused');
    expect(unreadable).not.toMatchObject({ reason: 'case-colliding-paths' });
    expect(await adopt(artifactRoot, true)).toMatchObject({
      status: 'refused',
      reason: 'case-colliding-paths',
    });
  }, 180_000);

  test('two spellings of one name collide, by case and by Unicode normal form', () => {
    expect(
      caseCollisions([
        'out/README.md',
        'out/Readme.md',
        'out/caf\u00e9.txt',
        'out/cafe\u0301.txt',
        'out/plain.txt',
      ]),
    ).toEqual([
      ['out/README.md', 'out/Readme.md'],
      ['out/caf\u00e9.txt', 'out/cafe\u0301.txt'],
    ]);
  });

  test('the probe asks the filesystem: this one keeps two spellings apart', async () => {
    const directory = await tempRoot('devkit-case-probe-');
    expect(await directoryIsCaseInsensitive(directory)).toBe(false);
  });
});
