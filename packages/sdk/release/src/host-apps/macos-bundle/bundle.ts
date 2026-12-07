import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  forgetRegistration,
  MacosBundleInstallError,
  type MacosCommandRunner,
  registerBundle,
  replaceAppBundle,
  swapDirectoriesDarwin,
} from 'stitchkit/service-host/macos';
import {
  canonicalDigest,
  commandText,
  lstatOrNull,
  mkdirExactMode,
  readDirentsOrEmpty,
  readTextOrNull,
  runFiniteCommand,
  writeFileExactMode,
} from '../../../../src/index.ts';
import { loadAdjustedTimeoutMs } from '../../node/update/load-budget.ts';
import {
  discoverSigningIdentity,
  MacosBundleError,
  resolveExplicitSigningIdentity,
  signBundle,
  verifySignedBundle,
} from './codesign.ts';
import { appIconDigest, writeAppIconIcns } from './icon.ts';
import { compileLauncherBinary, launcherSourceDigest } from './launcher.ts';
import {
  DEVKIT_BUNDLE_DISPLAY_NAME,
  DEVKIT_BUNDLE_EXECUTABLE,
  DEVKIT_BUNDLE_ICON_NAME,
  DEVKIT_BUNDLE_IDENTIFIER,
  DEVKIT_BUNDLE_VERSION,
  DEVKIT_LOCAL_NETWORK_USAGE,
  devkitBundlePaths,
} from './paths.ts';

const PLUTIL_PATH = '/usr/bin/plutil';
/** Legacy staging suffix written inside `~/Applications` by earlier DevKit versions. */
const LEGACY_BUNDLE_STAGING_SUFFIX = '.install.noindex';
const TOOL_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MAX_MS = 120_000;
const TOOL_OUTPUT_MAX_BYTES = 512 * 1024;

function toolTimeoutMs(): number {
  return loadAdjustedTimeoutMs(TOOL_TIMEOUT_MS, { maxMs: TOOL_TIMEOUT_MAX_MS });
}

interface BundleInfoRecord {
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
}

export interface EnsureSignedBundleResult {
  state: 'current' | 'installed';
  bundlePath: string;
  executablePath: string;
  identifier: string;
  authority: string;
  teamIdentifier: string;
  cdHash: string;
}

type AtomicDirectorySwap = (stagingPath: string, targetPath: string) => Promise<void>;

export interface EnsureSignedBundleInput {
  homeDirectory: string;
  signingIdentity?: string;
  force?: boolean;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  compiler?: string;
  allowNonLaunchd?: boolean;
  run?: typeof runFiniteCommand;
  swapDirectories?: AtomicDirectorySwap;
}

/** Stable digest of launcher source, icon bytes, and Info.plist metadata. */
function bundleSpecDigest(): string {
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

/** Builds the Info.plist dictionary embedded into `StitchDevKit.app`. */
function buildBundleInfoRecord(digest = bundleSpecDigest()): BundleInfoRecord {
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
    DevkitBundleDigest: digest,
  };
}

/** Writes temporary `Info.json`, converts it via `plutil`, and always removes `Info.json`. */
async function writeBundleInfoPlist(input: {
  infoPlistPath: string;
  info: BundleInfoRecord;
  run?: typeof runFiniteCommand;
}): Promise<void> {
  const infoJsonPath = path.join(
    path.dirname(input.infoPlistPath),
    `.${randomUUID()}.Info.json`,
  );
  await writeFileExactMode(infoJsonPath, `${JSON.stringify(input.info, null, 2)}\n`, {
    mode: 0o600,
  });
  try {
    const converted = await (input.run ?? runFiniteCommand)({
      argv: [PLUTIL_PATH, '-convert', 'xml1', '-o', input.infoPlistPath, infoJsonPath],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: TOOL_OUTPUT_MAX_BYTES } },
      timeoutMs: toolTimeoutMs(),
    });
    if (converted.exitCode !== 0) {
      throw new MacosBundleError(
        'bundle-info-plist-failed',
        commandText(converted, 'stderr', { trim: true }) ||
          `plutil exited ${converted.exitCode ?? 'signal'}`,
      );
    }
  } finally {
    await rm(infoJsonPath, { force: true });
  }
}

