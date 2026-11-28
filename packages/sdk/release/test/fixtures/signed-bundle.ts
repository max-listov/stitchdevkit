import type {
  EnsureSignedBundleInput,
  EnsureSignedBundleResult,
} from '../../src/host-apps/macos-bundle/bundle.ts';

/**
 * The signed bundle an installer is handed on a host that cannot sign one.
 *
 * A Darwin installation run on Linux proves the layout and the launchd conversation; the bundle
 * itself needs the keychain, `codesign` and Launch Services, which only a Mac has. The installer
 * takes this in place of `ensureSignedBundle`, so no test reaches for `/usr/bin/security`.
 */
export function signedBundleStandIn(
  bundle: Pick<EnsureSignedBundleResult, 'bundlePath' | 'executablePath'> &
    Partial<Pick<EnsureSignedBundleResult, 'state' | 'cdHash'>>,
): (input: EnsureSignedBundleInput) => Promise<EnsureSignedBundleResult> {
  return async () => ({
    state: bundle.state ?? 'current',
    bundlePath: bundle.bundlePath,
    executablePath: bundle.executablePath,
    identifier: 'com.stitchdevkit.agent',
    authority: 'Developer ID Application: Example Corp (TEAM123456)',
    teamIdentifier: 'TEAM123456',
    cdHash: bundle.cdHash ?? 'a'.repeat(40),
  });
}
