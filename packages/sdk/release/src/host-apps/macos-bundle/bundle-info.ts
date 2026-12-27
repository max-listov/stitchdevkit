import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { AppIconBuild } from '../../../../src/package-app-icon.ts';
import { SemanticVersionSchema } from '../../../../src/semantic-version.ts';
import { APP_ICON_BUILD } from './app-icon-bytes.ts';
import { appIconDigest } from './icon.ts';
import { launcherSourceDigest } from './launcher.ts';
import {
  DEVKIT_BUNDLE_DISPLAY_NAME,
  DEVKIT_BUNDLE_EXECUTABLE,
  DEVKIT_BUNDLE_ICON_NAME,
  DEVKIT_BUNDLE_IDENTIFIER,
  DEVKIT_BUNDLE_VERSION,
  DEVKIT_LOCAL_NETWORK_USAGE,
} from './paths.ts';

/**
 * The digest every DevKit that installs bundle 1.0.0 compares `DevkitBundleDigest` with. Those
 * versions replace a bundle whose digest is not this one, and a project keeps its own DevKit, so
 * one of them would put the first icon back each time it starts a process. Bundles keep saying this
 * digest under that key for as long as the launcher takes the arguments those versions give it.
 */
const FIRST_BUNDLE_DIGEST =
  '41f11c849a21cf18d1303dba721fc772bb5c5aeecac8c30474b7824d4a29467e';

export interface BundleInfoRecord {
  CFBundleDevelopmentRegion: string;
  CFBundleDisplayName: string;
  CFBundleExecutable: string;
  CFBundleIconFile: string;
  CFBundleIdentifier: string;
  CFBundleInfoDictionaryVersion: string;
  CFBundleName: string;
  CFBundlePackageType: string;
  CFBundleShortVersionString: string;
  CFBundleVersion: string;
  LSBackgroundOnly: true;
  NSLocalNetworkUsageDescription: string;
  DevkitBundleDigest: string;
  DevkitBundleSpecDigest: string;
  /** `release`, or `tree` for a build from a working tree, whose icon says DEV. */
  DevkitBundleBuild: AppIconBuild;
}

/** Stable digest of launcher source, icon bytes, and Info.plist metadata. */
export function bundleSpecDigest(): string {
  return canonicalDigest({
    launcher: launcherSourceDigest(),
    icon: appIconDigest(),
    bundleIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
    displayName: DEVKIT_BUNDLE_DISPLAY_NAME,
    executable: DEVKIT_BUNDLE_EXECUTABLE,
    iconName: DEVKIT_BUNDLE_ICON_NAME,
    version: DEVKIT_BUNDLE_VERSION,
    backgroundOnly: true,
    localNetworkUsage: DEVKIT_LOCAL_NETWORK_USAGE,
  });
}

/** Builds the Info.plist dictionary embedded into the service bundle. */
export function buildBundleInfoRecord(digest = bundleSpecDigest()): BundleInfoRecord {
  return {
    CFBundleDevelopmentRegion: 'en',
    CFBundleDisplayName: DEVKIT_BUNDLE_DISPLAY_NAME,
    CFBundleExecutable: DEVKIT_BUNDLE_EXECUTABLE,
    CFBundleIconFile: DEVKIT_BUNDLE_ICON_NAME,
    CFBundleIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: DEVKIT_BUNDLE_DISPLAY_NAME,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: DEVKIT_BUNDLE_VERSION,
    CFBundleVersion: DEVKIT_BUNDLE_VERSION,
    LSBackgroundOnly: true,
    NSLocalNetworkUsageDescription: DEVKIT_LOCAL_NETWORK_USAGE,
    DevkitBundleDigest: FIRST_BUNDLE_DIGEST,
    DevkitBundleSpecDigest: digest,
    DevkitBundleBuild: APP_ICON_BUILD,
  };
}

/** The string an XML Info.plist holds under `key`, or null when it holds none. */
function plistString(plistXml: string, key: string): string | null {
  return (
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, 'u').exec(
      plistXml,
    )?.[1] ?? null
  );
}

/**
 * Whether the installed bundle is the one this DevKit installs or a later one. Projects on one Mac
 * run different DevKit versions and share the bundle, so an earlier version leaves a later bundle
 * where it is; the same version with other contents is replaced.
 *
 * A release and a working tree build the same version with different icons. Which of them stands is
 * the node's choice, made by its installation (`chooses`); a project that only needs the bundle leaves
 * the other one alone, or two projects would replace it in turns.
 */
export function installedBundleServes(
  plistXml: string,
  digest: string,
  chooses = false,
): boolean {
  const version = SemanticVersionSchema.safeParse(
    plistString(plistXml, 'CFBundleVersion'),
  );
  if (!version.success) return false;
  const order = Bun.semver.order(version.data, DEVKIT_BUNDLE_VERSION);
  if (order !== 0) return order > 0;
  if (plistString(plistXml, 'DevkitBundleSpecDigest') === digest) return true;
  const build = plistString(plistXml, 'DevkitBundleBuild');
  return !chooses && build !== null && build !== APP_ICON_BUILD;
}
