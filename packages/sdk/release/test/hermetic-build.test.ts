import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  artifactTargetMismatch,
  computeArtifactIdentity,
  type PortableArtifact,
  PortableArtifactSchema,
  packPortableArtifact,
} from '../src/artifact/hermetic-artifact.ts';
import { verifyPortableArtifact } from '../src/artifact/portable-artifact-verification.ts';
import { BUILD_IN_PLACE_BOUNDARY } from '../src/build/build-mode.ts';
import {
  assertDeclaredBuildInputs,
  collectFiles,
  describeBuildInputVerdict,
  distinctivePlaceValues,
  HERMETIC_BUILD_BASE_NAMES,
  hermeticBuildEnvironment,
  undeclaredEnvironmentNames,
} from '../src/build/hermetic-build.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';

const tempRoot = temporaryRoots();

async function artifact(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-hermetic-');
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return root;
}

const binding = {
  STATE_ROOT: '/var/lib/shop/primary/production',
  PORT: '41000',
};
const release = computeReleaseIdentity({
  sha: 'a'.repeat(40),
  buildInputFingerprints: { lockfile: 'f'.repeat(64) },
});
const identity = computeArtifactIdentity({
  release,
  platform: 'linux',
  arch: 'x64',
  runtimeVersion: 'bun-1.3.14',
});

