import path from 'node:path';
import { readConsumerReceipt } from './accountability/receipt-read.ts';
import { CONSUMER_RECEIPT_PATH, type ConsumerReceipt } from './accountability/schemas.ts';
import { readConsumerOriginProfile } from './consumer-update/origin-profile.ts';
import { assertConsumerPath, consumerPath } from './consumer-update/paths.ts';
import { fileSha256OrNull } from './file-sha256.ts';
import { PackageArchiveNameSchema } from './package-identity.ts';
import {
  type ReleaseOriginManifest,
  ReleaseOriginManifestSchema,
  type ReleaseOriginObject,
} from './release-origin-contract.ts';
import {
  readReleaseOriginRevocation,
  verifyReleaseOriginManifestIdentity,
} from './release-origin-record.ts';

/**
 * Why an installed release is not accepted. A code per cause, so a caller and a test tell
 * "nothing to verify with" from "verified and wrong".
 */
type InstalledReleaseRefusalCode =
  | 'receipt-layout'
  | 'origin-key-unavailable'
  | 'release-record-corrupt'
  | 'release-foreign-key'
  | 'release-signature-invalid'
  | 'release-revoked'
  | 'archive-missing'
  | 'archive-mismatch'
  | 'pin-points-elsewhere';

export class InstalledReleaseRefusal extends Error {
  constructor(
    readonly code: InstalledReleaseRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'InstalledReleaseRefusal';
  }
}

export interface InstalledRelease {
  version: string;
  sourceSha: string;
  suiteDigest: string;
  releaseDigest: string;
  producerKeyId: string;
  archivePath: string;
  archiveSha256: string;
  packageFiles: string[];
  record: ReleaseOriginManifest;
}

/** The signed record a receipt carries, read as the schema's fields. */
export function receiptRelease(receipt: ConsumerReceipt): ReleaseOriginManifest {
  const parsed = ReleaseOriginManifestSchema.safeParse(receipt.release);
  if (!parsed.success) {
    throw new InstalledReleaseRefusal(
      'release-record-corrupt',
      'The receipt carries a release record that is not a signed origin record',
    );
  }
  return parsed.data;
}

/** The archive object a record signs for a given file name. */
export function recordArchive(
  record: ReleaseOriginManifest,
  name: string,
): ReleaseOriginObject | null {
  if (!PackageArchiveNameSchema.safeParse(name).success) return null;
  return record.suiteAssets.find((asset) => asset.name === name) ?? null;
}

async function readReceipt(root: string): Promise<ConsumerReceipt> {
  const read = await readConsumerReceipt(root);
  if (read.status === 'ok') return read.receipt;
  if (read.status === 'invalid')
    throw new InstalledReleaseRefusal(
      'receipt-layout',
      `${CONSUMER_RECEIPT_PATH} is not a schema 6 receipt; run: devkit consumer-update .`,
    );
  throw new InstalledReleaseRefusal(
    'receipt-layout',
    `${CONSUMER_RECEIPT_PATH} cannot be read (${read.cause instanceof Error ? read.cause.message : String(read.cause)})`,
  );
}

/**
 * Whether the release installed in a consumer is the release the machine approved.
 *
 * The signed record the receipt carries is checked against the key the machine approved, a
 * revocation in the machine's origin is honoured, and the archive's bytes are held to the digest
 * the record signs. Nothing the repository could rewrite alongside the archive takes part, which
 * is the point of a pin that lives in the receipt and not in a test. A machine with no approved
 * key has nothing to check with and says so, instead of passing.
 *
 * `expiresAt` is the freshness of the channel a release is chosen from; it does not decide
 * whether an installed release is the one that was signed, and it is not read here.
 */
export async function verifyInstalledRelease(input: {
  root: string;
  /** Overrides the machine's approved key, for a caller that holds one explicitly. */
  publicKeyPem?: string;
  originRoot?: string | null;
  /** Where the machine profile is read from, for a caller that does not own `/etc`. */
  profileInput?: Parameters<typeof readConsumerOriginProfile>[0];
}): Promise<InstalledRelease> {
  const root = path.resolve(input.root);
  const receipt = await readReceipt(root);
  let publicKeyPem = input.publicKeyPem ?? null;
  let originRoot = input.originRoot ?? null;
  if (publicKeyPem === null) {
    const profile = await readConsumerOriginProfile(input.profileInput);
    if (profile.status !== 'installed') {
      throw new InstalledReleaseRefusal(
        'origin-key-unavailable',
        profile.status === 'missing'
          ? `This machine has no approved release key (${profile.profilePath} is missing), so the installed release cannot be verified`
          : `This machine's release key cannot be used (${profile.detail}), so the installed release cannot be verified`,
      );
    }
    publicKeyPem = profile.publicKeyPem;
    originRoot ??= profile.profile.originRoot;
  }
  const verified = verifyReleaseOriginManifestIdentity({
    raw: receipt.release,
    publicKeyPem,
    requestedVersion: null,
  });
  if ('status' in verified) {
    const refusal: Record<string, [InstalledReleaseRefusalCode, string]> = {
      'identity-mismatch': [
        'release-foreign-key',
        'The receipt record is signed by a key this machine did not approve',
      ],
      'invalid-signature': [
        'release-signature-invalid',
        'The receipt record carries a signature that does not verify',
      ],
    };
    const [code, message] = refusal[verified.status] ?? [
      'release-record-corrupt',
      `The receipt record is not a valid signed release (${verified.status})`,
    ];
    throw new InstalledReleaseRefusal(code, message);
  }
  if (originRoot !== null) {
    const revocation = await readReleaseOriginRevocation({
      originRoot,
      manifest: verified,
      publicKeyPem,
    });
    if (revocation !== null) {
      throw new InstalledReleaseRefusal(
        'release-revoked',
        revocation.status === 'revoked'
          ? `Release ${verified.version} was revoked on ${revocation.revokedAt}: ${revocation.reason}`
          : `The revocation record of release ${verified.version} cannot be trusted (${revocation.status}), so it cannot be ruled out`,
      );
    }
  }
  const archivePath = consumerPath(root, receipt.archive, 'archive');
  await assertConsumerPath(root, archivePath, 'archive');
  const signed = recordArchive(verified, path.basename(archivePath));
  if (signed === null) {
    throw new InstalledReleaseRefusal(
      'archive-mismatch',
      `${receipt.archive} is not an archive release ${verified.version} signs for`,
    );
  }
  const actual = await fileSha256OrNull(archivePath, { currentPath: true });
  if (actual === null) {
    throw new InstalledReleaseRefusal(
      'archive-missing',
      `${receipt.archive} is not there; run: devkit restore ${root}`,
    );
  }
  if (actual !== signed.sha256) {
    throw new InstalledReleaseRefusal(
      'archive-mismatch',
      `${receipt.archive} is ${actual}, and release ${verified.version} signs ${signed.sha256}`,
    );
  }
  return {
    version: verified.version,
    sourceSha: verified.sourceSha,
    suiteDigest: verified.suiteDigest,
    releaseDigest: verified.releaseDigest,
    producerKeyId: verified.producer.keyId,
    archivePath,
    archiveSha256: actual,
    packageFiles: receipt.packageFiles,
    record: verified,
  };
}
