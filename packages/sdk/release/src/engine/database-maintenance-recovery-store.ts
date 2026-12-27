import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import {
  DatabaseMaintenanceOperatorValidationSchema,
  DatabaseMaintenanceRecoveryPointerSchema,
  type DatabaseMaintenanceRecoveryReceipt,
  DatabaseMaintenanceRecoveryReceiptJournalSchema,
  DatabaseMaintenanceRecoveryReceiptSchema,
} from '../deployment/database-maintenance-recovery-contract.ts';
import {
  type DatabaseMaintenanceEvidence,
  DatabaseMaintenanceEvidenceSchema,
  type DatabaseMaintenanceJournal,
} from './database-evidence-schema.ts';
import {
  maintenanceRecoveryMetadataSnapshot,
  maintenanceRecoveryPaths,
  readMaintenanceRecoveryDocument,
  type readMaintenanceRecoverySource,
  readSealedMaintenanceRecoverySource,
} from './database-maintenance-recovery-source.ts';
import { createReleaseLayout, pathExists } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

export async function writeMaintenanceRecoveryJson(target: string, value: unknown) {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
}

/** An archive is terminal evidence; only its small verification projection can move. */
export async function readRecoveredMaintenanceJournal(
  options: ReleaseOptions,
): Promise<DatabaseMaintenanceJournal | null> {
  const paths = maintenanceRecoveryPaths(options);
  if (!(await pathExists(paths.pointer))) return null;
  const pointer = DatabaseMaintenanceRecoveryPointerSchema.parse(
    (await readMaintenanceRecoveryDocument(paths.root, `${options.sha}.json`)).value,
  );
  if (pointer.receiptDigest === null) return null;
  const receipt = DatabaseMaintenanceRecoveryReceiptJournalSchema.parse(
    (await readMaintenanceRecoveryDocument(paths.receipts, `${pointer.recoveryId}.json`))
      .value,
  );
  const { digest, ...body } = receipt;
  if (
    digest !== canonicalDigest(body) ||
    digest !== pointer.receiptDigest ||
    receipt.recoveryId !== pointer.recoveryId ||
    receipt.source.sha !== options.sha ||
    receipt.status !== 'verified' ||
    receipt.failure !== null ||
    !receipt.database ||
    !receipt.maintenance ||
    !receipt.verification
  )
    throw new Error(
      'Database maintenance recovery receipt is not verified or its digest changed',
    );
  const original = await readSealedMaintenanceRecoverySource(options, receipt.source);
  const verifiedSha = receipt.source.servingSha ?? options.sha;
  const unchanged = receipt.source.boundary === 'command-refusal';
  const operatorProof = DatabaseMaintenanceOperatorValidationSchema.safeParse(
    receipt.database,
  );
  const operator = operatorProof.success;
  if (
    operatorProof.success &&
    (
      await readMaintenanceRecoveryDocument(
        createReleaseLayout(options).stateRoot,
        operatorProof.data.operatorReceipt.relativePath,
      )
    ).digest !== operatorProof.data.operatorReceipt.digest
  )
    throw new Error('Operator recovery receipt changed after acknowledgement');
  const databaseMatches = operatorProof.success
    ? operatorProof.data.sourceDigest === canonicalDigest(receipt.source) &&
      operatorProof.data.approval === 'owner-authorized-external-recovery' &&
      operatorProof.data.databaseEquality === 'not-established'
    : unchanged
      ? 'databaseDigest' in receipt.database &&
        receipt.database.databaseDigest === receipt.database.snapshotDigest
      : 'schemaDigest' in receipt.database &&
        receipt.database.schemaDigest === receipt.database.expectedSchemaDigest &&
        canonicalJson([...receipt.database.appliedMigrations].sort()) ===
          canonicalJson([...original.maintenance.pendingMigrations].sort());
  if (
    receipt.maintenance.status !== (unchanged ? 'recovered' : 'exited') ||
    !databaseMatches ||
    receipt.maintenance.recovery !==
      (operator
        ? 'operator-restored'
        : unchanged
          ? 'verified-without-mutation'
          : 'verified-after-mutation') ||
    receipt.maintenance.verification?.sha !== verifiedSha ||
    receipt.maintenance.verification.public.status !== 'passed' ||
    receipt.verification.sha !== verifiedSha ||
    (receipt.source.servingSha &&
      (!receipt.servingProcessSnapshots || !receipt.servingProcessInstances)) ||
    canonicalJson(receipt.database.backup) !==
      canonicalJson(original.maintenance.backup) ||
    receipt.maintenance.mutationStartedAt !== original.maintenance.mutationStartedAt ||
    canonicalJson(receipt.maintenance.compatibility) !==
      canonicalJson(original.maintenance.compatibility) ||
    canonicalJson(receipt.maintenance.pendingMigrations) !==
      canonicalJson(original.maintenance.pendingMigrations) ||
    canonicalJson(receipt.maintenance.backup) !==
      canonicalJson(original.maintenance.backup) ||
    canonicalJson(receipt.maintenance.processes) !==
      canonicalJson(original.maintenance.processes) ||
    receipt.maintenance.capabilityId !== original.maintenance.capabilityId
  )
    throw new Error(
      'Database maintenance recovery receipt does not prove this completed generation',
    );
  if (
    pointer.verification &&
    pointer.verification.sha !== options.sha &&
    pointer.verification.sha !== verifiedSha
  )
    throw new Error('Database maintenance recovery verification SHA differs');
  return {
    ...receipt.maintenance,
    updatedAt: pointer.updatedAt,
    ...(pointer.verification ? { verification: pointer.verification } : {}),
  };
}

