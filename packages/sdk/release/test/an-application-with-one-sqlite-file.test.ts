import { describe, expect, test } from 'bun:test';
import { chown, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { changeSqliteDatabase } from '../../src/sqlite/database-file.ts';
import {
  applySqliteMigrations,
  readSqliteMigrations,
} from '../../src/sqlite/migrations.ts';
import { createSqliteMigrationAdapter } from '../src/adapters/sqlite-migrations.ts';
import { type SqliteDatabase, SqliteDatabaseSchema } from '../src/app/app-schemas.ts';
import { bunApi, defineApp, sqlite } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import {
  getReleaseEnvironment,
  getReleaseProcessBindingEnvironment,
} from '../src/contract/environment.ts';
import { devStandFromApp } from '../src/dev-stand/from-app.ts';
import {
  applicationStateDirectories,
  giveApplicationItsState,
} from '../src/engine/application-state-owner.ts';
import { bindTestNodeFacts } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();

/** A small application: one package, one server, one file of data. */
async function application() {
  const root = await tempRoot('small-app-');
  await writeFile(path.join(root, 'bun.lock'), '{}\n');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'notes',
      version: '1.0.0',
      private: true,
      scripts: { build: 'true', check: 'true', test: 'true', dev: 'bun src/index.ts' },
    }),
  );
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { project: 'notes', repositoryId: 'example/notes' },
    }),
  );
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/index.ts'), 'export {};\n');
  return root;
}

const notes = (migrate: Parameters<typeof sqlite>[0] = {}) =>
  defineApp({
    id: 'notes',
    roles: { api: bunApi({ dir: '.' }) },
    migrate: sqlite(migrate),
  });

const binding = {
  sha: 'a'.repeat(40),
  releaseRoot: '/srv/notes/releases/one',
  stateRoot: '/srv/notes/state',
};

describe('the release of an application with one SQLite file', () => {
  test('that makes its own tables: tells it the file, keeps it, and copies it every time', async () => {
    const release = await expandApp(notes(), await application());
    const { componentGraph } = release;
    const project = bindTestNodeFacts(release.project);
    const [api] = project.processes;
    if (api === undefined) throw new Error('no process');
    expect(getReleaseEnvironment(project, binding)).toMatchObject({
      DATABASE_PATH: '/srv/notes/state/data/app.sqlite',
    });
    expect(getReleaseProcessBindingEnvironment(project, api.name, binding)).toMatchObject(
      { DATABASE_PATH: '/srv/notes/state/data/app.sqlite' },
    );
    expect(project.stateDirectories).toContain('data');
    expect(applicationStateDirectories(project)).toEqual(['data']);
    expect(project.restorePoint?.args).toEqual([
      'x',
      '--no-install',
      'devkit',
      'sqlite',
      'copy',
      '--env',
      'DATABASE_PATH',
    ]);
    expect(project.database).toMatchObject({ appliedByApplication: true });
    expect(project.database?.adapter.safetyPolicy()).toBeNull();
    expect(componentGraph.databaseInputs).toEqual(['**']);
  });

  test('with migrations of its own: DevKit applies them, and only they are database work', async () => {
    const { project, componentGraph } = await expandApp(
      notes({ dir: 'migrations', file: 'store/notes.sqlite', env: 'NOTES_FILE' }),
      await application(),
    );
    expect(getReleaseEnvironment(project, binding)).toMatchObject({
      NOTES_FILE: '/srv/notes/state/store/notes.sqlite',
    });
    expect(project.stateDirectories).toContain('store');
    expect(project.database?.appliedByApplication).toBeUndefined();
    expect(project.database?.migrate.args?.slice(3)).toEqual([
      'sqlite',
      'migrate',
      '--dir',
      'migrations',
      '--env',
      'NOTES_FILE',
    ]);
    expect(project.database?.adapter.safetyPolicy()).toMatchObject({
      migrationsRoot: 'migrations',
      migrationFile: 'migration.sql',
    });
    expect(componentGraph.databaseInputs).toEqual(['migrations/**']);
  });

  test('refuses a file beside the other state, where SQLite could not write its own files', () => {
    expect(
      SqliteDatabaseSchema.safeParse({ kind: 'sqlite', file: 'app.sqlite' }).success,
    ).toBe(false);
  });
});

