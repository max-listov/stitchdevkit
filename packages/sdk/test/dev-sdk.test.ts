import { describe, expect, test } from 'bun:test';
import {
  mkdir,
  readFile,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import {
  classifyForbiddenLocalDevSdkSpec,
  extractAllManifestDependencySpecs,
} from '../src/consumer-dev-delivery-spec.ts';
import {
  DEV_SDK_MANIFEST_SCHEMA_VERSION,
  DevSdkRefusal,
  defaultDevSdkDir,
  devSdkTarballFilename,
  formatDevSdkVersion,
  isDevSdkTarballFilename,
} from '../src/dev-sdk/contract.ts';
import { restampArchiveVersion } from '../src/dev-sdk/restamp.ts';
import { inspectDevSdkStatus } from '../src/dev-sdk/status.ts';
import {
  clearDevSdk,
  ensurePrivateDevSdkDir,
  publishDevSdk,
  readDevSdkManifest,
} from '../src/dev-sdk/store.ts';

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
        catalog: { d: '^2.0.0' },
        catalogs: { team: { e: 'file:.devkit/trials/e-0123456789ab.tgz' }, bad: null },
        workspaces: {
          packages: ['packages/*'],
          catalog: { f: '3.0.0' },
          catalogs: { 'devkit-trial': { g: 'file:.devkit/trials/g-0123456789ab.tgz' } },
        },
      }),
    ).toEqual([
      { section: 'dependencies', name: 'a', spec: '1.0.0' },
      { section: 'overrides', name: 'b > c', spec: 'file:./x.tgz' },
      { section: 'catalog', name: 'd', spec: '^2.0.0' },
      {
        section: 'catalogs',
        name: 'team > e',
        spec: 'file:.devkit/trials/e-0123456789ab.tgz',
      },
      { section: 'workspaces.catalog', name: 'f', spec: '3.0.0' },
      {
        section: 'workspaces.catalogs',
        name: 'devkit-trial > g',
        spec: 'file:.devkit/trials/g-0123456789ab.tgz',
      },
    ]);
    expect(
      extractAllManifestDependencySpecs({
        workspaces: ['packages/*'],
        catalog: null,
        catalogs: 'ignored',
      }),
    ).toEqual([]);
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

describe('stitchdevkit/dev-sdk store confinement', () => {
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
});

describe('stitchdevkit/dev-sdk restamped archive', () => {
  test('changes only the version, keeps every file and runs no script of the package', async () => {
    const root = await tempRoot('dev-sdk-restamp-');
    const tree = path.join(root, 'tree');
    await mkdir(path.join(tree, 'bin'), { recursive: true });
    await writeFile(
      path.join(tree, 'package.json'),
      `${JSON.stringify({ name: 'family-lib', version: '1.4.0', bin: { lib: 'bin/lib.js' }, scripts: { prepack: 'touch PREPACK_RAN' } }, null, 2)}\n`,
    );
    await writeFileAtomic(
      path.join(tree, 'bin/lib.js'),
      '#!/usr/bin/env bun\nconsole.log(1);\n',
      {
        mode: 0o755,
      },
    );
    await writeFile(path.join(tree, 'index.js'), 'export const built = true;\n');
    const packed = path.join(root, 'packed');
    await mkdir(packed);
    expect(
      (
        await runProcess(
          ['bun', 'pm', 'pack', '--ignore-scripts', '--quiet', '--destination', packed],
          tree,
        )
      ).exitCode,
    ).toBe(0);
    const archive = path.join(packed, 'family-lib-1.4.0.tgz');
    const version = formatDevSdkVersion('1.4.0', 'a'.repeat(64));

    const restamped = await restampArchiveVersion({
      archive,
      version,
      stageDir: path.join(root, 'stage'),
    });
    const unpack = async (file: string, into: string) => {
      await mkdir(into, { recursive: true });
      expect((await runProcess(['tar', '-xzf', file, '-C', into], root)).exitCode).toBe(
        0,
      );
      return path.join(into, 'package');
    };
    const before = await unpack(archive, path.join(root, 'before'));
    const after = await unpack(restamped, path.join(root, 'after'));
    const manifestOf = async (dir: string) =>
      JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    expect(await manifestOf(after)).toEqual({ ...(await manifestOf(before)), version });
    for (const file of ['index.js', 'bin/lib.js'])
      expect(await readFile(path.join(after, file), 'utf8')).toBe(
        await readFile(path.join(before, file), 'utf8'),
      );
    expect((await stat(path.join(after, 'bin/lib.js'))).mode & 0o111).not.toBe(0);
    expect(await Bun.file(path.join(after, 'PREPACK_RAN')).exists()).toBe(false);
    expect(
      await Bun.file(
        path.join(root, 'stage/restamp-unpacked/package/PREPACK_RAN'),
      ).exists(),
    ).toBe(false);
  });
});
