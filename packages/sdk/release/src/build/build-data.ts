import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  collectHashableFiles,
  describeUnhashableEntry,
} from '../system/hashable-files.ts';

/**
 * The third category of build input, and the one nobody had named.
 *
 * The hermeticity work drew its border between code and values of place. There
 * is a third thing that is neither: **data read during the build**. Pages
 * pre-rendered from a database are the ordinary case — such a build must see
 * the database, so it cannot run anywhere else, and moving the environment out
 * does not help, because the contents of a database are not a value of place.
 *
 * Without the category the program contradicted itself: the gate demanded
 * transferable bytes and a whole class of honest projects physically could not
 * produce them. With it the rule is the same one the environment already
 * follows — a build reads data it declared, the node pins what it handed over
 * by digest, and the digest joins the other declared inputs in the release
 * identity. Nothing new is needed there: `release-identity/v1` is already
 * "source × enumerated build inputs − binding", and a pinned snapshot is
 * enumerated.
 */
const BuildDataIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const BUILD_DATA_FINGERPRINT_PREFIX = 'build-data:';
export const BuildDataFingerprintIdSchema = z.templateLiteral([
  BUILD_DATA_FINGERPRINT_PREFIX,
  BuildDataIdSchema,
]);

export function buildDataFingerprintId(id: string): string {
  return `${BUILD_DATA_FINGERPRINT_PREFIX}${id}`;
}

export const BuildDataDeclarationSchema = z.strictObject({
  id: BuildDataIdSchema,
  /**
   * What this data is, in the words a refusal will print. A refusal that says
   * `catalog` teaches nothing; one that says "product catalogue rendered into
   * static pages" tells the reader which build step to look at.
   */
  describes: z.string().min(1),
  /** The name under which the node hands the pinned snapshot to the build. */
  environmentName: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
});
export type BuildDataDeclaration = z.infer<typeof BuildDataDeclarationSchema>;

/**
 * What the node actually handed over, pinned.
 *
 * A declaration without a digest is a wish: the build would read whatever the
 * source held at that moment and the identity would not change when it moved.
 * The digest is computed from the bytes the build was given, so two releases
 * that name the same digest were given the same data.
 */
