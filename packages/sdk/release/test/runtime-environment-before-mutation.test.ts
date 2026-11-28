import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineReleaseProject } from '../src/contract/project.ts';
import { prepareDatabaseMaintenance } from '../src/engine/database-maintenance.ts';
import { maintenancePath } from '../src/engine/database-maintenance-state.ts';
import { createDatabaseTransitionPlan } from '../src/engine/database-transition.ts';
import {
  createReleaseLayout,
  ensureReleaseDirectories,
  pathExists,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { readReleasePrivateEnvironment } from '../src/engine/release-binding.ts';
import { mutateReleaseContent } from '../src/engine/stages/content.ts';
import { migrateRelease } from '../src/engine/stages/migrate.ts';
import { preflightRelease } from '../src/engine/stages/preflight.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { seedInitialRelease } from '../src/engine/stages/seed.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

for (const invalid of ['missing', 'mode0644', 'directory']) {
  test(`a ${invalid} private file is refused by the one reader of it`, async () => {
    const fixture = await createReleaseFixture();
    if (invalid === 'mode0644') await chmod(fixture.environmentFile, 0o644);
    else {
      await rm(fixture.environmentFile);
      if (invalid === 'directory') await mkdir(fixture.environmentFile);
    }
    const reason =
      invalid === 'missing' ? 'ENOENT' : invalid === 'directory' ? 'not a file' : '0600';

    await expect(readReleasePrivateEnvironment(fixture.options)).rejects.toThrow(reason);
  });
}

test('a private file that sets an engine-reserved name is refused', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(fixture.environmentFile, 'DEVKIT_APPLICATION_ACTIVATION_CONTEXT={}\n');

  await expect(readReleasePrivateEnvironment(fixture.options)).rejects.toThrow(
    'Production environment sets a name the engine reserves: DEVKIT_APPLICATION_ACTIVATION_CONTEXT',
  );
});

for (const invalid of ['mode0644', 'directory']) {
  test(`a release with a ${invalid} private file stops before database inspection or mutation markers`, async () => {
    const fixture = await createReleaseFixture();
    const database = fixture.project.database;
    if (!database) throw new Error('the fixture declares a database');
    let inspections = 0;
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: defineReleaseProject({
        ...fixture.project,
        buildMode: 'portable-artifact',
        database: {
          ...database,
          adapter: {
            ...database.adapter,
            async inspect() {
              inspections += 1;
              return { ready: false, pending: ['001_initial'], details: 'pending' };
            },
          },
          async inspectSeed() {
            inspections += 1;
            return 'absent';
          },
        },
      }),
    });
    const layout = createReleaseLayout(options);
    if (invalid === 'mode0644') await chmod(fixture.environmentFile, 0o644);
    else {
      await rm(fixture.environmentFile);
      await mkdir(fixture.environmentFile);
    }

    await expect(runRelease(options)).rejects.toThrow(
      invalid === 'directory' ? 'not a file' : '0600',
    );

    expect(inspections).toBe(0);
    expect(await pathExists(layout.bootstrapSeedMarkerPath)).toBeFalse();
    expect(await pathExists(maintenancePath(options))).toBeFalse();
    expect(await pathExists(path.join(layout.stateRoot, 'restore-points'))).toBeFalse();
  });
}

test('a run reads the private file once: a preflight that rotates it does not move the migration', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(fixture.environmentFile, 'FIXTURE_RUNTIME_SNAPSHOT=original\n');
  const database = fixture.project.database;
  if (!database) throw new Error('the fixture declares a database');
  const observed = path.join(fixture.root, 'run-migration-snapshot');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: defineReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      commands: {
        ...fixture.project.commands,
        preflight: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(fixture.environmentFile)}, 'FIXTURE_RUNTIME_SNAPSHOT=rotated\\n');`,
          ],
        },
      },
      database: {
        ...database,
        migrate: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(observed)}, process.env.FIXTURE_RUNTIME_SNAPSHOT ?? 'missing');`,
          ],
        },
      },
    }),
  });

  await runRelease(options);

  expect(await readFile(fixture.environmentFile, 'utf8')).toBe(
    'FIXTURE_RUNTIME_SNAPSHOT=rotated\n',
  );
  expect(await readFile(observed, 'utf8')).toBe('original');
}, 60_000);

