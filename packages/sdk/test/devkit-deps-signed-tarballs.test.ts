import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  minimalPackageArchive,
  startPackageRegistry,
} from '../../../test/fixtures/package-registry.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { upgradeDependencies } from '../src/deps/upgrade.ts';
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
  const root = await tempRoot('devkit-deps-tarball-');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

describe('devkit-deps signed file: tarball upgrades', () => {
  test('upgrades signed tarballs across root, workspace and standalone install roots with real bun install, dry-run, tagPrefix, publicKeyFile and CLI', async () => {
    const keyA = makeEd25519KeyPair();
    const keyB = makeEd25519KeyPair();
    const libV1 = minimalPackageArchive('example-lib', '1.0.0');
    const libV2 = minimalPackageArchive('example-lib', '2.0.0');
    const libRc = minimalPackageArchive('example-lib', '3.0.0-rc.1');
    const kitV1 = minimalPackageArchive('example-kit', '1.1.0');
    const kitV2 = minimalPackageArchive('example-kit', '1.4.0');
    const localV1 = minimalPackageArchive('local-only', '0.1.0');

    const registry = await startPackageRegistry({
      upstream: null,
      packages: [
        {
          name: 'stitchdevkit',
          distTags: { latest: '0.310.0' },
          versions: { '0.310.0': {} },
        },
        {
          name: 'plain-dep',
          distTags: { latest: '1.2.0' },
          versions: { '1.0.0': {}, '1.2.0': {} },
        },
      ],
    });
    const releases = startSignedReleaseServer({
      'example/lib': [
        signReleaseAssets({
          tagName: 'v3.0.0-rc.1',
          prerelease: true,
          signingKey: keyA,
          tarballs: { 'example-lib-3.0.0-rc.1.tgz': libRc },
        }),
        signReleaseAssets({
          tagName: 'v2.0.0',
          signingKey: keyA,
          tarballs: { 'example-lib-2.0.0.tgz': libV2 },
        }),
      ],
      'example/monorepo': [
        signReleaseAssets({
          tagName: 'other-v9.0.0',
          signingKey: keyB,
          tarballs: {
            'example-kit-9.0.0.tgz': minimalPackageArchive('example-kit', '9.0.0'),
          },
        }),
        signReleaseAssets({
          tagName: 'kit-v1.4.0',
          signingKey: keyB,
          tarballs: { 'example-kit-1.4.0.tgz': kitV2 },
        }),
      ],
    });

    try {
      const npmrc = `registry=${registry.url}\n`;
      const root = await writeTree({
        '.npmrc': npmrc,
        'scripts/release/.npmrc': npmrc,
        'keys/example-kit.pub.pem': keyB.publicKeyPem,
        'vendor/lib/example-lib-1.0.0.tgz': libV1,
        'vendor/kit/example-kit-1.1.0.tgz': kitV1,
        'vendor/local-only-0.1.0.tgz': localV1,
        '.passport.json': json({
          schemaVersion: 1,
          identity: { repositoryId: 'example/shop' },
          rules: {
            dependencies: {
              tarballs: {
                'example-lib': {
                  repository: 'example/lib',
                  asset: 'example-lib-{version}.tgz',
                  publicKeyPem: keyA.publicKeyPem,
                },
                'example-kit': {
                  repository: 'example/monorepo',
                  asset: 'example-kit-{version}.tgz',
                  tagPrefix: 'kit-v',
                  publicKeyFile: 'keys/example-kit.pub.pem',
                },
              },
            },
          },
        }),
        'package.json': json({
          name: 'shop',
          private: true,
          workspaces: ['packages/*'],
          dependencies: {
            'example-lib': 'file:./vendor/lib/example-lib-1.0.0.tgz',
            'local-only': 'file:./vendor/local-only-0.1.0.tgz',
            'plain-dep': '^1.0.0',
          },
          devDependencies: { stitchdevkit: '0.310.0' },
        }),
        'packages/web/package.json': json(
          {
            name: '@shop/web',
            private: true,
            dependencies: {
              'example-lib': 'file:../../vendor/lib/example-lib-1.0.0.tgz',
              'example-kit': 'file:../../vendor/kit/example-kit-1.1.0.tgz',
            },
          },
          4,
        ),
        'scripts/release/package.json': json({
          name: 'shop-release',
          private: true,
          dependencies: {
            stitchdevkit: '0.310.0',
            'example-lib': 'file:../../vendor/lib/example-lib-1.0.0.tgz',
          },
        }),
      });

      const cacheDir = await tempRoot('devkit-deps-tarball-cache-');
      const runCli = (...args: string[]) =>
        runProcess([process.execPath, '--no-env-file', DEPS_CLI, ...args], root, {
          environmentWith: { BUN_INSTALL_CACHE_DIR: cacheDir },
        });

      /* Dry-run verifies SHA256SUMS + Ed25519 signature without downloading tarballs or writing disk. */
      const dry = await runCli(
        'upgrade',
        '--dry-run',
        '--json',
        `--cwd=${root}`,
        `--github-api-base=${releases.url}`,
      );
      expect(dry.exitCode).toBe(0);
      const dryReport = JSON.parse(dry.stdout);
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.manifestsUpdated).toEqual([]);
      expect(dryReport.tarballs).toEqual([
        {
          packageName: 'example-kit',
          repository: 'example/monorepo',
          tagName: 'kit-v1.4.0',
          version: '1.4.0',
          assetName: 'example-kit-1.4.0.tgz',
          sha256: sha256Hex(kitV2),
          archivePaths: ['vendor/kit/example-kit-1.4.0.tgz'],
          replacedArchivePaths: ['vendor/kit/example-kit-1.1.0.tgz'],
        },
        {
          packageName: 'example-lib',
          repository: 'example/lib',
          tagName: 'v2.0.0',
          version: '2.0.0',
          assetName: 'example-lib-2.0.0.tgz',
          sha256: sha256Hex(libV2),
          archivePaths: ['vendor/lib/example-lib-2.0.0.tgz'],
          replacedArchivePaths: ['vendor/lib/example-lib-1.0.0.tgz'],
        },
      ]);
      expect(releases.requests.some((req) => req.endsWith('.tgz'))).toBe(false);
      expect(await readdir(path.join(root, 'vendor/lib'))).toEqual([
        'example-lib-1.0.0.tgz',
      ]);

      /* Apply downloads, verifies SHA-256, writes atomically, updates all 3 manifests, runs bun install and deletes old tarballs. */
      const applied = await runCli(
        'upgrade',
        '--json',
        `--cwd=${root}`,
        `--github-api-base=${releases.url}`,
      );
      if (applied.exitCode !== 0) {
        throw new Error(`CLI failed:\n${applied.stderr}\n${applied.stdout}`);
      }
      const appliedReport = JSON.parse(applied.stdout);
      expect(appliedReport).toMatchObject({
        status: 'ok',
        installRoots: ['.', 'scripts/release'],
        remainingUnpinnedStable: [],
      });
      expect(appliedReport.skipped).toContainEqual({
        relativeManifestPath: 'package.json',
        section: 'dependencies',
        packageName: 'local-only',
        spec: 'file:./vendor/local-only-0.1.0.tgz',
        reason: 'skipped file: spec',
      });
      expect(await readdir(path.join(root, 'vendor/lib'))).toEqual([
        'example-lib-2.0.0.tgz',
      ]);
      expect(await readdir(path.join(root, 'vendor/kit'))).toEqual([
        'example-kit-1.4.0.tgz',
      ]);
      expect(
        (await stat(path.join(root, 'vendor/lib/example-lib-2.0.0.tgz'))).mode & 0o777,
      ).toBe(0o644);
      expect(
        JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).dependencies,
      ).toEqual({
        'example-lib': 'file:./vendor/lib/example-lib-2.0.0.tgz',
        'local-only': 'file:./vendor/local-only-0.1.0.tgz',
        'plain-dep': '^1.2.0',
      });
      const webRaw = await readFile(path.join(root, 'packages/web/package.json'), 'utf8');
      expect(webRaw).toContain('\n    "dependencies": {\n');
      expect(JSON.parse(webRaw).dependencies).toEqual({
        'example-lib': 'file:../../vendor/lib/example-lib-2.0.0.tgz',
        'example-kit': 'file:../../vendor/kit/example-kit-1.4.0.tgz',
      });
      expect(
        JSON.parse(
          await readFile(path.join(root, 'scripts/release/package.json'), 'utf8'),
        ).dependencies,
      ).toEqual({
        stitchdevkit: '0.310.0',
        'example-lib': 'file:../../vendor/lib/example-lib-2.0.0.tgz',
      });
      expect(
        JSON.parse(
          await readFile(
            path.join(root, 'node_modules/example-lib/package.json'),
            'utf8',
          ),
        ).version,
      ).toBe('2.0.0');
      expect(
        JSON.parse(
          await readFile(
            path.join(root, 'scripts/release/node_modules/example-lib/package.json'),
            'utf8',
          ),
        ).version,
      ).toBe('2.0.0');

      /* Re-running when already at latest is a no-op with 0 changes. */
      const second = await runCli(
        'upgrade',
        '--json',
        `--cwd=${root}`,
        `--github-api-base=${releases.url}`,
      );
      expect(second.exitCode).toBe(0);
      expect(JSON.parse(second.stdout)).toMatchObject({
        status: 'ok',
        changes: [],
        tarballs: [],
        manifestsUpdated: [],
      });
    } finally {
      registry.close();
      releases.close();
    }
  }, 60_000);

  test('keeps a superseded archive on disk when another manifest entry still references it', async () => {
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
          dependencies: {
            'example-lib': 'file:./vendor/example-lib-1.0.0.tgz',
            'legacy-alias': 'file:./vendor/example-lib-1.0.0.tgz',
          },
        }),
      });
      const result = await upgradeDependencies({
        cwd: root,
        githubApiBaseUrl: server.url,
        runCommand: stubDepsRunner(),
      });
      expect(result.tarballs).toEqual([
        {
          packageName: 'example-lib',
          repository: 'example/lib',
          tagName: 'v2.0.0',
          version: '2.0.0',
          assetName: 'example-lib-2.0.0.tgz',
          sha256: sha256Hex(libV2),
          archivePaths: ['vendor/example-lib-2.0.0.tgz'],
          replacedArchivePaths: [],
        },
      ]);
      expect((await readdir(path.join(root, 'vendor'))).sort()).toEqual([
        'example-lib-1.0.0.tgz',
        'example-lib-2.0.0.tgz',
      ]);
    } finally {
      server.close();
    }
  });
});