export const BuildDataSnapshotSchema = z.strictObject({
  schema: z.literal('build-data-snapshot/v1'),
  id: BuildDataIdSchema,
  digest: Sha256HexSchema,
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type BuildDataSnapshot = z.infer<typeof BuildDataSnapshotSchema>;

/**
 * Pin a body of data by hashing exactly the bytes the build will read.
 *
 * "Exactly" is the whole claim, and it used to be false. The walk kept
 * directories and regular files, which silently dropped every symlink — and a
 * build follows a symlink without asking, so bytes from outside the snapshot
 * reached the artifact while appearing in no digest. Two runs at one digest
 * could produce different bytes, which is precisely the state declaring the
 * data was supposed to make impossible.
 *
 * A tree carrying something unhashable is therefore refused by the path of the
 * entry, not hashed in part. The root is inspected with `lstat`: a symlinked
 * root is the same defect one level up, and `stat` would follow it and report
 * the thing it points at.
 */
export async function pinBuildDataSnapshot(input: {
  id: string;
  root: string;
}): Promise<BuildDataSnapshot> {
  const metadata = await lstat(input.root);
  if (metadata.isSymbolicLink()) {
    throw new Error(
      `build-data-unhashable-entry: ${input.id}: the snapshot root is a symlink, so its bytes live somewhere no digest covers`,
    );
  }
  let relatives = [''];
  if (metadata.isDirectory()) {
    const walked = await collectHashableFiles(input.root);
    if (walked.unhashable) {
      throw new Error(
        `build-data-unhashable-entry: ${input.id}: ${describeUnhashableEntry(walked.unhashable)}`,
      );
    }
    relatives = walked.files;
  } else if (!metadata.isFile()) {
    throw new Error(
      `build-data-unhashable-entry: ${input.id}: the snapshot root is not a regular file or directory`,
    );
  }
  const entries: Array<{ path: string; sha256: string; bytes: number }> = [];
  for (const relative of relatives) {
    const bytes = await readFile(path.join(input.root, relative));
    entries.push({
      path: relative,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    });
  }
  return BuildDataSnapshotSchema.parse({
    schema: 'build-data-snapshot/v1',
    id: input.id,
    digest: canonicalDigest(entries),
    files: entries.length,
    bytes: entries.reduce((total, entry) => total + entry.bytes, 0),
  });
}

export type BuildDataRefusal =
  'build-data-undeclared' | 'build-data-unsupplied' | 'build-data-digest-mismatch';

type BuildDataVerdict =
  | { status: 'declared'; snapshots: readonly BuildDataSnapshot[] }
  | {
      status: 'refused';
      reason: BuildDataRefusal;
      input: string;
      detail: string;
    };

/**
 * The same shape of refusal the environment already has, applied to data.
 *
 * Fail-closed in both directions, and the second direction is the one that
 * matters. A snapshot the node hands over without the repository having asked
 * for it is an undeclared input — the artifact then depends on bytes that no
 * declaration names and no identity pins, which is exactly the state this
 * category exists to make impossible. It is refused by name, because "this
 * build is not hermetic" is not actionable and "the node supplied `catalog`,
 * which this repository does not declare" is.
 */
export function assertDeclaredBuildData(input: {
  declared: readonly BuildDataDeclaration[];
  supplied: readonly BuildDataSnapshot[];
  /** Digests recorded by an earlier run of the same release, when there is one. */
  pinned?: Readonly<Record<string, string>>;
}): BuildDataVerdict {
  const declared = new Map(input.declared.map((entry) => [entry.id, entry]));
  const supplied = new Map(input.supplied.map((entry) => [entry.id, entry]));
  for (const snapshot of [...supplied.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  )) {
    if (declared.has(snapshot.id)) continue;
    return {
      status: 'refused',
      reason: 'build-data-undeclared',
      input: snapshot.id,
      detail: `This node supplies the data snapshot ${snapshot.id} and the repository declares no build data by that name, so the artifact would depend on bytes nothing pins.`,
    };
  }
  for (const declaration of [...declared.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  )) {
    const snapshot = supplied.get(declaration.id);
    if (!snapshot) {
      return {
        status: 'refused',
        reason: 'build-data-unsupplied',
        input: declaration.id,
        detail: `The repository declares the build data ${declaration.id} (${declaration.describes}) and this node supplies no snapshot for it.`,
      };
    }
    const pinned = input.pinned?.[declaration.id];
    if (pinned !== undefined && pinned !== snapshot.digest) {
      return {
        status: 'refused',
        reason: 'build-data-digest-mismatch',
        input: declaration.id,
        detail: `The build data ${declaration.id} was pinned at ${pinned} and now hashes to ${snapshot.digest}; the artifact this release would activate is built from other bytes than the one it claims.`,
      };
    }
  }
  return {
    status: 'declared',
    snapshots: [...supplied.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    ),
  };
}

/**
 * Data digests as build input fingerprints.
 *
 * Prefixed rather than bare, so a data snapshot and a build input provider can
 * never collide on a name and quietly overwrite one another in the identity.
 */
export function buildDataFingerprints(
  snapshots: readonly BuildDataSnapshot[],
): Record<string, string> {
  return Object.fromEntries(
    snapshots.map((snapshot) => [buildDataFingerprintId(snapshot.id), snapshot.digest]),
  );
}

/** The names the build reads the pinned snapshots under, and where they are. */
export function buildDataEnvironment(input: {
  declared: readonly BuildDataDeclaration[];
  root: string;
}): Record<string, string> {
  return Object.fromEntries(
    input.declared.map((declaration) => [
      declaration.environmentName,
      path.join(input.root, declaration.id),
    ]),
  );
}

export function describeBuildDataVerdict(verdict: BuildDataVerdict): string {
  if (verdict.status === 'declared') {
    return verdict.snapshots.length === 0
      ? 'no build data declared'
      : verdict.snapshots
          .map((snapshot) => `${snapshot.id}@${snapshot.digest.slice(0, 12)}`)
          .join(', ');
  }
  return `${verdict.reason}: ${verdict.detail}`;
}
