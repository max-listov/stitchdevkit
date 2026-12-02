import { describe, expect, test } from 'bun:test';
import { mkdir, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CanonicalJsonError } from 'stitchkit/primitives';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { copyOutputPreservingInternalSymlinks } from '../src/artifact/artifact-symlinks.ts';
import { gatedOutputsDigest } from '../src/artifact/gated-outputs.ts';
import {
  artifactFilesHeld,
  computeArtifactIdentity,
  PortableArtifactSchema,
  packPortableArtifact,
  portableArtifactContentDigest,
} from '../src/artifact/hermetic-artifact.ts';
import {
  PORTABLE_ARTIFACT_MAX_FILES,
  PortableArtifactFileLimitError,
} from '../src/artifact/portable-artifact-limits.ts';
import { verifyPortableArtifact } from '../src/artifact/portable-artifact-verification.ts';
import { collectFiles } from '../src/build/hermetic-build.ts';
import { refusalCode } from '../src/engine/refusal-code.ts';
import {
  adoptReleaseArtifact,
  packReleaseArtifact,
} from '../src/engine/release-artifact.ts';
import {
  canonicalDigestForRelease,
  canonicalJsonForRelease,
  ReleaseCanonicalJsonRefusal,
  wrapReleaseCanonicalJsonError,
} from '../src/release/canonical-json-refusal.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { TRANSPORT_ARTIFACT_DIRECTORY } from '../src/transports/artifact-channel.ts';
import {
  deliverArtifactLocally,
  planArtifactDelivery,
} from '../src/transports/artifact-delivery.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'a'.repeat(40),
    buildInputFingerprints: { lockfile: 'f'.repeat(64) },
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

async function populateFiles(
  baseDirectory: string,
  count: number,
  shardSize = 1_000,
): Promise<void> {
  await mkdir(baseDirectory, { recursive: true });
  const shards = Math.ceil(count / shardSize);
  const shardDirs: string[] = [];
  for (let shard = 0; shard < shards; shard += 1) {
    const dir = path.join(baseDirectory, `s${String(shard).padStart(3, '0')}`);
    shardDirs.push(dir);
  }
  await Promise.all(shardDirs.map((dir) => mkdir(dir, { recursive: true })));
  const batchSize = 512;
  let pending: Promise<unknown>[] = [];
  for (let index = 0; index < count; index += 1) {
    const shard = Math.floor(index / shardSize);
    const file = path.join(
      shardDirs[shard] ?? baseDirectory,
      `f${String(index).padStart(6, '0')}.js`,
    );
    pending.push(writeFile(file, ''));
    if (pending.length >= batchSize) {
      await Promise.all(pending);
      pending = [];
    }
  }
  if (pending.length > 0) await Promise.all(pending);
}

describe('portable artifact file count limit', () => {
  test('150k files in outputs fails before hashing with count and top outputs', async () => {
    const root = await tempRoot('devkit-artifact-150k-');
    await populateFiles(path.join(root, 'node_modules'), 149_990);
    await populateFiles(path.join(root, 'dist'), 10);

    let collectError: unknown;
    try {
      await collectFiles(root, '', {
        maxFiles: PORTABLE_ARTIFACT_MAX_FILES,
        outputs: ['dist', 'node_modules'],
      });
    } catch (error) {
      collectError = error;
    }
    if (!(collectError instanceof PortableArtifactFileLimitError)) {
      throw new Error(
        `Expected PortableArtifactFileLimitError, got ${String(collectError)}`,
      );
    }
    const collectMessage = collectError.message;
    expect(refusalCode(collectMessage)).toBe('portable-artifact-too-many-files');
    expect(collectMessage).toContain('150000');
    expect(collectMessage).toContain(String(PORTABLE_ARTIFACT_MAX_FILES));
    expect(collectMessage).toContain('node_modules=149990');
    expect(collectMessage).toContain('dist=10');
    expect(collectMessage).not.toContain('Value has more nodes than maxNodes');

    let packError: unknown;
    try {
      await packPortableArtifact({
        artifactRoot: root,
        identity,
        outputs: ['dist', 'node_modules'],
      });
    } catch (error) {
      packError = error;
    }
    if (!(packError instanceof PortableArtifactFileLimitError)) {
      throw new Error(
        `Expected PortableArtifactFileLimitError, got ${String(packError)}`,
      );
    }
    expect(packError.message).toContain('node_modules=149990');
    expect(packError.message).not.toContain('Value has more nodes than maxNodes');

    let gatedError: unknown;
    try {
      await gatedOutputsDigest(root, ['dist', 'node_modules']);
    } catch (error) {
      gatedError = error;
    }
    if (!(gatedError instanceof PortableArtifactFileLimitError)) {
      throw new Error(
        `Expected PortableArtifactFileLimitError, got ${String(gatedError)}`,
      );
    }
    expect(gatedError.message).toContain('150000');
    expect(gatedError.message).toContain('node_modules=149990');
    expect(gatedError.message).toContain('dist=10');
    expect(gatedError.message).not.toContain('Value has more nodes than maxNodes');
  }, 60_000);
});

