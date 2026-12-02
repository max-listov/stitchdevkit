import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { fileSha256, orNullWhenAbsent, Sha256HexSchema } from '../../../src/index.ts';
import { canonicalDigestForRelease } from '../release/canonical-json-refusal.ts';
import { type ReleaseIdentity, ReleaseIdentitySchema } from '../release/identity.ts';
import { isNormalisedArtifactRelativePath } from './artifact-path.ts';
import {
  assertArtifactSymlinksAllowed,
  findSymlinkAncestor,
  isRelativeArtifactSymlinkWithinRoot,
} from './artifact-symlinks.ts';
import {
  assertPortableArtifactFileBudget,
  collectPortableArtifactEntries,
  PORTABLE_ARTIFACT_MAX_FILES,
} from './portable-artifact-limits.ts';

/**
 * Release identity says the code is the same; artifact identity says the bytes
 * are.
 *
 * They are deliberately different objects. Platform, architecture and runtime
 * version sit on the binding side of release identity — otherwise two deployments on
 * different architectures are incomparable forever and the operator's question
 * dies for the wrong reason — but they are exactly what decides whether one
 * node's bytes will run on another. So they come back here, and nowhere else.
 */
export const ArtifactIdentitySchema = z.strictObject({
  schema: z.literal('artifact-identity/v1'),
  release: ReleaseIdentitySchema,
  platform: z.string().min(1),
  arch: z.string().min(1),
  runtimeVersion: z.string().min(1),
  digest: Sha256HexSchema,
});

export type ArtifactIdentity = z.infer<typeof ArtifactIdentitySchema>;

/**
 * The target of an artifact that nothing executes: a directory of files a node serves is the same
 * bytes on every machine, so the machine that built it need not be the kind that receives it.
 * Written in all three fields of the target, and admitted only by a release that starts no
 * process: an artifact with a binary in it is still made for one platform, whatever it claims.
 */
export const ARTIFACT_TARGET_ANY = 'any';

export function computeArtifactIdentity(input: {
  release: ReleaseIdentity;
  platform: string;
  arch: string;
  runtimeVersion: string;
}): ArtifactIdentity {
  const digest = canonicalDigestForRelease(
    {
      release: input.release.digest,
      platform: input.platform,
      arch: input.arch,
      runtimeVersion: input.runtimeVersion,
    },
    { subject: 'artifact-identity' },
  );
  return ArtifactIdentitySchema.parse({
    schema: 'artifact-identity/v1',
    release: input.release,
    platform: input.platform,
    arch: input.arch,
    runtimeVersion: input.runtimeVersion,
    digest,
  });
}

/** Relative, normalised, inside the root, and free of the tricks that leave it. */
const ArtifactFilePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      !path.posix.isAbsolute(value) &&
      !value.startsWith('\\') &&
      !/^[A-Za-z]:/.test(value),
    'artifact paths are relative to the root',
  )
  .refine(
    (value) => !value.split(/[\\/]/).includes('..'),
    'artifact paths cannot climb out of the root',
  )
  .refine((value) => !value.includes('\u0000'), 'artifact paths cannot contain NUL')
  .refine(
    isNormalisedArtifactRelativePath,
    'artifact paths must be normalised relative POSIX paths without empty, . or .. segments',
  );

/** Relative symlink whose target stays strictly within the artifact root. */
const ArtifactSymlinkSchema = z
  .strictObject({
    path: ArtifactFilePathSchema,
    target: z
      .string()
      .min(1)
      .refine((value) => !value.includes('\u0000'), 'symlink targets cannot contain NUL'),
  })
  .refine(
    (entry) => isRelativeArtifactSymlinkWithinRoot(entry.path, entry.target),
    'artifact symlinks must be relative and remain inside the artifact root',
  );

