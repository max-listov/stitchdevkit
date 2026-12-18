import type { LoadedReleaseContext } from './accountability/inspect.ts';
import { readConsumerReceipt } from './accountability/receipt-read.ts';
import { committedReleasePins } from './committed-release.ts';
import { scanConsumerReferences } from './consumer-update/stale-references.ts';
import type { DoctorCheck } from './doctor-schema.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { inspectPackagePreviews } from './package-preview.ts';
import { readPackedRuntimeGraph } from './packed-package.ts';

/**
 * The digests of the release the last commit installed, searched for in code and configuration
 * while the working tree installs another: an update leaves those for the project to edit, and they
 * are found here without anything having been remembered in the receipt. Once the update is
 * committed the commit installs the same release and there is nothing to find.
 */
async function previousReleasePinsCheck(input: {
  root: string;
  receiptPath: string;
  installedReleaseDigest: string | null;
}): Promise<DoctorCheck> {
  const committed = await committedReleasePins(input.root);
  if (
    committed === null ||
    (committed.releaseDigest !== null &&
      committed.releaseDigest === input.installedReleaseDigest)
  ) {
    return {
      id: 'previous-release-pins',
      status: 'passed',
      blocking: true,
      detail: 'the installed release is the one the last commit installs',
    };
  }
  const { staleReferences: pins, historicalReferences } = await scanConsumerReferences({
    consumerRoot: input.root,
    previousPins: committed.pins.map((pin) => pin.value),
    removedFiles: [],
    ownedFiles: [input.receiptPath],
  });
  if (pins.length === 0) {
    return {
      id: 'previous-release-pins',
      status: 'passed',
      blocking: true,
      detail:
        historicalReferences.length > 0
          ? `${historicalReferences.length} historical reference(s) preserved; no active pin names the previous release`
          : 'no code or configuration pins a digest of the previous release',
    };
  }
  return {
    id: 'previous-release-pins',
    status: 'failed',
    /* Blocking, so the next command is the edit it names and not a verify that cannot fix a pin. */
    blocking: true,
    detail: `digests of the previous release remain: ${pins
      .map((pin) => `${pin.file}:${pin.line}`)
      .join(', ')}; edit them, then run the verification`,
  };
}

/**
 * That the runtime graph the receipt states is the one the archive states. The release engine reads
 * the receipt to tell a tooling-only update from one that changes what runs, so a value the archive
 * does not bear out would let a changed runtime be set aside.
 */
async function runtimeGraphCheck(
  root: string,
  archivePath: string | undefined,
): Promise<DoctorCheck | null> {
  if (archivePath === undefined) return null;
  const receipt = await readConsumerReceipt(root);
  if (receipt.status !== 'ok') return null;
  const stated = receipt.receipt.runtimeGraphDigest;
  let actual: string | null;
  try {
    actual = await readPackedRuntimeGraph(archivePath);
  } catch {
    /* tolerates: an archive that cannot be read is the sdk-dependencies check's finding, with its own cause. */
    return null;
  }
  if (stated === actual)
    return {
      id: 'runtime-graph',
      status: 'passed',
      blocking: true,
      detail:
        actual === null
          ? 'the release states no runtime graph, so an update from it is a product release'
          : `the runtime graph ${actual.slice(0, 12)} is the one the archive states`,
    };
  return {
    id: 'runtime-graph',
    status: 'failed',
    blocking: true,
    detail: `the receipt states runtime graph ${stated ?? 'none'} and the archive states ${actual ?? 'none'}; run: devkit consumer-update . to write the receipt again`,
  };
}

const NPM_MANIFEST_REFUSAL_CODES = new Set([
  'npm-manifest-unreadable',
  'npm-spec-invalid',
  'npm-version-not-exact',
  'npm-version-mismatch',
]);