describe('CanonicalJsonError context on release stages', () => {
  test('wraps CanonicalJsonError with refusal code, subject and stage', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let index = 0; index < 120; index += 1) deep = { nested: deep };

    let thrown: unknown;
    try {
      canonicalJsonForRelease(deep, { subject: 'release-plan', stage: 'artifact' });
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof ReleaseCanonicalJsonRefusal)) {
      throw new Error(`Expected ReleaseCanonicalJsonRefusal, got ${String(thrown)}`);
    }
    expect(thrown.message).toContain('release-canonical-json-limit:');
    expect(thrown.message).toContain('release-plan');
    expect(thrown.message).toContain('in stage artifact');
    expect(thrown.message).toContain('depth');

    let digestThrown: unknown;
    try {
      canonicalDigestForRelease(deep, { subject: 'portable-artifact file list' });
    } catch (error) {
      digestThrown = error;
    }
    const staged = wrapReleaseCanonicalJsonError(digestThrown, { stage: 'prepare' });
    if (!(staged instanceof ReleaseCanonicalJsonRefusal)) {
      throw new Error(`Expected ReleaseCanonicalJsonRefusal, got ${String(staged)}`);
    }
    expect(staged.message).toContain('portable-artifact file list');
    expect(staged.message).toContain('in stage prepare');

    const rawWrapped = wrapReleaseCanonicalJsonError(new CanonicalJsonError('nodes'), {
      stage: 'activate',
    });
    if (!(rawWrapped instanceof ReleaseCanonicalJsonRefusal)) {
      throw new Error(`Expected ReleaseCanonicalJsonRefusal, got ${String(rawWrapped)}`);
    }
    expect(rawWrapped.message).toContain('in stage activate');

    const failed = failedReleaseResult({
      command: 'deploy',
      sha: 'a'.repeat(40),
      transport: 'direct',
      startedAt: new Date('2026-12-01T00:00:00.000Z'),
      error: new CanonicalJsonError('nodes'),
    });
    expect(refusalCode(failed.failure?.detail ?? '')).toBe(
      'release-canonical-json-limit',
    );
    expect(failed.failure?.detail).toContain('in stage deploy');
  });
});

