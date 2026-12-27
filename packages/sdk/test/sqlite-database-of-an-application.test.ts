import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chown, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  changeSqliteDatabase,
  copySqliteDatabase,
  readSqliteDatabase,
  sqliteDatabaseFaults,
} from '../src/sqlite/database-file.ts';
import {
  applySqliteMigrations,
  pendingSqliteMigrations,
  readSqliteMigrations,
} from '../src/sqlite/migrations.ts';
import { runSqliteCli } from '../src/sqlite-cli.ts';

const tempRoot = temporaryRoots();

async function application(migrations: Readonly<Record<string, string>>) {
  const root = await tempRoot('devkit-sqlite-');
  const directory = path.join(root, 'migrations');
  await mkdir(directory);
  const write = async (name: string, sql: string) => {
    await mkdir(path.join(directory, name), { recursive: true });
    await writeFile(path.join(directory, name, 'migration.sql'), sql);
  };
  for (const [name, sql] of Object.entries(migrations)) await write(name, sql);
  const file = path.join(root, 'data', 'app.sqlite');
  return {
    root,
    directory,
    file,
    write,
    migrate: async () => {
      const read = await readSqliteMigrations(directory);
      return await changeSqliteDatabase(file, (database) =>
        applySqliteMigrations(database, read),
      );
    },
    rows: (sql: string) =>
      readSqliteDatabase(file, (database) => database.query(sql).values().flat()),
  };
}

const NOTES = 'CREATE TABLE note (id INTEGER PRIMARY KEY, text TEXT NOT NULL);';