export const PortableArtifactSchema = z
  .strictObject({
    schema: z.literal('portable-artifact/v1'),
    identity: ArtifactIdentitySchema,
    files: z
      .array(
        z.strictObject({
          /*
           * A relative path that cannot leave the root. The verifier joins
           * this onto the artifact root, so an unconstrained string is a write
           * and a read anywhere the process can reach.
           */
          path: ArtifactFilePathSchema,
          sha256: Sha256HexSchema,
          bytes: z.number().int().nonnegative(),
        }),
      )
      .min(1)
      .superRefine((files, context) => {
        const paths = files.map((file) => file.path);
        if (new Set(paths).size !== paths.length) {
          context.addIssue({
            code: 'custom',
            message: 'a portable artifact names each file once',
          });
        }
        const canonical = [...paths].sort();
        if (canonical.some((value, index) => value !== paths[index])) {
          context.addIssue({
            code: 'custom',
            message: 'portable artifact files must be canonically sorted',
          });
        }
      }),
    /**
     * Relative symlinks that remain inside the artifact root (for example
     * isolated package layouts such as Next standalone under Bun). Omitted when
     * the artifact contains only regular files.
     */
    symlinks: z
      .array(ArtifactSymlinkSchema)
      .superRefine((symlinks, context) => {
        const paths = symlinks.map((link) => link.path);
        if (new Set(paths).size !== paths.length) {
          context.addIssue({
            code: 'custom',
            message: 'a portable artifact names each symlink once',
          });
        }
        const canonical = [...paths].sort();
        if (canonical.some((value, index) => value !== paths[index])) {
          context.addIssue({
            code: 'custom',
            message: 'portable artifact symlinks must be canonically sorted',
          });
        }
      })
      .optional(),
    /** Digest over the file (and optional symlink) list; two equal manifests name identical bytes. */
    contentDigest: Sha256HexSchema,
    /**
     * The declared build inputs this artifact was made from, by provider id.
     *
     * The identity above already commits to their digest, so this adds no
     * authority — it makes a refusal *nameable*. "release-identity-mismatch"
     * with two hex strings tells an operator that something is wrong and
     * nothing about what; "the input `content` differs" tells them where to
     * look. A receiving node checks the list against `identity.release.inputDigest`
     * before believing a word of it.
     */
    buildInputFingerprints: z.record(z.string().min(1), Sha256HexSchema).default({}),
  })
  .superRefine((artifact, context) => {
    if (!artifact.symlinks || artifact.symlinks.length === 0) return;
    const filePaths = new Set(artifact.files.map((file) => file.path));
    for (const link of artifact.symlinks) {
      if (filePaths.has(link.path)) {
        context.addIssue({
          code: 'custom',
          message: `portable artifact path ${link.path} cannot be both a file and a symlink`,
        });
      }
    }
  });

export type PortableArtifact = z.infer<typeof PortableArtifactSchema>;

export function portableArtifactContentDigest(
  manifest: Pick<PortableArtifact, 'files' | 'symlinks'>,
): string {
  return manifest.symlinks && manifest.symlinks.length > 0
    ? canonicalDigestForRelease(
        { files: manifest.files, symlinks: manifest.symlinks },
        { subject: 'portable-artifact file and symlink list' },
      )
    : canonicalDigestForRelease(manifest.files, {
        subject: 'portable-artifact file list',
      });
}

/** Describe built bytes so another node can prove it received exactly them. */
export async function packPortableArtifact(input: {
  artifactRoot: string;
  identity: ArtifactIdentity;
  /** The declared inputs behind `identity.release`, so a refusal can name one. */
  buildInputFingerprints?: Readonly<Record<string, string>> | undefined;
  /** Declared outputs for attributing file-count overflow refusals. */
  outputs?: readonly string[] | undefined;
  /** Maximum entry count admitted before hashing; defaults to `PORTABLE_ARTIFACT_MAX_FILES`. */
  maxFiles?: number | undefined;
}): Promise<PortableArtifact> {
  const maxFiles = input.maxFiles ?? PORTABLE_ARTIFACT_MAX_FILES;
  const scanned = await collectPortableArtifactEntries(input.artifactRoot, { maxFiles });
  if (scanned.special !== null) {
    throw new Error(
      `unhashable-entry-in-artifact: ${scanned.special} is not a regular file: there is nothing stable to hash`,
    );
  }
  assertPortableArtifactFileBudget(
    [...scanned.files, ...scanned.symlinks.map((entry) => entry.path)],
    {
      maxFiles,
      outputs: input.outputs,
      truncated: scanned.truncated,
    },
  );
  await assertArtifactSymlinksAllowed({
    symlinks: scanned.symlinks,
    root: input.artifactRoot,
    declaredOutputs: input.outputs,
  });
  const files: PortableArtifact['files'] = [];
  for (const relative of scanned.files) {
    const file = path.join(input.artifactRoot, relative);
    files.push({
      path: relative,
      sha256: await fileSha256(file),
      bytes: (await lstat(file)).size,
    });
  }
  const symlinks = scanned.symlinks.length > 0 ? scanned.symlinks : undefined;
  return PortableArtifactSchema.parse({
    schema: 'portable-artifact/v1',
    identity: input.identity,
    files,
    ...(symlinks ? { symlinks } : {}),
    contentDigest: portableArtifactContentDigest({ files, symlinks }),
    buildInputFingerprints: input.buildInputFingerprints ?? {},
  });
}