test('seed inspection and command use one runtime environment snapshot', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(fixture.environmentFile, 'FIXTURE_RUNTIME_SNAPSHOT=original\n');
  const database = fixture.project.database;
  if (!database) throw new Error('the fixture declares a database');
  const observed = path.join(fixture.root, 'seed-snapshot');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: defineReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      database: {
        ...database,
        async inspectSeed(context) {
          expect(context.environment.FIXTURE_RUNTIME_SNAPSHOT).toBe('original');
          await writeFile(fixture.environmentFile, 'FIXTURE_RUNTIME_SNAPSHOT=replaced\n');
          return 'absent';
        },
        seed: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(observed)}, process.env.FIXTURE_RUNTIME_SNAPSHOT ?? 'missing');`,
          ],
        },
      },
    }),
  });
  const layout = createReleaseLayout(options);
  await ensureReleaseDirectories(layout);
  await mkdir(layout.releaseRoot, { recursive: true });

  expect(
    await seedInitialRelease(options, await readReleasePrivateEnvironment(options)),
  ).toBeTrue();
  expect(await readFile(observed, 'utf8')).toBe('original');
});

test('migration inspection and command use one runtime environment snapshot', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(fixture.environmentFile, 'FIXTURE_RUNTIME_SNAPSHOT=original\n');
  const database = fixture.project.database;
  if (!database) throw new Error('the fixture declares a database');
  const observed = path.join(fixture.root, 'migration-snapshot');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: defineReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          async inspect(context) {
            expect(context.environment.FIXTURE_RUNTIME_SNAPSHOT).toBe('original');
            await writeFile(
              fixture.environmentFile,
              'FIXTURE_RUNTIME_SNAPSHOT=replaced\n',
            );
            return { ready: true, pending: [], details: 'ready' };
          },
        },
        migrate: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(observed)}, process.env.FIXTURE_RUNTIME_SNAPSHOT ?? 'missing');`,
          ],
        },
      },
    }),
  });
  await mkdir(createReleaseLayout(options).releaseRoot, { recursive: true });

  await migrateRelease(
    options,
    await readReleasePrivateEnvironment(options),
    createDatabaseTransitionPlan(options, [], []),
  );

  expect(await readFile(observed, 'utf8')).toBe('original');
});

test('runtime content inspection, backup and apply receive private values and issued bindings', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(
    fixture.environmentFile,
    'DATABASE_URL=postgres:///file_fixture\nFIXTURE_RUNTIME_PRIVATE=private-fixture\n',
  );
  let applied = false;
  const seen: Readonly<Record<string, string>>[] = [];
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    nodeIssuedDatabase: { DATABASE_URL: 'postgres:///issued_fixture' },
    plan: { ...fixture.options.plan, contentActions: ['runtime-content'] },
    project: defineReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      environmentNames: { database: ['DATABASE_URL'] },
      buildInputs: [
        {
          id: 'content-state',
          components: ['fixture'],
          fingerprint: async () => 'b'.repeat(64),
        },
      ],
      content: {
        id: 'runtime-content',
        components: ['fixture'],
        buildInputProviderIds: ['content-state'],
        overwriteScopes: [],
        async inspect(context) {
          seen.push(context.environment);
          return {
            desiredFingerprint: 'b'.repeat(64),
            currentFingerprint: (applied ? 'b' : 'a').repeat(64),
            changes: applied ? [] : ['update'],
            requiredOverwriteScopes: [],
          };
        },
        async backup(context) {
          seen.push(context.environment);
          return { id: 'content-backup', digest: 'a'.repeat(64) };
        },
        async apply(context) {
          seen.push(context.environment);
          applied = true;
        },
      },
    }),
  });

  expect(
    (await mutateReleaseContent(options, await readReleasePrivateEnvironment(options)))
      ?.mutationApplied,
  ).toBeTrue();

  expect(seen).toHaveLength(4);
  for (const environment of seen) {
    expect(environment.DATABASE_URL).toBe('postgres:///issued_fixture');
    expect(environment.FIXTURE_RUNTIME_PRIVATE).toBe('private-fixture');
    expect(environment.DEVKIT_RELEASE_SHA).toBe(fixture.sha);
  }
});

test('maintenance backup and migration keep the inspected database when the private file rotates', async () => {
  const fixture = await maintenanceFixture({});
  await writeFile(fixture.environmentFile, 'DATABASE_URL=postgres:///snapshot_a\n');
  const database = fixture.options.project.database;
  const maintenance = database?.maintenance;
  const migrationScript = database?.migrate.args[1];
  if (!database || !maintenance || !migrationScript)
    throw new Error('the maintenance fixture declares a command and maintenance');
  const observed = path.join(fixture.root, 'maintenance-migration-database');
  const seen: (string | undefined)[] = [];
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: defineReleaseProject({
      ...fixture.options.project,
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          async inspect(context) {
            seen.push(context.environment.DATABASE_URL);
            await writeFile(
              fixture.environmentFile,
              'DATABASE_URL=postgres:///snapshot_b\n',
            );
            return database.adapter.inspect(context);
          },
        },
        maintenance: {
          ...maintenance,
          async backup(context) {
            expect(context.environment.DATABASE_URL).toBe('postgres:///snapshot_a');
            seen.push(context.environment.DATABASE_URL);
            return maintenance.backup(context);
          },
          async verifyBackup(context, backup) {
            seen.push(context.environment.DATABASE_URL);
            return maintenance.verifyBackup(context, backup);
          },
        },
        migrate: {
          executable: 'bun',
          args: [
            '-e',
            `${migrationScript}\nawait Bun.write(${JSON.stringify(observed)}, process.env.DATABASE_URL ?? 'missing');`,
          ],
        },
      },
    }),
  });

  const result = await migrateRelease(
    options,
    await readReleasePrivateEnvironment(options),
  );

  expect(result.maintenance?.status).toBe('migrated');
  expect([...new Set(seen)]).toEqual(['postgres:///snapshot_a']);
  expect(await readFile(observed, 'utf8')).toBe('postgres:///snapshot_a');
});

