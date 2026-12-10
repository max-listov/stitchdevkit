import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import type { DatabaseMaintenanceInspection } from '../src/contract/database-adapters.ts';
import {
  assertNoConflictingMaintenance,
  readDatabaseMaintenanceEvidence,
} from '../src/engine/database-maintenance-state.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';

/*
 * The processes a maintenance window stops are admitted before the window opens, so a refusal there
 * costs production nothing and leaves no window for anyone to recover: no record is written, and
 * the release is not left for an operator, so the next release of the project is not refused.
 */
test('a refused admission of the window processes leaves no window to recover, and the next release passes', async () => {
  const fixture = await maintenanceFixture({});
  const supervisor = fixture.options.project.processSupervisor;
  const activate: typeof supervisor.activate = async (context, input) => {
    const result = await supervisor.activate(context, input);
    fixture.markTargetRunning();
    return result;
  };
  const refusing = boundReleaseProject({
    ...fixture.options.project,
    processSupervisor: {
      ...supervisor,
      activate,
      async admitMaintenance() {
        throw new Error('maintenance-admission-refused: the row to stop is not adopted');
      },
      async quiesceMaintenance() {
        throw new Error('a refused admission stops nothing');
      },
      async assertMaintenanceQuiesced() {
        throw new Error('a refused admission proves nothing');
      },
    },
  });
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: refusing,
    command: 'auto',
    processMode: 'supervisor',
  });
  await expect(runRelease(options)).rejects.toThrow('maintenance-admission-refused');

  /* Nothing moved: the surface never opened, nothing was stopped, no record waits for anyone. */
  expect(fixture.events).not.toContain('enter');
  expect(fixture.events).not.toContain('quiesce');
  expect(fixture.inspection()).toEqual({
    surface: 'inactive',
    processes: { 'fixture-api': 'running' },
    details: 'inactive/running',
  });
  expect(await readDatabaseMaintenanceEvidence(options)).toBeNull();
  const refused = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
  );
  expect(refused.status).toBe('failed');
  expect(refused.recovery).not.toBe('manual-required');
  expect(refused.database.mutationPossible).toBeFalse();

  /* The cause repaired, the same release passes through its window. */
  const admitted = ReleaseOptionsSchema.parse({
    ...options,
    project: boundReleaseProject({
      ...fixture.options.project,
      processSupervisor: { ...supervisor, activate },
    }),
  });
  await runRelease(admitted);
  expect((await readDatabaseMaintenanceEvidence(admitted))?.status).toBe('exited');
});

/*
 * A window recovered before its migration is opened again from the start by the next release of
 * the SHA. When that release's admission is refused, the record stays `recovered` with the refusal
 * as its failure, nothing is entered, and a release of another SHA is not held by it.
 */
test('a refused admission after a recovered window keeps the record recovered, and holds no other release', async () => {
  const fixture = await maintenanceFixture({ failBackup: true });
  const supervisor = fixture.options.project.processSupervisor;
  const base = ReleaseOptionsSchema.parse({
    ...fixture.options,
    command: 'auto',
    processMode: 'supervisor',
  });
  await expect(runRelease(base)).rejects.toThrow('backup failed');
  expect((await readDatabaseMaintenanceEvidence(base))?.status).toBe('recovered');
  const refusing = ReleaseOptionsSchema.parse({
    ...base,
    project: boundReleaseProject({
      ...fixture.options.project,
      processSupervisor: {
        ...supervisor,
        async admitMaintenance() {
          throw new Error(
            'maintenance-admission-refused: the row to stop is not adopted',
          );
        },
        async quiesceMaintenance() {
          throw new Error('a refused admission stops nothing');
        },
        async assertMaintenanceQuiesced() {
          throw new Error('a refused admission proves nothing');
        },
      },
    }),
  });
  const seen = fixture.events.length;
  await expect(runRelease(refusing)).rejects.toThrow('maintenance-admission-refused');
  expect(fixture.events.slice(seen)).not.toContain('enter');
  expect(await readDatabaseMaintenanceEvidence(refusing)).toMatchObject({
    status: 'recovered',
    recovery: 'restored-before-mutation',
    failure: 'Error: maintenance-admission-refused: the row to stop is not adopted',
  });
  const refused = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(createReleaseLayout(refusing).attemptReportPath, 'utf8')),
  );
  expect(refused.recovery).not.toBe('manual-required');
  await assertNoConflictingMaintenance({ ...refusing, sha: 'f'.repeat(40) });
});

/*
 * A surface someone left open by hand is not a window this release opened: the release refuses
 * before it writes a record, stops nothing, and says it changed nothing, so it is not left for an
 * operator as one whose data may have moved.
 */
test('a surface found open refuses before the window, and the release says it changed nothing', async () => {
  const fixture = await maintenanceFixture({});
  const database = fixture.options.project.database;
  const maintenance = database?.maintenance;
  if (!database || !maintenance) throw new Error('the fixture declares a window');
  const open: DatabaseMaintenanceInspection['surface'] = 'active';
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: boundReleaseProject({
      ...fixture.options.project,
      database: {
        ...database,
        maintenance: {
          ...maintenance,
          inspect: async (context) => ({
            ...(await maintenance.inspect(context)),
            surface: open,
          }),
        },
      },
    }),
    command: 'auto',
    processMode: 'supervisor',
  });
  await expect(runRelease(options)).rejects.toThrow(
    'Database maintenance surface is active; expected inactive',
  );
  expect(fixture.events).not.toContain('enter');
  expect(fixture.events).not.toContain('quiesce');
  expect(await readDatabaseMaintenanceEvidence(options)).toBeNull();
  const refused = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
  );
  expect(refused.status).toBe('failed');
  expect(refused.recovery).not.toBe('manual-required');
  expect(refused.database.mutationPossible).toBeFalse();
});
