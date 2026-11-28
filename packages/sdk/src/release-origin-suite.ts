import type { ReleaseOriginManifestContent } from './release-origin-contract.ts';
import type { DevKitSuiteManifest } from './suite.ts';

/** No signed object gains supply ownership merely by accompanying a valid suite. */
export function releaseOriginSuiteMatches(
  manifest: ReleaseOriginManifestContent,
  suite: DevKitSuiteManifest,
): boolean {
  const assets = new Map(
    manifest.suiteAssets.map((object) => [object.name, object.sha256]),
  );
  return (
    suite.version === manifest.version &&
    suite.sourceSha === manifest.sourceSha &&
    suite.suiteDigest === manifest.suiteDigest &&
    assets.size === manifest.suiteAssets.length &&
    assets.size === suite.packages.length * 2 &&
    suite.packages.every(
      (entry) =>
        assets.get(entry.archive) === entry.sha256 &&
        assets.get(entry.manifest) === entry.manifestSha256,
    )
  );
}
