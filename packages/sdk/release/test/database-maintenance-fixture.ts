import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  DatabaseMaintenanceInspection,
  ReleaseDatabaseCapability,
} from '../src/contract/database-adapters.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

function maintenanceDatabase(input: {
  databaseState: string;
  migrationCount: string;
  events: string[];
  failBackup?: boolean;
  failFirstRecovery?: boolean;
  loseMigrationResponse?: boolean;
}): {
  database: ReleaseDatabaseCapability;
  inspection: () => DatabaseMaintenanceInspection;
  markTargetRunning: () => void;
} {
  let surface: DatabaseMaintenanceInspection['surface'] = 'inactive';
  let processStatus: 'running' | 'stopped' = 'running';
  let recoveryFailed = false;
  const inspection = (): DatabaseMaintenanceInspection => ({
    surface,
    processes: { 'fixture-api': processStatus },
    details: `${surface}/${processStatus}`,
  });
  const migrationScript = [
    `const target = ${JSON.stringify(input.databaseState)};`,
    `const countPath = ${JSON.stringify(input.migrationCount)};`,
    'const count = (await Bun.file(countPath).exists()) ? Number(await Bun.file(countPath).text()) : 0;',
    'await Bun.write(countPath, String(count + 1));',
    "await Bun.write(target, 'migrated');",
    ...(input.loseMigrationResponse ? ['process.exit(1);'] : []),
  ].join('\n');
  return {
    database: {
      adapter: {
        id: 'maintenance-database',
        safetyPolicy: () => ({
          migrationsRoot: 'migrations',
          migrationFile: 'migration.sql',
          unsafeSqlPattern: 'DROP COLUMN',
          reviewedMigrations: ['001_contract'],
        }),
        async inspect() {
          const migrated = await Bun.file(input.databaseState).exists();
          return migrated
            ? { ready: true, pending: [], details: 'ready' }
            : { ready: false, pending: ['001_contract'], details: 'pending' };
        },
        async assertSafe(_releaseRoot, status) {
          return status.pending.map((migration) => ({
            migration,
            basis: 'compatibility-verdict',
            reason: 'Old runtime cannot use the contracted schema.',
            compatibility: 'maintenance-required',
            sha256: 'a'.repeat(64),
          }));
        },
      },
      migrate: { executable: 'bun', args: ['-e', migrationScript] },
      maintenance: {
        id: 'fixture-maintenance',
        processes: ['fixture-api'],
        async inspect() {
          input.events.push('inspect');
          return inspection();
        },
        async enter() {
          input.events.push('enter');
          surface = 'active';
        },
        async quiesce() {
          input.events.push('quiesce');
          processStatus = 'stopped';
        },
        async backup() {
          input.events.push('backup');
          if (input.failBackup) throw new Error('backup failed');
          await Bun.write(
            path.join(path.dirname(input.databaseState), 'backup'),
            'retained snapshot',
          );
          return {
            id: 'backup-001',
            digest: createHash('sha256').update('retained snapshot').digest('hex'),
          };
        },
        async verifyBackup() {
          input.events.push('verify-backup');
        },
        async verifyRecovery(_context, backup) {
          input.events.push('verify-recovery');
          const bytes = await readFile(
            path.join(path.dirname(input.databaseState), 'backup'),
          );
          if (createHash('sha256').update(bytes).digest('hex') !== backup.digest)
            throw new Error('retained backup changed');
          const schema = await readFile(input.databaseState, 'utf8');
          if (schema !== 'migrated')
            throw new Error('actual schema differs from the target');
          return {
            backup,
            appliedMigrations: ['001_contract'],
            schemaDigest: createHash('sha256').update(schema).digest('hex'),
            expectedSchemaDigest: createHash('sha256').update('migrated').digest('hex'),
          };
        },
        async recoverBeforeMutation(_context, previous) {
          input.events.push('recover-before-mutation');
          if (input.failFirstRecovery && !recoveryFailed) {
            recoveryFailed = true;
            throw new Error('surface still answers 502 while the predecessor starts');
          }
          surface = previous.surface;
          processStatus = previous.processes['fixture-api'] ?? 'stopped';
        },
        async exit() {
          input.events.push('exit');
          surface = 'inactive';
        },
      },
    },
    inspection,
    markTargetRunning: () => {
      processStatus = 'running';
    },
  };
}

export async function maintenanceFixture(input: {
  failBackup?: boolean;
  /** The first pre-mutation recovery throws, as a surface exit that meets a starting predecessor does. */
  failFirstRecovery?: boolean;
  loseMigrationResponse?: boolean;
  ordering?: 'build-before-migrate' | 'migrate-before-build';
}) {
  const fixture = await createReleaseFixture();
  const events: string[] = [];
  const capability = maintenanceDatabase({
    databaseState: path.join(fixture.root, 'database-state'),
    migrationCount: path.join(fixture.root, 'migration-count'),
    events,
    ...input,
  });
  const project: ReleaseProject = boundReleaseProject({
    ...fixture.project,
    database: { ...capability.database, ordering: input.ordering },
  });
  const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
  await prepareRelease(options);
  return {
    ...fixture,
    ...capability,
    options,
    events,
    databaseState: path.join(fixture.root, 'database-state'),
    migrationCount: path.join(fixture.root, 'migration-count'),
  };
}
