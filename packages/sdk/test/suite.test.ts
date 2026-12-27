import { describe, expect, test } from 'bun:test';
import { readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../src/package-identity.ts';
import {
  createSuiteManifest,
  type SuitePackage,
  verifyDevKitSuite,
} from '../src/suite.ts';

const tempRoot = temporaryRoots();

async function suiteFixture(): Promise<{
  root: string;
  manifestPath: string;
  archivePath: string;
  packageManifestPath: string;
}> {
  const root = await tempRoot('devkit-suite-');
  const sourceSha = 'a'.repeat(40);
  const packages: SuitePackage[] = [];
  let firstArchive = '';
  let firstPackageManifest = '';
  const archive = `${DEVKIT_PACKAGE_NAME}-0.2.0.tgz`;
  const archivePath = path.join(root, archive);
  if (!firstArchive) firstArchive = archivePath;
  await writeFile(archivePath, `archive:${DEVKIT_PACKAGE_NAME}`);
  const packageManifestPath = `${archivePath}.manifest.json`;
  if (!firstPackageManifest) firstPackageManifest = packageManifestPath;
  await writeFile(
    packageManifestPath,
    `${JSON.stringify({
      name: DEVKIT_PACKAGE_NAME,
      version: '0.2.0',
      sourceSha,
      archive,
      sha256: await fileSha256(archivePath),
    })}\n`,
  );
  packages.push({
    name: DEVKIT_PACKAGE_NAME,
    version: '0.2.0',
    archive,
    manifest: path.basename(packageManifestPath),
    sha256: await fileSha256(archivePath),
    manifestSha256: await fileSha256(packageManifestPath),
  });
  const suite = createSuiteManifest({ version: '0.2.0', sourceSha, packages });
  const manifestPath = path.join(root, 'stitchdevkit-0.2.0.manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(suite, null, 2)}\n`);
  return {
    root,
    manifestPath,
    archivePath: firstArchive,
    packageManifestPath: firstPackageManifest,
  };
}

describe('public suite verifier', () => {
  test('verifies one manifest and its single artifact pair without writes', async () => {
    const fixture = await suiteFixture();
    const before = await fileSha256(fixture.manifestPath);
    const result = await verifyDevKitSuite(fixture.manifestPath);
    expect(result.version).toBe('0.2.0');
    expect(result.packages).toHaveLength(1);
    expect(await fileSha256(fixture.manifestPath)).toBe(before);
  });

  test('rejects a tampered archive', async () => {
    const fixture = await suiteFixture();
    await writeFile(fixture.archivePath, 'tampered');
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      'package archive checksum mismatch',
    );
  });

  test('rejects any asset outside the exact current suite', async () => {
    const fixture = await suiteFixture();
    await writeFile(path.join(fixture.root, 'unexpected.txt'), 'unexpected\n');
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      'unrelated files unexpected.txt',
    );
  });

  test('names the extra version when a second suite sits in the directory', async () => {
    const fixture = await suiteFixture();
    for (const file of [
      'stitchdevkit-0.3.0.manifest.json',
      'stitchdevkit-0.3.0.tgz',
      'stitchdevkit-0.3.0.tgz.manifest.json',
    ]) {
      await writeFile(path.join(fixture.root, file), 'next\n');
    }
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      /does not hold exactly the 0\.2\.0 suite: also holds 0\.3\.0/,
    );
  });

  test('names the missing asset instead of listing the whole directory', async () => {
    const fixture = await suiteFixture();
    await rm(fixture.archivePath);
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      /missing stitchdevkit-0\.2\.0\.tgz/,
    );
  });

  test('rejects a tampered suite digest', async () => {
    const fixture = await suiteFixture();
    const manifest = JSON.parse(await readFile(fixture.manifestPath, 'utf8'));
    manifest.suiteDigest = '0'.repeat(64);
    await writeFile(fixture.manifestPath, `${JSON.stringify(manifest)}\n`);
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      'Suite manifest digest mismatch',
    );
  });

  test('rejects a tampered package manifest', async () => {
    const fixture = await suiteFixture();
    await writeFile(fixture.packageManifestPath, '{}\n');
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      'package manifest checksum mismatch',
    );
  });

  test('rejects package identity that disagrees with the suite', async () => {
    const fixture = await suiteFixture();
    const suite = JSON.parse(await readFile(fixture.manifestPath, 'utf8'));
    const packageManifest = JSON.parse(
      await readFile(fixture.packageManifestPath, 'utf8'),
    );
    packageManifest.sourceSha = 'b'.repeat(40);
    await writeFile(fixture.packageManifestPath, `${JSON.stringify(packageManifest)}\n`);
    const packageEntry = suite.packages.find(
      (entry: { manifest: string }) =>
        entry.manifest === path.basename(fixture.packageManifestPath),
    );
    if (!packageEntry) throw new Error('Package fixture is unavailable');
    packageEntry.manifestSha256 = await fileSha256(fixture.packageManifestPath);
    const updated = createSuiteManifest({
      version: suite.version,
      sourceSha: suite.sourceSha,
      packages: suite.packages,
    });
    await writeFile(fixture.manifestPath, `${JSON.stringify(updated)}\n`);
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      'manifest disagrees with the suite',
    );
  });

  test('rejects an asset symlink that escapes the suite directory', async () => {
    const fixture = await suiteFixture();
    const outside = path.join(path.dirname(fixture.root), 'outside-suite-asset.tgz');
    await writeFile(outside, 'outside');
    tempRoot.adopt(outside);
    await rm(fixture.archivePath);
    await symlink(outside, fixture.archivePath);
    await expect(verifyDevKitSuite(fixture.manifestPath)).rejects.toThrow(
      'Suite asset escapes suite directory',
    );
  });
});