describe('the migrations of an application with one SQLite file', () => {
  test('are applied in the order of their names, once, beside the rows that are there', async () => {
    const app = await application({ '0002_due': 'ALTER TABLE note ADD due TEXT;' });
    await app.write('0001_note', NOTES);
    expect(await app.migrate()).toEqual(['0001_note', '0002_due']);
    await changeSqliteDatabase(app.file, (database) =>
      database.run("INSERT INTO note (text) VALUES ('kept')"),
    );
    expect(await app.migrate()).toEqual([]);
    await app.write('0003_done', 'ALTER TABLE note ADD done INTEGER NOT NULL DEFAULT 0;');
    expect(await app.migrate()).toEqual(['0003_done']);
    expect(await app.rows('SELECT text, done FROM note')).toEqual(['kept', 0]);
  });

  test('leave the database as it was when one of them fails, the ones before it included', async () => {
    const app = await application({ '0001_note': NOTES });
    await app.migrate();
    await app.write('0002_good', 'CREATE TABLE tag (id INTEGER PRIMARY KEY);');
    await app.write('0003_bad', 'ALTER TABLE nowhere ADD x TEXT;');
    await expect(app.migrate()).rejects.toThrow(
      'sqlite-migration-failed: 0003_bad: no such table: nowhere; the database is as it was',
    );
    expect(await app.rows("SELECT name FROM sqlite_master WHERE name = 'tag'")).toEqual(
      [],
    );
    expect(await app.rows('SELECT name FROM devkit_migrations')).toEqual(['0001_note']);
  });

  test('leave the database as it was when the process is killed in the middle', async () => {
    const app = await application({ '0001_note': NOTES });
    await app.migrate();
    const source = `
      const { Database } = await import('bun:sqlite');
      const database = new Database(${JSON.stringify(app.file)});
      database.run('BEGIN IMMEDIATE');
      database.run('CREATE TABLE half (id INTEGER)');
      for (let id = 0; id < 50_000; id += 1) database.run('INSERT INTO half VALUES (1)');
      process.kill(process.pid, 'SIGKILL');
    `;
    const child = spawnUnderTest([process.execPath, '-e', source]);
    await child.exited;
    expect(child.signalCode).toBe('SIGKILL');
    expect(await sqliteDatabaseFaults(app.file)).toEqual([]);
    expect(await app.rows("SELECT name FROM sqlite_master WHERE name = 'half'")).toEqual(
      [],
    );
    await app.write('0002_tag', 'CREATE TABLE tag (id INTEGER PRIMARY KEY);');
    expect(await app.migrate()).toEqual(['0002_tag']);
  });

  test('refuse one that ran with other bytes, and leave alone one a later release left', async () => {
    const app = await application({ '0001_note': NOTES, '0002_tag': 'SELECT 1;' });
    await app.migrate();
    const [first] = await readSqliteMigrations(app.directory);
    if (first === undefined) throw new Error('no migration');
    expect(
      await readSqliteDatabase(app.file, (database) =>
        pendingSqliteMigrations(database, [first]),
      ),
    ).toEqual([]);
    await app.write('0001_note', `${NOTES}\n-- edited`);
    await expect(app.migrate()).rejects.toThrow(
      /^sqlite-migration-changed: 0001_note ran as [0-9a-f]{12} and is [0-9a-f]{12} now/,
    );
  });

  test.each([
    'COMMIT;',
    'BEGIN; CREATE TABLE t (id INTEGER);',
    'CREATE TABLE t (id INTEGER); end transaction;',
    'SAVEPOINT here;',
    'ROLLBACK;',
  ])('refuse a script that owns the transaction: %s', async (sql) => {
    const app = await application({ '0001_own': sql });
    await expect(app.migrate()).rejects.toThrow('sqlite-migration-owns-transaction');
    expect(await app.rows('SELECT name FROM sqlite_master')).toEqual([]);
  });

  test('take a trigger, and the words of a transaction inside a comment or a text', async () => {
    const app = await application({
      '0001_note': NOTES,
      '0002_trigger': `
        -- COMMIT; is not a statement here
        CREATE TABLE log (line TEXT);
        CREATE TRIGGER noted AFTER INSERT ON note BEGIN
          INSERT INTO log VALUES ('COMMIT; ' || CASE WHEN NEW.id = 1 THEN 'first' ELSE 'next' END);
        END;
        INSERT INTO note (text) VALUES ('one');
      `,
    });
    await app.migrate();
    expect(await app.rows('SELECT line FROM log')).toEqual(['COMMIT; first']);
  });

  test('may rebuild a table others refer to, and may not leave a row that refers to nothing', async () => {
    const app = await application({
      '0001_tables': `${NOTES}
        CREATE TABLE tag (note INTEGER NOT NULL REFERENCES note (id));
        INSERT INTO note VALUES (1, 'one'); INSERT INTO tag VALUES (1);`,
      '0002_rebuild': `
        CREATE TABLE next (id INTEGER PRIMARY KEY, text TEXT NOT NULL, due TEXT);
        INSERT INTO next (id, text) SELECT id, text FROM note;
        DROP TABLE note; ALTER TABLE next RENAME TO note;`,
    });
    expect(await app.migrate()).toEqual(['0001_tables', '0002_rebuild']);
    await app.write('0003_orphan', 'DELETE FROM note;');
    await expect(app.migrate()).rejects.toThrow('sqlite-migration-breaks-references');
    expect(await app.rows('SELECT count(*) FROM note')).toEqual([1]);
  });
});

describe('the copy of a database', () => {
  test('is whole while the application goes on writing', async () => {
    const app = await application({ '0001_note': NOTES });
    await app.migrate();
    const live = new Database(app.file);
    live.run('PRAGMA journal_mode = WAL');
    live.run("INSERT INTO note (text) VALUES ('committed')");
    live.run('BEGIN IMMEDIATE');
    live.run("INSERT INTO note (text) VALUES ('not yet')");
    const copy = path.join(app.root, 'copies', 'one.sqlite');
    expect(await copySqliteDatabase(app.file, copy)).toBeGreaterThan(0);
    live.run('COMMIT');
    live.close();
    expect(
      await readSqliteDatabase(copy, (database) =>
        database.query('SELECT text FROM note').values().flat(),
      ),
    ).toEqual(['committed']);
    await expect(copySqliteDatabase(app.file, copy)).rejects.toThrow(
      'sqlite-copy-exists',
    );
  });

  test('of a database that is not there yet is an empty one, and makes none beside it', async () => {
    const app = await application({});
    const copy = path.join(app.root, 'one.sqlite');
    expect(await copySqliteDatabase(app.file, copy)).toBeGreaterThan(0);
    expect(await sqliteDatabaseFaults(copy)).toEqual([]);
    expect(await readdir(app.root)).not.toContain('data');
  });
});

