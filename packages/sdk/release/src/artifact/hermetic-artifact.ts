import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  canonicalDigest,
  fileSha256,
  orNullWhenAbsent,
  Sha256HexSchema,
} from '../../../src/index.ts';
import { collectFiles } from '../build/hermetic-build.ts';
import { type ReleaseIdentity, ReleaseIdentitySchema } from '../release/identity.ts';
import {
  collectHashableFiles,
  describeUnhashableEntry,
} from '../system/hashable-files.ts';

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
  const digest = canonicalDigest({
    release: input.release.digest,
    platform: input.platform,
    arch: input.arch,
    runtimeVersion: input.runtimeVersion,
  });
  return ArtifactIdentitySchema.parse({
    schema: 'artifact-identity/v1',
    release: input.release,
    platform: input.platform,
    arch: input.arch,
    runtimeVersion: input.runtimeVersion,
    digest,
  });
}

/** Relative, inside the root, and free of the tricks that leave it. */
const ArtifactFilePathSchema = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value), 'artifact paths are relative to the root')
  .refine(
    (value) => !value.split(/[\\/]/).includes('..'),
    'artifact paths cannot climb out of the root',
  )
  .refine((value) => !value.includes('\u0000'), 'artifact paths cannot contain NUL');

export const PortableArtifactSchema = z.strictObject({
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
  /** Digest over the file list; two equal manifests name identical bytes. */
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
});

export type PortableArtifact = z.infer<typeof PortableArtifactSchema>;

/** Describe built bytes so another node can prove it received exactly them. */
export async function packPortableArtifact(input: {
  artifactRoot: string;
  identity: ArtifactIdentity;
  /** The declared inputs behind `identity.release`, so a refusal can name one. */
  buildInputFingerprints?: Readonly<Record<string, string>> | undefined;
}): Promise<PortableArtifact> {
  const files: PortableArtifact['files'] = [];
  for (const relative of await collectFiles(input.artifactRoot)) {
    const file = path.join(input.artifactRoot, relative);
    files.push({
      path: relative,
      sha256: await fileSha256(file),
      bytes: (await lstat(file)).size,
    });
  }
  return PortableArtifactSchema.parse({
    schema: 'portable-artifact/v1',
    identity: input.identity,
    files,
    contentDigest: canonicalDigest(files),
    buildInputFingerprints: input.buildInputFingerprints ?? {},
  });
}

/** Where the bytes of one file of an artifact were found on the receiving node. */
export interface ArtifactFileSource {
  path: string;
  /** `delivered`: it travelled; `held`: a release this node already has holds the same bytes. */
  from: 'delivered' | 'held';
  file: string;
}

type PortableArtifactVerdict =
  | { status: 'accepted'; sources: readonly ArtifactFileSource[] }
  | {
      status: 'refused';
      reason:
        | 'platform-mismatch'
        | 'file-missing'
        | 'digest-mismatch'
        | 'held-file-changed'
        | 'extra-file'
        | 'manifest-digest-mismatch'
        | 'path-escapes-root'
        | 'symlink-in-artifact'
        | 'unhashable-entry-in-artifact';
      detail: string;
    };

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
  const held = path.join(heldRoot, file.path);
  const metadata = await orNullWhenAbsent(() => lstat(held));
  if (!metadata?.isFile() || metadata.size !== file.bytes) return false;
  return (await fileSha256(held)) === file.sha256;
}

/**
 * The files of an artifact a directory of this node already holds, so they need not travel.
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

/**
 * The receiving end. It checks the bytes it was given and never reaches for the
 * source they were made from — that is the whole difference between this and
 * building again.
 *
 * A file that did not travel is looked for in `heldRoot`, a release this node already has: the
 * transport leaves out what the node holds, and the node proves it holds it by the same digest a
 * delivered file is proven by. Every byte of the release is hashed here, wherever it came from.
 * The tree is read where it lies: `besides` names the files at its root that describe the
 * artifact and are not part of it.
 */
export async function verifyPortableArtifact(input: {
  artifactRoot: string;
  manifest: PortableArtifact;
  platform: string;
  arch: string;
  runtimeVersion: string;
  runsNothing?: boolean;
  heldRoot?: string | null;
  besides?: readonly string[];
}): Promise<PortableArtifactVerdict> {
  const identity = input.manifest.identity;
  const mismatch = artifactTargetMismatch(identity, input);
  if (mismatch !== null) {
    return { status: 'refused', reason: 'platform-mismatch', detail: mismatch };
  }
  /*
   * The manifest is checked against itself before it is trusted about anything
   * else: a digest that does not describe the list it travels with cannot be
   * evidence that the list is intact.
   */
  const contentDigest = canonicalDigest(input.manifest.files);
  if (contentDigest !== input.manifest.contentDigest) {
    return {
      status: 'refused',
      reason: 'manifest-digest-mismatch',
      detail: `file list hashes to ${contentDigest}, not ${input.manifest.contentDigest}`,
    };
  }
  const root = path.resolve(input.artifactRoot);
  const heldRoot = input.heldRoot ?? null;
  const declared = new Set(input.manifest.files.map((file) => file.path));
  const sources: ArtifactFileSource[] = [];
  for (const file of input.manifest.files) {
    const target = path.resolve(root, file.path);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      return { status: 'refused', reason: 'path-escapes-root', detail: file.path };
    }
    const metadata = await orNullWhenAbsent(() => lstat(target));
    if (metadata?.isSymbolicLink()) {
      return { status: 'refused', reason: 'symlink-in-artifact', detail: file.path };
    }
    if (metadata?.isFile()) {
      const sha256 = await fileSha256(target);
      if (sha256 !== file.sha256) {
        return {
          status: 'refused',
          reason: 'digest-mismatch',
          detail: `${file.path} hashes to ${sha256}, not ${file.sha256}`,
        };
      }
      sources.push({ path: file.path, from: 'delivered', file: target });
      continue;
    }
    if (heldRoot === null) {
      return { status: 'refused', reason: 'file-missing', detail: file.path };
    }
    if (!(await nodeHoldsArtifactFile(heldRoot, file))) {
      return {
        status: 'refused',
        reason: 'held-file-changed',
        detail: `${file.path} did not travel, and ${heldRoot} does not hold its bytes: the release this node serves changed after the transport asked what it holds; run the release again`,
      };
    }
    sources.push({ path: file.path, from: 'held', file: path.join(heldRoot, file.path) });
  }
  const besides = new Set(input.besides ?? []);
  const present = await collectHashableFiles(input.artifactRoot);
  if (present.unhashable) {
    return {
      status: 'refused',
      reason:
        present.unhashable.kind === 'symlink'
          ? 'symlink-in-artifact'
          : 'unhashable-entry-in-artifact',
      detail: describeUnhashableEntry(present.unhashable),
    };
  }
  for (const relative of present.files) {
    if (!declared.has(relative) && !besides.has(relative)) {
      return { status: 'refused', reason: 'extra-file', detail: relative };
    }
  }
  return { status: 'accepted', sources };
}
