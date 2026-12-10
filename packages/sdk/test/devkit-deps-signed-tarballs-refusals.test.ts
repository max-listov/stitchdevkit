import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { minimalPackageArchive } from '../../../test/fixtures/package-registry.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import {
  DepsTarballRefusal,
  type DepsTarballRefusalCode,
} from '../src/deps/tarball-spec.ts';
import { type DepsCommandRunner, upgradeDependencies } from '../src/deps/upgrade.ts';
import { assertPlanNeverDowngrades, DepsPlanRefusal } from '../src/deps/upgrade-plan.ts';
import { DepsUpgradeRolledBack } from '../src/deps/upgrade-rollback.ts';
import {
  makeEd25519KeyPair,
  signReleaseAssets,
  startSignedReleaseServer,
  stubDepsRunner,
} from './fixtures/signed-tarball-server.ts';

const tempRoot = temporaryRoots();
const DEPS_CLI = path.resolve(import.meta.dir, '../src/deps-cli.ts');
const json = (value: unknown, indent = 2) => `${JSON.stringify(value, null, indent)}\n`;

async function writeTree(
  files: Readonly<Record<string, string | Uint8Array>>,
): Promise<string> {
  const root = await tempRoot('devkit-deps-tarball-refusal-');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

async function expectTarballRefusal(
  run: Promise<unknown>,
  code: DepsTarballRefusalCode,
): Promise<void> {
  let caught: unknown;
  try {
    await run;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DepsTarballRefusal);
  if (caught instanceof DepsTarballRefusal) {
    expect(caught.code).toBe(code);
  }
}

describe('devkit-deps signed tarball fail-closed refusals and rollback', () => {
  test('fails closed without touching disk on bad signature, missing signature, missing SHA256SUMS entry, tampered archive byte, traversal and downgrade', async () => {
    const trustedKey = makeEd25519KeyPair();
    const attackerKey = makeEd25519KeyPair();
    const libV1 = minimalPackageArchive('example-lib', '1.0.0');
    const libV2 = minimalPackageArchive('example-lib', '2.0.0');
    const tamperedV2 = new Uint8Array(libV2);
    tamperedV2[tamperedV2.byteLength - 1] = (tamperedV2.at(-1) ?? 0) ^ 0xff;
    const server = startSignedReleaseServer();

    const makeProject = async (
      spec = 'file:./vendor/example-lib-1.0.0.tgz',
      versionBytes = libV1,
      tarballName = 'example-lib-1.0.0.tgz',
    ) =>
      writeTree({
        [`vendor/${tarballName}`]: versionBytes,
        '.passport.json': json({
          schemaVersion: 1,
          identity: { repositoryId: 'example/app' },
          rules: {
            dependencies: {
              tarballs: {
                'example-lib': {
                  repository: 'example/lib',
                  asset: 'example-lib-{version}.tgz',
                  publicKeyPem: trustedKey.publicKeyPem,
                },
              },
            },
          },
        }),
        'package.json': json({
          name: 'example-app',
          private: true,
          dependencies: { 'example-lib': spec },
        }),
      });

    try {
      const root = await makeProject();
      const manifestBefore = await readFile(path.join(root, 'package.json'), 'utf8');
      const run = (cwd = root) =>
        upgradeDependencies({
          cwd,
          githubApiBaseUrl: server.url,
          runCommand: stubDepsRunner(),
        });

      /* 1. Signature made by untrusted key (and verified via CLI stderr cause chain). */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: attackerKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
        }),
      ]);
      await expectTarballRefusal(run(), 'deps-tarball-signature-invalid');
      const cliFail = await runProcess(
        [
          process.execPath,
          '--no-env-file',
          DEPS_CLI,
          'upgrade',
          `--cwd=${root}`,
          `--github-api-base=${server.url}`,
        ],
        root,
      );
      expect(cliFail.exitCode).toBe(1);
      expect(cliFail.stderr).toContain('deps-tarball-signature-invalid');
      expect(cliFail.stderr).toContain('caused by:');

      /* 2. Corrupted signature byte. */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: trustedKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
          corruptSig: true,
        }),
      ]);
      await expectTarballRefusal(run(), 'deps-tarball-signature-invalid');

      /* 3. Missing SHA256SUMS.sig. */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: trustedKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
          omitSig: true,
        }),
      ]);
      await expectTarballRefusal(run(), 'deps-tarball-signature-missing');

      /* 4. Archive missing from signed SHA256SUMS. */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: trustedKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
          overrideSumsText: `${sha256Hex('other')}  other-2.0.0.tgz\n`,
        }),
      ]);
      await expectTarballRefusal(run(), 'deps-tarball-checksum-missing');

      /* 5. Path traversal inside signed SHA256SUMS. */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: trustedKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
          overrideSumsText: `${sha256Hex(libV2)}  ../example-lib-2.0.0.tgz\n`,
        }),
      ]);
      await expectTarballRefusal(run(), 'deps-tarball-checksums-invalid');

      /* 6. Tampered byte in downloaded archive (SHA-256 mismatch). */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: trustedKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
          tamperAsset: { name: 'example-lib-2.0.0.tgz', bytes: tamperedV2 },
        }),
      ]);
      await expectTarballRefusal(run(), 'deps-tarball-checksum-mismatch');

      /* Working tree stayed 100% untouched across every failure above. */
      expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(
        manifestBefore,
      );
      expect(await readdir(path.join(root, 'vendor'))).toEqual(['example-lib-1.0.0.tgz']);
      expect(
        Buffer.from(
          await readFile(path.join(root, 'vendor/example-lib-1.0.0.tgz')),
        ).equals(libV1),
      ).toBe(true);

      /* 7. Downgrade refusal: project has 2.0.0, latest signed release is 1.5.0. */
      const aheadRoot = await makeProject(
        'file:./vendor/example-lib-2.0.0.tgz',
        libV2,
        'example-lib-2.0.0.tgz',
      );
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v1.5.0',
          signingKey: trustedKey,
          tarballs: {
            'example-lib-1.5.0.tgz': minimalPackageArchive('example-lib', '1.5.0'),
          },
        }),
      ]);
      await expectTarballRefusal(run(aheadRoot), 'deps-tarball-downgrade');
      expect(await readdir(path.join(aheadRoot, 'vendor'))).toEqual([
        'example-lib-2.0.0.tgz',
      ]);

      /* 8. Path traversal: lexical escape, symlinked directory, symlinked archive, planted target symlink. */
      const lexicalEscape = await makeProject('file:../../outside/example-lib-1.0.0.tgz');
      await expectTarballRefusal(run(lexicalEscape), 'deps-tarball-path-traversal');

      const outsideDir = await tempRoot('devkit-deps-outside-');
      await writeFile(path.join(outsideDir, 'example-lib-1.0.0.tgz'), libV1);
      const symlinkDirRoot = await writeTree({
        '.passport.json': json({
          schemaVersion: 1,
          identity: { repositoryId: 'example/app' },
          rules: {
            dependencies: {
              tarballs: {
                'example-lib': {
                  repository: 'example/lib',
                  asset: 'example-lib-{version}.tgz',
                  publicKeyPem: trustedKey.publicKeyPem,
                },
              },
            },
          },
        }),
        'package.json': json({
          name: 'example-app',
          private: true,
          dependencies: { 'example-lib': 'file:./vendor-link/example-lib-1.0.0.tgz' },
        }),
      });
      await symlink(outsideDir, path.join(symlinkDirRoot, 'vendor-link'));
      await expectTarballRefusal(run(symlinkDirRoot), 'deps-tarball-path-traversal');

      const symlinkArchiveRoot = await makeProject();
      await rm(path.join(symlinkArchiveRoot, 'vendor/example-lib-1.0.0.tgz'));
      await symlink(
        path.join(outsideDir, 'example-lib-1.0.0.tgz'),
        path.join(symlinkArchiveRoot, 'vendor/example-lib-1.0.0.tgz'),
      );
      await expectTarballRefusal(run(symlinkArchiveRoot), 'deps-tarball-path-traversal');

      const plantedTargetRoot = await makeProject();
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: trustedKey,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
        }),
      ]);
      await symlink(
        path.join(outsideDir, 'example-lib-1.0.0.tgz'),
        path.join(plantedTargetRoot, 'vendor/example-lib-2.0.0.tgz'),
      );
      await expectTarballRefusal(run(plantedTargetRoot), 'deps-tarball-path-traversal');

      /* 9. Prerelease-only repository holds cleanly without writing. */
      server.setReleases('example/lib', [
        signReleaseAssets({
          tagName: 'v2.0.0-rc.1',
          prerelease: true,
          signingKey: trustedKey,
          tarballs: {
            'example-lib-2.0.0-rc.1.tgz': minimalPackageArchive(
              'example-lib',
              '2.0.0-rc.1',
            ),
          },
        }),
      ]);
      const held = await upgradeDependencies({
        cwd: root,
        dryRun: true,
        githubApiBaseUrl: server.url,
        runCommand: stubDepsRunner(),
      });
      expect(held.changes).toEqual([]);
      expect(held.held).toHaveLength(1);
      expect(held.held[0]?.packageName).toBe('example-lib');

      /* 10. Direct invariant guard: assertPlanNeverDowngrades refuses tarball downgrade. */
      expect(() =>
        assertPlanNeverDowngrades([
          {
            relativeManifestPath: 'package.json',
            workspaceRelDir: null,
            section: 'dependencies',
            packageName: 'example-lib',
            from: 'file:./vendor/example-lib-2.0.0.tgz',
            to: 'file:./vendor/example-lib-1.5.0.tgz',
            kind: 'tarball',
            current: '2.0.0',
            target: '1.5.0',
          },
        ]),
      ).toThrow(DepsPlanRefusal);
    } finally {
      server.close();
    }
  });

  test('rolls back new archives, manifests, lockfiles and deleted old archives while leaving untouched files intact when bun install fails', async () => {
    const key = makeEd25519KeyPair();
    const libV1 = minimalPackageArchive('example-lib', '1.0.0');
    const libV2 = minimalPackageArchive('example-lib', '2.0.0');
    const server = startSignedReleaseServer({
      'example/lib': [
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: key,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
        }),
      ],
    });
    try {
      const root = await writeTree({
        'vendor/example-lib-1.0.0.tgz': libV1,
        'bun.lock':
          '{"lockfileVersion":1,"workspaces":{"":{"name":"shop"}},"packages":{}}\n',
        '.passport.json': json({
          schemaVersion: 1,
          identity: { repositoryId: 'example/shop' },
          rules: {
            dependencies: {
              tarballs: {
                'example-lib': {
                  repository: 'example/lib',
                  asset: 'example-lib-{version}.tgz',
                  publicKeyPem: key.publicKeyPem,
                },
              },
            },
          },
        }),
        'package.json': json({
          name: 'shop',
          private: true,
          workspaces: ['packages/*'],
          dependencies: { 'example-lib': 'file:./vendor/example-lib-1.0.0.tgz' },
        }),
        'packages/untouched/package.json': json({
          name: '@shop/untouched',
          private: true,
        }),
      });
      await chmod(path.join(root, 'vendor/example-lib-1.0.0.tgz'), 0o640);
      const manifestBefore = await readFile(path.join(root, 'package.json'), 'utf8');
      const lockBefore = await readFile(path.join(root, 'bun.lock'), 'utf8');
      const untouchedBefore = await stat(
        path.join(root, 'packages/untouched/package.json'),
      );

      /* Simulate mid-install mutation of bun.lock + removal of old tarball before failing install. */
      const failingInstall: DepsCommandRunner = async ({ argv, cwd }) => {
        if (argv.includes('install')) {
          await writeFile(path.join(cwd, 'bun.lock'), '{"mutated":true}\n');
          await rm(path.join(cwd, 'vendor/example-lib-1.0.0.tgz'));
          return {
            exitCode: 1,
            signal: null,
            descendantsStopped: false,
            stdout: new Uint8Array(),
            stderr: new TextEncoder().encode('install failed\n'),
          };
        }
        return stubDepsRunner()({ argv, cwd });
      };

      await expect(
        upgradeDependencies({
          cwd: root,
          githubApiBaseUrl: server.url,
          runCommand: failingInstall,
        }),
      ).rejects.toBeInstanceOf(DepsUpgradeRolledBack);

      /* New archive removed, deleted old archive restored with exact bytes & mode, manifest & lock restored. */
      expect(await readdir(path.join(root, 'vendor'))).toEqual(['example-lib-1.0.0.tgz']);
      expect(
        Buffer.from(
          await readFile(path.join(root, 'vendor/example-lib-1.0.0.tgz')),
        ).equals(libV1),
      ).toBe(true);
      expect(
        (await stat(path.join(root, 'vendor/example-lib-1.0.0.tgz'))).mode & 0o777,
      ).toBe(0o640);
      expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(
        manifestBefore,
      );
      expect(await readFile(path.join(root, 'bun.lock'), 'utf8')).toBe(lockBefore);
      const untouchedAfter = await stat(
        path.join(root, 'packages/untouched/package.json'),
      );
      expect(untouchedAfter.ino).toBe(untouchedBefore.ino);
      expect(untouchedAfter.mtimeMs).toBe(untouchedBefore.mtimeMs);
    } finally {
      server.close();
    }
  });
});
