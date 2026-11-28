import { expect, spyOn, test } from 'bun:test';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { collectDependencyContent } from '../src/engine/dependency-content-store.ts';
import { scheduleReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  pruneReleaseServingInventories,
  publishReleaseServingInventories,
  releaseServingInventoryPath,
} from '../src/engine/release-inventory-evidence.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { createReleaseFixture } from './project-fixture.ts';

const temp = temporaryRoots();
const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  );

/*
 * Maintenance removes what it can prove is not needed. The proof is a read, and a read that
 * fails is not the proof: an index of a release it could not inspect, a reference to a release
 * root it could not stat, evidence it could not read, and a durable plan it could not parse are
 * all kept, and the cause is named. A directory where a file belongs fails the read for root
 * and non-root alike.
 */

test('an inventory index is dropped for a release that is gone and kept for one that cannot be inspected', async () => {
  const runtimeRoot = await temp('devkit-inventory-runtime-');
  const releasesRoot = await temp('devkit-inventory-releases-');
  const shas = {
    gone: '1'.repeat(40),
    unreadable: '2'.repeat(40),
    serving: '3'.repeat(40),
    other: '4'.repeat(40),
    file: '5'.repeat(40),
  };
  const indexDirectory = path.dirname(
    releaseServingInventoryPath(runtimeRoot, shas.gone),
  );
  await mkdir(indexDirectory, { recursive: true });
  for (const sha of Object.values(shas))
    await writeFile(releaseServingInventoryPath(runtimeRoot, sha), '{}');
  /* The identity of an unreadable release is a directory where its file belongs. */
  await mkdir(path.join(releasesRoot, shas.unreadable, '.release.json'), {
    recursive: true,
  });
  await mkdir(path.join(releasesRoot, shas.serving), { recursive: true });
  await writeFile(
    path.join(releasesRoot, shas.serving, '.release.json'),
    JSON.stringify({ sha: shas.serving }),
  );
  await mkdir(path.join(releasesRoot, shas.other), { recursive: true });
  await writeFile(
    path.join(releasesRoot, shas.other, '.release.json'),
    JSON.stringify({ sha: shas.gone }),
  );
  await writeFile(path.join(releasesRoot, shas.file), 'a file where a release belongs');

  const complaints = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const removed = await pruneReleaseServingInventories({ runtimeRoot, releasesRoot });
    expect(removed).toBe(3);
    expect(await exists(releaseServingInventoryPath(runtimeRoot, shas.gone))).toBe(false);
    expect(await exists(releaseServingInventoryPath(runtimeRoot, shas.other))).toBe(
      false,
    );
    expect(await exists(releaseServingInventoryPath(runtimeRoot, shas.file))).toBe(false);
    expect(await exists(releaseServingInventoryPath(runtimeRoot, shas.serving))).toBe(
      true,
    );
    expect(await exists(releaseServingInventoryPath(runtimeRoot, shas.unreadable))).toBe(
      true,
    );
    expect(complaints.mock.calls.map((call) => String(call[0]))).toEqual([
      `release-inventory-unavailable: ${shas.unreadable} cannot be inspected, its index is kept`,
    ]);
  } finally {
    complaints.mockRestore();
  }
});

test('publishing an inventory neither writes nor deletes the index of a release it cannot inspect', async () => {
  const runtimeRoot = await temp('devkit-inventory-publish-');
  const releasesRoot = await temp('devkit-inventory-publish-releases-');
  const sha = '6'.repeat(40);
  await mkdir(path.join(releasesRoot, sha, '.release.json'), { recursive: true });
  const index = releaseServingInventoryPath(runtimeRoot, sha);
  await mkdir(path.dirname(index), { recursive: true });
  await writeFile(index, '{"previous":true}');
  const complaints = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await publishReleaseServingInventories({
      runtimeRoot,
      releasesRoot,
      sourceIntentSha: 'a'.repeat(40),
      observedAt: '2026-10-01T00:00:00.000Z',
      inventories: [
        {
          artifactId: sha,
          status: 'measured',
          bytes: 1,
          digest: 'b'.repeat(64),
          logicalBytes: 1,
          exclusiveBytes: 1,
          sharedBytes: 0,
          entries: 1,
          source: 'measured',
        },
      ],
    });
  } finally {
    complaints.mockRestore();
  }
  expect(await Bun.file(index).text()).toBe('{"previous":true}');
});

