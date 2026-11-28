import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  BoundedFileReadError,
  readBoundedRegularBytes,
  readBoundedRegularFile,
} from './bounded-file.ts';
import { canonicalDigest, sha256Hex } from './canonical-json.ts';
import { fileSha256 } from './file-sha256.ts';
import {
  PackageArtifactManifestSchema,
  verifyPackageArtifact,
} from './package-artifact.ts';
import {
  DEVKIT_PACKAGE_NAME,
  DevKitPackageNameSchema,
  PackageArchiveNameSchema,
} from './package-identity.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

type BoundedSuiteDirectoryReader = {
  readFile(name: string, maximumBytes: number, label: string): Promise<Buffer>;
  readDirectory(): Promise<string[]>;
};

const SuitePackageSchema = z.object({
  name: DevKitPackageNameSchema,
  version: z.string().min(1),
  archive: PackageArchiveNameSchema,
  manifest: z.string().regex(/^[a-z0-9._-]+\.tgz\.manifest\.json$/),
  sha256: Sha256HexSchema,
  manifestSha256: Sha256HexSchema,
});
export type SuitePackage = z.infer<typeof SuitePackageSchema>;

export const DevKitSuiteManifestSchema = z.object({
  schemaVersion: z.literal(1),
  version: z.string().min(1),
  sourceSha: GitShaSchema,
  packages: z
    .array(SuitePackageSchema)
    .min(1)
    .max(1)
    .superRefine((packages, context) => {
      if (!matchesPackageSet(packages))
        context.addIssue({
          code: 'custom',
          message: 'Suite must contain the stitchdevkit package alone',
        });
    }),
  suiteDigest: Sha256HexSchema,
});
export type DevKitSuiteManifest = z.infer<typeof DevKitSuiteManifestSchema>;

export const SuiteVerificationResultSchema = z.object({
  schemaVersion: z.literal(1),
  version: z.string().min(1),
  sourceSha: GitShaSchema,
  suiteDigest: Sha256HexSchema,
  packages: z.array(
    z.object({
      name: DevKitPackageNameSchema,
      version: z.string().min(1),
      archive: z.string().min(1),
      manifest: z.string().min(1),
      sha256: Sha256HexSchema,
    }),
  ),
});
export type SuiteVerificationResult = z.infer<typeof SuiteVerificationResultSchema>;

function matchesPackageSet(packages: readonly SuitePackage[]): boolean {
  return packages.length === 1 && packages[0]?.name === DEVKIT_PACKAGE_NAME;
}

function assertPackageSet(packages: readonly SuitePackage[]): void {
  if (!matchesPackageSet(packages))
    throw new Error(
      `Suite package set is invalid: ${packages
        .map((entry) => entry.name)
        .sort()
        .join(', ')}`,
    );
}

export function createSuiteManifest(input: {
  version: string;
  sourceSha: string;
  packages: SuitePackage[];
}): DevKitSuiteManifest {
  assertPackageSet(input.packages);
  for (const entry of input.packages) {
    if (entry.version !== input.version) {
      throw new Error(
        `${entry.name} version ${entry.version} differs from suite ${input.version}`,
      );
    }
  }
  const content = {
    schemaVersion: 1,
    version: input.version,
    sourceSha: input.sourceSha,
    packages: [...input.packages].sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
  };
  return DevKitSuiteManifestSchema.parse({
    ...content,
    suiteDigest: canonicalDigest(content),
  });
}

export function assertSuiteManifestIntact(manifest: DevKitSuiteManifest): void {
  assertPackageSet(manifest.packages);
  const { suiteDigest, ...content } = manifest;
  if (canonicalDigest(content) !== suiteDigest) {
    throw new Error('Suite manifest digest mismatch');
  }
  for (const entry of manifest.packages) {
    if (entry.version !== manifest.version) {
      throw new Error(`${entry.name} does not match suite version ${manifest.version}`);
    }
  }
}

/** Historical artifacts are readable evidence; every new supply contains only the DevKit package. */
export function assertCurrentDevKitSuite(manifest: DevKitSuiteManifest): void {
  assertSuiteManifestIntact(manifest);
  assertPackageSet(manifest.packages);
}

export async function readSuiteManifest(file: string): Promise<DevKitSuiteManifest> {
  const manifest = DevKitSuiteManifestSchema.parse(
    JSON.parse(await readBoundedRegularFile(file, 1_048_576)),
  );
  assertSuiteManifestIntact(manifest);
  return manifest;
}