test('an adapter cannot replace the database environment before migration', async () => {
  const fixture = await createReleaseFixture();
  const database = fixture.project.database;
  if (!database) throw new Error('the fixture declares a database');
  const ran = path.join(fixture.root, 'migration-ran');
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: defineReleaseProject({
      ...fixture.project,
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          async inspect(context) {
            expect(Object.isFrozen(context)).toBeTrue();
            expect(Object.isFrozen(context.environment)).toBeTrue();
            context.environment = { DATABASE_URL: 'postgres:///inspection_only' };
            return { ready: true, pending: [], details: 'ready' };
          },
        },
        migrate: {
          executable: 'bun',
          args: ['-e', `await Bun.write(${JSON.stringify(ran)}, 'ran')`],
        },
      },
    }),
  });
  await mkdir(createReleaseLayout(options).releaseRoot, { recursive: true });

  await expect(
    migrateRelease(options, await readReleasePrivateEnvironment(options)),
  ).rejects.toBeInstanceOf(TypeError);

  expect(await pathExists(ran)).toBeFalse();
  expect(await pathExists(maintenancePath(options))).toBeFalse();
});

test('standalone maintenance pins a copy of a supplied private snapshot before callbacks', async () => {
  const fixture = await maintenanceFixture({});
  const database = fixture.options.project.database;
  const maintenance = database?.maintenance;
  if (!database || !maintenance) throw new Error('the fixture declares maintenance');
  const environment = { DATABASE_URL: 'postgres:///supplied_snapshot' };
  const seen: (string | undefined)[] = [];
  const writes: boolean[] = [];
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: defineReleaseProject({
      ...fixture.options.project,
      database: {
        ...database,
        maintenance: {
          ...maintenance,
          async inspect(context) {
            seen.push(context.environment.DATABASE_URL);
            environment.DATABASE_URL = 'postgres:///caller_changed';
            writes.push(
              Reflect.set(
                context.environment,
                'DATABASE_URL',
                'postgres:///callback_changed',
              ),
            );
            return maintenance.inspect(context);
          },
          async backup(context) {
            seen.push(context.environment.DATABASE_URL);
            return maintenance.backup(context);
          },
          async verifyBackup(context, backup) {
            seen.push(context.environment.DATABASE_URL);
            return maintenance.verifyBackup(context, backup);
          },
        },
      },
    }),
  });

  const result = await prepareDatabaseMaintenance({
    options,
    privateEnvironment: environment,
    pendingMigrations: ['001_contract'],
    compatibility: [
      {
        migration: '001_contract',
        basis: 'compatibility-verdict',
        reason: 'The fixture needs maintenance for this migration.',
        compatibility: 'maintenance-required',
        sha256: 'a'.repeat(64),
      },
    ],
  });

  expect(result.status).toBe('backup-verified');
  expect(environment.DATABASE_URL).toBe('postgres:///caller_changed');
  expect([...new Set(seen)]).toEqual(['postgres:///supplied_snapshot']);
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.every((written) => !written)).toBeTrue();
});

test('preflight command, database planning and probes use one runtime environment snapshot', async () => {
  const fixture = await createReleaseFixture();
  await writeFile(
    fixture.environmentFile,
    'DATABASE_URL=postgres:///preflight_original\n',
  );
  const database = fixture.project.database;
  if (!database) throw new Error('the fixture declares a database');
  const seen: (string | undefined)[] = [];
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    plan: { ...fixture.options.plan, probes: ['preflight-snapshot'] },
    project: defineReleaseProject({
      ...fixture.project,
      buildMode: 'portable-artifact',
      commands: {
        ...fixture.project.commands,
        preflight: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(fixture.environmentFile)}, 'DATABASE_URL=' + process.env.DATABASE_URL + '_replaced\\n');`,
          ],
        },
      },
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          async inspect(context) {
            seen.push(context.environment.DATABASE_URL);
            return { ready: true, pending: [], details: 'ready' };
          },
          async assertSafe(context) {
            seen.push(context.environment.DATABASE_URL);
            return [];
          },
        },
      },
      probes: [
        {
          id: 'preflight-snapshot',
          phase: 'pre-activation',
          async verify(context) {
            seen.push(context.environment.DATABASE_URL);
          },
        },
      ],
    }),
  });
  await prepareRelease(options);
  seen.length = 0;

  await preflightRelease(options, await readReleasePrivateEnvironment(options));

  expect(seen).toHaveLength(3);
  expect([...new Set(seen)]).toEqual(['postgres:///preflight_original']);
});
