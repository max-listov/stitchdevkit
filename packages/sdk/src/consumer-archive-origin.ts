import path from 'node:path';
import { z } from 'zod';
import type { ConsumerReceipt } from './accountability/schemas.ts';
import { canonicalDigest } from './canonical-json.ts';
import { consumerPath } from './consumer-update/paths.ts';
import { receiptRelease, recordArchive } from './installed-release.ts';
import { PackageArchiveNameSchema } from './package-identity.ts';
import { readReleaseOriginRevocation } from './release-origin-record.ts';
import { inspectOriginObject } from './release-origin-storage.ts';
import { ReleaseVersionSchema } from './release-version.ts';
import {
  type ReleaseBinding,
  readSignedReleaseRecord,
  resolveReleaseBinding,
} from './signed-release-record.ts';
import { Sha256HexSchema } from './wire-primitives.ts';

/** The identity of the signed record and the one object a source release will restore. */
export const ConsumerArchiveRequirementSchema = z.strictObject({
  version: ReleaseVersionSchema,
  recordDigest: Sha256HexSchema,
  archiveName: PackageArchiveNameSchema,
});
export type ConsumerArchiveRequirement = z.infer<typeof ConsumerArchiveRequirementSchema>;

export function consumerArchiveRequirement(root: string, receipt: ConsumerReceipt) {
  const record = receiptRelease(receipt);
  const archivePath = consumerPath(root, receipt.archive, 'archive');
  const archive = recordArchive(record, path.basename(archivePath));
  if (archive === null)
    throw new Error(
      `archive-mismatch: ${receipt.archive} is not an archive release ${record.version} signs for`,
    );
  return {
    archive,
    archivePath,
    requirement: ConsumerArchiveRequirementSchema.parse({
      version: record.version,
      recordDigest: canonicalDigest(receipt.release),
      archiveName: archive.name,
    }),
  };
}

/** Read the executing machine's trust binding and prove exactly what restore will need. */
export async function readConsumerArchiveFromOrigin(
  requirement: ConsumerArchiveRequirement,
  explicitBinding?: Partial<ReleaseBinding>,
  profileInput: Parameters<typeof resolveReleaseBinding>[1] = {},
) {
  const binding = await resolveReleaseBinding(explicitBinding, profileInput);
  const { version, recordDigest, archiveName } = requirement;
  const { raw, manifest } = await readSignedReleaseRecord({ version, binding });
  if (canonicalDigest(raw) !== recordDigest)
    throw new Error(
      `release-record-mismatch: the signed record for ${version} differs from the consumer receipt`,
    );
  const revocation = await readReleaseOriginRevocation({
    originRoot: binding.originRoot,
    manifest,
    publicKeyPem: binding.publicKeyPem,
  });
  if (revocation?.status === 'revoked')
    throw new Error(`release-revoked: release ${version} cannot be restored`);
  if (revocation !== null)
    throw new Error(
      `release-revocation-unverified: the revocation evidence for ${version} is ${revocation.status}`,
    );
  const archive = recordArchive(manifest, archiveName);
  if (archive === null)
    throw new Error(
      `archive-mismatch: ${archiveName} is not an archive release ${version} signs for`,
    );
  const object = await inspectOriginObject(binding.originRoot, archive);
  if (object.status !== 'ok') {
    const detail =
      object.status === 'size-mismatch'
        ? ` (expected ${archive.bytes} bytes, found ${object.observedBytes})`
        : '';
    throw new Error(
      `release-object-unavailable: the archive of ${version} is ${object.status}${detail} in this machine's origin (retained until ${manifest.retentionUntil})`,
    );
  }
  return { binding, archive, source: object.path };
}
