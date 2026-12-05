import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseDatabaseMaintenanceCapability } from '../src/contract/database-adapters.ts';
import {
  codeOf,
  dumpingStandIn,
  dumpTarget,
  LISTING,
  SHA,
  setupPostgresMaintenance,
  standIn,
  URL_WITH_SECRET,
} from './postgres-stand-in.ts';

const tempRoot = temporaryRoots();

describe('the declaration and the connection', () => {
  test('the capability methods fit ReleaseDatabaseMaintenanceCapability', async () => {
    const { maintenance } = await setupPostgresMaintenance(undefined);
    const fits: Pick<
      ReleaseDatabaseMaintenanceCapability,
      'backup' | 'verifyBackup' | 'verifyRecovery'
    > = maintenance;
    expect(typeof fits.verifyRecovery).toBe('function');
  });

  test('a declaration that names a relative client directory, an escaping migrations directory or a bare table is refused', async () => {
    for (const extra of [
      { binDirectory: 'usr/bin' },
      { prismaMigrations: { directory: '../elsewhere' } },
      { requiredTableData: ['accounts'] },
      { restoreJobs: 0 },
      { scratchTemplate: '' },
      { scratchTemplate: '   ' },
      { scratchTemplate: ' template0' },
      { scratchTemplate: 'template\0bad' },
    ]) {
      expect(await codeOf(setupPostgresMaintenance(undefined, extra))).toBe(
        'postgres-declaration-invalid',
      );
    }
    // Control: the same fields, well formed, are accepted.
    expect(
      await codeOf(
        setupPostgresMaintenance(undefined, {
          binDirectory: '/usr/lib/postgresql/bin',
          prismaMigrations: { directory: 'packages/db/migrations' },
          requiredTableData: ['public.accounts'],
          restoreJobs: 4,
          scratchTemplate: 'template_extensions',
        }),
      ),
    ).toBe('resolved');
  });

  test('a release environment without the variable is refused by name, and with it the query runs read-only', async () => {
    const psql = standIn(() => ({ stdout: '1\n' }));
    const { maintenance, context } = await setupPostgresMaintenance(psql.run);
    expect(
      await codeOf(maintenance.query({ ...context, environment: {} }, 'SELECT 1')),
    ).toBe('postgres-connection-undeclared');
    expect(psql.calls).toHaveLength(0);
    expect(await maintenance.query(context, 'SELECT 1')).toBe(1);
    const [call] = psql.calls;
    expect(call?.environment.PGOPTIONS).toBe('-c default_transaction_read_only=on');
    expect(call?.environment).toMatchObject({
      PGHOST: 'db.invalid',
      PGPORT: '6543',
      PGUSER: 'example-user',
      PGDATABASE: 'product',
      PGSSLMODE: 'require',
      PGPASSWORD: 'example-password',
      PGPASSFILE: '/dev/null',
    });
    // The password travels in the environment only.
    expect(JSON.stringify(call?.args)).not.toContain('example-password');
  });

  test('ambient libpq variables never reach a client program: only the URL decides', async () => {
    const root = await tempRoot('postgres-ambient-');
    const probe = path.join(root, 'probe.ts');
    const entry = path.resolve(import.meta.dir, '../src/adapters/index.ts');
    await writeFile(
      probe,
      `import { createPostgresMaintenance } from ${JSON.stringify(entry)};
let seen: Record<string, string> = {};
const maintenance = createPostgresMaintenance({
  connectionVariable: 'DATABASE_URL',
  backupDirectory: () => '/unused',
  prismaMigrations: { directory: 'migrations' },
  run: async (spec) => {
    if (spec.environment !== 'ambient') seen = { ...spec.environment.declared };
    return { exitCode: 0, signal: null, descendantsStopped: false,
      stdout: new TextEncoder().encode('1'), stderr: new Uint8Array() };
  },
});
await maintenance.query({ sha: '${SHA}', releaseRoot: '/r', stateRoot: '/s',
  environment: { DATABASE_URL: 'postgresql://owner@db.invalid/product' }, pendingMigrations: [] },
  'SELECT 1');
console.log(JSON.stringify({ ambient: Bun.env.PGSERVICE ?? null,
  libpq: Object.keys(seen).filter((name) => name.startsWith('PG')).sort(), host: seen.PGHOST }));`,
    );
    const printed = await requireProcess([process.execPath, probe], root, {
      environmentWith: {
        PGSERVICE: 'ambient',
        PGHOSTADDR: '192.0.2.1',
        PGPASSWORD: 'ambient',
      },
    });
    expect(JSON.parse(printed)).toEqual({
      // Control: the ambient variables did reach the process that runs the adapter.
      ambient: 'ambient',
      libpq: [
        'PGCLIENTENCODING',
        'PGCONNECT_TIMEOUT',
        'PGDATABASE',
        'PGHOST',
        'PGOPTIONS',
        'PGPASSFILE',
        'PGPORT',
        'PGUSER',
      ],
      host: 'db.invalid',
    });
  });

  test('an invalid URL is refused naming its part and never its password', async () => {
    const { maintenance, context } = await setupPostgresMaintenance(
      standIn(() => ({})).run,
    );
    const cases: Array<[url: string, part: string]> = [
      ['mysql://example-user:example-password@db.invalid/product', 'protocol'],
      ['postgresql://example-user:example-password@db.invalid/', 'database'],
      [
        'postgresql://example-user:example-password@db.invalid/product?sslmode=sometimes',
        'sslmode',
      ],
      ['not a url example-password', 'syntax'],
    ];
    for (const [url, part] of cases) {
      const failure = await maintenance
        .query({ ...context, environment: { DATABASE_URL: url } }, 'SELECT 1')
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain(part);
      expect(String(failure)).not.toContain('example-password');
    }
  });
});

