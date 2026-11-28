import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
  TAR_ENVIRONMENT,
  TAR_EXECUTABLE,
} from './command.ts';
import { fileSha256 } from './file-sha256.ts';
import {
  extractFrozenPackageArchive,
  type FrozenPackageArchive,
} from './frozen-package-archive.ts';
import {
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  DevKitPackageNameSchema,
} from './package-identity.ts';
import { readPackageImportInventory } from './package-import-inventory.ts';
import { RuntimeGraphSchema } from './package-runtime-graph.ts';
import {
  assertPackageManagerSupply,
  PackageSupplyMetadataSchema,
} from './package-supply-contract.ts';
import { assertExtractedPackedBins } from './packed-bin-contract.ts';
import { ReleaseVersionSchema } from './release-version.ts';

/** Reading one member of a package archive: a manifest is kilobytes, an archive is already on disk. */
const TAR_TIMEOUT_MS = 120_000;
const PACKAGE_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;

const StringMapSchema = z.record(z.string(), z.string());

export const WorkspacePackageSchema = PackageSupplyMetadataSchema.extend({
  name: DevKitPackageNameSchema,
  version: ReleaseVersionSchema,
  devDependencies: StringMapSchema.optional(),
  devkitDependencyProvider: z.never().optional(),
  devkitRuntimeGraph: RuntimeGraphSchema.optional(),
});
export type WorkspacePackage = z.infer<typeof WorkspacePackageSchema>;

function assertNoWorkspaceProtocol(metadata: WorkspacePackage): void {
  const sections = [
    metadata.dependencies,
    metadata.devDependencies,
    metadata.peerDependencies,
    metadata.optionalDependencies,
  ];
  for (const section of sections) {
    for (const spec of Object.values(section ?? {})) {
      if (spec.startsWith('workspace:')) {
        throw new Error(`${metadata.name} packed metadata contains workspace protocol`);
      }
    }
  }
}

/** The manifest an archive carries, read from its bytes: the only ones a consumer installs. */
export async function readPackedPackageManifest(
  archivePath: string,
): Promise<WorkspacePackage> {
  const member = await runFiniteCommand({
    argv: [TAR_EXECUTABLE, '-xOf', archivePath, 'package/package.json'],
    cwd: path.dirname(archivePath),
    environment: { declared: TAR_ENVIRONMENT },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PACKAGE_MANIFEST_MAX_BYTES } },
    timeoutMs: TAR_TIMEOUT_MS,
  });
  requireExitZero(member, `tar -xOf ${archivePath} package/package.json`);
  return WorkspacePackageSchema.parse(
    JSON.parse(commandText(member, 'stdout', { trim: true })),
  );
}

/** The digest of what an application runs of the package the archive carries; null for an archive that predates it. */
export async function readPackedRuntimeGraph(
  archivePath: string,
): Promise<string | null> {
  return (
    (await readPackedPackageManifest(archivePath)).devkitRuntimeGraph?.digest ?? null
  );
}

/**
 * What an archive must be to be the current supply: identity, the package-manager supply
 * contract, and a frozen tree whose entry points, manifest and recorded imports agree.
 */
type ExpectedPackage = {
  expectedName: DevKitPackageName;
  expectedVersion: string;
  /** Publication binds this suite's pin explicitly. */
  expectedStitchkitVersion?: string;
};
type PackedContractInput = ExpectedPackage & { archivePath: string };

/** Proof concerns immutable archive bytes; every call hashes the current regular file. The proof is the manifest it verified. */
const verifiedArchives = new Map<string, Promise<WorkspacePackage>>();
const ARCHIVE_PROOF_CACHE_LIMIT = 64;

export async function assertPackedPackageContract(
  input: PackedContractInput,
): Promise<WorkspacePackage> {
  const digest = await fileSha256(input.archivePath);
  const key = JSON.stringify([
    digest,
    input.expectedName,
    input.expectedVersion,
    input.expectedStitchkitVersion === undefined ? [] : [input.expectedStitchkitVersion],
  ]);
  const known = verifiedArchives.get(key);
  if (known) return known;
  const proof = verifyPackedPackageContract(input, digest);
  if (verifiedArchives.size >= ARCHIVE_PROOF_CACHE_LIMIT) {
    const oldest = verifiedArchives.keys().next().value;
    if (oldest !== undefined) verifiedArchives.delete(oldest);
  }
  verifiedArchives.set(key, proof);
  try {
    return await proof;
  } catch (error) {
    if (verifiedArchives.get(key) === proof) verifiedArchives.delete(key);
    throw error;
  }
}

async function verifyPackedPackageContract(
  input: PackedContractInput,
  digest: string,
): Promise<WorkspacePackage> {
  const frozen = await extractFrozenPackageArchive({
    archivePath: path.resolve(input.archivePath),
    expectedSha256: digest,
  });
  try {
    return await assertFrozenPackageContract({ ...input, frozen });
  } finally {
    await frozen.scratch.release();
  }
}

/**
 * The contract of an archive the caller already holds frozen, so one extraction serves every
 * check of a doctor or updater call. Returns the manifest the frozen bytes carry.
 */
export async function assertFrozenPackageContract(
  input: ExpectedPackage & { frozen: FrozenPackageArchive },
): Promise<WorkspacePackage> {
  const { frozen } = input;
  const metadata = WorkspacePackageSchema.parse(
    JSON.parse(
      await readBoundedRegularFile(
        path.join(frozen.root, 'package.json'),
        PACKAGE_MANIFEST_MAX_BYTES,
      ),
    ),
  );
  if (metadata.name !== input.expectedName || metadata.version !== input.expectedVersion)
    throw new Error(`${input.expectedName} packed identity differs from workspace`);
  assertNoWorkspaceProtocol(metadata);
  assertPackageManagerSupply(metadata);
  if (metadata.name !== DEVKIT_PACKAGE_NAME)
    throw new Error(
      `devkit-package-supply-single-package: ${metadata.name} is not part of the current supply`,
    );
  if (
    input.expectedStitchkitVersion !== undefined &&
    metadata.dependencies?.stitchkit !== input.expectedStitchkitVersion
  )
    throw new Error('DevKit package does not own its qualified dependency pins');
  await readPackageImportInventory(frozen.root, metadata);
  await assertExtractedPackedBins({
    packageRoot: frozen.root,
    memberModes: frozen.memberModes,
    name: metadata.name,
    bin: metadata.bin,
    entrypoints: metadata.entrypoints,
  });
  return metadata;
}
