import { randomUUID } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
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
import { loadOnDemand } from '../../../../src/load-on-demand.ts';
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

const LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const PLUTIL_PATH = '/usr/bin/plutil';
/** What a bundle being built, or one swapped out, is called beside the installed one; Spotlight skips `.noindex`. */
const BUNDLE_STAGING_SUFFIX = '.install.noindex';
const TOOL_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MAX_MS = 120_000;
const TOOL_OUTPUT_MAX_BYTES = 512 * 1024;

function toolTimeoutMs(): number {
  return loadAdjustedTimeoutMs(TOOL_TIMEOUT_MS, { maxMs: TOOL_TIMEOUT_MAX_MS });
}
const DARWIN_AT_FDCWD = -2;
const DARWIN_RENAME_SWAP = 0x00000002;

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

type RenameAtxFn = (
  fromFd: number,
  fromPath: Buffer,
  toFd: number,
  toPath: Buffer,
  flags: number,
) => number;

let loadedRenameAtx: Promise<RenameAtxFn> | undefined;

async function darwinRenameAtx(): Promise<RenameAtxFn> {
  loadedRenameAtx ??= (async () => {
    if (process.platform !== 'darwin') {
      throw new MacosBundleError(
        'macos-bundle-requires-darwin',
        'renameatx_np(RENAME_SWAP) is only available on macOS',
      );
    }
    const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
    const lib = dlopen('libSystem.B.dylib', {
      renameatx_np: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32],
        returns: FFIType.i32,
      },
    });
    return lib.symbols.renameatx_np;
  })();
  return loadedRenameAtx;
}

/** Atomically exchanges two paths on macOS via `renameatx_np(..., RENAME_SWAP)`. */
async function swapDirectoriesAtomic(
  stagingPath: string,
  targetPath: string,
): Promise<void> {
  const renameatx = await darwinRenameAtx();
  const rc = renameatx(
    DARWIN_AT_FDCWD,
    Buffer.from(`${stagingPath}\0`, 'utf8'),
    DARWIN_AT_FDCWD,
    Buffer.from(`${targetPath}\0`, 'utf8'),
    DARWIN_RENAME_SWAP,
  );
  if (rc !== 0) {
    throw new MacosBundleError(
      'bundle-swap-failed',
      `renameatx_np(RENAME_SWAP) failed between ${stagingPath} and ${targetPath} (rc=${rc})`,
    );
  }
}

async function registerWithLaunchServices(
  bundlePath: string,
  run: typeof runFiniteCommand,
): Promise<void> {
  const registered = await run({
    argv: [LSREGISTER_PATH, '-f', bundlePath],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: TOOL_OUTPUT_MAX_BYTES } },
    timeoutMs: toolTimeoutMs(),
  });
  if (registered.exitCode !== 0) {
    throw new MacosBundleError(
      'lsregister-failed',
      commandText(registered, 'stderr', { trim: true }) ||
        `lsregister exited ${registered.exitCode ?? 'signal'}`,
    );
  }
}