/** Only current execution may consume process proofs; archived closure never upgrades them. */
export async function readRecoveredMaintenanceEvidence(
  options: ReleaseOptions,
): Promise<DatabaseMaintenanceEvidence | null> {
  const journal = await readRecoveredMaintenanceJournal(options);
  return journal === null ? null : DatabaseMaintenanceEvidenceSchema.parse(journal);
}

/** Preserve compact proof, so collecting a retired build cannot resurrect its failure. */
export async function preserveMaintenanceRecoveryMetadata(
  options: ReleaseOptions,
  source: Awaited<ReturnType<typeof readMaintenanceRecoverySource>>,
) {
  const snapshot = maintenanceRecoveryMetadataSnapshot(
    options,
    source.source.metadataDigest ?? source.source.rehearsalDigest,
  );
  await mkdirExactMode(snapshot.root, { mode: 0o750, recursive: true });
  if (source.source.metadataDigest && source.metadataText !== null) {
    if (!(await pathExists(snapshot.target)))
      await writeFileAtomic(snapshot.target, source.metadataText, { mode: 0o640 });
    if (
      (await readMaintenanceRecoveryDocument(snapshot.root, snapshot.name)).digest !==
      source.source.metadataDigest
    )
      throw new Error('Database maintenance recovery metadata snapshot differs');
  }
  if (
    source.source.servingSha &&
    source.source.servingMetadataDigest &&
    source.servingMetadataText
  ) {
    const rehearsalName = `${source.source.rehearsalDigest}.rehearsal.json`;
    const rehearsalTarget = path.join(snapshot.root, rehearsalName);
    if (!(await pathExists(rehearsalTarget)))
      await writeFileAtomic(rehearsalTarget, source.rehearsalText, { mode: 0o640 });
    if (
      (await readMaintenanceRecoveryDocument(snapshot.root, rehearsalName)).digest !==
      source.source.rehearsalDigest
    )
      throw new Error('Database maintenance recovery rehearsal snapshot differs');
    const serving = maintenanceRecoveryMetadataSnapshot(
      options,
      source.source.servingMetadataDigest,
      source.source.servingSha,
    );
    await mkdirExactMode(serving.root, { mode: 0o750, recursive: true });
    if (!(await pathExists(serving.target)))
      await writeFileAtomic(serving.target, source.servingMetadataText, { mode: 0o640 });
    if (
      (await readMaintenanceRecoveryDocument(serving.root, serving.name)).digest !==
      source.source.servingMetadataDigest
    )
      throw new Error('Database maintenance recovery serving metadata snapshot differs');
  }
}

export async function updateRecoveredMaintenanceVerification(
  options: ReleaseOptions,
  evidence: DatabaseMaintenanceEvidence,
): Promise<DatabaseMaintenanceEvidence> {
  const current = await readRecoveredMaintenanceEvidence(options);
  if (!current) throw new Error('Database maintenance recovery has no verified receipt');
  const { verification: _previous, updatedAt: _before, ...intent } = current;
  const { verification: _next, updatedAt: _after, ...requested } = evidence;
  if (canonicalJson(intent) !== canonicalJson(requested))
    throw new Error('Database maintenance recovery can only update fresh verification');
  const paths = maintenanceRecoveryPaths(options);
  const pointer = DatabaseMaintenanceRecoveryPointerSchema.parse(
    (await readMaintenanceRecoveryDocument(paths.root, `${options.sha}.json`)).value,
  );
  const updatedAt = new Date().toISOString();
  await writeMaintenanceRecoveryJson(paths.pointer, {
    ...pointer,
    verification: evidence.verification,
    updatedAt,
  });
  return { ...evidence, updatedAt };
}

export async function writeMaintenanceRecoveryReceipt(
  options: ReleaseOptions,
  body: Omit<DatabaseMaintenanceRecoveryReceipt, 'digest'>,
): Promise<DatabaseMaintenanceRecoveryReceipt> {
  const receipt = DatabaseMaintenanceRecoveryReceiptSchema.parse({
    ...body,
    digest: canonicalDigest(body),
  });
  const paths = maintenanceRecoveryPaths(options);
  const target = path.join(paths.receipts, `${receipt.recoveryId}.json`);
  if (await pathExists(target))
    throw new Error('Database maintenance recovery receipt already exists');
  await writeMaintenanceRecoveryJson(target, receipt);
  if (receipt.status === 'verified') {
    await writeMaintenanceRecoveryJson(paths.pointer, {
      recoveryId: receipt.recoveryId,
      receiptDigest: receipt.digest,
      updatedAt: receipt.finishedAt,
    });
  }
  return receipt;
}
