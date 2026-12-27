import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { ArtifactGateReceiptSchema } from '../src/artifact/artifact-gate-receipt.ts';
import {
  buildArtifactSymlinkMap,
  copyOutputPreservingInternalSymlinks,
  validateReleaseRootForAdoption,
} from '../src/artifact/artifact-symlinks.ts';
import { gatedOutputsDigest } from '../src/artifact/gated-outputs.ts';
import {
  computeArtifactIdentity,
  nodeHoldsArtifactFile,
  type PortableArtifact,
  PortableArtifactSchema,
  packPortableArtifact,
} from '../src/artifact/hermetic-artifact.ts';
import { verifyPortableArtifact } from '../src/artifact/portable-artifact-verification.ts';
import {
  adoptReleaseArtifact,
  packReleaseArtifact,
  releaseArtifactGateReceiptFile,
  releaseArtifactManifestFile,
  verifyReleaseArtifact,
} from '../src/engine/release-artifact.ts';
import { canonicalDigestForRelease } from '../src/release/canonical-json-refusal.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'b'.repeat(40),
    buildInputFingerprints: { lockfile: 'e'.repeat(64) },
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

function buildForgedManifest(input: {
  files: PortableArtifact['files'];
  symlinks?: PortableArtifact['symlinks'];
}): PortableArtifact {
  const contentDigest =
    input.symlinks && input.symlinks.length > 0
      ? canonicalDigestForRelease(
          { files: input.files, symlinks: input.symlinks },
          { subject: 'portable-artifact file and symlink list' },
        )
      : canonicalDigestForRelease(input.files, {
          subject: 'portable-artifact file list',
        });
  return PortableArtifactSchema.parse({
    schema: 'portable-artifact/v1',
    identity,
    files: input.files,
    ...(input.symlinks && input.symlinks.length > 0 ? { symlinks: input.symlinks } : {}),
    contentDigest,
    buildInputFingerprints: { lockfile: 'e'.repeat(64) },
  });
}