describe('hermetic build', () => {
  /* An undeclared value cannot leak into a build that was never given it. */
  test('hands the build declared names and nothing else', () => {
    const environment = hermeticBuildEnvironment({
      declared: ['DATABASE_URL', 'PORT'],
      values: { DATABASE_URL: 'postgres://localhost/shop', PORT: '41000' },
      ambient: { AWS_SECRET_ACCESS_KEY: 'leaked', PORT: '9999' },
    });

    expect(environment).toEqual({
      DATABASE_URL: 'postgres://localhost/shop',
      PORT: '41000',
    });
    expect(Object.keys(environment)).not.toContain('AWS_SECRET_ACCESS_KEY');
  });

  test('names a declared value this node cannot supply', async () => {
    const root = await artifact({ 'server.js': 'console.log(1);' });

    const verdict = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot: root,
      binding: { PORT: '41000' },
      declaredNames: ['DATABASE_URL', 'PORT'],
    });

    expect(verdict).toMatchObject({
      reason: 'undeclared-environment-name',
      input: 'DATABASE_URL',
    });
    expect(
      undeclaredEnvironmentNames({ declared: ['A', 'B'], values: { A: '1' } }),
    ).toEqual(['B']);
  });

  /*
   * "Let every project watch out for itself" was rejected as an answer, so the
   * refusal names the input rather than the property.
   */
  test('refuses an artifact that carries the place it was built in', async () => {
    const root = await artifact({
      'dist/server.js': `const root = "${binding.STATE_ROOT}";\n`,
    });

    const verdict = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot: root,
      binding,
      declaredNames: ['PORT', 'STATE_ROOT'],
    });

    expect(verdict).toMatchObject({
      reason: 'place-value-in-artifact',
      input: 'STATE_ROOT',
    });
    expect(describeBuildInputVerdict(verdict)).toContain('dist/server.js');
  });

  test('refuses the opaque environment file that is the leak path itself', async () => {
    const root = await artifact({ '.env': 'DATABASE_URL=postgres://localhost/shop\n' });

    const verdict = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot: root,
      binding: {},
      environmentFile: path.join(root, '.env'),
    });

    expect(verdict).toMatchObject({ reason: 'opaque-environment-file' });
  });

  /*
   * An environment file the build could be reading is either there (refused) or not there
   * (allowed); one whose path cannot be inspected is neither, and passing it as "not there"
   * lets the leak path through the check built to refuse it.
   */
  test('an environment file whose path cannot be inspected stops the check, and one that is not there passes', async () => {
    const root = await artifact({ 'dist/server.js': 'console.log("ready");\n' });

    const absent = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot: root,
      binding: {},
      environmentFile: path.join(root, 'no-such.env'),
    });
    expect(absent).toMatchObject({ status: 'no-undeclared-input' });

    await expect(
      assertDeclaredBuildInputs({
        mode: 'portable-artifact',
        artifactRoot: root,
        binding: {},
        /* A file where a directory belongs: the path fails with ENOTDIR, which is not "no such file". */
        environmentFile: path.join(root, 'dist', 'server.js', '.env'),
      }),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  /*
   * A port is three or five digits and appears in any bundle that does
   * arithmetic. Scanning for it would refuse honest artifacts and prove nothing.
   */
  test('does not treat a short value as evidence of anything', async () => {
    const root = await artifact({ 'dist/server.js': 'const timeout = 41000;\n' });

    const verdict = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot: root,
      binding: { PORT: '41000' },
      declaredNames: ['PORT'],
    });

    expect(verdict).toMatchObject({
      mode: 'portable-artifact',
      status: 'no-undeclared-input',
    });
    /* The verdict names what it does not bound, where it is given. */
    if (verdict.status !== 'no-undeclared-input') throw new Error('unreachable');
    expect(verdict.unbounded.join(' ')).toContain('network');
    expect(distinctivePlaceValues(binding).map((entry) => entry.name)).toEqual([
      'STATE_ROOT',
    ]);
    /* Code-unit order is locale-independent across mixed case and underscores. */
    expect(
      distinctivePlaceValues({
        a_val: '12345678',
        B_VAL: '12345678',
        aB_val: '12345678',
      }).map((entry) => entry.name),
    ).toEqual(['B_VAL', 'aB_val', 'a_val']);
  });

  test('collectFiles follows a symlinked root directory without following nested symlinks', async () => {
    const base = await tempRoot('devkit-collect-files-root-link-');
    const realRoot = path.join(base, 'real');
    const outsideDir = path.join(base, 'outside');
    await mkdir(path.join(realRoot, 'sub'), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(realRoot, 'a.js'), 'export const a = 1;\n');
    await writeFile(
      path.join(realRoot, 'sub/b.js'),
      `const root = "${binding.STATE_ROOT}";\n`,
    );
    await writeFile(path.join(outsideDir, 'secret.js'), 'export const secret = 1;\n');
    await symlink(outsideDir, path.join(realRoot, 'nested-dir-link'));
    await symlink(
      path.join(outsideDir, 'secret.js'),
      path.join(realRoot, 'nested-file-link.js'),
    );

    const rootLink = path.join(base, 'link');
    await symlink('real', rootLink);

    /* Positive control: symlinked root yields the same files as the real directory. */
    const fromReal = await collectFiles(realRoot);
    const fromLink = await collectFiles(rootLink);
    expect(fromReal).toEqual(['a.js', 'sub/b.js']);
    expect(fromLink).toEqual(fromReal);
    expect(
      await assertDeclaredBuildInputs({
        mode: 'portable-artifact',
        artifactRoot: rootLink,
        binding,
        declaredNames: ['PORT', 'STATE_ROOT'],
      }),
    ).toMatchObject({
      reason: 'place-value-in-artifact',
      input: 'STATE_ROOT',
    });

    /* Negative controls: nested symlinks are not followed, and a broken root link fails with ENOENT. */
    expect(fromLink).not.toContain('nested-dir-link/secret.js');
    expect(fromLink).not.toContain('nested-file-link.js');
    expect(await collectFiles(realRoot, 'nested-dir-link')).toEqual([]);

    const brokenLink = path.join(base, 'broken-link');
    await symlink('does-not-exist', brokenLink);
    await expect(collectFiles(brokenLink)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  /*
   * A project that bakes an external address at build time cannot become
   * hermetic by being told to. It keeps working, and the boundary is named
   * rather than silently pretended about.
   */
  test('leaves a project that cannot be hermetic on the path it is on', async () => {
    const root = await artifact({
      'dist/server.js': `const root = "${binding.STATE_ROOT}";\n`,
    });

    const verdict = await assertDeclaredBuildInputs({
      mode: 'build-in-place',
      artifactRoot: root,
      binding,
    });

    expect(verdict).toMatchObject({ status: 'bound-to-this-node' });
    expect(BUILD_IN_PLACE_BOUNDARY.join(' ')).toContain(
      'does not promise the bytes match',
    );
    expect(describeBuildInputVerdict(verdict)).toContain('build-in-place');
  });
});

describe('portable artifact', () => {
  test('two deployments of one release hold identical bytes, not merely identical code', async () => {
    const files = { 'dist/server.js': 'export const serve = () => 1;\n' };
    const built = await packPortableArtifact({
      artifactRoot: await artifact(files),
      identity,
    });
    const received = await packPortableArtifact({
      artifactRoot: await artifact(files),
      identity,
    });

    expect(built.identity.digest).toBe(received.identity.digest);
    expect(built.contentDigest).toBe(received.contentDigest);
  });

  test('differs when the bytes differ even though the release does not', async () => {
    const left = await packPortableArtifact({
      artifactRoot: await artifact({ 'dist/server.js': 'a\n' }),
      identity,
    });
    const right = await packPortableArtifact({
      artifactRoot: await artifact({ 'dist/server.js': 'b\n' }),
      identity,
    });

    expect(left.identity.digest).toBe(right.identity.digest);
    expect(left.contentDigest).not.toBe(right.contentDigest);
  });

  test('accepts bytes that arrived intact', async () => {
    const root = await artifact({ 'dist/server.js': 'export const serve = () => 1;\n' });
    const manifest = await packPortableArtifact({ artifactRoot: root, identity });

    expect(
      await verifyPortableArtifact({
        artifactRoot: root,
        manifest,
        platform: 'linux',
        arch: 'x64',
        runtimeVersion: 'bun-1.3.14',
      }),
    ).toMatchObject({ status: 'accepted' });
  });

  test('an artifact made for any machine is taken by a release that runs nothing, and by no other', async () => {
    const forAny = computeArtifactIdentity({
      release,
      platform: 'any',
      arch: 'any',
      runtimeVersion: 'any',
    });
    const root = await artifact({ 'site/index.html': '<h1>home</h1>' });
    const manifest = await packPortableArtifact({ artifactRoot: root, identity: forAny });
    const node = { platform: 'linux', arch: 'x64', runtimeVersion: 'bun-1.3.14' };
    expect(
      await verifyPortableArtifact({
        artifactRoot: root,
        manifest,
        ...node,
        runsNothing: true,
      }),
    ).toMatchObject({ status: 'accepted' });
    /* Built on another kind of machine than the one that serves it, which is the point. */
    expect(
      artifactTargetMismatch(forAny, {
        platform: 'darwin',
        arch: 'arm64',
        runtimeVersion: 'bun-1.4.4',
        runsNothing: true,
      }),
    ).toBeNull();
    for (const runsNothing of [false, undefined])
      expect(
        await verifyPortableArtifact({
          artifactRoot: root,
          manifest,
          ...node,
          ...(runsNothing === undefined ? {} : { runsNothing }),
        }),
      ).toEqual({
        status: 'refused',
        reason: 'platform-mismatch',
        detail:
          'artifact is made for any machine, and this release starts processes on linux/x64 under bun-1.3.14: bytes that run are made for the machine that runs them',
      });
    /* Half a target is not a target. */
    expect(
      artifactTargetMismatch(
        computeArtifactIdentity({
          release,
          platform: 'any',
          arch: 'x64',
          runtimeVersion: 'any',
        }),
        { ...node, runsNothing: true },
      ),
    ).toBe(
      'artifact names any for part of its target (any/x64 on any); a target is one machine, or any in all three',
    );
  });

  test('refuses bytes that were changed, lost or added on the way', async () => {
    const root = await artifact({ 'dist/server.js': 'export const serve = () => 1;\n' });
    const manifest = await packPortableArtifact({ artifactRoot: root, identity });
    const check = (artifactRoot: string) =>
      verifyPortableArtifact({
        artifactRoot,
        manifest,
        platform: 'linux',
        arch: 'x64',
        runtimeVersion: 'bun-1.3.14',
      });

    const changed = await check(
      await artifact({ 'dist/server.js': 'export const serve = () => 2;\n' }),
    );
    const lost = await check(await artifact({ 'dist/other.js': 'x\n' }));
    const added = await check(
      await artifact({
        'dist/server.js': 'export const serve = () => 1;\n',
        'dist/extra.js': 'x\n',
      }),
    );

    expect(changed).toMatchObject({ reason: 'digest-mismatch' });
    expect(lost).toMatchObject({ reason: 'file-missing' });
    expect(added).toMatchObject({ reason: 'extra-file' });
  });

  /*
   * Platform and runtime version sit on the binding side of release identity so
   * that two architectures stay comparable. They come back here, where they
   * decide whether the bytes will run at all.
   */
  test('refuses an artifact built for another platform', async () => {
    const root = await artifact({ 'dist/server.js': 'x\n' });
    const manifest = await packPortableArtifact({ artifactRoot: root, identity });

    const verdict = await verifyPortableArtifact({
      artifactRoot: root,
      manifest,
      platform: 'darwin',
      arch: 'arm64',
      runtimeVersion: 'bun-1.3.14',
    });

    expect(verdict).toMatchObject({ reason: 'platform-mismatch' });
    expect(
      computeArtifactIdentity({
        release,
        platform: 'darwin',
        arch: 'arm64',
        runtimeVersion: 'bun-1.3.14',
      }).digest,
    ).not.toBe(identity.digest);
  });
});

describe('portable artifact containment', () => {
  const manifestFor = (files: PortableArtifact['files']): PortableArtifact =>
    PortableArtifactSchema.parse({
      schema: 'portable-artifact/v1',
      identity,
      files,
      contentDigest: createHash('sha256').update(canonicalJson(files)).digest('hex'),
    });
  const check = async (root: string, manifest: PortableArtifact) =>
    await verifyPortableArtifact({
      artifactRoot: root,
      manifest,
      platform: 'linux',
      arch: 'x64',
      runtimeVersion: 'bun-1.3.14',
    });

  /*
   * The verifier joins the manifest path onto the root, so an unconstrained
   * string reads and writes wherever the process can reach.
   */
  test('refuses a path that climbs out of the root', () => {
    expect(() =>
      manifestFor([{ path: '../../etc/passwd', sha256: 'a'.repeat(64), bytes: 1 }]),
    ).toThrow(/climb out/);
    expect(() =>
      manifestFor([{ path: '/etc/passwd', sha256: 'a'.repeat(64), bytes: 1 }]),
    ).toThrow(/relative/);
  });

  test('refuses a manifest that names one file twice or out of order', () => {
    const entry = (name: string) => ({
      path: name,
      sha256: 'a'.repeat(64),
      bytes: 1,
    });

    expect(() => manifestFor([entry('a.js'), entry('a.js')])).toThrow(/once/);
    expect(() => manifestFor([entry('b.js'), entry('a.js')])).toThrow(/sorted/);
  });

  /* A digest that does not describe its own list is not evidence about the list. */
  test('refuses a manifest whose content digest does not describe it', async () => {
    const root = await artifact({ 'dist/server.js': 'x\n' });
    const honest = await packPortableArtifact({ artifactRoot: root, identity });

    const verdict = await check(root, {
      ...honest,
      contentDigest: 'b'.repeat(64),
    });

    expect(verdict).toMatchObject({ reason: 'manifest-digest-mismatch' });
  });

  /*
   * Following a symlink would let a manifest describe bytes that live somewhere
   * else entirely and still verify — the exact property the digests exist for.
   */
  test('refuses a symlink instead of following it', async () => {
    const root = await artifact({ 'dist/server.js': 'x\n' });
    const manifest = await packPortableArtifact({ artifactRoot: root, identity });
    await symlink('/etc/hostname', path.join(root, 'dist/sneaky.js'));

    expect(await check(root, manifest)).toMatchObject({
      reason: 'symlink-in-artifact',
    });
  });
});

describe('hermetic build environment reaches the build', () => {
  /*
   * The restriction used to live in a helper the engine never called, so
   * `Bun.env` reached every build command and the promise was false in the most
   * literal way available.
   */
  test('gives the base names a toolchain needs and nothing undeclared', () => {
    const environment = hermeticBuildEnvironment({
      declared: ['DATABASE_URL'],
      values: { DEVKIT_RELEASE_SHA: 'a'.repeat(40) },
      ambient: {
        HOME: '/home/build',
        TMPDIR: '/tmp',
        DATABASE_URL: 'postgres://localhost/shop',
        AWS_SECRET_ACCESS_KEY: 'leaked',
        DEVKIT_RELEASE_SHA: 'ignored-because-values-win',
      },
    });

    expect(environment).toMatchObject({
      HOME: '/home/build',
      TMPDIR: '/tmp',
      DATABASE_URL: 'postgres://localhost/shop',
      /* What the engine supplies is declared by definition and always survives. */
      DEVKIT_RELEASE_SHA: 'a'.repeat(40),
    });
    expect(Object.keys(environment)).not.toContain('AWS_SECRET_ACCESS_KEY');
    /* Base names are listed, not assumed, so the list can be argued with. */
    expect(HERMETIC_BUILD_BASE_NAMES).toContain('HOME');
  });
});