describe('devkit sqlite', () => {
  const run = async (cwd: string, args: string[], env: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSqliteCli(args, {
      cwd,
      env,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  test('prepares the file of a stand: a folder Git does not see, and its tables', async () => {
    const app = await application({ '0001_note': NOTES });
    const env = { DATABASE_PATH: '.data/app.sqlite' };
    const args = ['prepare', '--dir', 'migrations', '--json'];
    const first = await run(app.root, args, env);
    expect(first).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(first.out)).toEqual({
      schema: 'devkit-sqlite-prepare/v1',
      database: path.join(app.root, '.data/app.sqlite'),
      applied: ['0001_note'],
    });
    expect(await readFile(path.join(app.root, '.data/.gitignore'), 'utf8')).toBe('*\n');
    expect(JSON.parse((await run(app.root, args, env)).out)).toMatchObject({
      applied: [],
    });
  });

  test('prepares only the folder for an application that makes its own tables', async () => {
    const app = await application({});
    const ready = await run(app.root, ['prepare', '--database', 'state/own.sqlite']);
    expect(ready).toMatchObject({ code: 0, err: '' });
    expect(await readdir(path.join(app.root, 'state'))).toEqual(['.gitignore']);
  });

  test('says what is wrong: no file named, no folder of migrations, a damaged file', async () => {
    const app = await application({ '0001_note': NOTES });
    expect(await run(app.root, ['check'])).toMatchObject({
      code: 1,
      err: 'sqlite-database-unnamed: DATABASE_PATH holds no path, and --database names none',
    });
    expect((await run(app.root, ['migrate', '--database', 'a.sqlite'])).code).toBe(2);
    await writeFile(path.join(app.root, 'a.sqlite'), 'not a database, only a text of it');
    const damaged = await run(app.root, ['check', '--database', 'a.sqlite']);
    expect(damaged.code).toBe(1);
    expect(damaged.err).toContain('file is not a database');
  });

  test('writes the restore point where the release asks for it', async () => {
    const app = await application({ '0001_note': NOTES });
    await app.migrate();
    const target = path.join(app.root, 'restore-points', 'before');
    expect(
      await run(app.root, ['copy'], {
        DATABASE_PATH: app.file,
        DEVKIT_RESTORE_POINT: target,
      }),
    ).toMatchObject({ code: 0 });
    expect((await stat(target)).size).toBeGreaterThan(0);
  });
});

describe('a database made by whoever migrates', () => {
  test('belongs to whoever owns its directory', async () => {
    const app = await application({ '0001_note': NOTES });
    const directory = path.dirname(app.file);
    await mkdir(directory);
    /* Without root nobody can give a file away: the one who migrates is then the owner. */
    const owner = process.geteuid?.() === 0 ? 65534 : (process.geteuid?.() ?? 0);
    if (process.geteuid?.() === 0) await chown(directory, owner, owner);
    await app.migrate();
    expect((await stat(app.file)).uid).toBe(owner);
  });

  test('keeps SQLite temporary storage in memory so read-only services need no writable /tmp', async () => {
    const app = await application({ '0001_note': NOTES });
    await app.migrate();
    const readTempStore = await readSqliteDatabase(app.file, (database) =>
      database.query('PRAGMA temp_store').values(),
    );
    const writeTempStore = await changeSqliteDatabase(app.file, (database) =>
      database.query('PRAGMA temp_store').values(),
    );
    expect(readTempStore).toEqual([[2]]);
    expect(writeTempStore).toEqual([[2]]);
  });
});
