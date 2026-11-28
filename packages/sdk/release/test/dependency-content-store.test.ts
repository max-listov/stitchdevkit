import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  collectDependencyContent,
  materializeDependencyContent,
} from '../src/engine/dependency-content-store.ts';
import { measureReleaseTree } from '../src/engine/release-retention-inventory.ts';

const tempRoot = temporaryRoots();

async function release(root: string, sha: string, contents: string): Promise<string> {
  const target = path.join(root, 'releases', sha, 'node_modules/pkg/index.js');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return target;
}

describe('dependency content store', () => {
  test('names the exact boundary that refuses an otherwise identical reuse identity', async () => {
    const root = await tempRoot('devkit-dependency-boundary-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const shaA = 'd'.repeat(40);
    const shaB = 'e'.repeat(40);
    await release(root, shaA, 'stable dependency');
    await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaA),
      stateRoot,
      releaseSha: shaA,
      roots: ['node_modules'],
      reuse: { prepareCacheKey: '1'.repeat(64), runnerSha256: '2'.repeat(64) },
    });
    await release(root, shaB, 'stable dependency');
    await writeFile(
      path.join(releasesRoot, shaB, 'node_modules/pkg/generated.js'),
      'generated\n',
    );
    const refused = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaB),
      stateRoot,
      releaseSha: shaB,
      roots: ['node_modules'],
      reuse: { prepareCacheKey: '1'.repeat(64), runnerSha256: '2'.repeat(64) },
    });
    expect(refused).toMatchObject({
      proof: 'measured',
      reuseDecision: 'boundary-mismatch',
      reuseRefusal: {
        code: 'boundary-mismatch',
        path: 'node_modules/pkg',
        reason: 'directory children differ from the durable proof',
      },
    });
  });

  test('reuses exact preparation evidence without reading dependency bytes again', async () => {
    const root = await tempRoot('devkit-dependency-store-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const shaA = '1'.repeat(40);
    const shaB = '2'.repeat(40);
    const fileA = await release(root, shaA, 'stable dependency');
    const fileB = await release(root, shaB, 'stable dependency');
    const reuse = {
      prepareCacheKey: '3'.repeat(64),
      runnerSha256: '4'.repeat(64),
    };

    const measured = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaA),
      stateRoot,
      releaseSha: shaA,
      roots: ['node_modules'],
      reuse,
    });
    const reused = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaB),
      stateRoot,
      releaseSha: shaB,
      roots: ['node_modules'],
      reuse,
    });

    expect(measured.proof).toBe('measured');
    expect(reused).toMatchObject({
      proof: 'reused',
      objectsCreated: 0,
      objectsReused: 1,
    });
    const [identityA, identityB] = await Promise.all([stat(fileA), stat(fileB)]);
    expect(`${identityA.dev}:${identityA.ino}`).toBe(`${identityB.dev}:${identityB.ino}`);

    const shaC = '5'.repeat(40);
    await release(root, shaC, 'changed dependency');
    const invalidated = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaC),
      stateRoot,
      releaseSha: shaC,
      roots: ['node_modules'],
      reuse: { ...reuse, prepareCacheKey: '6'.repeat(64) },
    });
    expect(invalidated.proof).toBe('measured');
    expect(invalidated.entries[0]?.contentSha256).not.toBe(
      measured.entries[0]?.contentSha256,
    );

    const shaD = '7'.repeat(40);
    await release(root, shaD, 'stable dependency');
    const objectId = measured.entries[0]?.objectId;
    if (!objectId) throw new Error('measured dependency object is missing');
    await rm(
      path.join(
        stateRoot,
        'dependency-content/v1/objects',
        objectId.slice(0, 2),
        objectId,
      ),
    );
    const missingObject = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaD),
      stateRoot,
      releaseSha: shaD,
      roots: ['node_modules'],
      reuse,
    });
    expect(missingObject.proof).toBe('measured');
  });

  test('keeps production-shaped full cold sealing inside its declared budget', async () => {
    const root = await tempRoot('devkit-dependency-scale-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const shaA = '8'.repeat(40);
    const shaB = '9'.repeat(40);
    for (const sha of [shaA, shaB]) {
      for (let directory = 0; directory < 20; directory += 1) {
        const target = path.join(
          releasesRoot,
          sha,
          'node_modules',
          `package-${directory}`,
        );
        await mkdir(target, { recursive: true });
        await Promise.all(
          Array.from({ length: 1_000 }, (_, entry) =>
            writeFile(path.join(target, `${entry}.js`), `export default ${entry};\n`),
          ),
        );
      }
    }
    const reuse = {
      prepareCacheKey: 'a'.repeat(64),
      runnerSha256: 'b'.repeat(64),
    };
    const measured = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaA),
      stateRoot,
      releaseSha: shaA,
      roots: ['node_modules'],
      reuse,
    });
    const reused = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaB),
      stateRoot,
      releaseSha: shaB,
      roots: ['node_modules'],
      reuse,
    });
    expect(measured.entries).toHaveLength(20_000);
    expect(measured.proofDurationMs).toBeLessThan(300_000);
    expect(measured.operations.map((operation) => operation.id)).toEqual([
      'topology-walk',
      'content-hashing',
      'object-publication',
      'manifest-publication',
    ]);
    expect(reused).toMatchObject({ proof: 'reused', objectsCreated: 0 });
    expect(reused.proofDurationMs).toBeLessThan(60_000);
    /*
     * What reuse saves is the writing, and `objectsCreated: 0` above is the whole
     * of that claim: the walk and the hashing happen either way, which this test
     * checked by asserting the operation list and finding it unchanged. A second
     * assertion that the reused run took fewer milliseconds than the measured one
     * added nothing about this code and a great deal about the machine — the gate
     * now runs its files in parallel, and 3521 against 3505 ms reddened a run in
     * which nothing was wrong. Two durations taken under different load are not
     * neighbours, so they are not compared here.
     */
    expect(reused.operations.map((operation) => operation.id)).toEqual(
      measured.operations.map((operation) => operation.id),
    );

    const shaC = 'c'.repeat(40);
    for (let directory = 0; directory < 20; directory += 1) {
      const source = path.join(
        releasesRoot,
        shaA,
        'node_modules',
        `package-${directory}`,
      );
      const target = path.join(
        releasesRoot,
        shaC,
        'node_modules',
        `package-${directory}`,
      );
      await mkdir(target, { recursive: true });
      await Promise.all(
        Array.from({ length: 1_000 }, async (_, entry) =>
          writeFile(
            path.join(target, `${entry}.js`),
            await readFile(path.join(source, `${entry}.js`)),
          ),
        ),
      );
    }
    const changedRunner = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaC),
      stateRoot,
      releaseSha: shaC,
      roots: ['node_modules'],
      reuse: { ...reuse, runnerSha256: 'd'.repeat(64) },
    });
    expect(changedRunner).toMatchObject({
      proof: 'measured',
      reuseDecision: 'evidence-missing',
    });
    expect(changedRunner.proofDurationMs).toBeLessThan(300_000);
  }, 120_000);

  test('shares immutable dependency inodes and retains rollback bytes until the last root leaves', async () => {
    const root = await tempRoot('devkit-dependency-store-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const fileA = await release(root, shaA, 'shared dependency');
    const fileB = await release(root, shaB, 'shared dependency');
    const first = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaA),
      stateRoot,
      releaseSha: shaA,
      roots: ['node_modules'],
    });
    const second = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaB),
      stateRoot,
      releaseSha: shaB,
      roots: ['node_modules'],
    });
    expect(first).toMatchObject({ objectsCreated: 1, objectsReused: 0 });
    expect(second).toMatchObject({ objectsCreated: 0, objectsReused: 1 });
    const [identityA, identityB] = await Promise.all([stat(fileA), stat(fileB)]);
    expect(`${identityA.dev}:${identityA.ino}`).toBe(`${identityB.dev}:${identityB.ino}`);
    const inventory = await measureReleaseTree(path.join(releasesRoot, shaB));
    expect(inventory).toMatchObject({ exclusiveBytes: 0 });
    expect(inventory.sharedBytes).toBe(Buffer.byteLength('shared dependency'));

    await rm(path.join(releasesRoot, shaA), { recursive: true });
    expect(await collectDependencyContent({ stateRoot, releasesRoot })).toMatchObject({
      removedObjects: 0,
      removedRefs: 1,
      retainedObjects: 1,
    });
    expect(await readFile(fileB, 'utf8')).toBe('shared dependency');

    await rm(path.join(releasesRoot, shaB), { recursive: true });
    expect(await collectDependencyContent({ stateRoot, releasesRoot })).toMatchObject({
      removedObjects: 1,
      removedRefs: 1,
      retainedObjects: 0,
    });
  });

  test('publishes changed bytes separately', async () => {
    const root = await tempRoot('devkit-dependency-store-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const shaA = 'c'.repeat(40);
    const shaB = 'd'.repeat(40);
    await release(root, shaA, 'first');
    await release(root, shaB, 'other');
    const first = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaA),
      stateRoot,
      releaseSha: shaA,
      roots: ['node_modules'],
    });
    const second = await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, shaB),
      stateRoot,
      releaseSha: shaB,
      roots: ['node_modules'],
    });
    expect(first.entries[0]?.objectId).not.toBe(second.entries[0]?.objectId);
  });

  test('classifies absolute and relative symlinks by release-root containment', async () => {
    const root = await tempRoot('devkit-dependency-store-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');

    const containedSha = 'e'.repeat(40);
    const containedRelease = path.join(releasesRoot, containedSha);
    const dependencyRoot = path.join(containedRelease, 'node_modules');
    await mkdir(path.join(dependencyRoot, 'bin'), { recursive: true });
    await writeFile(path.join(dependencyRoot, 'bin/tool.js'), 'tool');
    await symlink('../bin/tool.js', path.join(dependencyRoot, 'relative-tool'));
    await symlink(
      path.join(dependencyRoot, 'bin/tool.js'),
      path.join(dependencyRoot, 'absolute-tool'),
    );
    const contained = await materializeDependencyContent({
      releaseRoot: containedRelease,
      stateRoot,
      releaseSha: containedSha,
      roots: ['node_modules'],
    });
    expect(contained.entries.map((entry) => entry.path)).toEqual([
      'node_modules/bin/tool.js',
    ]);

    const escapedSha = 'f'.repeat(40);
    const escapedRelease = path.join(releasesRoot, escapedSha);
    const escapedRoot = path.join(escapedRelease, 'node_modules');
    const outside = path.join(root, 'outside');
    await mkdir(escapedRoot, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(escapedRoot, 'absolute-escape'));
    await expect(
      materializeDependencyContent({
        releaseRoot: escapedRelease,
        stateRoot,
        releaseSha: escapedSha,
        roots: ['node_modules'],
      }),
    ).rejects.toThrow('dependency-content-symlink-escapes-release');

    await rm(path.join(escapedRoot, 'absolute-escape'));
    await symlink('../../../outside', path.join(escapedRoot, 'relative-escape'));
    await expect(
      materializeDependencyContent({
        releaseRoot: escapedRelease,
        stateRoot,
        releaseSha: escapedSha,
        roots: ['node_modules'],
      }),
    ).rejects.toThrow('dependency-content-symlink-escapes-release');
  });

  test('accepts the Bun 1.3.14 old_modules absolute-link layout without following it', async () => {
    const root = await tempRoot('devkit-dependency-store-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const sha = '9'.repeat(40);
    const releaseRoot = path.join(releasesRoot, sha);
    const staleCache = path.join(
      releaseRoot,
      'node_modules/.old_modules-fixture/.bun-cache/@ai-sdk/gateway',
    );
    const versioned = path.join(staleCache, 'gateway@4.0.62@@@1');
    const spelled = path.join(staleCache, '4.0.62@@@1');
    await mkdir(versioned, { recursive: true });
    await writeFile(path.join(versioned, 'index.js'), 'gateway');
    await symlink(versioned, spelled);

    const manifest = await materializeDependencyContent({
      releaseRoot,
      stateRoot,
      releaseSha: sha,
      roots: ['node_modules'],
    });

    expect(manifest.entries.map((entry) => entry.path)).toEqual([
      'node_modules/.old_modules-fixture/.bun-cache/@ai-sdk/gateway/gateway@4.0.62@@@1/index.js',
    ]);
    expect(await stat(path.join(versioned, 'index.js'))).toBeDefined();
  });
});

