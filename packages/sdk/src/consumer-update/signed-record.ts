import {
  type ReleaseBinding,
  readSignedReleaseRecord,
  resolveReleaseBinding,
} from '../signed-release-record.ts';

/**
 * The signed origin record of the release being installed, verified against the key the machine
 * approved and held against the suite on disk: the pin the receipt carries is the origin's, not a
 * file a fetch left in staging.
 */
export async function signedRecordOf(input: {
  suite: {
    version: string;
    sourceSha: string;
    suiteDigest: string;
    packages: Array<{ archive: string; sha256: string }>;
  };
  binding: Partial<ReleaseBinding>;
}): Promise<{
  raw: Record<string, unknown>;
  publicKeyPem: string;
  ownDigests: Set<string>;
}> {
  const binding = await resolveReleaseBinding(input.binding);
  const { raw, manifest } = await readSignedReleaseRecord({
    version: input.suite.version,
    binding,
  });
  const archive = input.suite.packages[0];
  if (
    manifest.sourceSha !== input.suite.sourceSha ||
    manifest.suiteDigest !== input.suite.suiteDigest ||
    !archive ||
    !manifest.suiteAssets.some(
      (asset) => asset.name === archive.archive && asset.sha256 === archive.sha256,
    )
  )
    throw new Error('The signed release record disagrees with the suite offered');
  return {
    raw,
    publicKeyPem: binding.publicKeyPem,
    /* Every value a project may pin to name this very release. */
    ownDigests: new Set([
      manifest.sourceSha,
      manifest.suiteDigest,
      manifest.releaseDigest,
      ...manifest.suiteAssets.map((asset) => asset.sha256),
    ]),
  };
}