describe('the judgement of pending SQLite migrations', () => {
  const node = async (migrations: Readonly<Record<string, string>>) => {
    const root = await tempRoot('sqlite-release-');
    for (const [name, sql] of Object.entries(migrations)) {
      await mkdir(path.join(root, 'migrations', name), { recursive: true });
      await writeFile(path.join(root, 'migrations', name, 'migration.sql'), sql);
    }
    const context = {
      releaseRoot: root,
      environment: { DATABASE_PATH: path.join(root, 'state/data/app.sqlite') },
    };
    return { root, context };
  };
  const adapter = (reviewed: SqliteDatabase['reviewed'] = []) =>
    createSqliteMigrationAdapter({
      databasePathEnv: 'DATABASE_PATH',
      migrationsRoot: 'migrations',
      reviewed,
    });

  test('names what the file does not have, and a file that is not there has none', async () => {
    const { root, context } = await node({
      '0001_note': 'CREATE TABLE note (id INTEGER);',
    });
    const before = await adapter().inspect(context);
    expect(before).toMatchObject({ ready: false, pending: ['0001_note'] });
    await expect(adapter().assertSafe(context, before)).resolves.toMatchObject([
      { migration: '0001_note', basis: 'sql-scan' },
    ]);
    const migrations = await readSqliteMigrations(path.join(root, 'migrations'));
    await changeSqliteDatabase(context.environment.DATABASE_PATH, (database) =>
      applySqliteMigrations(database, migrations),
    );
    expect(await adapter().inspect(context)).toMatchObject({ ready: true, pending: [] });
  });

  test('stops a migration that takes data away until a person has read its bytes', async () => {
    const { root, context } = await node({ '0001_drop': 'DROP TABLE note;' });
    const status = await adapter().inspect(context);
    await expect(adapter().assertSafe(context, status)).rejects.toThrow('0001_drop');
    const [migration] = await readSqliteMigrations(path.join(root, 'migrations'));
    if (migration === undefined) throw new Error('no migration');
    const reviewed = [
      { migration: '0001_drop', sha256: migration.sha256, reason: 'The table is empty.' },
    ];
    await expect(adapter(reviewed).assertSafe(context, status)).resolves.toMatchObject([
      { migration: '0001_drop', reason: 'The table is empty.' },
    ]);
  });
});

describe('the state directory of an application', () => {
  test('is given to the account its unit runs as, while nobody has put anything there', async () => {
    const release = await expandApp(notes(), await application());
    const project = bindTestNodeFacts(release.project);
    const { runtimeBindings } = project.processSupervisor;
    if (runtimeBindings?.kind !== 'systemd') throw new Error('not a systemd project');
    const accounts = Object.values(runtimeBindings.processes).map(
      ({ boot }) => boot?.user,
    );
    expect(accounts).toEqual(['notes']);
    const stateRoot = await tempRoot('small-app-state-');
    await mkdir(path.join(stateRoot, 'data'));
    const uid = (await stat(path.join(stateRoot, 'data'))).uid;
    const given: [string, number, number][] = [];
    const give = (over: Partial<Parameters<typeof giveApplicationItsState>[0]> = {}) =>
      giveApplicationItsState({
        project,
        layout: { stateRoot },
        geteuid: () => uid,
        resolveOwner: async () => ({ uid: 4242, gid: 4243 }),
        chown: async (...args) => void given.push(args),
        ...over,
      });
    if (uid !== 0) {
      await give();
      expect(given).toEqual([]);
      return;
    }
    await give();
    expect(given).toEqual([[path.join(stateRoot, 'data'), 4242, 4243]]);
    await chown(path.join(stateRoot, 'data'), 4242, 4243);
    await give();
    await chown(path.join(stateRoot, 'data'), 0, 0);
    await writeFile(path.join(stateRoot, 'data', 'kept'), '');
    await give();
    expect(given).toHaveLength(1);
  });
});

describe('the stand of an application with one SQLite file', () => {
  const stand = async (app: ReturnType<typeof defineApp>, projectRoot: string) =>
    await devStandFromApp({
      candidate: app,
      projectRoot,
      platform: 'linux',
      policyDir: await tempRoot('small-app-policy-'),
      stateRoot: await tempRoot('small-app-stand-'),
      persistReservations: false,
    });

  test('prepares the file of this checkout before its role starts, and tells the role of it', async () => {
    const root = await application();
    const { declaration } = await stand(notes({ dir: 'migrations' }), root);
    const file = path.join(root, '.data/app.sqlite');
    const [prepare, api] = declaration.roles;
    expect(prepare).toMatchObject({
      id: 'sqlite-prepare',
      environment: { DATABASE_PATH: file },
      command: {
        executable: 'bun',
        args: [
          'x',
          '--no-install',
          'devkit',
          'sqlite',
          'prepare',
          '--dir',
          'migrations',
          '--env',
          'DATABASE_PATH',
        ],
      },
    });
    expect(prepare?.job).toBeDefined();
    expect(api).toMatchObject({
      id: 'api',
      dependsOn: [{ role: 'sqlite-prepare' }],
      environment: { DATABASE_PATH: file },
    });
  });

  test('keeps the file the project names itself', async () => {
    const root = await application();
    const { declaration } = await stand(
      defineApp({
        id: 'notes',
        roles: {
          api: bunApi({ dir: '.' }),
        },
        env: { plain: { DATABASE_PATH: '/var/lib/notes/own.sqlite' } },
        migrate: sqlite(),
      }),
      root,
    );
    expect(
      declaration.roles.map(({ environment }) => environment?.DATABASE_PATH),
    ).toEqual(['/var/lib/notes/own.sqlite', '/var/lib/notes/own.sqlite']);
  });
});
