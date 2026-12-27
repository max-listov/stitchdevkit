import { describe, expect, spyOn, test } from 'bun:test';
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPostgresMaintenance } from '../src/adapters/postgres-maintenance.ts';
import type {
  ReleaseDatabaseCapability,
  ReleaseDatabaseMaintenanceCapability,
} from '../src/contract/database-adapters.ts';
import {
  type DatabaseMaintenanceEvidence,
  DatabaseMaintenanceEvidenceSchema,
} from '../src/engine/database-evidence-schema.ts';
import { backupRetentionShas } from '../src/engine/database-maintenance-backup-retention.ts';
import { maintenancePath } from '../src/engine/database-maintenance-state.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { dumpingStandIn, URL_WITH_SECRET } from './postgres-stand-in.ts';

const OLDER = '1'.repeat(40);
const PREDECESSOR = '2'.repeat(40);

async function consoleOf(pass: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await pass();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

/** The project's database capability whose maintenance window retains backups with `retainBackups`. */
function retaining(
  options: ReleaseOptions,
  retainBackups: NonNullable<ReleaseDatabaseMaintenanceCapability['retainBackups']>,
): ReleaseDatabaseCapability {
  const database = options.project.database;
  if (!database?.maintenance)
    throw new Error('the fixture declares a maintenance window');
  return { ...database, maintenance: { ...database.maintenance, retainBackups } };
}

/**
 * The maintenance fixture whose window keeps its backups with the PostgreSQL adapter: backups of an
 * older release, of the production predecessor and of the release itself, taken by a stand-in
 * pg_dump into `<stateRoot>/backups`, and a release whose metadata names the predecessor.
 */
async function releaseWithBackups() {
  const fixture = await maintenanceFixture({});
  const postgres = createPostgresMaintenance({
    connectionVariable: 'DATABASE_URL',
    backupDirectory: (context) => path.join(context.stateRoot, 'backups'),
    prismaMigrations: { directory: 'db/migrations' },
    run: dumpingStandIn().run,
  });
  const layout = createReleaseLayout(fixture.options);
  const reach = { environment: { DATABASE_URL: URL_WITH_SECRET } };
  const base = {
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    pendingMigrations: ['001_contract'],
    ...reach,
  };
  for (const sha of [OLDER, PREDECESSOR, fixture.sha])
    await postgres.backup({ ...base, sha });
  const supervisor = fixture.options.project.processSupervisor;
  const project = boundReleaseProject({
    ...fixture.options.project,
    // The fixture's release environment has no database URL; the adapter reads it from there.
    database: retaining(fixture.options, (context, retention) =>
      postgres.retainBackups({ ...context, ...reach }, retention),
    ),
    processSupervisor: {
      ...supervisor,
      async activate(context, input) {
        const result = await supervisor.activate(context, input);
        fixture.markTargetRunning();
        /*
         * The fixture has served nothing before, so its record names no predecessor. Activation
         * admission compares the record with what serves, so the predecessor is named once it
         * has passed: from here on the record reads as that of a release that replaced one.
         */
        await writeReleaseMetadata(layout, {
          ...(await readReleaseMetadata(layout)),
          previousSha: PREDECESSOR,
        });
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
  const backups = path.join(layout.stateRoot, 'backups');
  const attempt = async () =>
    ReleaseAttemptSchema.parse(
      JSON.parse(await Bun.file(createReleaseLayout(options).attemptReportPath).text()),
    );
  return {
    fixture,
    options,
    backups,
    attempt,
    files: async () => (await readdir(backups)).sort(),
  };
}

const published = (sha: string) => [`${sha}.dump`, `${sha}.dump.json`];

describe('a verified release gives back the backups no rollback reaches', () => {
  test('the older backup goes with its record; the release and its predecessor keep theirs', async () => {
    const release = await releaseWithBackups();
    const sha = release.fixture.sha;
    // Control: three published backups before the release.
    expect(await release.files()).toEqual(
      [...published(OLDER), ...published(PREDECESSOR), ...published(sha)].sort(),
    );
    const lines = await consoleOf(() => runRelease(release.options));
    const attempt = await release.attempt();
    expect(attempt.status).toBe('verified');
    expect(await release.files()).toEqual(
      [...published(PREDECESSOR), ...published(sha)].sort(),
    );
    expect(attempt.database.maintenance?.backupRetention).toEqual({
      kept: [PREDECESSOR, sha].sort(),
      removed: [OLDER],
      failures: [],
    });
    expect(
      lines.some((line) => line.includes(`database backup of ${OLDER.slice(0, 12)}`)),
    ).toBeTrue();
    expect(
      lines.some((line) => line.includes('⚠ database backup retention')),
    ).toBeFalse();
  });

  test('a backup that cannot be removed is said, recorded, and the release still verifies', async () => {
    const release = await releaseWithBackups();
    const stuck = path.join(release.backups, `${OLDER}.dump`);
    await rm(stuck);
    await mkdir(path.join(stuck, 'held'), { recursive: true });
    const lines = await consoleOf(() => runRelease(release.options));
    const attempt = await release.attempt();
    expect(attempt.status).toBe('verified');
    const retention = attempt.database.maintenance?.backupRetention;
    expect(retention?.removed).toEqual([]);
    expect(retention?.failures.map((failure) => failure.sha)).toEqual([OLDER]);
    const warning = lines.find((line) => line.includes('⚠ database backup retention'));
    expect(warning).toContain(`the backup of ${OLDER.slice(0, 12)} stays`);
    expect(await release.files()).toContain(`${OLDER}.dump.json`);
  });

  test('a retention that throws is said, recorded as a failure of the pass, and fails nothing', async () => {
    const release = await releaseWithBackups();
    const options = ReleaseOptionsSchema.parse({
      ...release.options,
      project: boundReleaseProject({
        ...release.options.project,
        database: retaining(release.options, async () => {
          throw new Error('backup volume is read-only');
        }),
      }),
    });
    const before = await release.files();
    const lines = await consoleOf(() => runRelease(options));
    const attempt = await release.attempt();
    expect(attempt.status).toBe('verified');
    expect(attempt.database.maintenance?.backupRetention?.failures).toEqual([
      { sha: null, reason: expect.stringContaining('backup volume is read-only') },
    ]);
    expect(
      lines.some(
        (line) =>
          line.includes('⚠ database backup retention: no backup was removed') &&
          line.includes('backup volume is read-only'),
      ),
    ).toBeTrue();
    expect(await release.files()).toEqual(before);
  });

  test('a release whose window is not closed keeps its backup; a closed one does not', async () => {
    const release = await releaseWithBackups();
    await consoleOf(() => runRelease(release.options));
    const own = maintenancePath(release.options);
    const open = '3'.repeat(40);
    const record = path.join(path.dirname(own), `${open}.json`);
    const evidence = DatabaseMaintenanceEvidenceSchema.parse(
      JSON.parse(await Bun.file(own).text()),
    );
    const statuses: [DatabaseMaintenanceEvidence['status'], boolean][] = [
      ['backup-verified', true],
      ['migrated', true],
      ['manual-required', true],
      ['exited', false],
      ['recovered', false],
    ];
    for (const [status, kept] of statuses) {
      await writeFile(record, JSON.stringify({ ...evidence, status }));
      expect((await backupRetentionShas(release.options)).includes(open)).toBe(kept);
    }
    // A record nobody can read is not proven closed.
    await writeFile(record, '{');
    expect(await backupRetentionShas(release.options)).toContain(open);
    await copyFile(own, record);
    expect(await backupRetentionShas(release.options)).toEqual(
      [PREDECESSOR, release.fixture.sha].sort(),
    );
  });
});
