import path from 'node:path';
import { readConsumerReceipt } from './accountability/receipt-read.ts';
import { CONSUMER_RECEIPT_PATH, type ConsumerReceipt } from './accountability/schemas.ts';
import { readConsumerOriginProfile } from './consumer-update/origin-profile.ts';
import { assertConsumerPath, consumerPath } from './consumer-update/paths.ts';
import { fileSha256OrNull } from './file-sha256.ts';
import { discoverNpmDevkitDeclarations } from './installed-npm-declarations.ts';
import {
  type NpmInstalledRelease,
  verifyInstalledNpmRelease,
} from './installed-npm-release.ts';
import {
  InstalledReleaseRefusal,
  type InstalledReleaseRefusalCode,
} from './installed-release-refusal.ts';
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

export interface OriginInstalledRelease {
  source: 'origin-suite';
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

export type InstalledRelease = OriginInstalledRelease | NpmInstalledRelease;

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

async function readOriginReceipt(
  root: string,
  allowNpmDiscovery: boolean,
): Promise<
  | { kind: 'origin'; receipt: ConsumerReceipt }
  | { kind: 'npm'; release: NpmInstalledRelease }
> {
  const read = await readConsumerReceipt(root);
  if (read.status === 'ok') return { kind: 'origin', receipt: read.receipt };
  if (read.status === 'absent' && allowNpmDiscovery) {
    const discovery = await discoverNpmDevkitDeclarations(root);
    if (discovery.status === 'declared') {
      return { kind: 'npm', release: await verifyInstalledNpmRelease(root, discovery) };
    }
  }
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
 * Whether the release installed in a consumer is accepted.
 *
 * When `.devkit/dependencies.json` is present, verifies the signed origin record against the
 * machine's approved key, checks origin revocation, and verifies the archive's SHA-256 digest.
 * When `.devkit/dependencies.json` is absent and no explicit origin trust key was requested,
 * verifies an npm-installed `stitchdevkit` consumer via exact semver pins in `package.json`,
 * `bun.lock` integrity and `node_modules/stitchdevkit/package.json`.
 */
export async function verifyInstalledRelease(input: {
  root: string;
  /** Overrides the machine's approved key, for a caller that holds one explicitly. */
  publicKeyPem: string;
  originRoot?: string | null;
  /** Where the machine profile is read from, for a caller that does not own `/etc`. */
  profileInput?: Parameters<typeof readConsumerOriginProfile>[0];
}): Promise<OriginInstalledRelease>;
export async function verifyInstalledRelease(input: {
  root: string;
  /** Overrides the machine's approved key, for a caller that holds one explicitly. */
  publicKeyPem?: string;
  originRoot?: string | null;
  /** Where the machine profile is read from, for a caller that does not own `/etc`. */
  profileInput?: Parameters<typeof readConsumerOriginProfile>[0];
}): Promise<InstalledRelease>;
export async function verifyInstalledRelease(input: {
  root: string;
  /** Overrides the machine's approved key, for a caller that holds one explicitly. */
  publicKeyPem?: string;
  originRoot?: string | null;
  /** Where the machine profile is read from, for a caller that does not own `/etc`. */
  profileInput?: Parameters<typeof readConsumerOriginProfile>[0];
}): Promise<InstalledRelease> {
  const root = path.resolve(input.root);
  const allowNpmDiscovery =
    input.publicKeyPem === undefined && input.originRoot === undefined;
  const resolved = await readOriginReceipt(root, allowNpmDiscovery);
  if (resolved.kind === 'npm') return resolved.release;
  const { receipt } = resolved;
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
    source: 'origin-suite',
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