/** Extracts `DevkitBundleDigest` from an XML Info.plist, or returns null when absent. */
function readBundleDigestFromPlist(plistXml: string): string | null {
  const match = /<key>DevkitBundleDigest<\/key>\s*<string>([0-9a-f]{64})<\/string>/u.exec(
    plistXml,
  );
  return match?.[1] ?? null;
}

function createBundleMacosRunner(run: typeof runFiniteCommand): MacosCommandRunner {
  return {
    async runCommand(executable, args, options) {
      const result = await run({
        argv: [executable, ...args],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: TOOL_OUTPUT_MAX_BYTES } },
        timeoutMs: options?.timeoutMs ?? toolTimeoutMs(),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      });
      return {
        exitCode: result.exitCode ?? 1,
        stdout: commandText(result, 'stdout', { trim: false }),
        stderr: commandText(result, 'stderr', { trim: false }),
      };
    },
  };
}

/**
 * Ensures `~/Applications/StitchDevKit.app` exists, carries the current launcher/icon/plist
 * spec, and passes strict Developer ID verification.
 *
 * Idempotent by default: when the installed bundle already matches the current spec digest
 * and passes `verifySignedBundle`, returns `state: 'current'` without rebuilding or changing
 * `CDHash`. When `force` is set or the bundle is missing/stale/invalid, delegates staging
 * outside LaunchServices-watched `~/Applications`, pre/post-swap verification, Darwin N-API
 * `renameatx_np(RENAME_SWAP)` exchange, rollback with `RECOVERY` markers, and ordered
 * `lsregister -u`/`-f` registration to `stitchkit/service-host/macos`.
 */
