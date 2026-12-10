import { expect, test } from 'bun:test';
import {
  migrateRelease,
  prepareDatabaseMaintenance,
  ReleaseOptionsSchema,
  readDatabaseMaintenanceEvidence,
} from 'stitchdevkit/release/artifacts';
import { prepareDatabaseMaintenance as prepareStage } from '../src/engine/database-maintenance.ts';
import { readDatabaseMaintenanceEvidence as readStage } from '../src/engine/database-maintenance-state.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';

test('the preparation and evidence exports are the production implementation', () => {
  expect(prepareDatabaseMaintenance).toBe(prepareStage);
  expect(readDatabaseMaintenanceEvidence).toBe(readStage);
});

test('public preparation stops at a verified backup before SQL', async () => {
  const fixture = await maintenanceFixture({});
  const evidence = await prepareDatabaseMaintenance({
    options: fixture.options,
    privateEnvironment: {},
    pendingMigrations: ['001_contract'],
    compatibility: [
      {
        migration: '001_contract',
        basis: 'compatibility-verdict',
        reason: 'Contracted schema requires stopped writers.',
        compatibility: 'maintenance-required',
        sha256: 'a'.repeat(64),
      },
    ],
  });
  expect(evidence.status).toBe('backup-verified');
  expect(evidence.mutationStartedAt).toBeNull();
  expect(evidence.recovery).toBe('none');
  expect(await Bun.file(fixture.databaseState).exists()).toBeFalse();
  expect(fixture.inspection().processes).toEqual({ 'fixture-api': 'stopped' });
});

test('public migration preserves a backup refusal and its exact recovery', async () => {
  const fixture = await maintenanceFixture({ failBackup: true });
  await expect(migrateRelease(fixture.options)).rejects.toThrow('backup failed');
  const evidence = await readDatabaseMaintenanceEvidence(fixture.options);
  if (!evidence) throw new Error('Maintenance evidence was not persisted');
  expect(evidence?.status).toBe('recovered');
  expect(evidence?.recovery).toBe('restored-before-mutation');
  expect(evidence?.mutationStartedAt).toBeNull();
  expect(fixture.inspection()).toEqual(evidence.initialInspection);
  expect(await Bun.file(fixture.databaseState).exists()).toBeFalse();
});

for (const failure of ['throw', 'mismatch']) {
  test(`public migration retains manual-required when recovery ${failure}`, async () => {
    const fixture = await maintenanceFixture({});
    const database = fixture.options.project.database;
    const maintenance = database?.maintenance;
    if (!database || !maintenance) throw new Error('Fixture maintenance is missing');
    const refusal = new Error('consumer guard refused');
    const project = boundReleaseProject({
      ...fixture.options.project,
      database: {
        ...database,
        maintenance: {
          ...maintenance,
          async verifyBackup() {
            throw refusal;
          },
          async recoverBeforeMutation() {
            if (failure === 'throw') throw new Error('consumer recovery failed');
          },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await expect(migrateRelease(options)).rejects.toBeInstanceOf(AggregateError);
    const evidence = await readDatabaseMaintenanceEvidence(options);
    expect(evidence?.status).toBe('manual-required');
    expect(evidence?.recovery).toBe('manual-required');
    expect(evidence?.mutationStartedAt).toBeNull();
    expect(evidence?.failure).toContain(
      failure === 'throw' ? 'consumer recovery failed' : 'did not restore',
    );
    expect(await Bun.file(fixture.databaseState).exists()).toBeFalse();
  });
}
