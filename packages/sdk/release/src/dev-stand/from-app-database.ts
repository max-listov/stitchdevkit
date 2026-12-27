import path from 'node:path';
import type { AppDatabaseDeclaration, PrismaMigration } from '../app/app-schemas.ts';
import { sqliteCommand } from '../app/expand-app-database.ts';
import type { DevStandCommand, defineDevStand } from './contract.ts';

type StandJob = Parameters<typeof defineDevStand>[0]['roles'][number];

/** The folder of a checkout where a stand keeps what its application writes. */
const STAND_STATE = '.data';
const JOB_TIMEOUT_MS = 120_000;

/** What a stand does for the database of its application before any role starts. */
export interface StandDatabase {
  readonly job: StandJob;
  /** What every role is told, unless the `.env` file of the stand says otherwise. */
  readonly environment: Readonly<Record<string, string>>;
}

function job(id: string, command: DevStandCommand, reason: string): StandJob {
  return {
    id,
    cwd: '.',
    command,
    job: { timeoutMs: JOB_TIMEOUT_MS },
    memoryPause: { mode: 'keep', reason },
  };
}

function prismaGenerate(migrate: PrismaMigration): DevStandCommand {
  const { schema, config, dir } = migrate;
  const place =
    schema !== undefined
      ? ['--schema', schema, ...(config !== undefined ? ['--config', config] : [])]
      : config !== undefined
        ? ['--config', config]
        : dir !== '.'
          ? ['--cwd', dir]
          : [];
  return {
    executable: 'bun',
    args: ['x', '--no-install', 'devkit', 'prisma', 'generate', ...place],
  };
}

/**
 * The database work of a stand: the client of Prisma, or the SQLite file of this checkout with its
 * tables. The file lies in the checkout, so two worktrees of one project never share one.
 */
export function standDatabase(
  migrate: AppDatabaseDeclaration,
  projectRoot: string,
  plainEnv: Readonly<Record<string, string>>,
): StandDatabase {
  if (migrate.kind === 'prisma')
    return {
      job: job(
        'prisma-generate',
        prismaGenerate(migrate),
        'One-shot Prisma client generation must not re-run when heavy runs restore paused services',
      ),
      environment: {},
    };
  const file =
    plainEnv[migrate.env] ??
    path.join(projectRoot, STAND_STATE, path.posix.basename(migrate.file));
  const environment = { [migrate.env]: file };
  const { executable, args } = sqliteCommand(
    migrate,
    'prepare',
    ...(migrate.dir !== undefined ? ['--dir', migrate.dir] : []),
  );
  return {
    job: {
      ...job(
        'sqlite-prepare',
        { executable, args: [...(args ?? [])] },
        'The tables are brought up to date once, before the roles start',
      ),
      environment,
    },
    environment,
  };
}