test('a content-store reference is released with its release root and kept when the root cannot be inspected', async () => {
  const stateRoot = await temp('devkit-dependency-store-');
  const releasesRoot = await temp('devkit-dependency-releases-');
  const refs = path.join(stateRoot, 'dependency-content', 'v1', 'refs');
  await mkdir(refs, { recursive: true });
  const kept = '7'.repeat(40);
  const dropped = '8'.repeat(40);
  await writeFile(path.join(refs, `${kept}.json.gz`), '{}');
  await writeFile(path.join(refs, `${dropped}.json.gz`), '{}');
  await mkdir(path.join(releasesRoot, kept));

  const collected = await collectDependencyContent({ stateRoot, releasesRoot });
  expect(collected.removedRefs).toBe(1);
  expect(await exists(path.join(refs, `${kept}.json.gz`))).toBe(true);
  expect(await exists(path.join(refs, `${dropped}.json.gz`))).toBe(false);

  /* A releases root that is a file: no release can be stat'ed below it, so no reference is released. */
  const brokenReleases = path.join(await temp('devkit-dependency-broken-'), 'releases');
  await writeFile(brokenReleases, 'a file where the releases belong');
  await expect(
    collectDependencyContent({ stateRoot, releasesRoot: brokenReleases }),
  ).rejects.toMatchObject({ code: 'ENOTDIR' });
  expect(await exists(path.join(refs, `${kept}.json.gz`))).toBe(true);

  /* A store with a listing that cannot be read has not been collected, and says so. */
  const brokenStore = await temp('devkit-dependency-broken-store-');
  await mkdir(path.join(brokenStore, 'dependency-content', 'v1'), { recursive: true });
  await writeFile(path.join(brokenStore, 'dependency-content', 'v1', 'objects'), 'x');
  await expect(
    collectDependencyContent({ stateRoot: brokenStore, releasesRoot }),
  ).rejects.toMatchObject({ code: 'ENOTDIR' });
  /* And one that was never made has nothing to collect. */
  expect(
    await collectDependencyContent({
      stateRoot: await temp('devkit-dependency-empty-'),
      releasesRoot,
    }),
  ).toEqual({
    removedObjects: 0,
    removedRefs: 0,
    removedEvidence: 0,
    retainedObjects: 0,
  });
});

test('a garbage-collection intent that cannot be read is not "no request"', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(path.dirname(layout.gcIntentPath), { recursive: true });
  await mkdir(layout.gcIntentPath);
  await expect(scheduleReleaseGc(fixture.options)).rejects.toMatchObject({
    message: expect.stringContaining('release-gc-intent-unreadable'),
    cause: expect.objectContaining({ code: 'EISDIR' }),
  });
}, 120_000);

test('a garbage-collection intent that does not parse is refused too, not replaced', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(path.dirname(layout.gcIntentPath), { recursive: true });
  await writeFile(layout.gcIntentPath, '{ a plan that was being written');
  await expect(scheduleReleaseGc(fixture.options)).rejects.toThrow(
    'release-gc-intent-unreadable',
  );
  expect(await Bun.file(layout.gcIntentPath).text()).toBe(
    '{ a plan that was being written',
  );
}, 120_000);

test('evidence whose resolution cannot be read is kept by cleanup, and evidence that is plainly unpinned is not', async () => {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  const layout = createReleaseLayout(fixture.options);
  await mkdir(layout.attemptsRoot, { recursive: true });
  const unreadable = path.join(layout.attemptsRoot, 'attempt-unreadable.json');
  await mkdir(unreadable);
  const unpinned = path.join(layout.attemptsRoot, 'attempt-unpinned.json');
  await writeFile(unpinned, '{"nothing":"that pins"}');
  const longAgo = new Date('2026-01-01T00:00:00.000Z');
  await utimes(unreadable, longAgo, longAgo);
  await utimes(unpinned, longAgo, longAgo);
  const complaints = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await cleanupReleases(fixture.options);
    expect(complaints.mock.calls.map((call) => String(call[0]))).toContain(
      `cleanup-evidence-unreadable: ${unreadable}`,
    );
  } finally {
    complaints.mockRestore();
  }
  /* The control: the evidence with nothing that pins it went, so the other one was kept for its own reason. */
  expect(await exists(unpinned)).toBe(false);
  expect(await exists(unreadable)).toBe(true);
}, 120_000);

test('a garbage-collection intent that does not parse is refused too, not replaced', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(path.dirname(layout.gcIntentPath), { recursive: true });
  await writeFile(layout.gcIntentPath, '{ a plan that was being written');
  await expect(scheduleReleaseGc(fixture.options)).rejects.toThrow(
    'release-gc-intent-unreadable',
  );
  expect(await Bun.file(layout.gcIntentPath).text()).toBe(
    '{ a plan that was being written',
  );
}, 120_000);