/** What the installed release is, whether the archive bears out the runtime graph, and what the last commit pins. */
export async function installedReleaseChecks(
  root: string,
  loaded: LoadedReleaseContext,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const activeDevDelivery =
    loaded.release?.source === 'npm' ? loaded.release.devDelivery : undefined;
  const beforeNpm =
    activeDevDelivery?.backedUpVersion !== undefined &&
    activeDevDelivery.backedUpVersion !== null
      ? `, npm ${activeDevDelivery.backedUpVersion} before it`
      : '';
  checks.push(
    loaded.release
      ? {
          id: 'installed-release',
          status: 'passed',
          blocking: true,
          detail:
            loaded.release.source === 'origin-suite'
              ? `release ${loaded.release.version} (${loaded.release.suiteDigest}) is the one this machine approved`
              : activeDevDelivery !== undefined
                ? `DevKit preview ${loaded.release.version} (${activeDevDelivery.buildHash.slice(0, 12)}, ${activeDevDelivery.tarballRelativePath}${beforeNpm}) matches package.json, bun.lock and node_modules`
                : `npm release ${loaded.release.version} (${loaded.release.integrity.slice(0, 20)}…) matches package.json, bun.lock and node_modules`,
        }
      : {
          id:
            loaded.releaseError?.code === 'archive-missing'
              ? 'devkit-archive-missing'
              : 'installed-release',
          status: 'failed',
          blocking: true,
          detail:
            loaded.releaseError?.message ?? 'the installed release cannot be verified',
        },
  );
  if (loaded.release?.source === 'npm' && activeDevDelivery !== undefined) {
    checks.push({
      id: 'devkit-preview-active',
      status: 'warning',
      blocking: false,
      detail: `using DevKit preview ${loaded.release.version} (build ${activeDevDelivery.buildHash.slice(0, 12)}), a version npm may not serve yet; return to npm with devkit preview retire ${DEVKIT_PACKAGE_NAME} --confirm or devkit consumer-update . --version ${loaded.release.version}`,
    });
  }
  for (const preview of await inspectPackagePreviews(root)) {
    if (
      preview.status === 'intact' &&
      preview.receipt.name === DEVKIT_PACKAGE_NAME &&
      activeDevDelivery !== undefined
    ) {
      continue;
    }
    checks.push(
      preview.status === 'intact'
        ? {
            id: 'package-preview-active',
            status: 'warning',
            blocking: false,
            detail: `using ${preview.receipt.name} preview ${preview.receipt.version} (${preview.receipt.archive}), a version npm may not serve yet; once it is published, devkit preview retire ${preview.receipt.name} --version ${preview.receipt.version} --confirm`,
          }
        : {
            id: 'package-preview-invalid',
            status: 'failed',
            blocking: true,
            detail: `${preview.name} preview: ${preview.reason}; preview it again with devkit preview add <package-dir | archive.tgz> --confirm, or retire it with devkit preview retire ${preview.name} --version <version> --confirm`,
          },
    );
  }
  const firstDependency = loaded.dependencies[0];
  const graph =
    loaded.release?.source === 'origin-suite' &&
    firstDependency?.source === 'origin-suite'
      ? await runtimeGraphCheck(root, firstDependency.archivePath)
      : null;
  if (graph) checks.push(graph);
  const npmManifestFailed =
    loaded.mode === 'npm' &&
    loaded.releaseError !== null &&
    NPM_MANIFEST_REFUSAL_CODES.has(loaded.releaseError.code);
  checks.push({
    id: 'managed-packages',
    status: npmManifestFailed ? 'failed' : 'passed',
    blocking: true,
    detail: npmManifestFailed
      ? (loaded.releaseError?.message ??
        `package manifests fail to pin ${DEVKIT_PACKAGE_NAME} from npm`)
      : loaded.mode === 'npm'
        ? activeDevDelivery !== undefined
          ? `package manifests pin the single StitchDevKit package ${DEVKIT_PACKAGE_NAME} to DevKit preview ${activeDevDelivery.tarballRelativePath}`
          : `package manifests pin the single StitchDevKit package ${DEVKIT_PACKAGE_NAME} from npm`
        : `receipt owns the single StitchDevKit package ${DEVKIT_PACKAGE_NAME}`,
  });
  checks.push(
    await previousReleasePinsCheck({
      root,
      receiptPath: loaded.receiptPath,
      installedReleaseDigest:
        loaded.release?.source === 'origin-suite' ? loaded.release.releaseDigest : null,
    }),
  );
  return checks;
}
