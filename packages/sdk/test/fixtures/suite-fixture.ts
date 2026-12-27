import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { writeSupplyPackage } from '../../../../test/fixtures/supply-package.ts';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import type { ConsumerInstallDeclaration } from '../../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../../src/consumer-update/owner-protocol.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { createSuiteManifest, type SuitePackage } from '../../src/suite.ts';
import { createTestOrigin, publishSuite, type TestOrigin } from './signed-origin.ts';

function minimumParts(): [number, number] {
  const [major, minor] = MINIMUM_CONSUMER_RELEASE.split('.').map(Number);
  if (major === undefined || minor === undefined)
    throw new Error('minimum release unreadable');
  return [major, minor];
}

/**
 * A release `steps` minor versions after the minimum, at `patch`: the ordered later releases an
 * update test moves a consumer to (`releaseAfterMinimum(0, 1)` is the patch after the minimum).
 */
export function releaseAfterMinimum(steps: number, patch = 0): string {
  const [major, minor] = minimumParts();
  return `${major}.${minor + steps}.${patch}`;
}

/** A release just below the minimum: a consumer there is refused as too old. */
export function releaseBeforeMinimum(): string {
  const [major, minor] = minimumParts();
  return `${major}.${minor - 1}.0`;
}

/**
 * A consumer with a git repository and a gate, a packed suite of the given version to install into
 * it, and the origin that signed that suite: the binding a plan verifies the release by.
 */
export async function createSuiteFixture(
  tempRoot: TemporaryRoot,
  version: string = MINIMUM_CONSUMER_RELEASE,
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
  const packages: SuitePackage[] = [];
  const dir = path.join(root, 'package');
  await writeSupplyPackage({
    directory: dir,
    version,
    dependencies,
    files: { 'index.js': 'export const value = 1;\n' },
  });
  await requireProcess(['bun', 'pm', 'pack', '--destination', staging, '--quiet'], dir);
  const archive = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
  const sha256 = await fileSha256(path.join(staging, archive));
  const manifest = `${archive}.manifest.json`;
  await writeFile(
    path.join(staging, manifest),
    JSON.stringify({
      name: DEVKIT_PACKAGE_NAME,
      version,
      sourceSha: 'a'.repeat(40),
      archive,
      sha256,
    }),
  );
  packages.push({
    name: DEVKIT_PACKAGE_NAME,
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