/**
 * Whether a directory of this node holds the bytes one file of an artifact names, at the same path.
 *
 * By content: the length first, because it costs nothing and settles most differences, then the
 * digest. A link is not a file here — what it points at is somebody else's bytes.
 */
export async function nodeHoldsArtifactFile(
  heldRoot: string,
  file: PortableArtifact['files'][number],
): Promise<boolean> {
  if ((await findSymlinkAncestor({ relativePath: file.path, root: heldRoot })) !== null) {
    return false;
  }
  const held = path.join(heldRoot, file.path);
  const metadata = await orNullWhenAbsent(() => lstat(held));
  if (!metadata?.isFile() || metadata.size !== file.bytes) return false;
  return (await fileSha256(held)) === file.sha256;
}

/** Whether a directory of this node holds the exact declared relative symlink at the same path. */
export async function nodeHoldsArtifactSymlink(
  heldRoot: string,
  link: NonNullable<PortableArtifact['symlinks']>[number],
): Promise<boolean> {
  if ((await findSymlinkAncestor({ relativePath: link.path, root: heldRoot })) !== null) {
    return false;
  }
  const held = path.join(heldRoot, link.path);
  const metadata = await orNullWhenAbsent(() => lstat(held));
  if (!metadata?.isSymbolicLink()) return false;
  return (await readlink(held)) === link.target;
}

/**
 * The files and symlinks of an artifact a directory of this node already holds, so they need not travel.
 *
 * One answer for the transport that asks before it sends and for the receiver that fills the
 * release: both read the same directory by the same comparison.
 */
export async function artifactFilesHeld(
  heldRoot: string | null,
  manifest: PortableArtifact,
): Promise<string[]> {
  if (heldRoot === null) return [];
  const held: string[] = [];
  for (const file of manifest.files)
    if (await nodeHoldsArtifactFile(heldRoot, file)) held.push(file.path);
  for (const link of manifest.symlinks ?? [])
    if (await nodeHoldsArtifactSymlink(heldRoot, link)) held.push(link.path);
  return held;
}

/**
 * What differs between the machine an artifact was made for and the one that receives it, or `null`.
 *
 * One comparison for the receiver that refuses on it and for the capability that says so before
 * anything is written.
 */
export function artifactTargetMismatch(
  identity: ArtifactIdentity,
  node: {
    platform: string;
    arch: string;
    runtimeVersion: string;
    /** The release starts no process on this node: its bytes are served, never run. */
    runsNothing?: boolean;
  },
): string | null {
  const any = [identity.platform, identity.arch, identity.runtimeVersion].filter(
    (value) => value === ARTIFACT_TARGET_ANY,
  ).length;
  if (any === 3)
    return node.runsNothing === true
      ? null
      : `artifact is made for any machine, and this release starts processes on ${node.platform}/${node.arch} under ${node.runtimeVersion}: bytes that run are made for the machine that runs them`;
  if (any > 0)
    return `artifact names ${ARTIFACT_TARGET_ANY} for part of its target (${identity.platform}/${identity.arch} on ${identity.runtimeVersion}); a target is one machine, or ${ARTIFACT_TARGET_ANY} in all three`;
  if (
    identity.platform === node.platform &&
    identity.arch === node.arch &&
    identity.runtimeVersion === node.runtimeVersion
  )
    return null;
  return `artifact is ${identity.platform}/${identity.arch} on ${identity.runtimeVersion}; this node is ${node.platform}/${node.arch} on ${node.runtimeVersion}`;
}