export async function ensureSignedBundle(
  input: EnsureSignedBundleInput,
): Promise<EnsureSignedBundleResult> {
  const platform = input.platform ?? process.platform;
  if (platform !== 'darwin') {
    throw new MacosBundleError(
      'macos-bundle-requires-darwin',
      `signed bundle installation requires darwin, observed ${platform}`,
    );
  }
  const explicitIdentity = resolveExplicitSigningIdentity({
    ...(input.signingIdentity !== undefined ? { identity: input.signingIdentity } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
  });
  const run = input.run ?? runFiniteCommand;
  const swap = input.swapDirectories ?? swapDirectoriesDarwin;
  const macosRunner = createBundleMacosRunner(run);
  const paths = devkitBundlePaths(input.homeDirectory);
  const expectedDigest = bundleSpecDigest();

  if (input.force !== true) {
    const existingPlist = await readTextOrNull(paths.infoPlistPath);
    const hasExecutable = (await lstatOrNull(paths.executablePath)) !== null;
    const hasIcon = (await lstatOrNull(paths.iconPath)) !== null;
    if (
      existingPlist !== null &&
      hasExecutable &&
      hasIcon &&
      readBundleDigestFromPlist(existingPlist) === expectedDigest
    ) {
      const checked = await verifySignedBundle({
        bundlePath: paths.bundlePath,
        expectedIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
        ...(explicitIdentity !== undefined ? { expectedIdentity: explicitIdentity } : {}),
        run,
      });
      if (checked.ok) {
        return {
          state: 'current',
          bundlePath: paths.bundlePath,
          executablePath: paths.executablePath,
          identifier: checked.identifier,
          authority: checked.authority,
          teamIdentifier: checked.teamIdentifier,
          cdHash: checked.cdHash,
        };
      }
    }
  }

  const identity =
    explicitIdentity ??
    (await discoverSigningIdentity({
      ...(input.env !== undefined ? { env: input.env } : {}),
      run,
    }));

  const applicationsDir = path.dirname(paths.bundlePath);
  const cachesDir = path.join(input.homeDirectory, 'Library', 'Caches');
  await mkdirExactMode(applicationsDir, { mode: 0o755, recursive: true });
  await mkdirExactMode(cachesDir, { mode: 0o700, recursive: true });

  try {
    const replaced = await replaceAppBundle({
      bundlePath: paths.bundlePath,
      bundleIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
      staging: {
        watchedDirs: [applicationsDir, '/Applications'],
        cachesDir,
      },
      adapter: {
        swapDirectories: swap,
        async registerBundle(bundlePath) {
          try {
            await registerBundle({
              bundlePath,
              timeoutMs: toolTimeoutMs(),
              runner: macosRunner,
            });
          } catch (cause) {
            throw new MacosBundleError(
              'lsregister-failed',
              cause instanceof Error ? cause.message : String(cause),
              { cause },
            );
          }
        },
        async forgetRegistration(bundlePath) {
          await forgetRegistration({
            bundlePath,
            timeoutMs: toolTimeoutMs(),
            runner: macosRunner,
          });
        },
      },
      async stage(stagedAppPath) {
        const stagedContents = path.join(stagedAppPath, 'Contents');
        const stagedMacOs = path.join(stagedContents, 'MacOS');
        const stagedResources = path.join(stagedContents, 'Resources');
        const stagedExecutable = path.join(stagedMacOs, DEVKIT_BUNDLE_EXECUTABLE);
        const stagedIcon = path.join(stagedResources, `${DEVKIT_BUNDLE_ICON_NAME}.icns`);
        const stagedInfoPlist = path.join(stagedContents, 'Info.plist');

        await mkdirExactMode(stagedMacOs, { mode: 0o755, recursive: true });
        await mkdirExactMode(stagedResources, { mode: 0o755, recursive: true });
        await compileLauncherBinary({
          outputPath: stagedExecutable,
          ...(input.allowNonLaunchd ? { allowNonLaunchd: true } : {}),
          ...(input.compiler ? { compiler: input.compiler } : {}),
          run,
        });
        await writeAppIconIcns(stagedIcon);
        await writeBundleInfoPlist({
          infoPlistPath: stagedInfoPlist,
          info: buildBundleInfoRecord(expectedDigest),
          run,
        });
        await signBundle({
          bundlePath: stagedAppPath,
          identity,
          identifier: DEVKIT_BUNDLE_IDENTIFIER,
          run,
        });
      },
      async verify(appPath, phase) {
        const checked = await verifySignedBundle({
          bundlePath: appPath,
          expectedIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
          expectedIdentity: identity,
          run,
        });
        if (!checked.ok) {
          throw new MacosBundleError(
            'codesign-verify-failed',
            `${phase} verification failed (${checked.reason}): ${checked.detail}`,
          );
        }
        return checked;
      },
    });
    const postVerify = replaced.verified;
    if (!postVerify) {
      throw new MacosBundleError(
        'codesign-verify-failed',
        `post-swap verification returned no signature for ${paths.bundlePath}`,
      );
    }

    await removeLegacyApplicationsStagings(
      applicationsDir,
      path.basename(paths.bundlePath),
      macosRunner,
    );

    return {
      state: 'installed',
      bundlePath: paths.bundlePath,
      executablePath: paths.executablePath,
      identifier: postVerify.identifier,
      authority: postVerify.authority,
      teamIdentifier: postVerify.teamIdentifier,
      cdHash: postVerify.cdHash,
    };
  } catch (error) {
    if (error instanceof MacosBundleError) throw error;
    if (error instanceof MacosBundleInstallError) {
      if (error.code === 'ROLLBACK_FAILED') {
        const preservedDetail = error.preservedPreviousBundlePath
          ? `; previous bundle kept at ${error.preservedPreviousBundlePath}`
          : '';
        throw new MacosBundleError(
          'bundle-rollback-failed',
          `${error.message}${preservedDetail}`,
          { cause: error },
        );
      }
      if (error.cause instanceof MacosBundleError) throw error.cause;
      if (error.code === 'SWAP_FAILED') {
        throw new MacosBundleError('bundle-swap-failed', error.message, { cause: error });
      }
    }
    throw error;
  }
}

/**
 * Removes legacy `.<bundleName>.*.install.noindex` directories left beside the installed
 * bundle by earlier DevKit versions, unregistering each from LaunchServices before removal.
 */
async function removeLegacyApplicationsStagings(
  applicationsDir: string,
  bundleName: string,
  runner: MacosCommandRunner,
): Promise<void> {
  const entries = await readDirentsOrEmpty(applicationsDir);
  for (const entry of entries) {
    if (
      !entry.name.startsWith(`.${bundleName}.`) ||
      !entry.name.endsWith(LEGACY_BUNDLE_STAGING_SUFFIX)
    )
      continue;
    const legacyPath = path.join(applicationsDir, entry.name);
    // tolerates: legacy staging cleanup is best-effort after the replacement bundle is live.
    await forgetRegistration({
      bundlePath: legacyPath,
      timeoutMs: toolTimeoutMs(),
      runner,
    }).catch(() => undefined);
    // tolerates: a staging directory that cannot be removed now; the next installation removes it.
    await rm(legacyPath, {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
}