/**
 * A manifest is a ledger of a whole dependency tree, and nothing ever collected it.
 *
 * `collectDependencyContent` walked `refs` and `objects`; `evidence` appeared in it
 * nowhere, so no manifest written under a reuse identity had ever been removed —
 * measured on a production node as 61 manifests holding 7.3 GB, the oldest three
 * weeks older than any release still on the machine, on a disk with 3 GB free. The
 * same object was also written twice, byte for byte, and stored as indented JSON.
 */
describe('the manifests a dependency store keeps', () => {
  async function stored(stateRoot: string, kind: 'refs' | 'evidence'): Promise<string[]> {
    const directory = path.join(stateRoot, 'dependency-content', 'v1', kind);
    return (await readdir(directory).catch(() => [])).filter((name) =>
      name.includes('.json'),
    );
  }

  async function materialize(root: string, sha: string, contents: string) {
    await release(root, sha, contents);
    return await materializeDependencyContent({
      releaseRoot: path.join(root, 'releases', sha),
      stateRoot: path.join(root, 'state'),
      releaseSha: sha,
      roots: ['node_modules'],
      reuse: { prepareCacheKey: '7'.repeat(64), runnerSha256: '8'.repeat(64) },
    });
  }

  test('the reuse index is the same inode as the ref, not a second copy', async () => {
    const root = await tempRoot('devkit-dependency-manifest-');
    const stateRoot = path.join(root, 'state');
    const sha = 'c'.repeat(40);

    await materialize(root, sha, 'shared dependency');

    const [refName] = await stored(stateRoot, 'refs');
    const [evidenceName] = await stored(stateRoot, 'evidence');
    if (!refName || !evidenceName) throw new Error('the store published no manifest');
    const layout = path.join(stateRoot, 'dependency-content', 'v1');
    const [ref, evidence] = await Promise.all([
      stat(path.join(layout, 'refs', refName)),
      stat(path.join(layout, 'evidence', evidenceName)),
    ]);

    expect(`${ref.dev}:${ref.ino}`).toBe(`${evidence.dev}:${evidence.ino}`);
    expect(ref.nlink).toBe(2);
  });

  test('the manifest is stored compressed, and reads back as itself', async () => {
    const root = await tempRoot('devkit-dependency-manifest-');
    const stateRoot = path.join(root, 'state');
    const sha = 'c'.repeat(40);

    const manifest = await materialize(root, sha, 'shared dependency');

    const [refName] = await stored(stateRoot, 'refs');
    expect(refName).toBe(`${sha}.json.gz`);
    const bytes = await readFile(
      path.join(stateRoot, 'dependency-content', 'v1', 'refs', `${sha}.json.gz`),
    );
    /* Gzip, and the same document: the storage form is the only thing that changed. */
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    expect(JSON.parse(gunzipSync(bytes).toString('utf8'))).toMatchObject({
      releaseSha: sha,
      schema: manifest.schema,
    });
  });

  test('a manifest whose release is gone is collected; a live one is not', async () => {
    const root = await tempRoot('devkit-dependency-manifest-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const dead = 'a'.repeat(40);
    const live = 'b'.repeat(40);
    await materialize(root, dead, 'first dependency');
    /* A second identity, so the two releases do not share one reuse index entry. */
    await release(root, live, 'second dependency');
    await materializeDependencyContent({
      releaseRoot: path.join(releasesRoot, live),
      stateRoot,
      releaseSha: live,
      roots: ['node_modules'],
      reuse: { prepareCacheKey: '9'.repeat(64), runnerSha256: '8'.repeat(64) },
    });
    expect(await stored(stateRoot, 'evidence')).toHaveLength(2);

    await rm(path.join(releasesRoot, dead), { recursive: true });
    const collected = await collectDependencyContent({ stateRoot, releasesRoot });

    expect(collected).toMatchObject({ removedRefs: 1, removedEvidence: 1 });
    /* The one that is left belongs to the release that is left. */
    expect(await stored(stateRoot, 'refs')).toEqual([`${live}.json.gz`]);
    expect(await stored(stateRoot, 'evidence')).toHaveLength(1);
    /* And never more manifests than releases, which is what ran away on the node. */
    expect((await stored(stateRoot, 'evidence')).length).toBeLessThanOrEqual(
      (await readdir(releasesRoot)).length,
    );
  });

  test('an uncompressed manifest of an earlier store form is not read', async () => {
    const root = await tempRoot('devkit-dependency-manifest-');
    const stateRoot = path.join(root, 'state');
    const releasesRoot = path.join(root, 'releases');
    const sha = 'd'.repeat(40);
    const manifest = await materialize(root, sha, 'shared dependency');
    const layout = path.join(stateRoot, 'dependency-content', 'v1');
    const [evidenceName] = await stored(stateRoot, 'evidence');
    if (!evidenceName) throw new Error('the store published no reuse index');
    const request = {
      releaseRoot: path.join(releasesRoot, sha),
      stateRoot,
      releaseSha: sha,
      roots: ['node_modules'],
      reuse: { prepareCacheKey: '7'.repeat(64), runnerSha256: '8'.repeat(64) },
    };

    /* Positive control: the compressed manifest in place is the proof that reuses. */
    expect(await materializeDependencyContent(request)).toMatchObject({
      proof: 'reused',
      reuseDecision: 'reused',
    });

    /* The same proof under the name an earlier store form wrote: independent inode, uncompressed. */
    const unread = path.join(
      layout,
      'evidence',
      evidenceName.replace('.json.gz', '.json'),
    );
    await rm(path.join(layout, 'evidence', evidenceName));
    await writeFile(unread, `${JSON.stringify(manifest, null, 2)}\n`);

    /* Nothing reads it: the tree is measured again, and that pass publishes the compressed form. */
    expect(await materializeDependencyContent(request)).toMatchObject({
      proof: 'measured',
      reuseDecision: 'evidence-missing',
    });
    expect((await stored(stateRoot, 'evidence')).sort()).toEqual(
      [evidenceName, path.basename(unread)].sort(),
    );
  });
});
