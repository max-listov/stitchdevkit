import path from 'node:path';

const DEVKIT_BUNDLE_NAME = 'StitchDevKit.app';
export const DEVKIT_BUNDLE_IDENTIFIER = 'com.stitchdevkit.agent';
export const DEVKIT_BUNDLE_DISPLAY_NAME = 'StitchDevKit';
export const DEVKIT_BUNDLE_EXECUTABLE = 'stitchdevkit-launcher';
export const DEVKIT_BUNDLE_ICON_NAME = 'AppIcon';
/** Raised with every change of the bundle's contents: a DevKit never replaces a later bundle with its own. */
export const DEVKIT_BUNDLE_VERSION = '1.1.0';
export const DEVKIT_LOCAL_NETWORK_USAGE =
  'StitchDevKit runs local runtime observation, release orchestration, and developer service updates on this Mac.';

interface DevkitBundlePaths {
  bundlePath: string;
  contentsPath: string;
  macOsPath: string;
  resourcesPath: string;
  executablePath: string;
  infoPlistPath: string;
  iconPath: string;
}

/**
 * Stable bundle locations inside `~/Applications/StitchDevKit.app` for one home root.
 * Keeping the bundle path outside versioned release directories lets macOS retain
 * Privacy & Security attribution across version upgrades without re-signing.
 *
 * Kept free of command-runner and framework imports so lightweight read-only paths
 * (`host-apps/paths.ts`, `stitchdevkit/release/read-only/local`) never pull the core
 * package barrel or its private StitchKit runtime into consumer bundles.
 */
export function devkitBundlePaths(homeDirectory: string): DevkitBundlePaths {
  const bundlePath = path.join(homeDirectory, 'Applications', DEVKIT_BUNDLE_NAME);
  const contentsPath = path.join(bundlePath, 'Contents');
  const macOsPath = path.join(contentsPath, 'MacOS');
  const resourcesPath = path.join(contentsPath, 'Resources');
  return {
    bundlePath,
    contentsPath,
    macOsPath,
    resourcesPath,
    executablePath: path.join(macOsPath, DEVKIT_BUNDLE_EXECUTABLE),
    infoPlistPath: path.join(contentsPath, 'Info.plist'),
    iconPath: path.join(resourcesPath, `${DEVKIT_BUNDLE_ICON_NAME}.icns`),
  };
}

/** Recognizes a program path pointing to the signed StitchDevKit bundle launcher. */
export function isDevkitBundleLauncher(program: string | null): boolean {
  if (program === null) return false;
  const suffix = `/${DEVKIT_BUNDLE_NAME}/Contents/MacOS/${DEVKIT_BUNDLE_EXECUTABLE}`;
  return program.endsWith(suffix);
}
