import { Database } from 'bun:sqlite';
import { appendFile, copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, fileSha256 } from 'stitchdevkit';
import { z } from 'zod';
import type { ReleaseProcessSupervisor } from '../../src/contract/adapters.ts';
import type { ReleaseDatabaseCapability } from '../../src/contract/database-adapters.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  MAINTENANCE_PM2_NAMES,
  type MaintenancePm2Config,
  MaintenancePm2StateSchema,
} from './maintenance-pm2-config.ts';

export function createMaintenancePm2Database(
  config: MaintenancePm2Config,
  candidate: boolean,
  nativeSupervisor: ReleaseProcessSupervisor,
): ReleaseDatabaseCapability {
  const stateRoot = path.join(config.runtimeRoot, 'state');
  const state = async () =>
    MaintenancePm2StateSchema.parse(JSON.parse(await readFile(config.stateFile, 'utf8')));
  const surface = async (value: 'active' | 'inactive') =>
    writeFile(config.stateFile, JSON.stringify({ surface: value }));
  const event = async (value: string) => appendFile(config.eventsFile, `${value}\n`);
  const schema = (file: string) => {
    const database = new Database(file, { readonly: true });
    try {
      return database
        .query("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")
        .all();
    } finally {
      database.close();
    }
  };
  const applied = () => {
    const database = new Database(config.databaseFile, { readonly: true });
    try {
      return z
        .array(z.object({ name: z.string() }))
        .parse(database.query('SELECT name FROM migrations ORDER BY name').all())
        .map((row) => row.name);
    } finally {
      database.close();
    }
  };
  async function pm2(...args: string[]) {
    await runStageCommand({
      command: 'pm2',
      args,
      cwd: config.runtimeRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: 15000,
      output: 'operator',
    });
  }
  const database: ReleaseDatabaseCapability = {
    adapter: {
      id: 'maintenance-sqlite',
      safetyPolicy: () => ({
        migrationsRoot: 'migrations',
        migrationFile: 'migration.sql',
        unsafeSqlPattern: 'ALTER TABLE',
        reviewedMigrations: ['001_contract'],
      }),
      async inspect() {
        const pending =
          candidate && !applied().includes('001_contract') ? ['001_contract'] : [];
        return {
          ready: pending.length === 0,
          pending,
          details: 'Actual SQLite migration inventory',
        };
      },
      async assertSafe(_context, inspection) {
        return inspection.pending.map((migration) => ({
          migration,
          basis: 'compatibility-verdict',
          reason: 'Schema mutation requires stopped writers',
          compatibility: 'maintenance-required',
          sha256: canonicalDigest('001_contract'),
        }));
      },
    },
    migrate: {
      executable: Bun.env.DEVKIT_FIXTURE_BUN ?? process.execPath,
      args: [
        'scripts/migrate.ts',
        config.databaseFile,
        config.stateFile,
        config.eventsFile,
        config.oldSha,
      ],
    },
    maintenance: {
      id: 'maintenance-pm2-sqlite',
      processes: MAINTENANCE_PM2_NAMES,
      async inspect(context) {
        const snapshots = await nativeSupervisor.inspect({
          ...context,
          currentLink: path.join(config.runtimeRoot, 'current'),
        });
        return {
          surface: (await state()).surface,
          processes: Object.fromEntries(
            MAINTENANCE_PM2_NAMES.map((name) => [
              name,
              snapshots[name]?.status === 'online' && (snapshots[name]?.pid ?? 0) > 0
                ? 'running'
                : 'stopped',
            ]),
          ),
          details: 'Observed actual isolated PM2 registrations',
        };
      },
      async enter() {
        await event('enter');
        /* A product whose maintenance mode restarts the application: refused, named, recovered from. */
        if (config.fault === 'enter-restart') await pm2('restart', 'maintenance-backend');
        await surface('active');
      },
      async quiesce() {
        await event('quiesce');
        if (
          [
            'bad-exit',
            'sigkill',
            'group-remains',
            'late-detached',
            'late-browser',
          ].includes(config.fault)
        )
          await writeFile(path.join(stateRoot, 'data/stop-fault'), config.fault);
        for (const name of [...MAINTENANCE_PM2_NAMES].reverse()) await pm2('stop', name);
      },
      async backup() {
        const id = path.join(stateRoot, 'data/backup.sqlite');
        const source = new Database(config.databaseFile);
        try {
          source.exec(`VACUUM INTO '${id.replaceAll("'", "''")}'`);
        } finally {
          source.close();
        }
        await event('backup');
        return { id, digest: await fileSha256(id) };
      },
      async verifyBackup(_context, backup) {
        if ((await fileSha256(backup.id)) !== backup.digest)
          throw new Error('Backup digest differs');
        const restored = `${backup.id}.restored`;
        await copyFile(backup.id, restored);
        if (
          canonicalDigest(schema(restored)) !==
          canonicalDigest(schema(config.databaseFile))
        )
          throw new Error('Restored SQLite schema differs');
        const actual = new Database(restored, { readonly: true });
        try {
          if (
            canonicalDigest(actual.query('SELECT * FROM entries ORDER BY id').all()) !==
            canonicalDigest([
              { id: 1, value: 'preserved fixture data' },
              { id: 2, value: 'second row' },
            ])
          )
            throw new Error('Restored SQLite rows differ');
        } finally {
          actual.close();
        }
        await event('verify-backup-restore');
        if (config.fault === 'row-drift') {
          await pm2('restart', 'maintenance-backend');
          await event('row-drift');
        }
        if (config.fault === 'daemon-drift') {
          await pm2('kill');
          await pm2('resurrect');
          await event('daemon-drift');
        }
      },
      async recoverBeforeMutation() {
        await event('recover-before-mutation');
        // A native stop-proof refusal requires explicit operator recovery; this fixture never restarts an uncertain group.
        throw new Error(
          'Fixture retains stopped registrations for exact rejection evidence',
        );
      },
      async verifyRecovery(_context, backup) {
        if ((await fileSha256(backup.id)) !== backup.digest)
          throw new Error('Backup digest differs');
        const schemaDigest = canonicalDigest(schema(config.databaseFile));
        const expectedFile = `${backup.id}.expected`;
        await copyFile(backup.id, expectedFile);
        const expected = new Database(expectedFile);
        try {
          expected.exec(
            'ALTER TABLE entries ADD COLUMN version INTEGER NOT NULL DEFAULT 2',
          );
        } finally {
          expected.close();
        }
        return {
          backup,
          appliedMigrations: applied(),
          schemaDigest,
          expectedSchemaDigest: canonicalDigest(schema(expectedFile)),
        };
      },
      async exit() {
        await event('exit');
        await surface('inactive');
      },
    },
  };
  return database;
}
