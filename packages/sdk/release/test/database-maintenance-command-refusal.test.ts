import { expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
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

const SHARED_REFUSAL_CONTROLS: readonly Exclude<RefusalControl, 'partial-mutation'>[] = [
  'snapshot',
  'attempt',
  'serving',
  'activation',
  'provider',
  'drift',
];

const REFUSAL_REASONS: Record<RefusalControl, string> = {
  'partial-mutation': 'does not prove the database unchanged',
  snapshot: 'Retained backup differs',
  attempt: 'managed file not found',
  serving: 'Fresh verification expected',
  activation: 'refused migration command before candidate activation',
  provider: 'maintenance.verifyUnchanged',
  drift: 'does not prove the database unchanged',
};

async function assertRefusalControl(
  f: Awaited<ReturnType<typeof refusedCommand>>,
  control: RefusalControl,
): Promise<void> {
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
  const sourceBytes = await Promise.all(f.sources.map((file) => readFile(file, 'utf8')));
  const run = await f.recover(
    false,
    control === 'attempt' ? '11111111-1111-4111-8111-111111111111' : undefined,
    control === 'serving' ? 'c'.repeat(40) : undefined,
  );
  expect(run.code, control).toBe(1);
  expect(run.stderr, control).toContain(REFUSAL_REASONS[control]);
  expect(canonicalJson(await state(f)), control).toBe(canonicalJson(before));
  expect(
    await Promise.all(f.sources.map((file) => readFile(file, 'utf8'))),
    control,
  ).toEqual(sourceBytes);
  const events = await readFile(f.config.eventsFile, 'utf8');
  expect(events, control).not.toContain('recover-before-mutation\n');
}

test('command refusal recovery refuses partial-mutation before runtime or surface effects', async () => {
  const f = await refusedCommand('partial-mutation');
  try {
    await assertRefusalControl(f, 'partial-mutation');
  } finally {
    await f.close();
  }
}, 180_000);

test('command refusal recovery refuses snapshot, attempt, serving, activation, provider, drift and failed public checks without rewriting the migration failure', async () => {
  const f = await refusedCommand('command-refusal');
  try {
    const backup = f.failure.maintenance.backup;
    if (!backup) throw new Error('Expected retained backup');
    const backupBytes = await readFile(backup.id);
    const archiveBytes = await readFile(f.archive);
    const configBytes = await readFile(f.configFile);
    const stateBytes = await readFile(f.config.stateFile);
    const databaseBytes = await readFile(f.config.databaseFile);
    const eventsBytes = await readFile(f.config.eventsFile);
    const recoveryRoot = path.join(
      f.runtimeRoot,
      'state/runtime/database-maintenance-recovery',
    );
    const restoreSnapshot = async () => {
      await rm(recoveryRoot, { recursive: true, force: true });
      await writeFile(backup.id, backupBytes);
      await writeFile(f.archive, archiveBytes);
      await writeFile(f.configFile, configBytes);
      await writeFile(f.config.stateFile, stateBytes);
      await writeFile(f.config.databaseFile, databaseBytes);
      await writeFile(f.config.eventsFile, eventsBytes);
    };
    for (const control of SHARED_REFUSAL_CONTROLS) {
      try {
        await assertRefusalControl(f, control);
      } finally {
        await restoreSnapshot();
      }
    }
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
      await restoreSnapshot();
    }
  } finally {
    await f.close();
  }
}, 180_000);
