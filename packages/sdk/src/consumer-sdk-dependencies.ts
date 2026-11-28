import path from 'node:path';
import type { LoadedSelf } from './accountability/inspect.ts';
import { sdkDependencyPins, sdkPeerRanges } from './consumer-dependency-overrides.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import {
  assertConsumerSdkTopology,
  declaringManifests,
} from './consumer-sdk-topology.ts';
import {
  type ApplicationImportScan,
  assertNoUndeclaredSdkImports,
  findUndeclaredSdkImports,
} from './consumer-update/application-imports.ts';
import { fileSpec } from './consumer-update/paths.ts';
import {
  assertInstalledSdkFiles,
  extractFrozenPackageArchive,
} from './frozen-package-archive.ts';
import {
  assertApplicationSharesPeers,
  assertInstalledSdkDependencyPins,
  installedSdk,
} from './installed-sdk-provider.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { packageSupplyOf } from './package-supply-contract.ts';
import {
  assertFrozenPackageContract,
  assertPackedPackageContract,
  readPackedPackageManifest,
} from './packed-package.ts';
import type { DevKitSuiteManifest } from './suite.ts';

/**
 * Candidate admission inspects the supplied library, never application dependencies. The
 * result is what the verified SDK asks of the installation, which the application must not
 * override: every name it declares with its exact version or range, and apart from them the
 * required peers, which are the application's own copies.
 */
export async function assertSuiteDependencies(input: {
  suiteRoot: string;
  suite: DevKitSuiteManifest;
}): Promise<{
  dependencies: Readonly<Record<string, string>>;
  peers: Readonly<Record<string, string>>;
}> {
  const pins: Record<string, string> = {};
  const peers: Record<string, string> = {};
  for (const entry of input.suite.packages) {
    const verified = await assertPackedPackageContract({
      archivePath: path.join(input.suiteRoot, entry.archive),
      expectedName: entry.name,
      expectedVersion: input.suite.version,
    });
    Object.assign(pins, sdkDependencyPins(verified));
    Object.assign(peers, sdkPeerRanges(verified));
  }
  return { dependencies: pins, peers };
}

/** What the doctor reports of the SDK installations, and the step it names when one is due. */
interface SdkDependencyCheck {
  status: 'passed' | 'failed';
  detail: string;
  blocking: boolean;
  nextStep?: string;
}

/** Every declaring boundary loads archive-owned SDK bytes and its qualified tool dependencies. */
export async function assertConsumerSdkDependencies(
  loaded: LoadedSelf,
  bunExecutable = process.execPath,
): Promise<SdkDependencyCheck> {
  if (loaded.releaseError || !loaded.release)
    throw new Error(
      `Installed release invalid: ${loaded.releaseError?.message ?? 'verification unavailable'}`,
    );
  const release = loaded.release;
  const artifact = loaded.dependencies.find(
    (entry) => entry.name === DEVKIT_PACKAGE_NAME,
  );
  if (!artifact) throw new Error('DevKit package absent from receipt');
  const version = release.version;
  const supply = packageSupplyOf(await readPackedPackageManifest(artifact.archivePath));
  if (supply === 'unclassified')
    throw new Error(
      `devkit-package-supply-unclassified: DevKit ${version} does not declare the current supply`,
    );
  if (loaded.dependencies.length !== 1)
    throw new Error(
      `devkit-sdk-package-set-invalid: current supply contains only ${DEVKIT_PACKAGE_NAME}`,
    );
  const items = artifact.packageFiles.map((relative) => {
    const packageFile = path.resolve(loaded.root, relative);
    return {
      name: artifact.name,
      packageFile,
      nextSpec: fileSpec(packageFile, artifact.archivePath),
    };
  });
  const topology = await resolveConsumerInstallRoots(
    loaded.root,
    items.map((item) => item.packageFile),
  );
  // One frozen extraction serves the contract and the byte comparison of every installation.
  const frozen = await extractFrozenPackageArchive({
    archivePath: artifact.archivePath,
    expectedSha256: release.archiveSha256,
  });
  const checked = new Set<string>();
  const boundariesShared = new Set<string>();
  let applicationImports: ApplicationImportScan | undefined;
  try {
    const verified = await assertFrozenPackageContract({
      expectedName: DEVKIT_PACKAGE_NAME,
      expectedVersion: version,
      frozen,
    });
    const sdkDependencies = sdkDependencyPins(verified);
    const sdkPeers = sdkPeerRanges(verified);
    await assertConsumerSdkTopology({
      items,
      packageRoots: topology.packageRoots,
      packageContents: {},
      sdkDependencies,
      sdkPeers,
    });
    applicationImports = await findUndeclaredSdkImports({
      consumerRoot: loaded.root,
      sdkDependencies,
    });
    assertNoUndeclaredSdkImports(applicationImports);
    for (const item of items) {
      const sdk = await installedSdk(
        item.name,
        path.dirname(item.packageFile),
        bunExecutable,
      );
      if (sdk.metadata.name !== item.name || sdk.metadata.version !== version)
        throw new Error(`devkit-sdk-installed-identity-mismatch: ${item.packageFile}`);
      if (!checked.has(sdk.root)) {
        await assertInstalledSdkFiles(sdk.root, frozen.root);
        await assertInstalledSdkDependencyPins(sdk.root, sdk.metadata, bunExecutable);
        checked.add(sdk.root);
      }
      const boundary = topology.packageRoots.get(item.packageFile);
      if (boundary === undefined || boundariesShared.has(boundary)) continue;
      boundariesShared.add(boundary);
      // The SDK's side alone cannot show a second copy: it is the application's requesters that reach it.
      const requesters = await declaringManifests({
        boundary,
        declaringFiles: items
          .filter((other) => topology.packageRoots.get(other.packageFile) === boundary)
          .map((other) => other.packageFile),
        packageContents: {},
        peerNames: Object.keys(sdkPeers),
      });
      // Only a manifest that declares a peer itself can hold its own copy; one that declares the SDK alone resolves none.
      const peerNames = new Set(Object.keys(sdkPeers));
      await assertApplicationSharesPeers({
        sdkRoot: sdk.root,
        metadata: sdk.metadata,
        requesters: requesters
          .filter((manifest) =>
            Object.values(manifest.sections).some((entries) =>
              Object.keys(entries ?? {}).some((name) => peerNames.has(name)),
            ),
          )
          .map((manifest) => path.dirname(manifest.file)),
        bunExecutable,
      });
    }
  } finally {
    await frozen.scratch.release();
  }
  return {
    status: 'passed',
    blocking: false,
    detail: `DevKit SDK bytes, dependency pins and the application's copy of its peers verified in ${checked.size} installation(s)${
      applicationImports?.judged === false
        ? `; the application's imports were not judged: ${loaded.root} is not a Git work tree`
        : ''
    }`,
  };
}

export async function inspectConsumerSdkDependencies(
  loaded: LoadedSelf,
  bunExecutable = process.execPath,
): Promise<SdkDependencyCheck> {
  try {
    return await assertConsumerSdkDependencies(loaded, bunExecutable);
  } catch (cause) {
    return {
      status: 'failed',
      blocking: true,
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
