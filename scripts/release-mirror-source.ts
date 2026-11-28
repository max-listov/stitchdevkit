import {
  materializeReleaseOriginSuite,
  readReleaseOrigin,
  verifyDevKitSuite,
} from 'stitchdevkit';

/** A mirror reads durable signed objects; transaction scratch may already be reclaimed. */
export async function prepareMirrorSuite(input: {
  originRoot: string;
  publicKeyPem: string;
  version: string;
  suiteDigest: string;
  releaseDigest: string;
  destination: string;
}) {
  const origin = await readReleaseOrigin({
    originRoot: input.originRoot,
    publicKeyPem: input.publicKeyPem,
    version: input.version,
    expectedSuiteDigest: input.suiteDigest,
  });
  if (origin.status !== 'ok') throw new Error(`Mirror origin refused: ${origin.status}`);
  if (origin.manifest.releaseDigest !== input.releaseDigest)
    throw new Error('Mirror origin disagrees with the signed receipt');
  const materialized = await materializeReleaseOriginSuite({
    destination: input.destination,
    manifest: origin.manifest,
    objectPaths: origin.objectPaths,
  });
  const suite = await verifyDevKitSuite(materialized.manifestPath, {
    anchoredDirectory: true,
  });
  return { manifestPath: materialized.manifestPath, suite };
}
