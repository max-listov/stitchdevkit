import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from './command.ts';
import { fileSha256 } from './file-sha256.ts';
import { loadOnDemand } from './load-on-demand.ts';
import { PackageArchiveNameSchema } from './package-identity.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

const PACK_TIMEOUT_MS = 120_000;
const PACK_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/** A read-only git query over the package repository; the caller judges the exit. */
function gitOutcome(args: string[], cwd: string) {
  return runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PACK_OUTPUT_MAX_BYTES } },
    timeoutMs: PACK_TIMEOUT_MS,
  });
}

const PackageMetadataSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
});

export const PackageArtifactManifestSchema = z.strictObject({
  name: z.string().min(1),
  version: z.string().min(1),
  sourceSha: GitShaSchema,
  archive: PackageArchiveNameSchema,
  sha256: Sha256HexSchema,
});

export type PackageArtifactManifest = z.infer<typeof PackageArtifactManifestSchema>;

/** Candidate provenance cannot parse as committed publication provenance. */
export const ReviewTreePackageArtifactManifestSchema = PackageArtifactManifestSchema.omit(
  { sourceSha: true },
)
  .extend({
    provenance: z.literal('review-tree'),
    baseSourceSha: GitShaSchema,
    reviewedTreeDigest: Sha256HexSchema,
    reviewedTreeDigestFormat: z.literal('packed-tar-sha256/v1'),
  })
  .strict();
type ReviewTreePackageArtifactManifest = z.infer<
  typeof ReviewTreePackageArtifactManifestSchema
>;

/** Hash the exact native packer's tree (paths, modes, contents and tar metadata), not gzip transport. */
async function reviewedTreeDigest(archivePath: string): Promise<string> {
  const bytes = await readFile(archivePath);
  if (bytes.byteLength > 256 * 1024 * 1024)
    throw new Error('Review-tree package archive budget exceeded');
  const tree = gunzipSync(bytes, { maxOutputLength: 512 * 1024 * 1024 });
  return sha256Hex(tree);
}

/** The file `bun pm pack` writes for a package: scope marks and separators become dashes. */
export function packageArchiveName(name: string, version: string): string {
  const packageName = name.replace(/^@/, '').replaceAll('/', '-');
  return `${packageName}-${version}.tgz`;
}

/**
 * Pack a package into `outputRoot` with its manifest. `libraryCacheRoot` is the run's kept library
 * builds, as `prepareLibraryPackage` takes it: absent means what the environment names, and a pack
 * that is released passes null so it is prepared for real whatever its environment holds.
 */
export async function buildPackageArtifact(input: {
  packageRoot: string;
  outputRoot: string;
  provenance?: 'committed' | 'review-tree';
  libraryCacheRoot?: string | null;
}): Promise<{ archivePath: string; manifestPath: string }> {
  const status = commandText(
    await gitOutcome(['status', '--porcelain'], input.packageRoot),
    'stdout',
    { trim: true },
  );
  if (status && input.provenance !== 'review-tree')
    throw new Error(`Package repository is not clean:\n${status}`);

  const metadata = PackageMetadataSchema.parse(
    JSON.parse(await readFile(path.join(input.packageRoot, 'package.json'), 'utf8')),
  );
  const sourceSha = GitShaSchema.parse(
    commandText(await gitOutcome(['rev-parse', 'HEAD'], input.packageRoot), 'stdout', {
      trim: true,
    }),
  );
  const archive = packageArchiveName(metadata.name, metadata.version);
  await mkdir(input.outputRoot, { recursive: true });
  // load-on-demand: only packing needs the parser and the compiler, and importing the operational
  // SDK must not initialize a native parser inside a compiled node.
  const { prepareLibraryPackage } = await loadOnDemand(
    () => import('./package-library.ts'),
  );
  const prepared = await prepareLibraryPackage(input.packageRoot, metadata.name, {
    icon: input.provenance === 'review-tree' ? 'tree' : 'release',
    ...(input.libraryCacheRoot === undefined
      ? {}
      : { libraryCacheRoot: input.libraryCacheRoot }),
  });
  let packedArchive: string;
  try {
    const packedResult = await runFiniteCommand({
      argv: [
        'bun',
        'pm',
        'pack',
        '--destination',
        path.resolve(input.outputRoot),
        '--ignore-scripts',
        '--gzip-level',
        '6',
        '--quiet',
      ],
      cwd: prepared.root,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: PACK_OUTPUT_MAX_BYTES } },
      timeoutMs: PACK_TIMEOUT_MS,
    });
    if (packedResult.exitCode !== 0)
      throw new Error(
        `Package packing failed: ${commandText(packedResult, 'stderr', { trim: true })}`,
      );
    packedArchive = commandText(packedResult, 'stdout', { trim: true });
  } finally {
    await prepared.release();
  }

  if (path.basename(packedArchive) !== archive) {
    throw new Error(`Package manager produced an unexpected archive: ${packedArchive}`);
  }

  const archivePath = path.join(input.outputRoot, archive);
  const packed = { ...metadata, archive, sha256: await fileSha256(archivePath) };
  const manifest =
    input.provenance === 'review-tree'
      ? ReviewTreePackageArtifactManifestSchema.parse({
          ...packed,
          provenance: 'review-tree',
          baseSourceSha: sourceSha,
          reviewedTreeDigest: await reviewedTreeDigest(archivePath),
          reviewedTreeDigestFormat: 'packed-tar-sha256/v1',
        })
      : PackageArtifactManifestSchema.parse({ ...packed, sourceSha });
  const manifestPath = path.join(input.outputRoot, `${archive}.manifest.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { archivePath, manifestPath };
}

export async function verifyPackageArtifact(
  manifestPath: string,
): Promise<PackageArtifactManifest> {
  const manifest = PackageArtifactManifestSchema.parse(
    JSON.parse(await readBoundedRegularFile(manifestPath, 1_048_576)),
  );
  const archivePath = path.join(path.dirname(manifestPath), manifest.archive);
  const actualSha256 = await fileSha256(archivePath);
  if (actualSha256 !== manifest.sha256) {
    throw new Error(
      `Package artifact checksum mismatch: ${actualSha256} !== ${manifest.sha256}`,
    );
  }
  return manifest;
}

/** Explicit candidate verification; ordinary suite/vendor/update readers accept only committed manifests. */
export async function verifyReviewTreePackageArtifact(
  manifestPath: string,
): Promise<ReviewTreePackageArtifactManifest> {
  const manifest = ReviewTreePackageArtifactManifestSchema.parse(
    JSON.parse(await readBoundedRegularFile(manifestPath, 1_048_576)),
  );
  const archivePath = path.join(path.dirname(manifestPath), manifest.archive);
  if ((await fileSha256(archivePath)) !== manifest.sha256)
    throw new Error('Package artifact checksum mismatch');
  if ((await reviewedTreeDigest(archivePath)) !== manifest.reviewedTreeDigest)
    throw new Error('Review-tree packed tree digest mismatch');
  return manifest;
}