async function writeForgedArtifactMetadata(
  artifactRoot: string,
  manifest: PortableArtifact,
): Promise<void> {
  const receipt = ArtifactGateReceiptSchema.parse({
    schema: 'artifact-gate-receipt/v1',
    artifactDigest: manifest.identity.digest,
    contentDigest: manifest.contentDigest,
    gates: ['test'],
    ranOn: {
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    },
    completedAt: '2026-12-01T00:00:00.000Z',
  });
  await writeFile(
    releaseArtifactGateReceiptFile(artifactRoot),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  await writeFile(
    releaseArtifactManifestFile(artifactRoot),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

describe('physical artifact symlink containment', () => {
  test('refuses symlink chain out/p/q/l1 -> ../.. plus out/p/q/z/l2 -> ../l1/../.. in pack, verify and adopt', async () => {
    const base = await tempRoot('devkit-symlink-chain-');
    await writeFile(path.join(base, 'outside.txt'), 'secret-outside\n');
    const artifactRoot = path.join(base, 'artifact');
    await mkdir(path.join(artifactRoot, 'out/p/q/z'), { recursive: true });
    const appFile = path.join(artifactRoot, 'out/app.js');
    await writeFile(appFile, 'export const ok = true;\n');
    await symlink('../..', path.join(artifactRoot, 'out/p/q/l1'));
    await symlink('../l1/../..', path.join(artifactRoot, 'out/p/q/z/l2'));

    await expect(gatedOutputsDigest(artifactRoot, ['out'])).rejects.toThrow(
      /symlink-in-artifact:.*build-in-place/,
    );

    await expect(
      copyOutputPreservingInternalSymlinks({
        sourceRoot: artifactRoot,
        destinationRoot: path.join(base, 'copied'),
        relative: 'out',
        declaredOutputs: ['out'],
      }),
    ).rejects.toThrow(/symlink-in-artifact:.*build-in-place/);

    await expect(
      packPortableArtifact({ artifactRoot, identity, outputs: ['out'] }),
    ).rejects.toThrow(/symlink-in-artifact:.*build-in-place/);

    await expect(packPortableArtifact({ artifactRoot, identity })).rejects.toThrow(
      /symlink-in-artifact:.*build-in-place/,
    );

    const forged = buildForgedManifest({
      files: [
        {
          path: 'out/app.js',
          sha256: await fileSha256(appFile),
          bytes: (await lstat(appFile)).size,
        },
      ],
      symlinks: [
        { path: 'out/p/q/l1', target: '../..' },
        { path: 'out/p/q/z/l2', target: '../l1/../..' },
      ],
    });
    const verifyVerdict = await verifyPortableArtifact({
      artifactRoot,
      manifest: forged,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    expect(verifyVerdict.status).toBe('refused');
    if (verifyVerdict.status === 'refused') {
      expect(verifyVerdict.reason).toBe('symlink-in-artifact');
      expect(verifyVerdict.detail).toContain('out/p/q/z/l2');
      expect(verifyVerdict.detail).toContain('build-in-place');
    }

    await writeForgedArtifactMetadata(artifactRoot, forged);
    const verifyReleaseVerdict = await verifyReleaseArtifact({
      artifactRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
      expectedBuildInputFingerprints: { lockfile: 'e'.repeat(64) },
    });
    expect(verifyReleaseVerdict).toMatchObject({
      status: 'refused',
      reason: 'symlink-in-artifact',
    });

    const releaseRoot = path.join(base, 'adopted');
    const adoptVerdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
      expectedBuildInputFingerprints: { lockfile: 'e'.repeat(64) },
    });
    expect(adoptVerdict).toMatchObject({
      status: 'refused',
      reason: 'symlink-in-artifact',
    });
    expect(await lstatOrNull(releaseRoot)).toBeNull();
  });

  test('refuses symlink to a directory followed by .. escaping outputs or root, and symlink cycles', async () => {
    const base = await tempRoot('devkit-symlink-dir-dotdot-');

    /* Escapes declared outputs (`apps/web/out`) while staying inside the project root (`apps/web`). */
    const nestedOutputsRoot = path.join(base, 'nested-outputs');
    await mkdir(path.join(nestedOutputsRoot, 'apps/web/out/sub'), { recursive: true });
    await writeFile(path.join(nestedOutputsRoot, 'apps/web/out/index.js'), '1\n');
    await symlink('..', path.join(nestedOutputsRoot, 'apps/web/out/sub/dirlink'));
    await symlink('dirlink/..', path.join(nestedOutputsRoot, 'apps/web/out/sub/escape'));

    await expect(gatedOutputsDigest(nestedOutputsRoot, ['apps/web/out'])).rejects.toThrow(
      /symlink-in-artifact:.*declared outputs/,
    );
    await expect(
      copyOutputPreservingInternalSymlinks({
        sourceRoot: nestedOutputsRoot,
        destinationRoot: path.join(base, 'nested-copied'),
        relative: 'apps/web/out',
        declaredOutputs: ['apps/web/out'],
      }),
    ).rejects.toThrow(/symlink-in-artifact:.*declared outputs/);
    await expect(
      packPortableArtifact({
        artifactRoot: nestedOutputsRoot,
        identity,
        outputs: ['apps/web/out'],
      }),
    ).rejects.toThrow(/symlink-in-artifact:.*declared outputs/);

    /* Escapes to artifact root itself via directory symlink + `..`. */
    const rootEscape = path.join(base, 'root-escape');
    await mkdir(path.join(rootEscape, 'out/sub'), { recursive: true });
    const entryFile = path.join(rootEscape, 'out/entry.js');
    await writeFile(entryFile, '2\n');
    await symlink('..', path.join(rootEscape, 'out/sub/dirlink'));
    await symlink('dirlink/..', path.join(rootEscape, 'out/sub/escape'));

    await expect(gatedOutputsDigest(rootEscape, ['out'])).rejects.toThrow(
      /symlink-in-artifact:/,
    );
    await expect(
      packPortableArtifact({ artifactRoot: rootEscape, identity }),
    ).rejects.toThrow(/symlink-in-artifact:/);

    const forgedDirDotDot = buildForgedManifest({
      files: [
        {
          path: 'out/entry.js',
          sha256: await fileSha256(entryFile),
          bytes: (await lstat(entryFile)).size,
        },
      ],
      symlinks: [
        { path: 'out/sub/dirlink', target: '..' },
        { path: 'out/sub/escape', target: 'dirlink/..' },
      ],
    });
    expect(
      await verifyPortableArtifact({
        artifactRoot: rootEscape,
        manifest: forgedDirDotDot,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
      }),
    ).toMatchObject({ status: 'refused', reason: 'symlink-in-artifact' });

    await writeForgedArtifactMetadata(rootEscape, forgedDirDotDot);
    expect(
      await adoptReleaseArtifact({
        artifactRoot: rootEscape,
        releaseRoot: path.join(base, 'adopted-dir-dotdot'),
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        expected: identity.release,
        expectedBuildInputFingerprints: { lockfile: 'e'.repeat(64) },
      }),
    ).toMatchObject({ status: 'refused', reason: 'symlink-in-artifact' });

    /* Symlink loop (`out/a -> b`, `out/b -> a`) is refused instead of hanging or passing. */
    const loopRoot = path.join(base, 'loop');
    await mkdir(path.join(loopRoot, 'out'), { recursive: true });
    await writeFile(path.join(loopRoot, 'out/app.js'), '3\n');
    await symlink('b', path.join(loopRoot, 'out/a'));
    await symlink('a', path.join(loopRoot, 'out/b'));
    await expect(gatedOutputsDigest(loopRoot, ['out'])).rejects.toThrow(
      /symlink-in-artifact:/,
    );
    await expect(
      packPortableArtifact({ artifactRoot: loopRoot, identity }),
    ).rejects.toThrow(/symlink-in-artifact:/);
  });

  test('refuses files whose path traverses a declared or undeclared symlink directory without dereferencing', async () => {
    const base = await tempRoot('devkit-symlink-file-traversal-');
    const artifactRoot = path.join(base, 'artifact');
    await mkdir(path.join(artifactRoot, 'out/real'), { recursive: true });
    const realFile = path.join(artifactRoot, 'out/real/secret.txt');
    await writeFile(realFile, 'real-bytes\n');
    await symlink('real', path.join(artifactRoot, 'out/link'));
    const realSha = await fileSha256(realFile);
    const realSize = (await lstat(realFile)).size;

    /* Matching digest: must refuse as symlink-in-artifact, never accept through `out/link`. */
    const matchingManifest = buildForgedManifest({
      files: [
        { path: 'out/link/secret.txt', sha256: realSha, bytes: realSize },
        { path: 'out/real/secret.txt', sha256: realSha, bytes: realSize },
      ],
      symlinks: [{ path: 'out/link', target: 'real' }],
    });
    expect(
      await verifyPortableArtifact({
        artifactRoot,
        manifest: matchingManifest,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
      }),
    ).toMatchObject({ status: 'refused', reason: 'symlink-in-artifact' });

    /* Mismatched digest: must refuse as symlink-in-artifact before hashing (not digest-mismatch). */
    const mismatchedManifest = buildForgedManifest({
      files: [{ path: 'out/link/secret.txt', sha256: '0'.repeat(64), bytes: realSize }],
      symlinks: [{ path: 'out/link', target: 'real' }],
    });
    const mismatchedVerdict = await verifyPortableArtifact({
      artifactRoot,
      manifest: mismatchedManifest,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
    expect(mismatchedVerdict).toMatchObject({
      status: 'refused',
      reason: 'symlink-in-artifact',
    });

    /* Undeclared symlink directory on disk pointing outside the artifact root. */
    const outsideDir = path.join(base, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'host-secret\n');
    const undeclaredRoot = path.join(base, 'undeclared-artifact');
    await mkdir(path.join(undeclaredRoot, 'out'), { recursive: true });
    await symlink(outsideDir, path.join(undeclaredRoot, 'out/link'));
    const undeclaredManifest = buildForgedManifest({
      files: [{ path: 'out/link/secret.txt', sha256: '0'.repeat(64), bytes: 12 }],
    });
    expect(
      await verifyPortableArtifact({
        artifactRoot: undeclaredRoot,
        manifest: undeclaredManifest,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
      }),
    ).toMatchObject({ status: 'refused', reason: 'symlink-in-artifact' });

    /* `nodeHoldsArtifactFile` never dereferences a symlinked ancestor in `heldRoot`. */
    const heldRoot = path.join(base, 'held');
    await mkdir(path.join(heldRoot, 'out'), { recursive: true });
    await symlink(outsideDir, path.join(heldRoot, 'out/link'));
    expect(
      await nodeHoldsArtifactFile(heldRoot, {
        path: 'out/link/secret.txt',
        sha256: await fileSha256(outsideFile),
        bytes: (await lstat(outsideFile)).size,
      }),
    ).toBe(false);
  });

  test('adopt refuses pre-existing symlink ancestors in releaseRoot before writing', async () => {
    const base = await tempRoot('devkit-adopt-symlink-parent-');
    const producerRoot = path.join(base, 'producer');
    await mkdir(path.join(producerRoot, 'dist/sub'), { recursive: true });
    await writeFile(path.join(producerRoot, 'dist/sub/app.js'), 'export const a = 1;\n');

    const fixture = await createReleaseFixture();
    const gates = await executedGatesFor({
      project: fixture.project,
      releaseRoot: producerRoot,
      outputs: ['dist'],
    });
    const artifactRoot = path.join(base, 'artifact');
    await packReleaseArtifact({
      identity,
      artifactRoot,
      buildInputFingerprints: { lockfile: 'e'.repeat(64) },
      gates,
    });

    const outsideDir = path.join(base, 'outside-target');
    await mkdir(outsideDir, { recursive: true });
    const releaseRoot = path.join(base, 'release');
    await mkdir(path.join(releaseRoot, 'dist'), { recursive: true });
    await symlink(outsideDir, path.join(releaseRoot, 'dist/sub'));

    const verdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
      expectedBuildInputFingerprints: { lockfile: 'e'.repeat(64) },
    });
    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'symlink-in-artifact',
    });
    expect(await lstatOrNull(path.join(outsideDir, 'app.js'))).toBeNull();
  });

  test('accepts legitimate internal relative symlink chains inside declared outputs (positive control)', async () => {
    const base = await tempRoot('devkit-symlink-positive-');
    const producerRoot = path.join(base, 'producer');
    const standalone = path.join(producerRoot, '.next/standalone');
    const bunStore = path.join(standalone, 'node_modules/.bun');
    const nextPkg = path.join(bunStore, 'next@15.0.0/node_modules/next');
    const swcPkg = path.join(bunStore, '@swc+helpers@0.5.0/node_modules/@swc/helpers');
    await mkdir(nextPkg, { recursive: true });
    await mkdir(swcPkg, { recursive: true });
    await mkdir(path.join(bunStore, 'next@15.0.0/node_modules/@swc'), {
      recursive: true,
    });
    await writeFile(path.join(swcPkg, 'index.js'), 'export const ok = 1;\n');
    await writeFile(path.join(nextPkg, 'index.js'), 'export const next = 1;\n');
    await writeFile(path.join(standalone, 'server.js'), 'console.log("ok");\n');
    await symlink(
      '.bun/next@15.0.0/node_modules/next',
      path.join(standalone, 'node_modules/next'),
    );
    await symlink(
      '../../../@swc+helpers@0.5.0/node_modules/@swc/helpers',
      path.join(bunStore, 'next@15.0.0/node_modules/@swc/helpers'),
    );
    /* Multi-hop internal link traversing `node_modules/next` symlink while staying inside `.next/standalone`. */
    await symlink('next/index.js', path.join(standalone, 'node_modules/next-entry.js'));

    const fixture = await createReleaseFixture();
    const gates = await executedGatesFor({
      project: fixture.project,
      releaseRoot: producerRoot,
      outputs: ['.next/standalone'],
    });
    const artifactRoot = path.join(base, 'artifact');
    const manifest = await packReleaseArtifact({
      identity,
      artifactRoot,
      buildInputFingerprints: { lockfile: 'e'.repeat(64) },
      gates,
    });
    expect(manifest.symlinks).toHaveLength(3);

    const releaseRoot = path.join(base, 'adopted');
    const adopted = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
      expectedBuildInputFingerprints: { lockfile: 'e'.repeat(64) },
    });
    expect(adopted.status).toBe('adopted');
    expect(
      await readlink(
        path.join(releaseRoot, '.next/standalone/node_modules/next-entry.js'),
      ),
    ).toBe('next/index.js');
    expect(
      await readFile(
        path.join(releaseRoot, '.next/standalone/node_modules/next-entry.js'),
        'utf8',
      ),
    ).toBe('export const next = 1;\n');
  });

  test('refuses non-normalised file and symlink paths in schema and normalises symlink map keys consistently', async () => {
    const nonNormalisedPaths = ['a/./b', 'a//b', './a', 'a/.', 'a/', 'a\\b', '.'];
    for (const badPath of nonNormalisedPaths) {
      /* Negative control: PortableArtifactSchema refuses non-normalised file paths. */
      expect(() =>
        buildForgedManifest({
          files: [{ path: badPath, sha256: 'a'.repeat(64), bytes: 1 }],
        }),
      ).toThrow(/normalised/);

      /* Negative control: PortableArtifactSchema refuses non-normalised symlink paths. */
      expect(() =>
        buildForgedManifest({
          files: [{ path: 'dist/app.js', sha256: 'a'.repeat(64), bytes: 1 }],
          symlinks: [{ path: badPath, target: 'target' }],
        }),
      ).toThrow(/normalised/);
    }

    /* Positive control: normalised paths (including dot-prefixed segments) are accepted. */
    const valid = buildForgedManifest({
      files: [{ path: '.next/standalone/server.js', sha256: 'a'.repeat(64), bytes: 1 }],
      symlinks: [{ path: '.next/standalone/link', target: 'server.js' }],
    });
    expect(valid.symlinks).toEqual([
      { path: '.next/standalone/link', target: 'server.js' },
    ]);

    /*
     * Consistent key normalisation: `buildArtifactSymlinkMap` and `validateReleaseRootForAdoption`
     * collapse interior `./` and `//` to the same key as `findSymlinkAncestor`.
     */
    const symlinkMap = buildArtifactSymlinkMap([
      { path: 'x/./l', target: '../y' },
      { path: 'z//m', target: 'n' },
    ]);
    expect(symlinkMap.get('x/l')).toBe('../y');
    expect(symlinkMap.get('z/m')).toBe('n');

    const releaseRoot = await tempRoot('devkit-adopt-normalised-key-');
    /* Negative control: file under a symlink spelled with interior `./` or `//` is refused. */
    for (const linkSpelling of ['x/./l', 'x//l']) {
      expect(
        await validateReleaseRootForAdoption({
          releaseRoot,
          filePaths: ['x/l/f'],
          symlinks: [{ path: linkSpelling, target: '../y' }],
        }),
      ).toMatchObject({
        reason: 'symlink-in-artifact',
      });
    }

    /* Positive control: non-overlapping normalised file and symlink pass adoption validation. */
    expect(
      await validateReleaseRootForAdoption({
        releaseRoot,
        filePaths: ['x/other/f'],
        symlinks: [{ path: 'x/l', target: 'other/f' }],
      }),
    ).toBeNull();
  });
});