describe('Next standalone on Bun isolated install in portable artifacts', () => {
  test('packs, delivers, verifies and starts with internal relative symlinks preserved', async () => {
    const root = await tempRoot('devkit-next-isolated-');
    const producerRoot = path.join(root, 'producer');
    const standalone = path.join(producerRoot, '.next/standalone');
    const bunStore = path.join(standalone, 'node_modules/.bun');
    const nextPkg = path.join(bunStore, 'next@15.0.0/node_modules/next');
    const swcPkg = path.join(bunStore, '@swc+helpers@0.5.0/node_modules/@swc/helpers');
    await mkdir(nextPkg, { recursive: true });
    await mkdir(swcPkg, { recursive: true });
    await mkdir(path.join(bunStore, 'next@15.0.0/node_modules/@swc'), {
      recursive: true,
    });

    await writeFile(
      path.join(swcPkg, 'package.json'),
      JSON.stringify({ name: '@swc/helpers', main: 'index.js' }),
    );
    await writeFile(
      path.join(swcPkg, 'index.js'),
      'export const helperTag = "swc-isolated-ok";\n',
    );
    await writeFile(
      path.join(nextPkg, 'package.json'),
      JSON.stringify({ name: 'next', main: 'index.js' }),
    );
    /*
     * Resolves `@swc/helpers` from `next`'s own `.bun/next@15.0.0/node_modules/@swc/helpers`
     * sibling. Dereferencing the top-level symlink breaks this resolution.
     */
    await writeFile(
      path.join(nextPkg, 'index.js'),
      'import { helperTag } from "@swc/helpers";\nexport function startStandalone() { return "next-ready:" + helperTag; }\n',
    );
    await writeFile(
      path.join(standalone, 'server.js'),
      'import { startStandalone } from "next";\nconsole.log(startStandalone());\n',
    );
    await symlink(
      '.bun/next@15.0.0/node_modules/next',
      path.join(standalone, 'node_modules/next'),
    );
    await symlink(
      '../../../@swc+helpers@0.5.0/node_modules/@swc/helpers',
      path.join(bunStore, 'next@15.0.0/node_modules/@swc/helpers'),
    );

    const fixture = await createReleaseFixture();
    const gates = await executedGatesFor({
      project: fixture.project,
      releaseRoot: producerRoot,
      outputs: ['.next/standalone'],
    });
    const transportArtifactRoot = path.join(root, 'transport');
    const stagedArtifact = path.join(transportArtifactRoot, TRANSPORT_ARTIFACT_DIRECTORY);
    const manifest = await packReleaseArtifact({
      identity,
      artifactRoot: stagedArtifact,
      buildInputFingerprints: { lockfile: 'f'.repeat(64) },
      gates,
    });
    expect(manifest.symlinks).toEqual([
      {
        path: '.next/standalone/node_modules/.bun/next@15.0.0/node_modules/@swc/helpers',
        target: '../../../@swc+helpers@0.5.0/node_modules/@swc/helpers',
      },
      {
        path: '.next/standalone/node_modules/next',
        target: '.bun/next@15.0.0/node_modules/next',
      },
    ]);

    const nodeStaging = path.join(root, 'node-staging');
    const runtimeRoot = path.join(root, 'runtime');
    const delivery = await deliverArtifactLocally({
      artifactRoot: transportArtifactRoot,
      stagingRoot: nodeStaging,
      runtimeRoot,
    });
    expect(delivery.travel).toContain('.next/standalone/node_modules/next');
    expect(
      planArtifactDelivery(manifest, {
        release: 'a'.repeat(40),
        held: await artifactFilesHeld(stagedArtifact, manifest),
      }).travel,
    ).toEqual([]);

    const adoptedRoot = path.join(root, 'adopted-release');
    const adoption = await adoptReleaseArtifact({
      artifactRoot: path.join(nodeStaging, TRANSPORT_ARTIFACT_DIRECTORY),
      releaseRoot: adoptedRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
      expectedBuildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });
    expect(adoption.status).toBe('adopted');
    expect(
      await readlink(path.join(adoptedRoot, '.next/standalone/node_modules/next')),
    ).toBe('.bun/next@15.0.0/node_modules/next');

    const started = await runProcess(
      [process.execPath, path.join(adoptedRoot, '.next/standalone/server.js')],
      adoptedRoot,
    );
    expect(started.exitCode).toBe(0);
    expect(started.stdout.trim()).toBe('next-ready:swc-isolated-ok');
  });

  test('refuses symlinks escaping declared outputs with build-in-place guidance', async () => {
    const root = await tempRoot('devkit-symlink-escape-');
    await mkdir(path.join(root, '.next/standalone/node_modules'), { recursive: true });
    await mkdir(path.join(root, 'node_modules/.bun/pkg'), { recursive: true });
    await writeFile(
      path.join(root, 'node_modules/.bun/pkg/index.js'),
      'export default 1;\n',
    );
    await writeFile(path.join(root, '.next/standalone/server.js'), 'console.log(1);\n');
    await symlink(
      '../../../node_modules/.bun/pkg',
      path.join(root, '.next/standalone/node_modules/pkg'),
    );

    await expect(gatedOutputsDigest(root, ['.next/standalone'])).rejects.toThrow(
      /symlink-in-artifact:.*build-in-place/,
    );

    const artifactRoot = path.join(root, 'plain');
    await mkdir(path.join(artifactRoot, 'dist'), { recursive: true });
    await writeFile(path.join(artifactRoot, 'dist/app.js'), 'x\n');
    const manifest = await packPortableArtifact({ artifactRoot, identity });
    await symlink('/etc/hostname', path.join(artifactRoot, 'dist/outside.js'));
    const verdict = await verifyPortableArtifact({
      artifactRoot,
      manifest,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    expect(verdict.status).toBe('refused');
    if (verdict.status === 'refused') {
      expect(verdict.reason).toBe('symlink-in-artifact');
      expect(verdict.detail).toContain('build-in-place');
    }
  });

  test('sorts artifact symlinks by UTF-16 code units across mixed case, _, @, + and /', async () => {
    const root = await tempRoot('devkit-symlink-code-unit-sort-');
    await mkdir(path.join(root, 'out/target'), { recursive: true });
    await writeFile(path.join(root, 'out/target/index.js'), 'export const ok = true;\n');
    await mkdir(
      path.join(root, 'out/node_modules/.bun/@scope+pkg@1.0.0/node_modules/@scope'),
      {
        recursive: true,
      },
    );
    await mkdir(path.join(root, 'out/node_modules/.bun/A_pkg@1.0.0/node_modules'), {
      recursive: true,
    });
    await mkdir(path.join(root, 'out/node_modules/.bun/a+b@1.0.0/node_modules'), {
      recursive: true,
    });
    await mkdir(path.join(root, 'out/node_modules/.bun/a/b'), { recursive: true });

    const linkSpecs: Array<[string, string]> = [
      ['out/a', 'target'],
      ['out/B', 'target'],
      ['out/a_b', 'target'],
      ['out/aB', 'target'],
      ['out/a+b', 'target'],
      ['out/a@b', 'target'],
      [
        'out/node_modules/.bun/@scope+pkg@1.0.0/node_modules/@scope/pkg',
        '../../../../../target',
      ],
      ['out/node_modules/.bun/A_pkg@1.0.0/node_modules/A_pkg', '../../../../target'],
      ['out/node_modules/.bun/a+b@1.0.0/node_modules/a+b', '../../../../target'],
      ['out/node_modules/.bun/a/b/link', '../../../../target'],
    ];
    for (const [linkPath, target] of linkSpecs) {
      await symlink(target, path.join(root, linkPath));
    }

    /* Positive control: packing and verifying succeed in code-unit order. */
    const manifest = await packPortableArtifact({
      artifactRoot: root,
      identity,
      outputs: ['out'],
    });
    const packedPaths = (manifest.symlinks ?? []).map((entry) => entry.path);
    expect(packedPaths).toEqual([...packedPaths].sort());
    expect(
      await verifyPortableArtifact({
        artifactRoot: root,
        manifest,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
      }),
    ).toMatchObject({ status: 'accepted' });

    /*
     * Negative control: localeCompare order differs on mixed case / `_` / `@` / `+`
     * and is refused by PortableArtifactSchema (what packPortableArtifact used to produce).
     */
    const localeOrdered = [...(manifest.symlinks ?? [])].sort((left, right) =>
      left.path.localeCompare(right.path, 'en-US'),
    );
    expect(localeOrdered.map((entry) => entry.path)).not.toEqual(packedPaths);
    expect(() =>
      PortableArtifactSchema.parse({
        ...manifest,
        symlinks: localeOrdered,
        contentDigest: portableArtifactContentDigest({
          files: manifest.files,
          symlinks: localeOrdered,
        }),
      }),
    ).toThrow(/canonically sorted/);
  });

  test('packs overlapping declared outputs with internal symlinks without EEXIST and still refuses missing or escaping outputs', async () => {
    const base = await tempRoot('devkit-overlapping-outputs-');
    const producerRoot = path.join(base, 'producer');
    await mkdir(path.join(producerRoot, 'dist/server/x'), { recursive: true });
    await writeFile(
      path.join(producerRoot, 'dist/server/x/f.js'),
      'export const n = 1;\n',
    );
    await symlink('x', path.join(producerRoot, 'dist/server/l'));

    /* Positive control 1: direct copy loop succeeds in both parent-first and child-first order. */
    const orderings: Array<[string, readonly string[]]> = [
      ['parent-first', ['dist', 'dist/server']],
      ['child-first', ['dist/server', 'dist']],
    ];
    for (const [label, outputs] of orderings) {
      const dst = path.join(base, `direct-${label}`);
      for (const output of outputs) {
        await copyOutputPreservingInternalSymlinks({
          sourceRoot: producerRoot,
          destinationRoot: dst,
          relative: output,
          declaredOutputs: outputs,
        });
      }
      expect(await readlink(path.join(dst, 'dist/server/l'))).toBe('x');
    }

    /* Positive control 2: full packReleaseArtifact + adoptReleaseArtifact with overlapping outputs. */
    const fixture = await createReleaseFixture();
    const gates = await executedGatesFor({
      project: fixture.project,
      releaseRoot: producerRoot,
      outputs: ['dist', 'dist/server'],
    });
    const artifactRoot = path.join(base, 'artifact');
    const manifest = await packReleaseArtifact({
      identity,
      artifactRoot,
      buildInputFingerprints: { lockfile: 'f'.repeat(64) },
      gates,
    });
    expect(manifest.symlinks).toEqual([{ path: 'dist/server/l', target: 'x' }]);
    const adoptedRoot = path.join(base, 'adopted');
    expect(
      await adoptReleaseArtifact({
        artifactRoot,
        releaseRoot: adoptedRoot,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        expected: identity.release,
        expectedBuildInputFingerprints: { lockfile: 'f'.repeat(64) },
      }),
    ).toMatchObject({ status: 'adopted' });
    expect(await readlink(path.join(adoptedRoot, 'dist/server/l'))).toBe('x');

    /* Negative control 1: a missing nested declared output is still refused. */
    const missingGates = await executedGatesFor({
      project: fixture.project,
      releaseRoot: producerRoot,
      outputs: ['dist', 'dist/missing'],
    });
    await expect(
      packReleaseArtifact({
        identity,
        artifactRoot: path.join(base, 'artifact-missing'),
        gates: missingGates,
      }),
    ).rejects.toThrow(/release-artifact-output-missing: dist\/missing/);

    /* Negative control 2: an escaping symlink inside an overlapping output is still refused. */
    const escapingRoot = path.join(base, 'escaping');
    await mkdir(path.join(escapingRoot, 'dist/server'), { recursive: true });
    await writeFile(path.join(escapingRoot, 'outside.js'), 'secret\n');
    await symlink('../../outside.js', path.join(escapingRoot, 'dist/server/escape.js'));
    await expect(
      copyOutputPreservingInternalSymlinks({
        sourceRoot: escapingRoot,
        destinationRoot: path.join(base, 'escaping-dst'),
        relative: 'dist',
        declaredOutputs: ['dist', 'dist/server'],
      }),
    ).rejects.toThrow(/symlink-in-artifact:/);
  });
});
