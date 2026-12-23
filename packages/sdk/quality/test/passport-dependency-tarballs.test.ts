import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  classifyQualityPassportText,
  inspectQualityPassport,
} from '../../src/doctor-project-checks.ts';
import { validatePassportDependencyTarballs } from '../src/passport-dependency-tarballs.ts';
import {
  DependenciesPolicySchema,
  DependencyTarballKeySchema,
  SignedTarballDependencySchema,
} from '../src/passport-rules-schema.ts';
import {
  PASSPORT_FILE,
  PassportCatalogSchema,
  PassportSchema,
} from '../src/passport-schema.ts';
import { evaluateQuality } from '../src/verdict.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();

function makeEd25519PublicKeyPem(): string {
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return String(pair.publicKey);
}

function makeRsaPublicKeyPem(): string {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return String(pair.publicKey);
}

function git(root: string, ...args: string[]): void {
  requireProcessSync(['git', ...args], root);
}

async function writeTree(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('passport-dep-tarballs-');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

describe('rules.dependencies.tarballs Zod schema', () => {
  const pubPem = makeEd25519PublicKeyPem();

  test('accepts valid inline publicKeyPem, publicKeyFile and tagPrefix declarations', () => {
    for (const key of ['example-lib', '@scope/client-sdk', 'pkg_1.2']) {
      expect(DependencyTarballKeySchema.safeParse(key).success).toBe(true);
    }
    expect(
      SignedTarballDependencySchema.safeParse({
        repository: 'example/lib',
        asset: 'example-lib-{version}.tgz',
        publicKeyPem: pubPem,
      }).success,
    ).toBe(true);
    expect(
      SignedTarballDependencySchema.safeParse({
        repository: 'example/mono',
        asset: 'client-{version}.tgz',
        tagPrefix: 'client-v',
        publicKeyFile: 'keys/client.pub.pem',
      }).success,
    ).toBe(true);

    const passport = {
      schemaVersion: 1,
      identity: { repositoryId: 'example/app' },
      rules: {
        dependencies: {
          pin: { tailwindcss: { range: '^3.4.19', reason: 'Keep v3' } },
          tarballs: {
            'example-lib': {
              repository: 'example/lib',
              asset: 'example-lib-{version}.tgz',
              publicKeyPem: pubPem,
            },
          },
        },
      },
    };
    expect(PassportSchema.safeParse(passport).success).toBe(true);
    expect(PassportCatalogSchema.safeParse(passport).success).toBe(true);
  });

  test('refuses malformed keys, assets, missing/dual public keys, overlap with pin and unknown fields', () => {
    for (const badKey of ['', 'UpperCase', 'packages/app:lib', '../lib']) {
      expect(DependencyTarballKeySchema.safeParse(badKey).success).toBe(false);
    }
    for (const badAsset of [
      'no-version.tgz',
      'a-{version}-{version}.tgz',
      '../escape-{version}.tgz',
      'sub/dir-{version}.tgz',
      'not-tgz-{version}.tar.gz',
      '.hidden-{version}.tgz',
    ]) {
      expect(
        SignedTarballDependencySchema.safeParse({
          repository: 'example/lib',
          asset: badAsset,
          publicKeyPem: pubPem,
        }).success,
      ).toBe(false);
    }
    /* Neither key nor both keys are allowed. */
    expect(
      SignedTarballDependencySchema.safeParse({
        repository: 'example/lib',
        asset: 'example-lib-{version}.tgz',
      }).success,
    ).toBe(false);
    expect(
      SignedTarballDependencySchema.safeParse({
        repository: 'example/lib',
        asset: 'example-lib-{version}.tgz',
        publicKeyPem: pubPem,
        publicKeyFile: 'keys/lib.pub.pem',
      }).success,
    ).toBe(false);
    /* Contradictory pin + tarball for the same package name is refused. */
    expect(
      DependenciesPolicySchema.safeParse({
        pin: { 'example-lib': { range: '^1.0.0', reason: 'Pinned' } },
        tarballs: {
          'example-lib': {
            repository: 'example/lib',
            asset: 'example-lib-{version}.tgz',
            publicKeyPem: pubPem,
          },
        },
      }).success,
    ).toBe(false);
  });
});

describe('validatePassportDependencyTarballs filesystem checks', () => {
  const ed25519Pem = makeEd25519PublicKeyPem();
  const rsaPem = makeRsaPublicKeyPem();

  test('validates file: declarations across root, workspace and standalone release boundary', async () => {
    const root = await writeTree({
      'keys/lib.pub.pem': ed25519Pem,
      'package.json': JSON.stringify({
        name: 'example-mono',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { 'root-lib': 'file:./vendor/root-lib-1.0.0.tgz' },
        devDependencies: { stitchdevkit: '0.310.0' },
      }),
      'packages/web/package.json': JSON.stringify({
        name: '@example/web',
        private: true,
        dependencies: { 'ws-lib': 'file:../../vendor/ws-lib-1.0.0.tgz' },
      }),
      'scripts/release/package.json': JSON.stringify({
        name: 'example-release',
        private: true,
        dependencies: {
          stitchdevkit: '0.310.0',
          'release-lib': 'file:../../vendor/release-lib-1.0.0.tgz',
        },
      }),
    });

    const violations = await validatePassportDependencyTarballs(root, {
      dependencies: {
        tarballs: {
          'root-lib': {
            repository: 'example/root',
            asset: 'root-lib-{version}.tgz',
            publicKeyPem: ed25519Pem,
          },
          'ws-lib': {
            repository: 'example/ws',
            asset: 'ws-lib-{version}.tgz',
            publicKeyFile: 'keys/lib.pub.pem',
          },
          'release-lib': {
            repository: 'example/release',
            asset: 'release-lib-{version}.tgz',
            publicKeyPem: ed25519Pem,
          },
        },
      },
    });
    expect(violations).toEqual([]);
  });

  test('reports non-Ed25519 key, missing key file, symlink key escape and undeclared file: package', async () => {
    const outside = await tempRoot('passport-tarball-outside-');
    await writeFile(path.join(outside, 'outside.pub.pem'), ed25519Pem);
    const root = await writeTree({
      'package.json': JSON.stringify({
        name: 'example-app',
        private: true,
        dependencies: {
          'rsa-lib': 'file:./vendor/rsa-lib-1.0.0.tgz',
          'missing-key-lib': 'file:./vendor/missing-key-lib-1.0.0.tgz',
          'escaped-key-lib': 'file:./vendor/escaped-key-lib-1.0.0.tgz',
          'npm-only-lib': '^1.0.0',
        },
      }),
    });
    await mkdir(path.join(root, 'keys'), { recursive: true });
    await symlink(
      path.join(outside, 'outside.pub.pem'),
      path.join(root, 'keys/escaped.pub.pem'),
    );

    const violations = await validatePassportDependencyTarballs(root, {
      dependencies: {
        tarballs: {
          'rsa-lib': {
            repository: 'example/rsa',
            asset: 'rsa-lib-{version}.tgz',
            publicKeyPem: rsaPem,
          },
          'missing-key-lib': {
            repository: 'example/missing',
            asset: 'missing-key-lib-{version}.tgz',
            publicKeyFile: 'keys/missing.pub.pem',
          },
          'escaped-key-lib': {
            repository: 'example/escaped',
            asset: 'escaped-key-lib-{version}.tgz',
            publicKeyFile: 'keys/escaped.pub.pem',
          },
          'npm-only-lib': {
            repository: 'example/npm-only',
            asset: 'npm-only-lib-{version}.tgz',
            publicKeyPem: ed25519Pem,
          },
        },
      },
    });
    expect(violations.map((v) => ({ code: v.code, key: v.key }))).toEqual([
      { code: 'invalid-public-key-file', key: 'escaped-key-lib' },
      { code: 'missing-public-key-file', key: 'missing-key-lib' },
      { code: 'tarball-package-not-declared', key: 'npm-only-lib' },
      { code: 'invalid-public-key', key: 'rsa-lib' },
    ]);
  });

  test('evaluateQuality and devkit-doctor enforce rules.dependencies.tarballs', async () => {
    const root = await writeTree({
      'package.json': JSON.stringify({
        name: 'example-app',
        dependencies: { 'example-lib': 'file:./vendor/example-lib-1.0.0.tgz' },
      }),
      'src/index.ts': 'console.log(true);\n',
      [PASSPORT_FILE]: JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          dependencies: {
            tarballs: {
              'example-lib': {
                repository: 'example/lib',
                asset: 'example-lib-{version}.tgz',
                publicKeyPem: ed25519Pem,
              },
            },
          },
        },
      }),
    });
    await typecheckedBy(root, ['src/**/*.ts']);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'init');

    expect((await evaluateQuality({ root })).blockingFindings).toEqual([]);
    const doctorPass = await inspectQualityPassport(root);
    expect(doctorPass.check?.status).toBe('passed');

    /* Minimal identity passport with only rules.dependencies.tarballs passes doctor classification. */
    const minimal = classifyQualityPassportText(
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/client-app' },
        rules: {
          dependencies: {
            tarballs: {
              'example-lib': {
                repository: 'example/lib',
                asset: 'example-lib-{version}.tgz',
                publicKeyPem: ed25519Pem,
              },
            },
          },
        },
      }),
    );
    expect(minimal.minimalIdentityPassport).toBe(true);
    expect(minimal.check?.status).toBe('passed');

    /* Removing the file: declaration breaks both evaluateQuality and devkit-doctor. */
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'example-app', dependencies: {} }),
    );
    await expect(evaluateQuality({ root })).rejects.toThrow(
      /rules\.dependencies\.tarballs validation failed/,
    );
    const doctorFail = await inspectQualityPassport(root);
    expect(doctorFail.check).toMatchObject({
      id: 'quality-passport',
      status: 'failed',
      blocking: true,
    });
  });
});
