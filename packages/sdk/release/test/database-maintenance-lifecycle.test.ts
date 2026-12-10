import { describe, expect, test } from 'bun:test';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  closeMaintenanceBeforeMutation,
  failedBeforeMutation,
  readMaintenanceRecord,
} from '../src/deployment/database-maintenance-premutation-recovery.ts';
import {
  exitDatabaseMaintenance,
  markDatabaseMaintenanceActivated,
  requireManualDatabaseRecovery,
} from '../src/engine/database-maintenance.ts';
import { readDatabaseMaintenanceEvidence } from '../src/engine/database-maintenance-state.ts';
import { recordMaintenanceProtectedVerification } from '../src/engine/database-maintenance-verification.ts';
import { createDatabaseTransitionPlan } from '../src/engine/database-transition.ts';
import { RehearsalReceiptSchema } from '../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { migrateRelease } from '../src/engine/stages/migrate.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';

describe('database maintenance lifecycle', () => {
  test('ordinary exit cannot erase a manual-required failure or imply completed SQL', async () => {
    const f = await maintenanceFixture({});
    await migrateRelease(f.options, {});
    f.markTargetRunning();
    const failed = await requireManualDatabaseRecovery(
      f.options,
      new Error('target failed'),
    );
    const file = path.join(
      f.runtimeRoot,
      'state/runtime/database-maintenance',
      `${f.sha}.json`,
    );
    const before = await readFile(file, 'utf8');
    await expect(exitDatabaseMaintenance(f.options, {})).rejects.toThrow(
      'explicit post-mutation recovery',
    );
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(failed?.status).toBe('manual-required');
    expect(f.inspection().surface).toBe('active');
  });

  test('exit without protected verification does not advance durable state', async () => {
    const f = await maintenanceFixture({});
    await migrateRelease(f.options, {});
    f.markTargetRunning();
    await markDatabaseMaintenanceActivated(f.options);
    const before = await readDatabaseMaintenanceEvidence(f.options);
    await expect(exitDatabaseMaintenance(f.options, {})).rejects.toThrow(
      'protected verification',
    );
    expect(await readDatabaseMaintenanceEvidence(f.options)).toEqual(before);
    expect(f.inspection().surface).toBe('active');
  });
  test('orders enter, quiesce, verified backup and migration before target recovery', async () => {
    const fixture = await maintenanceFixture({});

    const mutation = await migrateRelease(fixture.options, {});
    expect(mutation.strategy).toBe('maintenance');
    expect(mutation.maintenance?.status).toBe('migrated');
    expect(mutation.transition?.processes).toEqual(['fixture-api']);
    expect(mutation.maintenance?.operations.map((item) => item.id)).toEqual([
      'enter',
      'quiesce',
      'backup',
      'verify-backup',
      'migration-start',
      'migrated',
    ]);
    expect(fixture.inspection()).toEqual({
      surface: 'active',
      processes: { 'fixture-api': 'stopped' },
      details: 'active/stopped',
    });

    fixture.markTargetRunning();
    await markDatabaseMaintenanceActivated(fixture.options);
    await recordMaintenanceProtectedVerification({
      ...fixture.options,
      processMode: 'supervisor',
    });
    const exited = await exitDatabaseMaintenance(fixture.options, {});
    expect(exited?.status).toBe('exited');
    expect(exited?.interruptionMs).toBeNumber();
    expect(fixture.inspection().surface).toBe('inactive');
    expect(await Bun.file(fixture.databaseState).text()).toBe('migrated');
  });

  test('restores the exact previous state when backup fails before mutation', async () => {
    const fixture = await maintenanceFixture({ failBackup: true });

    await expect(migrateRelease(fixture.options, {})).rejects.toThrow('backup failed');
    expect(fixture.inspection()).toEqual({
      surface: 'inactive',
      processes: { 'fixture-api': 'running' },
      details: 'inactive/running',
    });
    const evidence = await readDatabaseMaintenanceEvidence(fixture.options);
    expect(evidence?.status).toBe('recovered');
    expect(evidence?.recovery).toBe('restored-before-mutation');
    expect(evidence?.mutationStartedAt).toBeNull();
    expect(await Bun.file(fixture.databaseState).exists()).toBeFalse();
  });

  test('a maintenance left open before its migration is closed by proving the database untouched and restoring once more', async () => {
    const fixture = await maintenanceFixture({
      failBackup: true,
      failFirstRecovery: true,
    });
    await expect(migrateRelease(fixture.options, {})).rejects.toThrow(
      'pre-mutation recovery could not be proven',
    );
    const record = await readMaintenanceRecord(fixture.options);
    expect(record.status).toBe('manual-required');
    expect(record.mutationStartedAt).toBeNull();
    expect(failedBeforeMutation(record)).toBeTrue();
    /* Predecessors whose resources were not proven released are not this closure's to start. */
    expect(
      failedBeforeMutation({
        ...record,
        processQuiescenceFailure: {
          recoveryAllowed: false,
          stops: [],
          resourceClosures: [],
        },
      }),
    ).toBeFalse();
    /* Once a migration began it is the post-mutation recovery's record, not this one's. */
    expect(
      failedBeforeMutation({ ...record, mutationStartedAt: new Date().toISOString() }),
    ).toBeFalse();
    /* The run's own outer failure does not overwrite the cause that left the record open. */
    await requireManualDatabaseRecovery(fixture.options, new Error('outer wrapper'));
    expect((await readMaintenanceRecord(fixture.options)).failure).toContain(
      'surface still answers 502',
    );

    /* Negative control: once a migration ran, this closure refuses and writes nothing. */
    await Bun.write(fixture.databaseState, 'migrated');
    await expect(
      closeMaintenanceBeforeMutation(fixture.options, record, false),
    ).rejects.toThrow('no longer has exactly the migrations');
    await unlink(fixture.databaseState);

    expect(await closeMaintenanceBeforeMutation(fixture.options, record, true)).toBe(
      'would-recover',
    );
    expect((await readMaintenanceRecord(fixture.options)).status).toBe('manual-required');
    expect(await closeMaintenanceBeforeMutation(fixture.options, record, false)).toBe(
      'recovered',
    );
    const closed = await readMaintenanceRecord(fixture.options);
    expect(closed.status).toBe('recovered');
    expect(closed.recovery).toBe('restored-before-mutation');
    expect(closed.operations.at(-1)?.id).toBe('recover-before-mutation');
    expect(fixture.inspection()).toEqual(record.initialInspection);
    expect(await Bun.file(fixture.databaseState).exists()).toBeFalse();
    /* An ended maintenance is not reopened by a later failure of the run. */
    await requireManualDatabaseRecovery(fixture.options, new Error('later failure'));
    expect((await readMaintenanceRecord(fixture.options)).status).toBe('recovered');
  });

  test('never repeats a migration after a lost response when inspection proves completion', async () => {
    const fixture = await maintenanceFixture({ loseMigrationResponse: true });

    await expect(migrateRelease(fixture.options, {})).rejects.toThrow(
      'Migration outcome is unknown',
    );
    expect((await readDatabaseMaintenanceEvidence(fixture.options))?.status).toBe(
      'migration-started',
    );

    const resumed = await migrateRelease(fixture.options, {});
    expect(resumed.maintenance?.status).toBe('migrated');
    expect(await readFile(fixture.migrationCount, 'utf8')).toBe('1');
  });

  test('refuses a selective plan that omits a database-dependent process', async () => {
    const fixture = await maintenanceFixture({});
    const plan = fixture.options.plan;
    if (!plan) throw new Error('Fixture release plan is missing');
    const options: ReleaseOptions = {
      ...fixture.options,
      plan: {
        ...plan,
        kind: 'selective',
        processes: [],
      },
    };

    expect(() =>
      createDatabaseTransitionPlan(
        options,
        ['001_contract'],
        [
          {
            migration: '001_contract',
            basis: 'compatibility-verdict',
            reason: 'Old runtime cannot use the contracted schema.',
            compatibility: 'maintenance-required',
            sha256: 'a'.repeat(64),
          },
        ],
      ),
    ).toThrow('omits database-dependent processes: fixture-api');
  });

  test('runs the complete maintenance boundary through activation, verification and exit', async () => {
    const fixture = await maintenanceFixture({});
    const supervisor = fixture.options.project.processSupervisor;
    const project = boundReleaseProject({
      ...fixture.options.project,
      processSupervisor: {
        ...supervisor,
        async activate(context, input) {
          const result = await supervisor.activate(context, input);
          fixture.markTargetRunning();
          return result;
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'auto',
      processMode: 'supervisor',
    });

    await runRelease(options);

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.database.strategy).toBe('maintenance');
    expect(attempt.database.maintenance?.status).toBe('exited');
    expect(attempt.database.maintenance?.recovery).toBe('none');
    expect(attempt.processActivation?.targetBindingStrategy).toBe('disruptive');
    const candidate = RehearsalReceiptSchema.parse(
      JSON.parse(
        await readFile(createReleaseLayout(options).rehearsalReceiptPath, 'utf8'),
      ),
    );
    expect(candidate.databaseTransition?.strategy).toBe('maintenance');
    expect(candidate.databaseTransition?.safety[0]?.sha256).toBe('a'.repeat(64));
    expect(fixture.inspection()).toEqual({
      surface: 'inactive',
      processes: { 'fixture-api': 'running' },
      details: 'inactive/running',
    });
  });

  test('keeps maintenance active across migrate-before-build until target activation', async () => {
    const fixture = await maintenanceFixture({ ordering: 'migrate-before-build' });
    const supervisor = fixture.options.project.processSupervisor;
    const project = boundReleaseProject({
      ...fixture.options.project,
      processSupervisor: {
        ...supervisor,
        async activate(context, input) {
          expect(fixture.inspection()).toEqual({
            surface: 'active',
            processes: { 'fixture-api': 'stopped' },
            details: 'active/stopped',
          });
          const result = await supervisor.activate(context, input);
          fixture.markTargetRunning();
          return result;
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'auto',
      processMode: 'supervisor',
    });

    await runRelease(options);

    const evidence = await readDatabaseMaintenanceEvidence(options);
    expect(evidence?.status).toBe('exited');
    expect(evidence?.operations.map((item) => item.id)).toEqual([
      'enter',
      'quiesce',
      'backup',
      'verify-backup',
      'migration-start',
      'migrated',
      'activated',
      'verified',
      'exit',
    ]);
    expect(fixture.inspection().surface).toBe('inactive');
  });
});
