import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { readConsumerReceipt } from './accountability/receipt-read.ts';
import { CONSUMER_RECEIPT_PATH, type ConsumerReceipt } from './accountability/schemas.ts';
import {
  consumerArchiveRequirement,
  readConsumerArchiveFromOrigin,
} from './consumer-archive-origin.ts';
import { assertConsumerPath, consumerPath } from './consumer-update/paths.ts';
import { fileSha256, fileSha256OrNull } from './file-sha256.ts';
import { verifyInstalledRelease } from './installed-release.ts';
import { machineHasOrigin, type ReleaseBinding } from './signed-release-record.ts';

interface DevkitRestoreOutcome {
  status: 'current' | 'restored' | 'not-applicable';
  archive: string | null;
  version: string | null;
  sha256: string | null;
}

async function readReceiptOrNull(root: string): Promise<ConsumerReceipt | null> {
  const read = await readConsumerReceipt(root);
  if (read.status === 'unreadable') throw read.cause;
  if (read.status === 'invalid')
    throw new Error(`devkit-receipt-invalid: ${CONSUMER_RECEIPT_PATH}`);
  return read.status === 'ok' ? read.receipt : null;
}

/** Put the bytes with this digest at `archive`, or leave what was there. */
async function copyArchive(
  source: string,
  archive: string,
  sha256: string,
): Promise<void> {
  await mkdir(path.dirname(archive), { recursive: true });
  const temporary = `${archive}.${randomUUID()}.next`;
  await copyFile(source, temporary, constants.COPYFILE_EXCL);
  try {
    if ((await fileSha256(temporary)) !== sha256)
      throw new Error('archive-mismatch: the copy differs from the signed digest');
    await rename(temporary, archive);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Put the archive a consumer's receipt names where its package files point at it.
 *
 * The archive is not in git. The signed record in the receipt names its digest, and the machine's
 * own origin holds the object under that digest, so restoring is a verified copy and nothing is
 * downloaded or trusted on the way: the record must verify against the key the machine approved, the
 * release must not be revoked, and the bytes copied must be the bytes the record signs. A
 * checkout whose archive is already there and correct is left untouched.
 *
 * A machine with no origin has one copy of the archive: the one its checkout was given. A clone of
 * that checkout (the candidate of a local check, the workspace of a gate run) takes it from there,
 * when it carries the digest the record names. A machine with an origin never does: its clones are
 * restored from the origin, where the record and its revocation are read as well.
 */
export async function restoreDevkitArchive(input: {
  root: string;
  binding?: Partial<ReleaseBinding>;
  /** The checkout `root` was cloned from. */
  clonedFrom?: string;
  /**
   * The machine whose origin profile is read, as a filesystem prefix; this machine by default.
   * A caller that describes another machine (a node root of its own) names it here, so the answer
   * «this machine has no origin» never depends on a directory other runs share.
   */
  profileInput?: Parameters<typeof machineHasOrigin>[1];
}): Promise<DevkitRestoreOutcome> {
  const root = path.resolve(input.root);
  const receipt = await readReceiptOrNull(root);
  if (receipt === null)
    return { status: 'not-applicable', archive: null, version: null, sha256: null };
  /*
   * An archive that is already where the receipt points, with the digest its record names, needs
   * nothing restored, and finding that out needs neither the origin nor the machine's key: the
   * hook that runs before an install must not fail on a machine that has no origin profile when
   * there is nothing to fetch. Whether the record itself is trustworthy is what `verifyInstalledRelease`
   * judges, with the key, wherever the release is verified.
   */
  const {
    archive: recorded,
    archivePath: archive,
    requirement,
  } = consumerArchiveRequirement(root, receipt);
  const { version } = requirement;
  await assertConsumerPath(root, archive, 'archive');
  if ((await fileSha256OrNull(archive, { currentPath: true })) === recorded.sha256)
    return { status: 'current', archive, version, sha256: recorded.sha256 };
  if (
    input.clonedFrom !== undefined &&
    !(await machineHasOrigin(input.binding, input.profileInput))
  ) {
    const owner = path.resolve(input.clonedFrom);
    const held = consumerPath(owner, receipt.archive, 'archive');
    await assertConsumerPath(owner, held, 'archive');
    const present = await fileSha256OrNull(held, { currentPath: true });
    if (present !== recorded.sha256)
      throw new Error(
        `devkit-archive-unavailable: this machine has no origin, and ${held} ${present === null ? 'is not there' : `is not the archive release ${version} signs for`}; put the archive the receipt names into the checkout before the install`,
      );
    await copyArchive(held, archive, recorded.sha256);
    return { status: 'restored', archive, version, sha256: recorded.sha256 };
  }
  const { binding, source } = await readConsumerArchiveFromOrigin(
    requirement,
    input.binding,
    input.profileInput,
  );
  await copyArchive(source, archive, recorded.sha256);
  await verifyInstalledRelease({
    root,
    publicKeyPem: binding.publicKeyPem,
    originRoot: binding.originRoot,
  });
  return { status: 'restored', archive, version, sha256: recorded.sha256 };
}