describe('the backup', () => {
  test('one dump per release SHA, private from its first byte, and a retry takes no second', async () => {
    const tool = dumpingStandIn();
    const { maintenance, context } = await setupPostgresMaintenance(tool.run);
    const evidence = await maintenance.backup(context);
    const bytes = 'PGDMP custom bytes';
    expect(evidence).toEqual({
      id: SHA,
      digest: createHash('sha256').update(bytes).digest('hex'),
    });
    const dump = path.join(context.stateRoot, 'backups', `${SHA}.dump`);
    expect((await stat(dump)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(dump))).mode & 0o777).toBe(0o700);
    expect((await stat(`${dump}.json`)).mode & 0o777).toBe(0o600);
    expect(await maintenance.backup(context)).toEqual(evidence);
    expect(tool.calls.filter((call) => call.program === 'pg_dump')).toHaveLength(1);
    // Control: once discarded, the next backup dumps again.
    await maintenance.discardBackup(context);
    expect(await maintenance.backup(context)).toEqual(evidence);
    expect(tool.calls.filter((call) => call.program === 'pg_dump')).toHaveLength(2);
  });

  test('a retry against another database is refused, not answered with the first backup', async () => {
    const { maintenance, context } = await setupPostgresMaintenance(dumpingStandIn().run);
    await maintenance.backup(context);
    const elsewhere = {
      ...context,
      environment: { DATABASE_URL: URL_WITH_SECRET.replace('product', 'other') },
    };
    expect(await codeOf(maintenance.backup(elsewhere))).toBe(
      'postgres-backup-database-changed',
    );
    expect(await codeOf(maintenance.backup(context))).toBe('resolved');
  });

  test('a failed or empty dump publishes nothing', async () => {
    const failing = standIn(() => ({ exitCode: 1, stderr: 'connection refused' }));
    const failed = await setupPostgresMaintenance(failing.run);
    expect(await codeOf(failed.maintenance.backup(failed.context))).toBe(
      'postgres-backup-dump-failed',
    );
    const empty = await setupPostgresMaintenance(dumpingStandIn({ dumpBytes: '' }).run);
    expect(await codeOf(empty.maintenance.backup(empty.context))).toBe(
      'postgres-backup-empty',
    );
    for (const { context } of [failed, empty])
      expect(
        await Bun.file(
          path.join(context.stateRoot, 'backups', `${SHA}.dump.json`),
        ).exists(),
      ).toBe(false);
  });

  test('verifyBackup authenticates the evidence and the bytes before it reads the table of contents', async () => {
    const { maintenance, context } = await setupPostgresMaintenance(
      dumpingStandIn().run,
      {
        requiredTableData: ['public.accounts'],
      },
    );
    const evidence = await maintenance.backup(context);
    expect(await codeOf(maintenance.verifyBackup(context, evidence))).toBe('resolved');
    expect(
      await codeOf(
        maintenance.verifyBackup(context, { ...evidence, id: 'b'.repeat(40) }),
      ),
    ).toBe('postgres-backup-foreign-release');
    expect(
      await codeOf(
        maintenance.verifyBackup(context, { ...evidence, digest: 'c'.repeat(64) }),
      ),
    ).toBe('postgres-backup-evidence-mismatch');
    const dump = path.join(context.stateRoot, 'backups', `${SHA}.dump`);
    const original = await readFile(dump);
    await writeFile(dump, 'PGDMP custom bytez');
    expect(await codeOf(maintenance.verifyBackup(context, evidence))).toBe(
      'postgres-backup-digest-mismatch',
    );
    await writeFile(dump, 'PGDMP');
    expect(await codeOf(maintenance.verifyBackup(context, evidence))).toBe(
      'postgres-backup-digest-mismatch',
    );
    await writeFile(dump, original);
    expect(await codeOf(maintenance.verifyBackup(context, evidence))).toBe('resolved');
  });

  test('a table of contents that cannot be read, lists nothing, or lacks a required table is refused', async () => {
    const cases = [
      { listing: undefined, required: ['public.accounts'], code: 'resolved' },
      {
        listing: ';\n; Selected TOC Entries:\n;\n',
        required: [],
        code: 'postgres-backup-empty',
      },
      {
        listing: LISTING,
        required: ['public.payments'],
        code: 'postgres-backup-table-data-missing',
      },
      // A table whose name starts with the required one is not the required one.
      {
        listing: '3472; 0 16385 TABLE DATA public accounts_archive owner\n',
        required: ['public.accounts'],
        code: 'postgres-backup-table-data-missing',
      },
    ];
    for (const { listing, required, code } of cases) {
      const { maintenance, context } = await setupPostgresMaintenance(
        dumpingStandIn(listing === undefined ? {} : { listing }).run,
        { requiredTableData: required },
      );
      expect(
        await codeOf(
          maintenance.verifyBackup(context, await maintenance.backup(context)),
        ),
      ).toBe(code);
    }
    const unreadable = standIn(async (call) => {
      if (call.program === 'pg_restore')
        return { exitCode: 1, stderr: 'could not read from input file' };
      const file = dumpTarget(call);
      if (file) await writeFile(file, 'PGDMP');
      return {};
    });
    const { maintenance, context } = await setupPostgresMaintenance(unreadable.run);
    expect(
      await codeOf(maintenance.verifyBackup(context, await maintenance.backup(context))),
    ).toBe('postgres-backup-unreadable');
  });
});
