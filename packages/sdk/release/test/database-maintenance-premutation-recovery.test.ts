import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GitShaSchema } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { DatabaseMaintenanceEvidenceSchema } from '../src/engine/database-evidence-schema.ts';
import {
  previewServingDatabaseMaintenanceRecovery,
  recoverServingDatabaseMaintenance,
} from '../src/transports/database-maintenance-recovery.ts';
import { maintenanceRecoveryTransport } from './fixtures/maintenance-recovery-transport.ts';
import {
  MaintenanceFixtureStateSchema,
  maintenanceVerificationEntrypoint,
} from './fixtures/maintenance-verification-config.ts';
import { maintenanceNativeFixture } from './maintenance-native-fixture.ts';

const { fixture, invoke, result } = maintenanceNativeFixture();

/*
 * The case a consumer met on a production node: a release with migrations opens maintenance, takes
 * its backup, and the consumer's own guard refuses before any SQL; the capability brings the
 * predecessor's processes back, but its surface exit meets the predecessor still starting and
 * throws. The record is left `manual-required` with nothing migrated, and every later release is
 * refused at admission. This drives the operator's command the way the consumer runs it — the
 * deploy client over SSH, without `--serving-sha`, a dry run first — down to the record and on to
 * the release after it.
 */
test('a maintenance left open before its migration is closed by the operator command, and the next release is admitted', async () => {
  const original = await fixture();
  const state = async (f: { config: { stateFile: string } }) =>
    MaintenanceFixtureStateSchema.parse(
      JSON.parse(await readFile(f.config.stateFile, 'utf8')),
    );
  /* The predecessor: a release with nothing to migrate. */
  await writeFile(
    original.config.stateFile,
    JSON.stringify({ ...(await state(original)), migrations: 1 }),
  );
  await writeFile(original.config.databaseFile, JSON.stringify({ schema: 'new' }));
  const first = await invoke(original);
  if (first.code !== 0) throw new Error(first.stderr);
  const revise = async (revision: string) => {
    await writeFile(path.join(original.publisherRoot, 'next.txt'), revision);
    await git(original.publisherRoot, 'add', 'next.txt');
    await git(original.publisherRoot, 'commit', '-m', revision);
    const sha = GitShaSchema.parse(
      await git(original.publisherRoot, 'rev-parse', 'HEAD'),
    );
    await git(original.publisherRoot, 'push', 'origin', 'main');
    await git(original.repositoryRoot, 'fetch', original.publisherRoot, 'main:main');
    return { ...original, sha, config: { ...original.config, sha } };
  };

  /* The release with a migration: refused before any SQL, and its recovery not proven. */
  const f = await revise('a release with a migration');
  await writeFile(
    f.config.stateFile,
    JSON.stringify({ ...(await state(f)), migrations: 0 }),
  );
  await writeFile(f.config.databaseFile, JSON.stringify({ schema: 'old' }));
  await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'pre-mutation' }));
  const failed = await invoke(f);
  expect(failed.code).toBe(1);
  const left = await result(f);
  expect(left.maintenance.status).toBe('manual-required');
  expect(left.maintenance.mutationStartedAt).toBeNull();
  expect(left.maintenance.failure).toContain('surface still answers 502');
  expect(left.attempt.database.mutationPossible).toBeFalse();
  expect((await state(f)).migrations).toBe(0);

  /* The cause repaired, the operator closes it through the deploy client, as the consumer does. */
  await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
  const { ssh, scp } = await maintenanceRecoveryTransport(f);
  const request = {
    config: {
      project: f.project,
      projectRoot: f.publisherRoot,
      runnerEntrypoint: maintenanceVerificationEntrypoint(),
      artifactRoot: path.join(f.root, 'artifact'),
    },
    sha: f.sha,
    attemptId: left.attempt.attemptId,
    executables: { ssh, scp },
  };
  const record = path.join(
    f.runtimeRoot,
    'state/runtime/database-maintenance',
    `${f.sha}.json`,
  );
  const before = await readFile(record, 'utf8');
  expect(await previewServingDatabaseMaintenanceRecovery(request)).toEqual({
    databaseMaintenancePreMutationRecovery: {
      schema: 'database-maintenance-premutation-recovery/v1',
      sha: f.sha,
      attemptId: left.attempt.attemptId,
      servingSha: original.sha,
      pendingMigrations: ['001_contract'],
      status: 'would-recover',
    },
  });
  expect(await readFile(record, 'utf8')).toBe(before);
  const closed = await recoverServingDatabaseMaintenance(request);
  expect(closed).toMatchObject({
    databaseMaintenancePreMutationRecovery: {
      servingSha: original.sha,
      status: 'recovered',
    },
  });
  const written = DatabaseMaintenanceEvidenceSchema.parse(
    JSON.parse(await readFile(record, 'utf8')),
  );
  expect(written.status).toBe('recovered');
  expect(written.recovery).toBe('restored-before-mutation');
  /* Written as the failing run would have written its own recovery: no open interruption, no backup to restore. */
  expect(written.backup).toBeNull();
  expect(written.interruptionStartedAt).toBeNull();
  expect((await state(f)).surface).toBe('inactive');
  expect((await state(f)).migrations).toBe(0);

  /* The next release is admitted and migrates once. */
  const next = await revise('the release after the repair');
  await writeFile(next.configFile, JSON.stringify({ ...next.config, fault: 'none' }));
  const admitted = await invoke(next);
  if (admitted.code !== 0) throw new Error(admitted.stderr);
  expect((await state(next)).migrations).toBe(1);
}, 180_000);
