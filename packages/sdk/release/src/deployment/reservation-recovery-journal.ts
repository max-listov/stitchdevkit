import { lstat, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary, writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  type DeploymentReservationRecoveryReceipt,
  DeploymentReservationRecoveryReceiptSchema,
  DeploymentReservationRecoveryRequestSchema,
} from './reservation-recovery-contract.ts';

const JournalSchema = z
  .strictObject({
    schema: z.literal('deployment-reservation-recovery-journal/v1'),
    receipt: DeploymentReservationRecoveryReceiptSchema,
    registryDigest: Sha256HexSchema,
    digest: Sha256HexSchema,
  })
  .superRefine(({ digest, ...body }, context) => {
    if (digest !== canonicalDigest(body))
      context.addIssue({
        code: 'custom',
        message: 'reservation recovery journal digest differs',
      });
  });
type Journal = z.infer<typeof JournalSchema>;

export const digestReservationBytes = (bytes: string) => sha256Hex(bytes);

export function reservationRecoveryJournalFile(
  stateRoot: string,
  phase: 'prepared' | 'committed',
  requestId: string,
): string {
  DeploymentReservationRecoveryRequestSchema.shape.requestId.parse(requestId);
  return path.join(
    stateRoot,
    'deployment-reservation-recoveries',
    phase,
    `${requestId}.json`,
  );
}

async function readJournal(file: string): Promise<Journal | null> {
  const present = await lstat(file).catch((cause: NodeJS.ErrnoException) => {
    if (isMissing(cause)) return null;
    throw cause;
  });
  if (!present) return null;
  const boundary = await createManagedFileBoundary({
    root: path.dirname(file),
    maxReadBytes: 65_536,
  });
  try {
    const value = await boundary.read(path.basename(file), {
      stable: true,
      rejectSymlinks: true,
      singleLink: true,
    });
    const journal = JournalSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.bytes)),
    );
    if (path.basename(file) !== `${journal.receipt.request.requestId}.json`)
      throw new Error('reservation-recovery-journal-address-mismatch');
    return journal;
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}

export async function readReservationRecoveryJournal(
  stateRoot: string,
  requestId: string,
): Promise<{ phase: 'prepared' | 'committed'; journal: Journal } | null> {
  const committed = await readJournal(
    reservationRecoveryJournalFile(stateRoot, 'committed', requestId),
  );
  if (committed) return { phase: 'committed', journal: committed };
  const prepared = await readJournal(
    reservationRecoveryJournalFile(stateRoot, 'prepared', requestId),
  );
  return prepared ? { phase: 'prepared', journal: prepared } : null;
}

async function publishJournal(file: string, journal: Journal): Promise<void> {
  const existing = await readJournal(file);
  if (existing) {
    if (canonicalJson(existing) !== canonicalJson(journal))
      throw new Error('reservation-recovery-journal-conflict');
    return;
  }
  await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(journal, null, 2)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

/** Durable intent precedes the single registry replacement; v1 readers see the same wire format. */
export async function prepareReservationRecoveryJournal(
  stateRoot: string,
  receipt: DeploymentReservationRecoveryReceipt,
  registryBytes: string,
): Promise<Journal> {
  const body = {
    schema: 'deployment-reservation-recovery-journal/v1',
    receipt,
    registryDigest: digestReservationBytes(registryBytes),
  };
  const journal = JournalSchema.parse({ ...body, digest: canonicalDigest(body) });
  await publishJournal(
    reservationRecoveryJournalFile(stateRoot, 'prepared', receipt.request.requestId),
    journal,
  );
  return journal;
}

/** A prepared receipt becomes fact only after independently reading the exact corrected bytes. */
export async function commitReservationRecoveryJournal(
  stateRoot: string,
  journal: Journal,
  registryBytes: string,
): Promise<void> {
  if (digestReservationBytes(registryBytes) !== journal.registryDigest)
    throw new Error('reservation-recovery-commit-unproven');
  const requestId = journal.receipt.request.requestId;
  await publishJournal(
    reservationRecoveryJournalFile(stateRoot, 'committed', requestId),
    journal,
  );
  await rm(reservationRecoveryJournalFile(stateRoot, 'prepared', requestId), {
    force: true,
  });
}

/** Finish a proven interrupted commit before a later writer changes its exact byte witness. */
export async function settlePreparedReservationRecoveries(
  stateRoot: string,
  registryBytes: string,
): Promise<void> {
  const root = path.join(stateRoot, 'deployment-reservation-recoveries', 'prepared');
  const entries = await readdir(root).catch((cause: NodeJS.ErrnoException) => {
    if (isMissing(cause)) return [];
    throw cause;
  });
  if (entries.length > 4096)
    throw new Error('reservation-recovery-journal-budget-exceeded');
  const digest = digestReservationBytes(registryBytes);
  for (const entry of entries.sort()) {
    const journal = await readJournal(path.join(root, entry));
    if (!journal) throw new Error('reservation-recovery-journal-disappeared');
    const committed = await readJournal(
      reservationRecoveryJournalFile(
        stateRoot,
        'committed',
        journal.receipt.request.requestId,
      ),
    );
    if (committed) {
      if (canonicalJson(committed) !== canonicalJson(journal))
        throw new Error('reservation-recovery-journal-conflict');
      await rm(path.join(root, entry));
    } else if (digest === journal.registryDigest) {
      await commitReservationRecoveryJournal(stateRoot, journal, registryBytes);
    }
  }
}
