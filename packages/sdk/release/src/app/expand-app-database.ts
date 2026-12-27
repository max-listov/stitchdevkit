import path from 'node:path';
import { createPrismaMigrationAdapter } from '../adapters/prisma-migrations.ts';
import { createSqliteMigrationAdapter } from '../adapters/sqlite-migrations.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import type { ReleaseDatabaseCapability } from '../contract/database-adapters.ts';
import { getRootDirectory } from '../contract/paths.ts';
import type { DefineManagedApplicationReleaseInput } from '../managed-application/managed-application-release.ts';
import { appScriptCommand } from './app-capabilities.ts';
import type { PrismaMigration, SqliteDatabase } from './app-schemas.ts';
import type { AppTree } from './app-tree.ts';
import {
  type AppPackageManifest,
  type AppScriptLocation,
  resolveAppScriptLocation,
} from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';

type ApplicationInput = DefineManagedApplicationReleaseInput['application'];

/** What the database of an application adds to the lower-level declaration. */
export interface AppDatabase {
  readonly database?: ReleaseDatabaseCapability;
  readonly generate?: ReleaseCommand;
  readonly restorePoint?: ReleaseCommand;
  readonly stateDirectories: readonly string[];
  readonly application: Pick<
    ApplicationInput,
    'databaseInputs' | 'release' | 'statePathsEnv'
  >;
}

interface DatabaseSource {
  readonly tree: AppTree;
  readonly root: AppPackageManifest;
}

function scriptCommand(location: AppScriptLocation): ReleaseCommand {
  return {
    executable: 'bun',
    args: ['run', location.script],
    ...(location.cwd !== undefined ? { cwd: location.cwd } : {}),
  };
}

function prismaInputs(schema: string, migrations: string, config?: string): string[] {
  const directory = path.posix.dirname(schema);
  const inputs =
    directory === '.' || directory === ''
      ? [schema, `${migrations}/**`]
      : [`${directory}/**`];
  if (config && !inputs.includes(config)) inputs.push(config);
  return inputs;
}

async function prismaDatabase(
  migrate: PrismaMigration,
  { tree, root }: DatabaseSource,
  generates: boolean,
): Promise<AppDatabase> {
  const schema = path.posix.normalize(
    migrate.schema ?? path.posix.join(migrate.dir, 'prisma', 'schema.prisma'),
  );
  const migrationsRoot = path.posix.join(path.posix.dirname(schema), 'migrations');
  const locate = (script: string) =>
    resolveAppScriptLocation({
      tree,
      root,
      packageDir: migrate.dir,
      script,
      why: 'prisma() generates its client and deploys its migrations with it',
    });
  const { script, memoryMb } =
    typeof migrate.script === 'object'
      ? migrate.script
      : { script: migrate.script ?? 'db:deploy', memoryMb: undefined };
  const generate = generates ? scriptCommand(await locate('db:generate')) : undefined;
  const deploy = scriptCommand(await locate(script));
  return {
    ...(generate !== undefined ? { generate } : {}),
    stateDirectories: [],
    application: {
      databaseInputs:
        migrate.inputs ?? prismaInputs(schema, migrationsRoot, migrate.config),
      release: {
        migrations: {
          engine: 'prisma',
          root: migrationsRoot,
          lockFile: `${migrationsRoot}/migration_lock.toml`,
        },
      },
    },
    database: {
      adapter: createPrismaMigrationAdapter({
        schema,
        ...(migrate.config !== undefined ? { config: migrate.config } : {}),
        ...(migrate.databaseUrlEnv !== undefined
          ? { databaseUrlEnv: migrate.databaseUrlEnv }
          : {}),
        ...(migrate.unsafeSqlPattern !== undefined
          ? { unsafeSqlPattern: migrate.unsafeSqlPattern }
          : {}),
        ...(migrate.maintenanceVerdicts !== undefined
          ? { maintenanceVerdicts: migrate.maintenanceVerdicts }
          : {}),
        ...(migrate.compatibilityVerdicts !== undefined
          ? { compatibilityVerdicts: migrate.compatibilityVerdicts }
          : {}),
        ...(migrate.squashedMigrations !== undefined
          ? { squashedMigrations: migrate.squashedMigrations }
          : {}),
      }),
      migrate: {
        ...deploy,
        ...(memoryMb !== undefined ? { buildResourceLimits: { memoryMb } } : {}),
      },
      ...(migrate.ordering !== undefined ? { ordering: migrate.ordering } : {}),
    },
  };
}

/** `devkit sqlite …` as the release and the stand run it, from the project's own installation. */
export function sqliteCommand(
  migrate: Pick<SqliteDatabase, 'env'>,
  ...args: readonly string[]
): ReleaseCommand {
  return {
    executable: 'bun',
    args: ['x', '--no-install', 'devkit', 'sqlite', ...args, '--env', migrate.env],
  };
}

function sqliteDatabase(migrate: SqliteDatabase): AppDatabase {
  const { dir } = migrate;
  return {
    restorePoint: sqliteCommand(migrate, 'copy'),
    stateDirectories: [getRootDirectory(migrate.file)],
    application: {
      statePathsEnv: { [migrate.env]: migrate.file },
      databaseInputs: migrate.inputs ?? [dir === undefined ? '**' : `${dir}/**`],
      ...(dir !== undefined
        ? { release: { migrations: { engine: 'sqlite', root: dir } } }
        : {}),
    },
    database: {
      adapter: createSqliteMigrationAdapter({
        databasePathEnv: migrate.env,
        ...(dir !== undefined ? { migrationsRoot: dir } : {}),
        ...(migrate.reviewed !== undefined ? { reviewed: migrate.reviewed } : {}),
      }),
      migrate:
        dir === undefined
          ? sqliteCommand(migrate, 'check')
          : sqliteCommand(migrate, 'migrate', '--dir', dir),
      ...(dir === undefined ? { appliedByApplication: true } : {}),
    },
  };
}

/** The database half of a short declaration, and the code generation that belongs to it. */
export async function resolveAppDatabase(
  app: AppDeclaration,
  source: DatabaseSource,
): Promise<AppDatabase> {
  const { migrate } = app;
  const declared: AppDatabase =
    migrate === undefined
      ? { stateDirectories: [], application: {} }
      : migrate.kind === 'prisma'
        ? await prismaDatabase(migrate, source, app.generate === undefined)
        : sqliteDatabase(migrate);
  return {
    ...declared,
    ...(app.generate !== undefined
      ? {
          generate: appScriptCommand(
            source.root,
            app.generate,
            'the release runs code generation before builds with it',
          ),
        }
      : {}),
    ...(app.restorePoint !== undefined
      ? {
          restorePoint: appScriptCommand(
            source.root,
            app.restorePoint,
            'the release takes a restore point before a migration with it',
          ),
        }
      : {}),
  };
}
