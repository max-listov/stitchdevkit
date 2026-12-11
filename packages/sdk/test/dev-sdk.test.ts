import { describe, expect, test } from 'bun:test';
import {
  mkdir,
  readFile,
  rmdir,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import {
  classifyForbiddenLocalDevSdkSpec,
  extractAllManifestDependencySpecs,
} from '../src/consumer-dev-delivery-spec.ts';
import {
  clearDevSdk,
  DEV_SDK_MANIFEST_SCHEMA_VERSION,
  DevSdkRefusal,
  defaultDevSdkDir,
  devSdkConsumerBackupPath,
  devSdkTarballFilename,
  ensurePrivateDevSdkDir,
  formatDevSdkVersion,
  inspectDevSdkStatus,
  isDevSdkTarballFilename,
  publishDevSdk,
  readDevSdkManifest,
  restoreDevSdkInConsumer,
  useDevSdkInConsumer,
} from '../src/dev-sdk/index.ts';

const tempRoot = temporaryRoots();
const HASH_A = sha256Hex('fixture-sdk-source-a');
const HASH_B = sha256Hex('fixture-sdk-source-b');
const HASH_C = sha256Hex('fixture-sdk-source-c');
const HASH_D = sha256Hex('fixture-sdk-source-d');

describe('classifyForbiddenLocalDevSdkSpec and universal release guard', () => {
  test('classifies forbidden local dev-sdk and absolute/home file: specs and allows relative vendored releases', () => {
    expect(
      classifyForbiddenLocalDevSdkSpec(
        'file:/Users/fixture-user/.cache/example-product/dev-sdk/example-sdk-0.4.20-dev.s701c7ad702e8.tgz',
      ),
    ).toBe('absolute file: path');
    expect(classifyForbiddenLocalDevSdkSpec('file:///home/fixture-user/pkg.tgz')).toBe(
      'absolute file: path',
    );
    expect(classifyForbiddenLocalDevSdkSpec('file:C:/dev/pkg.tgz')).toBe(
      'absolute file: path',
    );
    expect(classifyForbiddenLocalDevSdkSpec('file:C:\\dev\\pkg.tgz')).toBe(
      'absolute file: path',
    );
    expect(
      classifyForbiddenLocalDevSdkSpec(
        'file:~/.cache/example-product/dev-sdk/example-sdk-0.1.0-dev.s0123456789ab.tgz',
      ),
    ).toBe('home-relative file: path');
    expect(
      classifyForbiddenLocalDevSdkSpec(
        'file:../.cache/example-product/dev-sdk/example-sdk-1.0.0.tgz',
      ),
    ).toBe('local dev-sdk cache path');
    expect(
      classifyForbiddenLocalDevSdkSpec(
        'file:./vendor/example-sdk-1.2.3-dev.s0123456789ab.tgz',
      ),
    ).toBe('local dev-sdk prerelease tarball');
    expect(
      classifyForbiddenLocalDevSdkSpec(
        'file:.devkit/dev-tarballs/stitchdevkit-dev-0123456789ab.tgz',
      ),
    ).toBe('local dev-sdk prerelease tarball');

    /* Negative controls: legitimate vendored release archives and standard specs pass cleanly. */
    expect(
      classifyForbiddenLocalDevSdkSpec(
        'file:../../data/vendor/example-sdk/1.2.3/example-sdk-1.2.3.tgz',
      ),
    ).toBeNull();
    expect(classifyForbiddenLocalDevSdkSpec('file:./vendor/pkg-0.4.2.tgz')).toBeNull();
    expect(classifyForbiddenLocalDevSdkSpec('^1.2.3')).toBeNull();
    expect(classifyForbiddenLocalDevSdkSpec('1.2.3')).toBeNull();
    expect(classifyForbiddenLocalDevSdkSpec('workspace:*')).toBeNull();
    expect(classifyForbiddenLocalDevSdkSpec('catalog:')).toBeNull();
  });

  test('refuses forbidden local dev-sdk specs across root, workspace, and overrides while allowing vendored releases', async () => {
    const root = await tempRoot('dev-sdk-release-guard-');
    await mkdir(path.join(root, 'packages/web'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'fixture-consumer',
          private: true,
          workspaces: ['packages/*'],
          dependencies: {
            'example-vendored':
              'file:../../data/vendor/example-sdk/1.2.3/example-sdk-1.2.3.tgz',
            zod: '^4.6.7',
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'packages/web/package.json'),
      `${JSON.stringify(
        {
          name: 'fixture-web',
          private: true,
          dependencies: { 'local-vendor': 'file:./vendor/pkg-0.4.2.tgz' },
        },
        null,
        2,
      )}\n`,
    );
    await expect(assertNoConsumerDevDeliveryForRelease(root)).resolves.toBeUndefined();

    /* Workspace devDependencies referencing local dev-sdk tarball fails closed with path, pkg, section, reason. */
    await writeFile(
      path.join(root, 'packages/web/package.json'),
      `${JSON.stringify(
        {
          name: 'fixture-web',
          private: true,
          devDependencies: {
            '@example/client':
              'file:/Users/fixture-user/.cache/example-sdk/dev-sdk/example-client-0.4.20-dev.s701c7ad702e8.tgz',
          },
        },
        null,
        2,
      )}\n`,
    );
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      /release-dev-delivery-refused:.*packages\/web\/package\.json.*"@example\/client".*devDependencies.*absolute file: path/u,
    );

    /* Root nested overrides referencing dev-sdk prerelease tarball also fails closed. */
    await writeFile(
      path.join(root, 'packages/web/package.json'),
      `${JSON.stringify({ name: 'fixture-web', private: true }, null, 2)}\n`,
    );
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'fixture-consumer',
          private: true,
          workspaces: ['packages/*'],
          overrides: {
            outer: {
              'example-sdk': 'file:./vendor/example-sdk-0.4.20-dev.s701c7ad702e8.tgz',
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      /release-dev-delivery-refused:.*package\.json.*"outer > example-sdk".*overrides.*local dev-sdk prerelease tarball/u,
    );

    expect(
      extractAllManifestDependencySpecs({
        dependencies: { a: '1.0.0' },
        overrides: { b: { c: 'file:./x.tgz' } },
      }),
    ).toEqual([
      { section: 'dependencies', name: 'a', spec: '1.0.0' },
      { section: 'overrides', name: 'b > c', spec: 'file:./x.tgz' },
    ]);
  });
});

describe('stitchdevkit/dev-sdk contract, store, rotation, and status', () => {
  test('validates naming helpers for scoped and unscoped packages', () => {
    expect(defaultDevSdkDir('example-sdk', '/Users/fixture-user')).toBe(
      '/Users/fixture-user/.cache/example-sdk/dev-sdk',
    );
    expect(() => defaultDevSdkDir('../escape', '/Users/fixture-user')).toThrow(
      DevSdkRefusal,
    );

    const devVersion = formatDevSdkVersion('0.4.20', HASH_A);
    expect(devVersion).toBe(`0.4.20-dev.s${HASH_A.slice(0, 12)}`);
    expect(devSdkTarballFilename('example-sdk', devVersion)).toBe(
      `example-sdk-${devVersion}.tgz`,
    );
    expect(devSdkTarballFilename('@example/client', devVersion)).toBe(
      `example-client-${devVersion}.tgz`,
    );
    expect(
      isDevSdkTarballFilename(`example-client-${devVersion}.tgz`, '@example/client'),
    ).toBe(true);
    expect(
      isDevSdkTarballFilename(`other-client-${devVersion}.tgz`, '@example/client'),
    ).toBe(false);
    expect(isDevSdkTarballFilename('example-sdk-0.4.20.tgz')).toBe(false);
  });

  test('publishes with 0700/0600 modes, reuses on matching hash, rebuilds on --force, rotates to 3, and clears cleanly', async () => {
    const base = await tempRoot('dev-sdk-store-');
    const sdkDir = defaultDevSdkDir('example-sdk', base);
    const sourceDir = path.join(base, 'repo');
    await mkdir(sourceDir, { recursive: true });
    expect((await inspectDevSdkStatus({ sdkDir })).state).toBe('absent');

    let packCalls = 0;
    const first = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_A,
      head: 'abc1234',
      sourceDir,
      now: () => new Date('2026-12-11T08:00:00.000Z'),
      pack: async ({ stageDir, devVersion }) => {
        packCalls += 1;
        const stagedFile = path.join(stageDir, `${devVersion}.tgz`);
        await writeFile(stagedFile, Buffer.from(`payload-${devVersion}-${packCalls}`));
        return { tarballPath: stagedFile };
      },
    });
    expect(first.reused).toBe(false);
    expect(packCalls).toBe(1);
    expect(first.manifest.schemaVersion).toBe(DEV_SDK_MANIFEST_SCHEMA_VERSION);
    expect((await stat(sdkDir)).mode & 0o777).toBe(0o700);
    expect((await stat(first.manifest.tarball)).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(sdkDir, 'current.json'))).mode & 0o777).toBe(0o600);

    const reused = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_A,
      head: 'abc1234',
      sourceDir,
      pack: async () => {
        packCalls += 1;
        return { tarballBytes: Buffer.from('must-not-run') };
      },
    });
    expect(reused.reused).toBe(true);
    expect(packCalls).toBe(1);

    const forced = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_A,
      head: 'abc1234',
      sourceDir,
      force: true,
      pack: async () => {
        packCalls += 1;
        return { tarballBytes: Buffer.from('rebuilt-forced-payload') };
      },
    });
    expect(forced.reused).toBe(false);
    expect(packCalls).toBe(2);
    expect(forced.manifest.tarballSha256).toBe(
      sha256Hex(Buffer.from('rebuilt-forced-payload')),
    );

    /* Preserve unrelated files and symlinks while rotating older dev-sdk tarballs beyond keepTarballs=3. */
    const unrelatedFile = path.join(sdkDir, 'keep-me.txt');
    const strayLink = path.join(sdkDir, 'example-client-0.4.19-dev.s000000000000.tgz');
    await writeFile(unrelatedFile, 'preserve');
    await symlink(unrelatedFile, strayLink);

    const t0 = new Date('2026-12-11T08:01:00.000Z');
    const t1 = new Date('2026-12-11T08:02:00.000Z');
    const t2 = new Date('2026-12-11T08:03:00.000Z');
    await utimes(forced.manifest.tarball, t0, t0);
    const second = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_B,
      head: 'def5678',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('payload-b') }),
    });
    await utimes(second.manifest.tarball, t1, t1);
    const third = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_C,
      head: 'ghi9012',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('payload-c') }),
    });
    await utimes(third.manifest.tarball, t2, t2);
    const fourth = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_D,
      head: 'jkl3456',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('payload-d') }),
    });
    expect(fourth.rotatedFiles).toEqual([path.basename(forced.manifest.tarball)]);

    expect(
      (
        await inspectDevSdkStatus({
          sdkDir,
          expectedPackage: '@example/client',
          currentSourceHash: HASH_D,
        })
      ).state,
    ).toBe('current');
    expect(
      (
        await inspectDevSdkStatus({
          sdkDir,
          expectedPackage: '@example/client',
          currentSourceHash: HASH_A,
        })
      ).state,
    ).toBe('stale');

    /* Tampering with tarball bytes marks status broken. */
    await writeFile(fourth.manifest.tarball, 'tampered-bytes');
    const brokenStatus = await inspectDevSdkStatus({
      sdkDir,
      expectedPackage: '@example/client',
      currentSourceHash: HASH_D,
    });
    expect(brokenStatus.state).toBe('broken');
    expect(brokenStatus.detail).toContain('SHA-256 mismatch');

    const cleared = await clearDevSdk({ sdkDir, packageName: '@example/client' });
    expect(cleared.removedFiles).toContain('current.json');
    expect(cleared.removedFiles).toHaveLength(4);
    expect(await readFile(unrelatedFile, 'utf8')).toBe('preserve');
    await unlink(strayLink);
  });

  test('refuses symlinked sdkDir and current.json fail-closed across store and status', async () => {
    const base = await tempRoot('dev-sdk-symlinks-');
    const realDir = path.join(base, 'real-dir');
    const linkedDir = path.join(base, 'linked-sdk-dir');
    await mkdir(realDir, { recursive: true });
    await symlink(realDir, linkedDir);

    await expect(ensurePrivateDevSdkDir(linkedDir)).rejects.toThrow(DevSdkRefusal);
    await expect(readDevSdkManifest(linkedDir)).rejects.toThrow(DevSdkRefusal);
    await expect(clearDevSdk({ sdkDir: linkedDir })).rejects.toThrow(DevSdkRefusal);
    expect((await inspectDevSdkStatus({ sdkDir: linkedDir })).state).toBe('broken');

    const safeDir = path.join(base, 'safe-dir');
    await ensurePrivateDevSdkDir(safeDir);
    const outsideFile = path.join(base, 'outside.json');
    await writeFile(outsideFile, '{}');
    await symlink(outsideFile, path.join(safeDir, 'current.json'));
    await expect(readDevSdkManifest(safeDir)).rejects.toThrow(DevSdkRefusal);
    expect((await inspectDevSdkStatus({ sdkDir: safeDir })).state).toBe('broken');
  });
});

