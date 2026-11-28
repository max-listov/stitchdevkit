import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { writeSupplyPackage } from '../../../../test/fixtures/supply-package.ts';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import {
  type ConsumerInstallDeclaration,
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  fileSha256,
} from '../../src/index.ts';
import { createTestOrigin, publishSuite, type TestOrigin } from './signed-origin.ts';

/**
 * A consumer with a git repository and a gate, a packed suite of the given version to install into
 * it, and the origin that signed that suite: the binding a plan verifies the release by.
 */
export async function createSuiteFixture(
  tempRoot: TemporaryRoot,
  version: '0.234.0' | '0.235.0' | '0.236.0' = '0.234.0',
  /** The dependencies the packed SDK declares, by name, with their exact versions. */
  dependencies: Record<string, string> = {},
  /** The origin to publish into, when several versions of one suite must verify by one key. */
  sharedOrigin?: TestOrigin,
) {
  const root = await tempRoot('initial-suite-');
  const consumerRoot = path.join(root, 'consumer');
  const staging = path.join(root, 'suite');
  await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
  await mkdir(staging);
  await writeFile(
    path.join(consumerRoot, 'package.json'),
    '{"name":"fixture","private":true}\n',
  );
  await writeFile(
    path.join(consumerRoot, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun -e "process.exit(0)"'] }),
  );
  await requireProcess(['git', 'init', '-q'], consumerRoot);
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const dir = path.join(root, name.split('/')[1] ?? 'package');
  await writeSupplyPackage({
    directory: dir,
    version,
    dependencies,
    files: { 'index.js': 'export const value = 1;\n' },
  });
  await requireProcess(['bun', 'pm', 'pack', '--destination', staging, '--quiet'], dir);
  const archive = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
  const sha256 = await fileSha256(path.join(staging, archive));
  const manifest = `${archive}.manifest.json`;
  await writeFile(
    path.join(staging, manifest),
    JSON.stringify({
      name,
      version,
      sourceSha: 'a'.repeat(40),
      archive,
      sha256,
    }),
  );
  packages.push({
    name,
    version,
    archive,
    manifest,
    sha256,
    manifestSha256: await fileSha256(path.join(staging, manifest)),
  });
  const suiteManifestPath = path.join(staging, `stitchdevkit-${version}.manifest.json`);
  await writeFile(
    suiteManifestPath,
    JSON.stringify(createSuiteManifest({ version, sourceSha: 'a'.repeat(40), packages })),
  );
  const declaration: ConsumerInstallDeclaration = {
    schemaVersion: 1,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFile: 'package.json',
        section: 'devDependencies',
      },
    ],
  };
  const origin = sharedOrigin ?? (await createTestOrigin());
  const record = await publishSuite(origin, suiteManifestPath);
  return {
    root,
    consumerRoot,
    staging,
    suiteManifestPath,
    declaration,
    binding: origin.binding,
    origin,
    record,
  };
}
