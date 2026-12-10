import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ReleaseCommandSchema } from '../src/contract/command-schema.ts';
import { DatabaseMutationEvidenceSchema } from '../src/engine/database-evidence-schema.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { migrateRelease } from '../src/engine/stages/migrate.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

describe('database mutation evidence', () => {
  test('keeps an empty migration run non-mutating', async () => {
    const fixture = await createReleaseFixture();
    await prepareRelease(fixture.options);

    expect(await migrateRelease(fixture.options, {})).toEqual({
      mode: 'executed',
      strategy: 'online',
      pendingDetected: false,
      pendingFingerprint: null,
      restorePoint: null,
      migrationsApplied: false,
      migrations: { status: 'none', count: 0, names: [] },
      safety: [],
      maintenance: null,
      transition: {
        strategy: 'online',
        pendingMigrations: [],
        pendingFingerprint: null,
        safety: [],
        maintenanceCapabilityId: null,
        processes: [],
      },
      mutationPossible: false,
    });
  });

  test('proves an applied pending fingerprint by inspect-apply-inspect', async () => {
    const fixture = await createReleaseFixture();
    let inspections = 0;
    const project = boundReleaseProject({
      ...fixture.project,
      database: {
        adapter: {
          id: 'observable-database',
          safetyPolicy: () => ({
            migrationsRoot: 'migrations',
            migrationFile: 'migration.sql',
            unsafeSqlPattern: 'DROP TABLE',
            reviewedMigrations: [],
          }),
          async inspect() {
            inspections += 1;
            return inspections === 1
              ? { ready: false, pending: ['001_initial'], details: 'pending' }
              : { ready: true, pending: [], details: 'ready' };
          },
          async assertSafe() {
            return [];
          },
        },
        migrate: {
          executable: 'bun',
          args: ['-e', "console.log('applied')"],
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
    });
    await prepareRelease(options);

    const evidence = await migrateRelease(options, {});
    expect(evidence.pendingDetected).toBeTrue();
    expect(evidence.pendingFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(evidence.migrationsApplied).toBeTrue();
    expect(evidence.migrations).toEqual({
      status: 'applied',
      count: 1,
      names: ['001_initial'],
    });
    expect(evidence.mutationPossible).toBeFalse();
  });

  test('fails closed when post-apply inspection is unavailable', async () => {
    const fixture = await createReleaseFixture();
    let inspections = 0;
    const project = boundReleaseProject({
      ...fixture.project,
      database: {
        adapter: {
          id: 'uncertain-database',
          safetyPolicy: () => ({
            migrationsRoot: 'migrations',
            migrationFile: 'migration.sql',
            unsafeSqlPattern: 'DROP TABLE',
            reviewedMigrations: [],
          }),
          async inspect() {
            inspections += 1;
            if (inspections > 1) throw new Error('database unavailable');
            return {
              ready: false,
              pending: ['001_initial'],
              details: 'pending',
            };
          },
          async assertSafe() {
            return [];
          },
        },
        migrate: {
          executable: 'bun',
          args: ['-e', "console.log('possibly applied')"],
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
    });
    await prepareRelease(options);

    await expect(migrateRelease(options, {})).rejects.toThrow(
      'Migration outcome is unknown; database mutation is possible',
    );
  });

  test('reads evidence written before ordering and safety existed', () => {
    const historical = DatabaseMutationEvidenceSchema.parse({
      mode: 'executed',
      stageEntered: true,
      pendingDetected: false,
      pendingFingerprint: null,
      restorePoint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    });
    expect(historical.ordering).toBe('build-before-migrate');
    expect(historical.safety).toBeNull();
    expect(historical.strategy).toBe('legacy');
    expect(historical.maintenance).toBeNull();
    expect(historical.transition).toBeNull();
  });
});

/*
 * The engine owns the only moment data is at irreversible risk and the place a
 * snapshot belongs; it does not own the how, because it cannot know whether the
 * database is Postgres or something else. A consumer that built this outside
 * the release had a snapshot taken by a timer — six hours old and an instant
 * before `ALTER TABLE` cost the same and protect differently.
 */
describe('the restore point before an irreversible migration', () => {
  test('the contract declares it with the same shape as every other command', () => {
    const parsed = ReleaseCommandSchema.safeParse({
      executable: 'bun',
      args: ['scripts/snapshot.ts'],
    });
    expect(parsed.success).toBe(true);
  });

  /**
   * A database whose every migration run starts with one pending migration and ends ready,
   * so each run takes a restore point. The migration command records what the restore-point
   * directory held at the moment it ran, which is how "before" is observed rather than read.
   */
  const pendingBeforeEveryRun = (input: {
    pending: boolean;
    restorePoint?: { executable: string; args: string[] } | undefined;
    retainedReleases?: number;
    fixture: Awaited<ReturnType<typeof createReleaseFixture>>;
  }) => {
    const layout = createReleaseLayout(input.fixture.options);
    const points = path.join(layout.stateRoot, 'restore-points');
    const observed = path.join(input.fixture.root, 'seen-by-migration.json');
    let inspections = 0;
    const options = ReleaseOptionsSchema.parse({
      ...input.fixture.options,
      project: boundReleaseProject({
        ...input.fixture.project,
        ...(input.restorePoint ? { restorePoint: input.restorePoint } : {}),
        database: {
          adapter: {
            id: 'snapshot-database',
            safetyPolicy: () => ({
              migrationsRoot: 'migrations',
              migrationFile: 'migration.sql',
              unsafeSqlPattern: 'DROP TABLE',
              reviewedMigrations: [],
            }),
            async inspect() {
              inspections += 1;
              return input.pending && inspections % 2 === 1
                ? { ready: false, pending: ['001_initial'], details: 'pending' }
                : { ready: true, pending: [], details: 'ready' };
            },
            async assertSafe() {
              return [];
            },
          },
          migrate: {
            executable: 'bun',
            args: [
              '-e',
              `import { readdirSync } from 'node:fs'; const seen = (() => { try { return readdirSync(${JSON.stringify(points)}).filter((name) => name.endsWith('.restore-point')); } catch { return []; } })(); await Bun.write(${JSON.stringify(observed)}, JSON.stringify(seen));`,
            ],
          },
        },
      }),
    });
    const restorePointsOnDisk = async (): Promise<string[]> =>
      (await readdir(points).catch(() => []))
        .filter((name) => name.endsWith('.restore-point'))
        .sort();
    return { options, observed, restorePointsOnDisk };
  };

  const snapshotCommand = {
    executable: 'bun',
    args: ['-e', "await Bun.write(Bun.env.DEVKIT_RESTORE_POINT ?? '', 'snapshot');"],
  };

  test('it is taken before the migration, and its path reaches the receipt', async () => {
    const fixture = await createReleaseFixture();
    const { options, observed, restorePointsOnDisk } = pendingBeforeEveryRun({
      pending: true,
      restorePoint: snapshotCommand,
      fixture,
    });
    await prepareRelease(options);

    const evidence = await migrateRelease(options, {});

    const onDisk = await restorePointsOnDisk();
    expect(onDisk).toHaveLength(1);
    /* What the migration saw when it ran: the snapshot was already there. */
    expect(JSON.parse(await readFile(observed, 'utf8'))).toEqual(onDisk);
    expect(evidence.restorePoint).toEndWith(onDisk[0] ?? '');
    expect(
      DatabaseMutationEvidenceSchema.parse({
        mode: 'executed',
        stageEntered: true,
        pendingDetected: true,
        pendingFingerprint: null,
        restorePoint: evidence.restorePoint,
        migrationsApplied: true,
        seedExecuted: false,
        mutationPossible: false,
      }).restorePoint,
    ).toBe(evidence.restorePoint);
  });

  /*
   * A command that exits zero and writes nothing is the failure a restore point exists to
   * survive. The release stops where nothing has changed yet: the migration never runs.
   */
  const silentCommands: Array<{ name: string; args: string[] }> = [
    { name: 'writes nothing', args: ['-e', ''] },
    {
      name: 'writes an empty file',
      args: ['-e', "await Bun.write(Bun.env.DEVKIT_RESTORE_POINT ?? '', '');"],
    },
  ];
  test.each(silentCommands)(
    'a restore point command that $name stops the release before the migration',
    async ({ args }) => {
      const fixture = await createReleaseFixture();
      const { options, observed } = pendingBeforeEveryRun({
        pending: true,
        restorePoint: { executable: 'bun', args },
        fixture,
      });
      await prepareRelease(options);

      await expect(migrateRelease(options, {})).rejects.toThrow(
        'where nothing has changed yet',
      );
      expect(await Bun.file(observed).exists()).toBeFalse();
    },
  );

  test('nothing is taken when nothing is pending', async () => {
    const fixture = await createReleaseFixture();
    const { options, restorePointsOnDisk } = pendingBeforeEveryRun({
      pending: false,
      restorePoint: snapshotCommand,
      fixture,
    });
    await prepareRelease(options);

    const evidence = await migrateRelease(options, {});

    expect(evidence.restorePoint).toBeNull();
    expect(await restorePointsOnDisk()).toEqual([]);
  });

  test('restore points are bounded by the retention the project already declares', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const { options, restorePointsOnDisk } = pendingBeforeEveryRun({
      pending: true,
      restorePoint: snapshotCommand,
      fixture,
    });
    await prepareRelease(options);

    const taken: string[] = [];
    for (let run = 0; run < 4; run += 1) {
      /* Named by the clock, so two runs in one millisecond would name one file. */
      // sleeps: a restore point is named by the clock, so two runs in one millisecond would share a name.
      await Bun.sleep(5);
      const evidence = await migrateRelease(options, {});
      if (evidence.restorePoint) taken.push(path.basename(evidence.restorePoint));
    }

    expect(taken).toHaveLength(4);
    /* The two newest survive; the older two were pruned. */
    expect(await restorePointsOnDisk()).toEqual(taken.slice(-2).sort());
  });

  test('records migration-outcome-unknown instead of stage-not-entered when migrateRelease throws an ordinary Error', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      database: {
        adapter: {
          id: 'stuck-pending-database',
          safetyPolicy: () => ({
            migrationsRoot: 'migrations',
            migrationFile: 'migration.sql',
            unsafeSqlPattern: 'DROP TABLE',
            reviewedMigrations: [],
          }),
          async inspect() {
            return { ready: false, pending: ['001_stuck'], details: 'still pending' };
          },
          async assertSafe() {
            return [];
          },
        },
        migrate: {
          executable: 'bun',
          args: ['-e', "console.log('ran migrate')"],
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      invocationId: '20000000-0000-4000-8000-000000000099',
      project,
    });
    await expect(runRelease(options)).rejects.toThrow('Migrations remain pending');
    const layout = createReleaseLayout(options);
    const files = (await readdir(layout.attemptsRoot)).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    const latestFile = files.sort().at(-1);
    if (!latestFile) throw new Error('expected recorded attempt file');
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(path.join(layout.attemptsRoot, latestFile), 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('migrate');
    expect(attempt.database?.migrations).toEqual({
      status: 'not-measured',
      reason: 'migration-outcome-unknown',
    });
    const lifecycle = projectLifecycleEventFromAttempt(attempt);
    expect(lifecycle?.payload.migrations).toEqual({
      status: 'not-measured',
      reason: 'migration-outcome-unknown',
    });
  });
});
