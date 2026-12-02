import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildPackageArtifact,
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  fileSha256,
  stageReleaseOrigin,
} from 'stitchdevkit';
import { verifyReviewTreePackageArtifact } from '../../../src/package-artifact.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import { publishReleaseOriginVersion } from '../../../src/release-origin-publish.ts';
import { updateReleaseOriginChannel } from '../../../test/fixtures/release-origin-channel.ts';
import type { createUpdateNode } from './node-update-origin.ts';

/** Real review-tree bytes, signed only by this test's disposable authority. */
export async function offerPackedNodeUpdate(
  node: Awaited<ReturnType<typeof createUpdateNode>>,
) {
  const suiteRoot = path.join(node.root, 'packed-suite');
  const evidenceRoot = path.join(node.root, 'review-tree-evidence');
  await mkdir(evidenceRoot);
  const fixtureSourceSha = 'f'.repeat(40);
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const artifact = await buildPackageArtifact({
    packageRoot: devkitPackageRoot,
    outputRoot: suiteRoot,
    provenance: 'review-tree',
  });
  const reviewed = await verifyReviewTreePackageArtifact(artifact.manifestPath);
  await copyFile(
    artifact.manifestPath,
    path.join(evidenceRoot, path.basename(artifact.manifestPath)),
  );
  const { version } = reviewed;
  // The signed fixture is deliberately not a fleet publication or a committed-source claim.
  await writeFile(
    artifact.manifestPath,
    JSON.stringify({
      name,
      version,
      sourceSha: fixtureSourceSha,
      archive: reviewed.archive,
      sha256: reviewed.sha256,
    }),
  );
  packages.push({
    name,
    version,
    archive: reviewed.archive,
    manifest: path.basename(artifact.manifestPath),
    sha256: reviewed.sha256,
    manifestSha256: await fileSha256(artifact.manifestPath),
  });
  const suiteManifestPath = path.join(suiteRoot, `stitchdevkit-${version}.manifest.json`);
  await writeFile(
    suiteManifestPath,
    JSON.stringify(
      createSuiteManifest({ version, sourceSha: fixtureSourceSha, packages }),
    ),
  );
  const sourceArchivePath = path.join(node.root, 'fixture-source.tar.gz');
  await writeFile(
    sourceArchivePath,
    'test-only source marker; reviewed pack digests are preserved separately',
  );
  const staged = await stageReleaseOrigin({
    originRoot: node.originRoot,
    suiteManifestPath,
    sourceArchivePath,
    privateKeyPem: node.privateKeyPem,
    producerId: 'disposable-update-test',
    publishedAt: '2026-10-02T00:00:00Z',
    expiresAt: '2099-01-01T00:00:00Z',
    retentionUntil: '2099-01-01T00:00:00Z',
  });
  const manifest = await publishReleaseOriginVersion({
    originRoot: node.originRoot,
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: node.publicKeyPem,
  });
  const channel = await updateReleaseOriginChannel({
    originRoot: node.originRoot,
    publicKeyPem: node.publicKeyPem,
    privateKeyPem: node.privateKeyPem,
    channel: 'stable',
    version,
    releaseDigest: manifest.releaseDigest,
    receiptDigest: 'e'.repeat(64),
    action: 'promote',
    changedAt: '2026-10-02T00:00:00Z',
    producerId: 'disposable-update-test',
  });
  if (channel.status !== 'ok') throw new Error('fixture promotion refused');
  return {
    version,
    reviewEvidence: await readFile(
      path.join(evidenceRoot, `stitchdevkit-${version}.tgz.manifest.json`),
      'utf8',
    ),
  };
}
