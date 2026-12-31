import path from 'node:path';
import {
  CONSUMER_RECEIPT_PATH,
  ConsumerReceiptSchema,
} from '../../../src/accountability/schemas.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../src/package-identity.ts';
import { ReleaseOriginManifestSchema } from '../../../src/release-origin-contract.ts';
import { canonicalRepositoryPath } from '../system/canonical-repository-path.ts';
import { readGitText } from '../system/repository-path.ts';
import {
  type AdoptionArtifactPaths,
  lockFileIsManaged,
  packageFileIsManaged,
} from './adoption-package.ts';

/**
 * The receipt the engine reads at a commit: which package files declare the dependency, and the
 * installed archive. The engine compares a commit production runs with the commit being released.
 */
interface AdoptionReceipt {
  /** The installed release's version. */
  version: string;
  /** The digest of the signed release record. */
  releaseDigest: string;
  /** What an application runs of the release, as its archive states it; null when it does not say. */
  runtimeGraphDigest: string | null;
  /** The installed archive; it is restored from the machine's origin and is not in git. */
  archive: string;
  dependencies: Record<string, { packageFiles: string[] }>;
}

const AdoptionReceiptSchema = ConsumerReceiptSchema.transform(
  (receipt): AdoptionReceipt => {
    const record = ReleaseOriginManifestSchema.parse(receipt.release);
    return {
      version: record.version,
      releaseDigest: record.releaseDigest,
      runtimeGraphDigest: receipt.runtimeGraphDigest,
      archive: receipt.archive,
      dependencies: { [DEVKIT_PACKAGE_NAME]: { packageFiles: receipt.packageFiles } },
    };
  },
);

async function receiptAt(input: {
  projectRoot: string;
  sha: string;
  receiptPath: string;
}): Promise<AdoptionReceipt | null> {
  const content = await readGitText({
    projectRoot: input.projectRoot,
    sha: input.sha,
    pathname: input.receiptPath,
  });
  if (!content) return null;
  const written: unknown = JSON.parse(content);
  /*
   * A commit of an earlier layout says nothing this engine can compare, and a receipt that does not
   * say is read as "may differ": the release is a product release, which is the safe answer for the
   * first release after an update. A receipt that is not of any layout is refused, as before.
   */
  const declared =
    typeof written === 'object' && written !== null
      ? Reflect.get(written, 'schemaVersion')
      : undefined;
  if (typeof declared === 'number' && declared < 6) return null;
  return AdoptionReceiptSchema.parse(written);
}

function artifactPaths(receipt: AdoptionReceipt): AdoptionArtifactPaths {
  /* The archive is restored from the machine's origin and is not in git; the receipt names it. */
  return new Map([
    [
      DEVKIT_PACKAGE_NAME,
      { archive: canonicalRepositoryPath(receipt.archive), manifest: null },
    ],
  ]);
}

/**
 * Whether the DevKit release a change moves to runs the same as the one it leaves: the same release,
 * or two releases whose archives state the same runtime graph. A receipt that does not say is read
 * as "may differ", so an update from a release that predates the statement is a product release.
 */
function leavesRuntimeAsItWas(active: AdoptionReceipt, target: AdoptionReceipt): boolean {
  if (active.releaseDigest === target.releaseDigest) return true;
  return (
    active.runtimeGraphDigest !== null &&
    active.runtimeGraphDigest === target.runtimeGraphDigest
  );
}

/**
 * The paths a DevKit update changed and nothing else does: the receipt, the archive, the package
 * files and locks that name it. They are tooling when the update leaves the runtime graph as it was;
 * when it moves that graph the same paths are a change to what the application runs, and none is
 * set aside.
 */
export async function classifySuiteAdoptionPaths(input: {
  projectRoot: string;
  activeSha: string;
  targetSha: string;
  changedPaths: string[];
  receiptPath?: string;
}): Promise<string[]> {
  const receiptPath = canonicalRepositoryPath(input.receiptPath ?? CONSUMER_RECEIPT_PATH);
  const [activeReceipt, targetReceipt] = await Promise.all([
    receiptAt({ ...input, sha: input.activeSha, receiptPath }),
    receiptAt({ ...input, sha: input.targetSha, receiptPath }),
  ]);
  if (!activeReceipt || !targetReceipt) return [];
  const activeArtifacts = artifactPaths(activeReceipt);
  const targetArtifacts = artifactPaths(targetReceipt);
  const packageFiles = [
    ...new Set(
      [
        ...Object.values(activeReceipt.dependencies),
        ...Object.values(targetReceipt.dependencies),
      ]
        .flatMap((dependency) => dependency.packageFiles)
        .map(canonicalRepositoryPath),
    ),
  ].sort();
  const managedPackageFiles = new Set<string>();
  for (const packageFile of packageFiles) {
    if (
      await packageFileIsManaged({
        ...input,
        packageFile,
        activeReceipt,
        targetReceipt,
        activeArtifacts,
        targetArtifacts,
      })
    ) {
      managedPackageFiles.add(packageFile);
    }
  }
  const managed = new Set<string>([receiptPath]);
  for (const artifact of [...activeArtifacts.values(), ...targetArtifacts.values()]) {
    managed.add(artifact.archive);
    if (artifact.manifest !== null) managed.add(artifact.manifest);
  }
  for (const packageFile of managedPackageFiles) {
    managed.add(packageFile);
    const lockFile = canonicalRepositoryPath(
      path.posix.join(path.posix.dirname(packageFile), 'bun.lock'),
    );
    if (
      await lockFileIsManaged({
        projectRoot: input.projectRoot,
        activeSha: input.activeSha,
        targetSha: input.targetSha,
        lockFile,
      })
    ) {
      managed.add(lockFile);
    }
  }
  /* Judged last: an unreadable boundary is refused whether or not the update moved the runtime. */
  if (!leavesRuntimeAsItWas(activeReceipt, targetReceipt)) return [];
  return [...new Set(input.changedPaths.map(canonicalRepositoryPath))]
    .filter((pathname) => managed.has(pathname))
    .sort();
}