describe('stitchdevkit/dev-sdk consumer use and restore', () => {
  test('wires tarball into consumer manifests, preserves pre-dev backup on re-use, and restores without losing live edits', async () => {
    const base = await tempRoot('dev-sdk-consumer-');
    const sdkDir = path.join(base, 'sdk-cache');
    const sourceDir = path.join(base, 'sdk-src');
    const consumerRoot = path.join(base, 'consumer');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(path.join(consumerRoot, 'packages/app'), { recursive: true });

    const pub1 = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_A,
      head: 'aaa1111',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('tarball-v1') }),
    });
    const pub2 = await publishDevSdk({
      sdkDir,
      packageName: '@example/client',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_B,
      head: 'bbb2222',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('tarball-v2') }),
    });

    const rootManifest = path.join(consumerRoot, 'package.json');
    const childManifest = path.join(consumerRoot, 'packages/app/package.json');
    await writeFile(
      rootManifest,
      `${JSON.stringify(
        {
          name: 'fixture-consumer',
          private: true,
          workspaces: ['packages/*'],
          dependencies: { '@example/client': '0.4.19', zod: '^4.6.7' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      childManifest,
      `${JSON.stringify(
        {
          name: 'fixture-app',
          private: true,
          dependencies: { '@example/client': '0.4.19' },
        },
        null,
        2,
      )}\n`,
    );

    const used1 = await useDevSdkInConsumer({
      consumerRoot,
      manifestFiles: [rootManifest, childManifest],
      packageName: '@example/client',
      tarballPath: pub1.manifest.tarball,
      devVersion: pub1.manifest.devVersion,
      sdkContentHash: pub1.manifest.sdkContentHash,
      tarballSha256: pub1.manifest.tarballSha256,
    });
    expect(used1.backupPath).toBe(
      devSdkConsumerBackupPath(consumerRoot, '@example/client'),
    );
    expect(used1.spec).toBe(`file:${pub1.manifest.tarball}`);

    /* Release guard MUST block while consumer has active dev-sdk wiring. */
    await expect(assertNoConsumerDevDeliveryForRelease(consumerRoot)).rejects.toThrow(
      'release-dev-delivery-refused',
    );

    /* Re-running use with pub2 preserves the ORIGINAL 0.4.19 pin in backup. */
    await useDevSdkInConsumer({
      consumerRoot,
      manifestFiles: [rootManifest, childManifest],
      packageName: '@example/client',
      tarballPath: pub2.manifest.tarball,
      devVersion: pub2.manifest.devVersion,
      sdkContentHash: pub2.manifest.sdkContentHash,
      tarballSha256: pub2.manifest.tarballSha256,
    });

    /* Make an unrelated live edit during dev; restore MUST preserve it! */
    const editedRoot = JSON.parse(await readFile(rootManifest, 'utf8'));
    editedRoot.dependencies['new-feature-dep'] = '^1.0.0';
    await writeFile(rootManifest, `${JSON.stringify(editedRoot, null, 2)}\n`);

    const restored = await restoreDevSdkInConsumer({
      consumerRoot,
      packageName: '@example/client',
    });
    expect(restored.restoredManifests).toEqual([rootManifest, childManifest]);

    const afterRoot = JSON.parse(await readFile(rootManifest, 'utf8'));
    expect(afterRoot.dependencies['@example/client']).toBe('0.4.19');
    expect(afterRoot.dependencies['new-feature-dep']).toBe('^1.0.0');
    const afterChild = JSON.parse(await readFile(childManifest, 'utf8'));
    expect(afterChild.dependencies['@example/client']).toBe('0.4.19');

    /* After restore, release guard passes cleanly again! */
    await expect(
      assertNoConsumerDevDeliveryForRelease(consumerRoot),
    ).resolves.toBeUndefined();

    /* Integrity mismatch on use fails closed without modifying manifest. */
    await expect(
      useDevSdkInConsumer({
        consumerRoot,
        packageName: '@example/client',
        tarballPath: pub2.manifest.tarball,
        devVersion: pub2.manifest.devVersion,
        sdkContentHash: pub2.manifest.sdkContentHash,
        tarballSha256: sha256Hex('wrong-bytes'),
      }),
    ).rejects.toThrow(DevSdkRefusal);
    await expect(
      restoreDevSdkInConsumer({ consumerRoot, packageName: '@example/client' }),
    ).rejects.toThrow(DevSdkRefusal);
  });

  test('rejects escaped manifest.tarball, mismatched devVersion, and relative homeDir fail-closed', async () => {
    expect(() => defaultDevSdkDir('example-sdk', 'relative/home')).toThrow(DevSdkRefusal);

    const base = await tempRoot('dev-sdk-confinement-');
    const sdkDir = path.join(base, 'sdk-cache');
    const sourceDir = path.join(base, 'src');
    const outsideFile = path.join(base, 'outside.tgz');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(outsideFile, Buffer.from('outside-payload'));
    const outsideSha = sha256Hex(Buffer.from('outside-payload'));

    const published = await publishDevSdk({
      sdkDir,
      packageName: 'example-sdk',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_A,
      head: 'abc1234',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('inside-payload') }),
    });

    /* Escape attempt: manifest.tarball points outside sdkDir with matching SHA-256 -> MUST stay broken/null. */
    const escapedManifest = {
      ...published.manifest,
      tarball: outsideFile,
      tarballSha256: outsideSha,
    };
    await writeFile(
      path.join(sdkDir, 'current.json'),
      `${JSON.stringify(escapedManifest, null, 2)}\n`,
    );
    expect(await readDevSdkManifest(sdkDir)).toBeNull();
    const escapedStatus = await inspectDevSdkStatus({
      sdkDir,
      currentSourceHash: HASH_A,
    });
    expect(escapedStatus.state).toBe('broken');
    expect(escapedStatus.tarballExists).toBe(false);
    expect(escapedStatus.detail).toContain('canonical path');

    /* Mismatched devVersion vs baseVersion + sdkContentHash -> MUST stay broken/null. */
    const skewedManifest = {
      ...published.manifest,
      devVersion: formatDevSdkVersion('0.4.20', HASH_B),
    };
    await writeFile(
      path.join(sdkDir, 'current.json'),
      `${JSON.stringify(skewedManifest, null, 2)}\n`,
    );
    expect(await readDevSdkManifest(sdkDir)).toBeNull();
    const skewedStatus = await inspectDevSdkStatus({
      sdkDir,
      currentSourceHash: HASH_A,
    });
    expect(skewedStatus.state).toBe('broken');
    expect(skewedStatus.detail).toContain('devVersion');
  });

  test('refuses symlinked intermediate directories and .devkit, stages restore atomically, blocks backup poisoning, dedupes manifests, and preserves formatting', async () => {
    const base = await tempRoot('dev-sdk-consumer-hardening-');
    const sdkDir = path.join(base, 'sdk-cache');
    const sourceDir = path.join(base, 'src');
    const outsideDir = path.join(base, 'outside');
    const consumerRoot = path.join(base, 'consumer');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(path.join(consumerRoot, 'packages'), { recursive: true });
    await writeFile(
      path.join(outsideDir, 'package.json'),
      `${JSON.stringify({ name: 'outside', dependencies: { 'example-sdk': '1.0.0' } }, null, 2)}\n`,
    );
    await symlink(outsideDir, path.join(consumerRoot, 'packages/app'));

    const published = await publishDevSdk({
      sdkDir,
      packageName: 'example-sdk',
      baseVersion: '0.4.20',
      sdkContentHash: HASH_A,
      head: 'abc1234',
      sourceDir,
      pack: async () => ({ tarballBytes: Buffer.from('tarball-bytes') }),
    });

    /* Intermediate symlink escape refused in useDevSdkInConsumer. */
    await expect(
      useDevSdkInConsumer({
        consumerRoot,
        manifestFiles: ['packages/app/package.json'],
        packageName: 'example-sdk',
        tarballPath: published.manifest.tarball,
        devVersion: published.manifest.devVersion,
        sdkContentHash: published.manifest.sdkContentHash,
        tarballSha256: published.manifest.tarballSha256,
      }),
    ).rejects.toThrow(DevSdkRefusal);

    /* Symlinked .devkit refused in BOTH useDevSdkInConsumer and restoreDevSdkInConsumer. */
    const outsideDevkit = path.join(base, 'outside-devkit');
    await mkdir(outsideDevkit, { recursive: true });
    await symlink(outsideDevkit, path.join(consumerRoot, '.devkit'));
    const rootManifest = path.join(consumerRoot, 'package.json');
    const formattedManifest = [
      '{',
      '    "name": "fixture-consumer",',
      '    "workspaces": ["packages/*"],',
      '    "dependencies": {',
      '        "example-sdk": "1.0.0",',
      '        "zod": "^4.6.7"',
      '    }',
      '}',
      '',
    ].join('\n');
    await writeFile(rootManifest, formattedManifest);
    await expect(
      useDevSdkInConsumer({
        consumerRoot,
        packageName: 'example-sdk',
        tarballPath: published.manifest.tarball,
        devVersion: published.manifest.devVersion,
        sdkContentHash: published.manifest.sdkContentHash,
        tarballSha256: published.manifest.tarballSha256,
      }),
    ).rejects.toThrow(DevSdkRefusal);
    await expect(
      restoreDevSdkInConsumer({ consumerRoot, packageName: 'example-sdk' }),
    ).rejects.toThrow(DevSdkRefusal);
    await unlink(path.join(consumerRoot, '.devkit'));

    /* Deduplicates manifestFiles (['package.json', './package.json']) and preserves 4-space formatting + compact arrays. */
    const deduped = await useDevSdkInConsumer({
      consumerRoot,
      manifestFiles: ['package.json', './package.json'],
      packageName: 'example-sdk',
      tarballPath: published.manifest.tarball,
      devVersion: published.manifest.devVersion,
      sdkContentHash: published.manifest.sdkContentHash,
      tarballSha256: published.manifest.tarballSha256,
    });
    expect(deduped.updatedManifests).toEqual([rootManifest]);
    const duringDevText = await readFile(rootManifest, 'utf8');
    expect(duringDevText).toContain('    "workspaces": ["packages/*"],');
    expect(duringDevText).toContain(
      `        "example-sdk": "file:${published.manifest.tarball}",`,
    );

    await restoreDevSdkInConsumer({ consumerRoot, packageName: 'example-sdk' });
    expect(await readFile(rootManifest, 'utf8')).toBe(formattedManifest);

    /* Backup poisoning refusal when package.json already holds a forbidden file:/... without backup. */
    await writeFile(
      rootManifest,
      `${JSON.stringify(
        {
          name: 'fixture-consumer',
          dependencies: {
            'example-sdk': `file:${published.manifest.tarball}`,
          },
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      useDevSdkInConsumer({
        consumerRoot,
        packageName: 'example-sdk',
        tarballPath: published.manifest.tarball,
        devVersion: published.manifest.devVersion,
        sdkContentHash: published.manifest.sdkContentHash,
        tarballSha256: published.manifest.tarballSha256,
      }),
    ).rejects.toThrow(DevSdkRefusal);

    /* Partial restore refusal: manifest #1 remains untouched when manifest #2 is missing or symlink-escaped. */
    const twoRoot = await tempRoot('dev-sdk-two-pass-');
    await mkdir(path.join(twoRoot, 'packages/one'), { recursive: true });
    await mkdir(path.join(twoRoot, 'packages/two'), { recursive: true });
    const m1 = path.join(twoRoot, 'packages/one/package.json');
    const m2 = path.join(twoRoot, 'packages/two/package.json');
    await writeFile(
      m1,
      `${JSON.stringify({ name: 'one', dependencies: { 'example-sdk': '1.0.0' } }, null, 2)}\n`,
    );
    await writeFile(
      m2,
      `${JSON.stringify({ name: 'two', dependencies: { 'example-sdk': '1.0.0' } }, null, 2)}\n`,
    );
    await useDevSdkInConsumer({
      consumerRoot: twoRoot,
      manifestFiles: [m1, m2],
      packageName: 'example-sdk',
      tarballPath: published.manifest.tarball,
      devVersion: published.manifest.devVersion,
      sdkContentHash: published.manifest.sdkContentHash,
      tarballSha256: published.manifest.tarballSha256,
    });
    const m1DuringDev = await readFile(m1, 'utf8');
    await unlink(m2);
    await expect(
      restoreDevSdkInConsumer({ consumerRoot: twoRoot, packageName: 'example-sdk' }),
    ).rejects.toThrow(DevSdkRefusal);
    expect(await readFile(m1, 'utf8')).toBe(m1DuringDev);

    /* Also verify symlinked intermediate directory and malformed JSON refused during restoreDevSdkInConsumer without touching m1. */
    await writeFile(m2, '{ not json');
    await expect(
      restoreDevSdkInConsumer({ consumerRoot: twoRoot, packageName: 'example-sdk' }),
    ).rejects.toThrow(DevSdkRefusal);
    expect(await readFile(m1, 'utf8')).toBe(m1DuringDev);

    await unlink(m2);
    await rmdir(path.join(twoRoot, 'packages/two'));
    await symlink(outsideDir, path.join(twoRoot, 'packages/two'));
    await expect(
      restoreDevSdkInConsumer({ consumerRoot: twoRoot, packageName: 'example-sdk' }),
    ).rejects.toThrow(DevSdkRefusal);
    expect(await readFile(m1, 'utf8')).toBe(m1DuringDev);
  });

  test('refuses standalone .devkit/dev-sdk-restore-*.json in root and workspace even with clean semver package.json', async () => {
    const root = await tempRoot('dev-sdk-stray-backup-');
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await mkdir(path.join(root, 'packages/app/.devkit'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'fixture-root',
          private: true,
          workspaces: ['packages/*'],
          dependencies: { 'example-sdk': '1.0.0' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'packages/app/package.json'),
      `${JSON.stringify({ name: 'fixture-app', private: true, dependencies: { 'example-sdk': '1.0.0' } }, null, 2)}\n`,
    );

    const rootBackup = path.join(root, '.devkit/dev-sdk-restore-example-sdk.json');
    await writeFile(rootBackup, '{}\n');
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      /release-dev-delivery-refused:.*\.devkit\/dev-sdk-restore-example-sdk\.json/u,
    );

    await unlink(rootBackup);
    const wsBackup = path.join(
      root,
      'packages/app/.devkit/dev-sdk-restore-example-sdk.json',
    );
    await writeFile(wsBackup, '{}\n');
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      /release-dev-delivery-refused:.*packages\/app\/\.devkit\/dev-sdk-restore-example-sdk\.json/u,
    );

    await unlink(wsBackup);
    await expect(assertNoConsumerDevDeliveryForRelease(root)).resolves.toBeUndefined();
  });
});
