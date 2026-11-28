import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import {
  DatabaseMaintenanceRecoveryPreviewResultSchema,
  DatabaseMaintenanceRecoveryReceiptSchema,
  DatabaseMaintenanceUnchangedValidationSchema,
} from '../src/deployment/database-maintenance-recovery-contract.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  previewServingDatabaseMaintenanceRecovery,
  recoverServingDatabaseMaintenance,
} from '../src/transports/database-maintenance-recovery.ts';
import { maintenanceCommandRefusalFixture } from './fixtures/maintenance-command-refusal.ts';

import { maintenanceRecoveryTransport } from './fixtures/maintenance-recovery-transport.ts';
import { maintenanceVerificationEntrypoint } from './fixtures/maintenance-verification-config.ts';

const { invoke, result, revise, state, refusedCommand } =
  maintenanceCommandRefusalFixture();

test('recovers a proven unchanged database after command-start, preserves the failure and admits the corrected release', async () => {
  const f = await refusedCommand();
  try {
    const { ssh, scp } = await maintenanceRecoveryTransport(f);
    const request = {
      config: {
        project: f.project,
        projectRoot: f.publisherRoot,
        runnerEntrypoint: maintenanceVerificationEntrypoint(),
        artifactRoot: path.join(f.root, 'artifact'),
      },
      sha: f.sha,
      servingSha: f.servingSha,
      attemptId: f.failure.attempt.attemptId,
      executables: { ssh, scp },
    };
    const preview = DatabaseMaintenanceRecoveryPreviewResultSchema.parse(
      await previewServingDatabaseMaintenanceRecovery(request),
    ).databaseMaintenanceRecoveryPreview;
    expect(preview.source.boundary).toBe('command-refusal');
    expect(preview.unchangedValidation?.databaseDigest).toBe(
      preview.unchangedValidation?.snapshotDigest,
    );
    expect((await state(f)).surface).toBe('active');
    expect((await state(f)).processes[f.config.process.name]).toBe('stopped');
    await f.assertSourcesUnchanged();
    const databaseBefore = await readFile(f.config.databaseFile, 'utf8');
    const recovered = await recoverServingDatabaseMaintenance(request);
    if (!('databaseMaintenanceRecovery' in recovered))
      throw new Error('Expected command refusal recovery receipt');
    const receipt = DatabaseMaintenanceRecoveryReceiptSchema.parse(
      recovered.databaseMaintenanceRecovery,
    );
    expect(receipt.status).toBe('verified');
    expect(receipt.source.attemptId).toBe(f.failure.attempt.attemptId);
    expect(receipt.source.servingSha).toBe(f.servingSha);
    expect(receipt.maintenance?.status).toBe('recovered');
    expect(receipt.maintenance?.recovery).toBe('verified-without-mutation');
    expect(receipt.maintenance?.mutationStartedAt).toBe(
      f.failure.maintenance.mutationStartedAt,
    );
    expect(receipt.verification?.sha).toBe(f.servingSha);
    expect(receipt.verification?.probes).toMatchObject({
      local: 'passed',
      public: 'passed',
    });
    expect(receipt.servingProcessSnapshots?.[f.config.process.name]?.pid).toBe(
      f.child.pid,
    );
    const proof = DatabaseMaintenanceUnchangedValidationSchema.parse(receipt.database);
    expect(proof.databaseDigest).toBe(proof.snapshotDigest);
    expect(await readFile(f.config.databaseFile, 'utf8')).toBe(databaseBefore);
    expect((await state(f)).surface).toBe('inactive');
    expect((await state(f)).migrations).toBe(0);
    await f.assertSourcesUnchanged();
    const next = await revise(f, 'corrected migration command');
    await writeFile(next.configFile, JSON.stringify({ ...next.config, fault: 'none' }));
    const released = await invoke(next);
    if (released.code !== 0) throw new Error(released.stderr);
    expect((await result(next)).attempt.status).toBe('verified');
    expect((await state(next)).migrations).toBe(1);
    await f.assertSourcesUnchanged();
  } finally {
    await f.close();
  }
}, 180_000);

type RefusalControl =
  | 'partial-mutation'
  | 'snapshot'
  | 'attempt'
  | 'serving'
  | 'activation'
  | 'provider'
  | 'drift';
const refusalControls: RefusalControl[] = [
  'partial-mutation',
  'snapshot',
  'attempt',
  'serving',
  'activation',
  'provider',
  'drift',
];
test.each(refusalControls)(
  'command refusal recovery refuses %s before runtime or surface effects',
  async (control) => {
    const f = await refusedCommand(
      control === 'partial-mutation' ? 'partial-mutation' : 'command-refusal',
    );
    try {
      if (control === 'snapshot') {
        const backup = f.failure.maintenance.backup;
        if (!backup) throw new Error('Expected retained backup');
        await writeFile(backup.id, JSON.stringify({ schema: 'old', items: [] }));
      }
      if (control === 'activation') {
        const attempt = ReleaseAttemptSchema.parse(
          JSON.parse(await readFile(f.archive, 'utf8')),
        );
        const previous = JSON.parse(
          await readFile(
            path.join(f.runtimeRoot, 'releases', f.servingSha, '.release.json'),
            'utf8',
          ),
        );
        attempt.processActivation = {
          ...previous.processActivation,
          progress: {
            predecessorStop: 'not-attempted',
            candidateStart: 'attempted',
            currentSwitch: 'not-attempted',
            activationCompleted: false,
          },
        };
        await writeFile(f.archive, JSON.stringify(attempt));
      }
      if (control === 'provider' || control === 'drift')
        await writeFile(
          f.configFile,
          JSON.stringify({
            ...f.config,
            fault: control === 'provider' ? 'no-unchanged' : 'unchanged-drift',
          }),
        );
      const before = await state(f);
      const sourceBytes = await Promise.all(
        f.sources.map((file) => readFile(file, 'utf8')),
      );
      const run = await f.recover(
        false,
        control === 'attempt' ? '11111111-1111-4111-8111-111111111111' : undefined,
        control === 'serving' ? 'c'.repeat(40) : undefined,
      );
      expect(run.code).toBe(1);
      const reasons = {
        'partial-mutation': 'does not prove the database unchanged',
        snapshot: 'Retained backup differs',
        attempt: 'managed file not found',
        serving: 'Fresh verification expected',
        activation: 'refused migration command before candidate activation',
        provider: 'maintenance.verifyUnchanged',
        drift: 'does not prove the database unchanged',
      };
      expect(run.stderr).toContain(reasons[control]);
      expect(canonicalJson(await state(f))).toBe(canonicalJson(before));
      expect(await Promise.all(f.sources.map((file) => readFile(file, 'utf8')))).toEqual(
        sourceBytes,
      );
      const events = await readFile(f.config.eventsFile, 'utf8');
      expect(events).not.toContain('recover-before-mutation\n');
    } finally {
      await f.close();
    }
  },
  180_000,
);

test('a failed public check closes maintenance and records a failed recovery without rewriting the migration failure', async () => {
  const f = await refusedCommand();
  try {
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'public' }));
    const recovered = await f.recover();
    expect(recovered.code).toBe(1);
    expect(recovered.stderr).toContain('503');
    expect((await state(f)).surface).toBe('active');
    await f.assertSourcesUnchanged();
    const repeated = await f.recover();
    expect(repeated.code).toBe(1);
    expect(repeated.stderr).toContain('database-command-refusal-recovery-left-open');
    await f.assertSourcesUnchanged();
  } finally {
    await f.close();
  }
}, 180_000);
