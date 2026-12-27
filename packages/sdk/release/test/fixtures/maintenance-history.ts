import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import {
  DatabaseMaintenanceRecoveryReceiptJournalSchema,
  DatabaseMaintenanceRecoveryVerificationJournalSchema,
} from '../../src/deployment/database-maintenance-recovery-contract.ts';
import { DatabaseMaintenanceJournalSchema } from '../../src/engine/database-evidence-schema.ts';
import { maintenanceRecoveryPaths } from '../../src/engine/database-maintenance-recovery-source.ts';
import { maintenancePath } from '../../src/engine/database-maintenance-state.ts';
import { createReleaseFixture } from '../project-fixture.ts';

/** Unissued archive data exercises retention and digest checks, never grants a native execution proof. */
export async function maintenanceHistoryFixture() {
  const f = await createReleaseFixture();
  const options = { ...f.options, sha: 'c'.repeat(40) };
  const previous = { ...options, sha: 'a'.repeat(40) };
  const file = maintenancePath(previous);
  await mkdir(path.dirname(file), { recursive: true });
  const at = new Date().toISOString();
  const inspection = {
    surface: 'inactive',
    processes: { backend: 'running' },
    details: 'restored',
  };
  const common = DatabaseMaintenanceJournalSchema.parse({
    capabilityId: 'maint',
    status: 'recovered',
    processes: ['backend'],
    pendingMigrations: ['001.sql'],
    compatibility: [{ migration: '001.sql', basis: 'sql-scan', reason: null }],
    initialInspection: inspection,
    lastInspection: inspection,
    backup: { id: 'archive-backup', digest: '1'.repeat(64) },
    startedAt: at,
    updatedAt: at,
    interruptionStartedAt: null,
    interruptionFinishedAt: null,
    interruptionMs: null,
    mutationStartedAt: at,
    recovery: 'restored-before-mutation',
    operations: [{ id: 'recover-before-mutation', observedAt: at }],
    failure: 'historic failure',
  });
  const historicFailure = { recoveryAllowed: true, stops: [] };
  const historicProof = {
    schema: 'legacy-maintenance-quiescence/v1',
    opaque: 'archive process evidence',
  };
  return { ...f, options, previous, file, at, common, historicFailure, historicProof };
}

export async function sealedHistoryFixture() {
  const f = await maintenanceHistoryFixture();
  const paths = maintenanceRecoveryPaths(f.previous);
  const state = path.join(f.runtimeRoot, 'state');
  const recoveryId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const write = async (file: string, value: unknown) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value));
    return fileSha256(file);
  };
  const original = {
    ...f.common,
    status: 'manual-required',
    recovery: 'manual-required',
    processQuiescence: f.historicProof,
    processQuiescenceFailure: f.historicFailure,
  };
  const maintenanceDigest = await write(f.file, original);
  const attemptDigest = await write(
    path.join(state, 'runtime/attempts', `${f.previous.sha}-${attemptId}.json`),
    { kind: 'opaque sealed attempt' },
  );
  const rehearsalDigest = await write(
    path.join(state, 'runtime/rehearsals', `${f.previous.sha}.json`),
    { kind: 'opaque sealed rehearsal' },
  );
  const metadataFile = path.join(
    f.runtimeRoot,
    'releases',
    f.previous.sha,
    '.release.json',
  );
  const metadataDigest = await write(metadataFile, { kind: 'opaque sealed metadata' });
  const verification = DatabaseMaintenanceRecoveryVerificationJournalSchema.parse({
    sha: f.previous.sha,
    verifiedAt: f.at,
    logWindow: 'verification',
    runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
    capabilities: {},
    processes: {},
    processActions: {},
    processDecisions: {},
    processBindings: {},
    processActivation: { archived: 'opaque native activation and resource proofs' },
    probes: {},
    plan: null,
    operations: [],
  });
  const body = DatabaseMaintenanceRecoveryReceiptJournalSchema.parse({
    schema: 'database-maintenance-recovery/v1',
    recoveryId,
    source: {
      sha: f.previous.sha,
      attemptId,
      maintenanceDigest,
      attemptDigest,
      rehearsalDigest,
      metadataDigest,
    },
    status: 'verified',
    startedAt: f.at,
    finishedAt: f.at,
    database: {
      backup: f.common.backup,
      appliedMigrations: ['001.sql'],
      schemaDigest: '4'.repeat(64),
      expectedSchemaDigest: '4'.repeat(64),
    },
    maintenance: {
      ...original,
      status: 'exited',
      recovery: 'verified-after-mutation',
      verification: {
        sha: f.previous.sha,
        protectedAt: f.at,
        public: { status: 'passed', checkedAt: f.at, failure: null },
      },
    },
    verification,
    failure: null,
    digest: '0'.repeat(64),
  });
  const { digest: _ignored, ...content } = body;
  const receipt = { ...content, digest: canonicalDigest(content) };
  const receiptFile = path.join(paths.receipts, `${recoveryId}.json`);
  await write(receiptFile, receipt);
  await write(paths.pointer, {
    recoveryId,
    receiptDigest: receipt.digest,
    updatedAt: f.at,
  });
  return { ...f, paths, receiptFile, receipt, metadataFile, original };
}