async function containedFile(root: string, file: string): Promise<string> {
  const resolvedRoot = await realpath(root);
  const resolvedFile = await realpath(path.join(resolvedRoot, file));
  const relative = path.relative(resolvedRoot, resolvedFile);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Suite asset escapes suite directory: ${file}`);
  }
  return resolvedFile;
}

async function readAnchoredFile(
  root: string,
  file: string,
  maximumBytes: number,
): Promise<Buffer> {
  if (path.basename(file) !== file) {
    throw new Error(`Suite asset escapes suite directory: ${file}`);
  }
  try {
    return await readBoundedRegularBytes(path.join(root, file), maximumBytes);
  } catch (error) {
    if (
      error instanceof BoundedFileReadError ||
      (error instanceof Error && 'code' in error && error.code === 'ELOOP')
    ) {
      throw new Error(`Suite asset must be a bounded direct regular file: ${file}`, {
        cause: error,
      });
    }
    throw error;
  }
}

function parseSuiteManifestBytes(bytes: Buffer): DevKitSuiteManifest {
  const manifest = DevKitSuiteManifestSchema.parse(JSON.parse(bytes.toString('utf8')));
  assertSuiteManifestIntact(manifest);
  return manifest;
}

/**
 * A suite directory holds one version and nothing else. The common way to break
 * that is to fetch a new suite next to the installed one, which fails the check
 * for both manifests at once. Listing fourteen file names does not say that, so
 * the mismatch is described by what it is: extra versions, missing files or
 * foreign files, and the version that was expected.
 */
function describeSuiteDirectoryMismatch(
  expectedVersion: string,
  expectedFiles: readonly string[],
  actualFiles: readonly string[],
): string {
  const expected = new Set(expectedFiles);
  const unexpected = actualFiles.filter((file) => !expected.has(file));
  const missing = expectedFiles.filter((file) => !actualFiles.includes(file));
  const otherVersions = [
    ...new Set(
      unexpected
        .map((file) => /^stitchdevkit-(?:[a-z]+-)?(\d+\.\d+\.\d+)\./.exec(file)?.[1])
        .filter((version): version is string => Boolean(version))
        .filter((version) => version !== expectedVersion),
    ),
  ].sort();
  const foreign = unexpected.filter(
    (file) => !/^stitchdevkit-(?:[a-z]+-)?\d+\.\d+\.\d+\./.test(file),
  );
  const details: string[] = [];
  if (otherVersions.length > 0) {
    details.push(
      `also holds ${otherVersions.join(', ')}; a suite directory holds one version, and the updater prunes the previous one when it publishes the next`,
    );
  }
  if (missing.length > 0) details.push(`missing ${missing.join(', ')}`);
  if (foreign.length > 0) details.push(`unrelated files ${foreign.join(', ')}`);
  if (details.length === 0) details.push(`unexpected ${unexpected.join(', ')}`);
  return `Suite directory does not hold exactly the ${expectedVersion} suite: ${details.join('; ')}`;
}

/** Verify exactly the assets named by one intact suite, without writes. */
/**
 * The name of the provenance a fetch leaves beside the suite it verified.
 *
 * The maintainer path is two commands: one verifies the signature and the
 * digest, the other writes the consumer's receipt. The evidence existed only in
 * the first command's memory, so a consumer updated this way got
 * `releaseOrigin: null` while both commands reported success — and the omission
 * was visible only by comparing two consumers' receipts. It is the only path
 * open to a consumer whose installed updater predates signed-origin support,
 * which is to say the one furthest behind is the one guaranteed to lose the
 * record of which key its bytes came under.
 *
 * So the provenance travels with the bytes it describes, in a file the second
 * command reads. Beside the manifest rather than inside it: the manifest is the
 * release's own artifact and is digest-bound, and this is a statement about how
 * *this* fetch obtained it.
 */
export function releaseOriginSidecarPath(manifestPath: string): string {
  return manifestPath.replace(/\.manifest\.json$/u, '.origin.json');
}

export async function verifyDevKitSuite(
  manifestPathInput: string,
  options: {
    anchoredDirectory?: boolean;
    directoryReader?: BoundedSuiteDirectoryReader;
  } = {},
): Promise<SuiteVerificationResult> {
  const anchored = options.anchoredDirectory === true || Boolean(options.directoryReader);
  const manifestPath = anchored
    ? path.resolve(manifestPathInput)
    : await realpath(path.resolve(manifestPathInput));
  const root = path.dirname(manifestPath);
  const suite = anchored
    ? parseSuiteManifestBytes(
        options.directoryReader
          ? await options.directoryReader.readFile(
              path.basename(manifestPath),
              1_048_576,
              'Suite manifest',
            )
          : await readAnchoredFile(root, path.basename(manifestPath), 1_048_576),
      )
    : await readSuiteManifest(manifestPath);
  const expectedFiles = [
    path.basename(manifestPath),
    ...suite.packages.flatMap((entry) => [entry.archive, entry.manifest]),
  ].sort();
  /*
   * One companion is allowed, by the exact name derived from this manifest.
   *
   * The rule that a suite directory holds exactly its declared files exists to
   * keep foreign or tampered bytes out of staging, and it stays. A fetch also
   * writes down the provenance it verified — the signature and digest it
   * checked — beside the suite, so the second half of a maintainer-side update
   * can record it instead of writing `releaseOrigin: null`. That file is not
   * part of the suite and not part of its digest, which is why it is excluded
   * by a name computed from the manifest rather than by a pattern: a glob would
   * turn one permitted companion into a class of them.
   */
  const companion = path.basename(releaseOriginSidecarPath(manifestPath));
  const actualFiles = (
    options.directoryReader
      ? await options.directoryReader.readDirectory()
      : await readdir(root)
  )
    .filter((file) => file !== companion)
    .sort();
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((file, index) => file !== expectedFiles[index])
  ) {
    throw new Error(
      describeSuiteDirectoryMismatch(suite.version, expectedFiles, actualFiles),
    );
  }
  const packages: SuiteVerificationResult['packages'] = [];

  for (const entry of suite.packages) {
    const packageManifestPath = anchored
      ? path.join(root, entry.manifest)
      : await containedFile(root, entry.manifest);
    const archivePath = anchored
      ? path.join(root, entry.archive)
      : await containedFile(root, entry.archive);
    const packageManifestBytes = anchored
      ? options.directoryReader
        ? await options.directoryReader.readFile(
            entry.manifest,
            1_048_576,
            'Suite package manifest',
          )
        : await readAnchoredFile(root, entry.manifest, 1_048_576)
      : await readBoundedRegularBytes(packageManifestPath, 1_048_576);
    const archiveBytes = anchored
      ? options.directoryReader
        ? await options.directoryReader.readFile(
            entry.archive,
            536_870_912,
            'Suite package archive',
          )
        : await readAnchoredFile(root, entry.archive, 536_870_912)
      : null;
    const packageManifestSha256 = sha256Hex(packageManifestBytes);
    if (packageManifestSha256 !== entry.manifestSha256) {
      throw new Error(`${entry.name} package manifest checksum mismatch`);
    }
    const archiveSha256 = archiveBytes
      ? sha256Hex(archiveBytes)
      : await fileSha256(archivePath);
    if (archiveSha256 !== entry.sha256) {
      throw new Error(`${entry.name} package archive checksum mismatch`);
    }
    const artifact = anchored
      ? PackageArtifactManifestSchema.parse(
          JSON.parse(packageManifestBytes.toString('utf8')),
        )
      : PackageArtifactManifestSchema.parse(
          await verifyPackageArtifact(packageManifestPath),
        );
    if (anchored && artifact.sha256 !== archiveSha256) {
      throw new Error('Package artifact checksum mismatch');
    }
    if (
      artifact.name !== entry.name ||
      artifact.version !== suite.version ||
      artifact.sourceSha !== suite.sourceSha ||
      artifact.archive !== entry.archive ||
      artifact.sha256 !== entry.sha256
    ) {
      throw new Error(`${entry.name} manifest disagrees with the suite`);
    }
    packages.push({
      name: entry.name,
      version: entry.version,
      archive: entry.archive,
      manifest: entry.manifest,
      sha256: entry.sha256,
    });
  }

  return SuiteVerificationResultSchema.parse({
    schemaVersion: 1,
    version: suite.version,
    sourceSha: suite.sourceSha,
    suiteDigest: suite.suiteDigest,
    packages,
  });
}
