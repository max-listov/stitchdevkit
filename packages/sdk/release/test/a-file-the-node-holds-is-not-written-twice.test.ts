import { expect, test } from 'bun:test';
import { cp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ARTIFACT_TARGET_ANY } from '../src/artifact/artifact-identity-contract.ts';
import {
  artifactFilesHeld,
  computeArtifactIdentity,
} from '../src/artifact/hermetic-artifact.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  adoptReleaseArtifact,
  artifactBytesToWrite,
  packReleaseArtifact,
  readReleaseArtifactManifest,
  releaseArtifactGateReceiptFile,
  releaseArtifactManifestFile,
  releaseHeldByNode,
} from '../src/engine/release-artifact.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const release = computeReleaseIdentity({
  sha: 'a'.repeat(40),
  buildInputFingerprints: {},
});

/** A packed artifact, and the same artifact as it arrives when no file of it travelled. */
async function artifacts(target: 'any' | 'this-machine') {
  const builder = await createReleaseFixture();
  const root = await tempRoot('devkit-held-artifact-');
  const whole = path.join(root, 'whole');
  await prepareRelease(builder.options);
  await packReleaseArtifact({
    identity: computeArtifactIdentity({
      release,
      ...(target === 'any'
        ? {
            platform: ARTIFACT_TARGET_ANY,
            arch: ARTIFACT_TARGET_ANY,
            runtimeVersion: ARTIFACT_TARGET_ANY,
          }
        : {
            platform: process.platform,
            arch: process.arch,
            runtimeVersion: `bun-${Bun.version}`,
          }),
    }),
    artifactRoot: whole,
    gates: await executedGatesFor({
      project: builder.options.project,
      releaseRoot: createReleaseLayout(builder.options).releaseRoot,
      plan: builder.options.plan,
    }),
  });
  const described = path.join(root, 'described');
  await mkdir(described);
  for (const file of [releaseArtifactManifestFile, releaseArtifactGateReceiptFile])
    await cp(file(whole), file(described));
  return { root, whole, described, manifest: await readReleaseArtifactManifest(whole) };
}

const node = (runsNothing: boolean) => ({
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
  runsNothing,
  expected: release,
});

test('a release of files shares what the release before it holds, and outlives that release', async () => {
  const { root, whole, described, manifest } = await artifacts('any');
  const first = path.join(root, 'runtime/releases/first');
  const second = path.join(root, 'runtime/releases/second');
  expect(
    await adoptReleaseArtifact({
      ...node(true),
      artifactRoot: whole,
      releaseRoot: first,
    }),
  ).toMatchObject({ status: 'adopted' });
  /* The node says what it holds by content, and holds every file. */
  expect(await artifactFilesHeld(first, manifest)).toEqual(
    manifest.files.map((file) => file.path),
  );
  expect(
    await artifactBytesToWrite({
      artifactRoot: described,
      heldRoot: first,
      runsNothing: true,
    }),
  ).toBe(0);
  /* Nothing travelled but the description: the second release is filled from the first. */
  expect(
    await adoptReleaseArtifact({
      ...node(true),
      artifactRoot: described,
      releaseRoot: second,
      heldRoot: first,
    }),
  ).toMatchObject({ status: 'adopted' });
  const [file] = manifest.files;
  if (!file) throw new Error('the fixture artifact holds a file');
  const before = await stat(path.join(first, file.path));
  const after = await stat(path.join(second, file.path));
  expect(after.ino).toBe(before.ino);
  expect(after.nlink).toBe(2);
  /* Retention removes the older release, and the newer one is whole. */
  const bytes = await readFile(path.join(first, file.path));
  await rm(first, { recursive: true });
  expect(await readFile(path.join(second, file.path))).toEqual(bytes);
  expect((await stat(path.join(second, file.path))).nlink).toBe(1);
});

test('beside a process the held file is copied: a program may write where it was started', async () => {
  const { root, whole, described, manifest } = await artifacts('this-machine');
  const first = path.join(root, 'runtime/releases/first');
  const second = path.join(root, 'runtime/releases/second');
  await adoptReleaseArtifact({ ...node(false), artifactRoot: whole, releaseRoot: first });
  expect(
    await adoptReleaseArtifact({
      ...node(false),
      artifactRoot: described,
      releaseRoot: second,
      heldRoot: first,
    }),
  ).toMatchObject({ status: 'adopted' });
  const [file] = manifest.files;
  if (!file) throw new Error('the fixture artifact holds a file');
  expect((await stat(path.join(second, file.path))).ino).not.toBe(
    (await stat(path.join(first, file.path))).ino,
  );
  /* Every byte of such a release is written, and the space check is told so. */
  expect(
    await artifactBytesToWrite({
      artifactRoot: described,
      heldRoot: first,
      runsNothing: false,
    }),
  ).toBe(manifest.files.reduce((sum, one) => sum + one.bytes, 0));
});

test('a file that did not travel is proven where the node holds it, or the release is refused', async () => {
  const { root, whole, described, manifest } = await artifacts('any');
  const first = path.join(root, 'runtime/releases/first');
  const second = path.join(root, 'runtime/releases/second');
  /* No release to take it from: the file is simply missing. */
  expect(
    await adoptReleaseArtifact({
      ...node(true),
      artifactRoot: described,
      releaseRoot: second,
    }),
  ).toMatchObject({ status: 'refused', reason: 'file-missing' });
  await adoptReleaseArtifact({ ...node(true), artifactRoot: whole, releaseRoot: first });
  const [file] = manifest.files;
  if (!file) throw new Error('the fixture artifact holds a file');
  /* Same length, other bytes: only the digest can tell, and it does. */
  const held = path.join(first, file.path);
  const bytes = await readFile(held);
  await rm(held);
  await writeFile(held, Buffer.alloc(bytes.byteLength, 0x21));
  expect(await artifactFilesHeld(first, manifest)).not.toContain(file.path);
  expect(
    await adoptReleaseArtifact({
      ...node(true),
      artifactRoot: described,
      releaseRoot: second,
      heldRoot: first,
    }),
  ).toMatchObject({ status: 'refused', reason: 'held-file-changed' });
});

test('the release a node holds files in is the one its link names, and never the one being delivered', async () => {
  const root = await tempRoot('devkit-held-release-');
  const runtimeRoot = path.join(root, 'runtime');
  expect(await releaseHeldByNode(runtimeRoot, 'b'.repeat(40))).toBeNull();
  const serving = path.join(runtimeRoot, 'releases', 'c'.repeat(40));
  await mkdir(serving, { recursive: true });
  await symlink(serving, path.join(runtimeRoot, 'current'));
  expect(await releaseHeldByNode(runtimeRoot, 'b'.repeat(40))).toEndWith('c'.repeat(40));
  expect(await releaseHeldByNode(runtimeRoot, 'c'.repeat(40))).toBeNull();
});
