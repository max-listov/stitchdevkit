import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseMaintenanceEvidenceSchema } from '../src/engine/database-evidence-schema.ts';
import {
  readRecoveredMaintenanceEvidence,
  readRecoveredMaintenanceJournal,
} from '../src/engine/database-maintenance-recovery-store.ts';
import {
  assertNoConflictingMaintenance,
  readDatabaseMaintenanceEvidence,
} from '../src/engine/database-maintenance-state.ts';
import {
  maintenanceHistoryFixture,
  sealedHistoryFixture,
} from './fixtures/maintenance-history.ts';

test('terminal foreign journals retain opaque process evidence without granting current execution authority', async () => {
  const f = await maintenanceHistoryFixture();
  for (const status of ['exited', 'recovered']) {
    for (const payload of [
      {},
      { processQuiescenceFailure: f.historicFailure },
      { processQuiescence: f.historicProof },
    ]) {
      const bytes = JSON.stringify({ ...f.common, status, ...payload });
      await writeFile(f.file, bytes);
      await assertNoConflictingMaintenance(f.options);
      expect(await readFile(f.file, 'utf8')).toBe(bytes);
      if (Object.keys(payload).length)
        await expect(readDatabaseMaintenanceEvidence(f.previous)).rejects.toThrow();
    }
  }
  const current = {
    ...f.common,
    status: 'entered',
    processQuiescenceFailure: { recoveryAllowed: false, stops: [], resourceClosures: [] },
  };
  expect(DatabaseMaintenanceEvidenceSchema.parse(current).status).toBe('entered');
  await writeFile(f.file, JSON.stringify(current));
  await expect(assertNoConflictingMaintenance(f.options)).rejects.toThrow(
    'already active for another release',
  );
  for (const status of ['entered', 'manual-required']) {
    const bytes = JSON.stringify({
      ...f.common,
      status,
      processQuiescence: f.historicProof,
      processQuiescenceFailure: f.historicFailure,
    });
    await writeFile(f.file, bytes);
    await expect(assertNoConflictingMaintenance(f.options)).rejects.toThrow();
    expect(await readFile(f.file, 'utf8')).toBe(bytes);
  }
  const { capabilityId: _missing, ...invalid } = f.common;
  await writeFile(f.file, JSON.stringify(invalid));
  await expect(assertNoConflictingMaintenance(f.options)).rejects.toThrow('capabilityId');
});

test('historical immutable recovery admits only a verified digest-bound terminal journal', async () => {
  const f = await sealedHistoryFixture();
  const original = await readFile(f.file, 'utf8');
  const receipt = await readFile(f.receiptFile, 'utf8');
  expect((await readRecoveredMaintenanceJournal(f.previous))?.status).toBe('exited');
  await assertNoConflictingMaintenance(f.options);
  expect(await readFile(f.file, 'utf8')).toBe(original);
  expect(await readFile(f.receiptFile, 'utf8')).toBe(receipt);
  await expect(readRecoveredMaintenanceEvidence(f.previous)).rejects.toThrow();
  await writeFile(f.file, `${original} `);
  await expect(assertNoConflictingMaintenance(f.options)).rejects.toThrow(
    'source evidence changed',
  );
  await writeFile(f.file, original);
  await writeFile(
    f.receiptFile,
    JSON.stringify({ ...f.receipt, digest: 'f'.repeat(64) }),
  );
  await expect(assertNoConflictingMaintenance(f.options)).rejects.toThrow(
    'digest changed',
  );
  await writeFile(f.receiptFile, receipt);
  const metadata = await readFile(f.metadataFile, 'utf8');
  await writeFile(f.metadataFile, `${metadata} `);
  await expect(assertNoConflictingMaintenance(f.options)).rejects.toThrow(
    'source evidence changed',
  );
  await writeFile(f.metadataFile, metadata);
  await assertNoConflictingMaintenance(f.options);
});