/**
 * Ensures `~/Applications/StitchDevKit.app` exists, carries the current launcher/icon/plist
 * spec, and passes strict Developer ID verification.
 *
 * Idempotent by default: when the installed bundle already matches the current spec digest
 * and passes `verifySignedBundle`, returns `state: 'current'` without rebuilding or changing
 * `CDHash`. When `force` is set or the bundle is missing/stale/invalid, stages into a
 * `*.install.noindex` directory, verifies before and after atomic `renameatx_np(RENAME_SWAP)`
 * with rollback on failure, and registers with `lsregister -f`.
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
  const swap = input.swapDirectories ?? swapDirectoriesAtomic;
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
  await mkdirExactMode(applicationsDir, { mode: 0o755, recursive: true });
  const stagingPath = path.join(
    applicationsDir,
    `.${path.basename(paths.bundlePath)}.${randomUUID()}${BUNDLE_STAGING_SUFFIX}`,
  );
  const stagedContents = path.join(stagingPath, 'Contents');
  const stagedMacOs = path.join(stagedContents, 'MacOS');
  const stagedResources = path.join(stagedContents, 'Resources');
  const stagedExecutable = path.join(stagedMacOs, DEVKIT_BUNDLE_EXECUTABLE);
  const stagedIcon = path.join(stagedResources, `${DEVKIT_BUNDLE_ICON_NAME}.icns`);
  const stagedInfoPlist = path.join(stagedContents, 'Info.plist');

  await mkdirExactMode(stagedMacOs, { mode: 0o755, recursive: true });
  await mkdirExactMode(stagedResources, { mode: 0o755, recursive: true });

  let swapped = false;
  let installedFresh = false;
  try {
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
      bundlePath: stagingPath,
      identity,
      identifier: DEVKIT_BUNDLE_IDENTIFIER,
      run,
    });

    const preVerify = await verifySignedBundle({
      bundlePath: stagingPath,
      expectedIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
      expectedIdentity: identity,
      run,
    });
    if (!preVerify.ok) {
      throw new MacosBundleError(
        'codesign-verify-failed',
        `pre-swap verification failed (${preVerify.reason}): ${preVerify.detail}`,
      );
    }

    const existed = (await lstatOrNull(paths.bundlePath)) !== null;
    if (existed) {
      await swap(stagingPath, paths.bundlePath);
      swapped = true;
    } else {
      await rename(stagingPath, paths.bundlePath);
      installedFresh = true;
    }

    const postVerify = await verifySignedBundle({
      bundlePath: paths.bundlePath,
      expectedIdentifier: DEVKIT_BUNDLE_IDENTIFIER,
      expectedIdentity: identity,
      run,
    });
    if (!postVerify.ok) {
      throw new MacosBundleError(
        'codesign-verify-failed',
        `post-swap verification failed (${postVerify.reason}): ${postVerify.detail}`,
      );
    }

    await registerWithLaunchServices(paths.bundlePath, run);

    /* Installed, verified and registered: from here nothing is rolled back, and what is left is tidying. */
    swapped = false;
    installedFresh = false;
    await removeBundleStagings(applicationsDir, path.basename(paths.bundlePath));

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
    if (swapped) {
      try {
        await swap(stagingPath, paths.bundlePath);
      } catch (rollbackError) {
        /* The bundle that worked is in the staging directory and is left there for the operator. */
        throw new MacosBundleError(
          'bundle-rollback-failed',
          `the bundle was not installed (${error instanceof Error ? error.message : String(error)}) and the one before it could not be put back: it is kept at ${stagingPath}`,
          {
            cause: new AggregateError([error, rollbackError], undefined, {
              cause: error,
            }),
          },
        );
      }
    } else if (installedFresh) {
      // tolerates: cleanup of a failed fresh bundle cannot override the primary error.
      await rm(paths.bundlePath, { recursive: true, force: true }).catch(() => undefined);
    }
    // tolerates: staging cleanup failure cannot override the primary error.
    await rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Removes every staging directory beside an installed bundle: the one this installation swapped
 * out, and any an earlier one left when its tidying or its rollback failed.
 *
 * It runs only after an installation is complete, so a bundle kept in staging by a failed
 * rollback stays until a later installation has put a working bundle in its place.
 */
async function removeBundleStagings(
  applicationsDir: string,
  bundleName: string,
): Promise<void> {
  const entries = await readDirentsOrEmpty(applicationsDir);
  for (const entry of entries) {
    if (
      !entry.name.startsWith(`.${bundleName}.`) ||
      !entry.name.endsWith(BUNDLE_STAGING_SUFFIX)
    )
      continue;
    // tolerates: a staging directory that cannot be removed now; the next installation removes it.
    await rm(path.join(applicationsDir, entry.name), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
}
