import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readLauncherProgress } from '../src/artifact/launcher-progress.ts';
import {
  exitDatabaseMaintenance,
  markDatabaseMaintenanceActivated,
} from '../src/engine/database-maintenance.ts';
import {
  readDatabaseMaintenanceEvidence,
  updateDatabaseMaintenanceEvidence,
} from '../src/engine/database-maintenance-state.ts';
import { recordMaintenanceProtectedVerification } from '../src/engine/database-maintenance-verification.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../src/engine/stage-log.ts';
import {
  collectStageOperations,
  measureStageOperation,
} from '../src/engine/stage-operations.ts';
import { migrateRelease } from '../src/engine/stages/migrate.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();

/** Run `work` in a stage with its own stage log, and read back the steps it started and finished. */
async function steps(sha: string, work: () => Promise<void>) {
  const file = path.join(await tempRoot('maintenance-outage-'), 'log.jsonl');
  const log = new StageLog(file, [], {
    invocationId: '00000000-0000-4000-8000-000000000011',
    attemptId: '00000000-0000-4000-8000-000000000012',
    sha,
  });
  activateStageLog(log);
  try {
    log.stageStarted('migrate', 'Database migrate', 1);
    await collectStageOperations([], work);
  } finally {
    deactivateStageLog();
    await log.flush();
  }
  const events = (await readLauncherProgress(file, 0)).events;
  return {
    started: events
      .filter((event) => event.type === 'step-start')
      .map((event) => [event.text, event.outage]),
    finished: events
      .filter((event) => event.type === 'step-finish')
      .map((event) => [event.text, event.outcome]),
  };
}

/*
 * A window that fails before its migration gives production back by restoring what it found, and
 * that restoring is a step of the outage, named after the step that failed; the work after it no
 * longer holds production down. A record a process left `planned` may stand for an open window, so
 * its processes are admitted inside the window.
 */
test('a window that fails before its migration names its recovery, and the outage ends there', async () => {
  const fixture = await maintenanceFixture({ failBackup: true });
  const failed = await steps(fixture.options.sha, async () => {
    await expect(migrateRelease(fixture.options, {})).rejects.toThrow('backup failed');
    await measureStageOperation('after-recovery', async () => undefined);
  });
  expect(failed.started).toEqual([
    ['process-admission', false],
    ['maintenance-enter', true],
    ['process-stop', true],
    ['backup', true],
    ['recover-before-mutation', true],
    ['after-recovery', false],
  ]);
  expect(failed.finished).toContainEqual(['backup', 'failed']);
  expect(failed.finished).toContainEqual(['recover-before-mutation', 'passed']);

  const recovered = await readDatabaseMaintenanceEvidence(fixture.options);
  if (recovered?.status !== 'recovered') throw new Error('the window was recovered');
  await updateDatabaseMaintenanceEvidence(fixture.options, {
    ...recovered,
    status: 'planned',
    recovery: 'none',
    failure: null,
  });
  const resumed = await steps(fixture.options.sha, async () => {
    await expect(migrateRelease(fixture.options, {})).rejects.toThrow('backup failed');
  });
  expect(resumed.started).toEqual([
    ['maintenance-enter', true],
    ['process-admission', true],
    ['process-stop', true],
    ['backup', true],
    ['recover-before-mutation', true],
  ]);
});

/* The exit is the last step of the outage: what the release does after it is not shown as one. */
test('the outage of a window ends with its exit', async () => {
  const fixture = await maintenanceFixture({});
  const exited = await steps(fixture.options.sha, async () => {
    await migrateRelease(fixture.options, {});
    fixture.markTargetRunning();
    await markDatabaseMaintenanceActivated(fixture.options);
    await recordMaintenanceProtectedVerification(
      ReleaseOptionsSchema.parse({ ...fixture.options, processMode: 'supervisor' }),
    );
    await exitDatabaseMaintenance(fixture.options, {});
    await measureStageOperation('public-probes', async () => undefined);
  });
  expect(exited.started.slice(-2)).toEqual([
    ['maintenance-exit', true],
    ['public-probes', false],
  ]);
});

/*
 * The window's stop is proven once before anything changes; a restore point taken after that
 * proof is time the predecessors could come back in, so the stop is proven again after it.
 */
test('a restore point inside the window is followed by a second proof of the stop', async () => {
  const fixture = await maintenanceFixture({});
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: boundReleaseProject({
      ...fixture.options.project,
      restorePoint: {
        executable: 'bun',
        args: ['-e', "await Bun.write(Bun.env.DEVKIT_RESTORE_POINT ?? '', 'point');"],
      },
    }),
  });
  const taken = await steps(options.sha, async () => {
    await migrateRelease(options, {});
  });
  expect(taken.started.slice(-3)).toEqual([
    ['quiescence-proof', true],
    ['restore-point', true],
    ['quiescence-proof', true],
  ]);
});
