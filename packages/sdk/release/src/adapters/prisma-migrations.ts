import path from 'node:path';
import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import type {
  ReleaseDatabaseAdapter,
  ReleaseDatabaseInspectionContext,
} from '../contract/database-adapters.ts';
import { CanonicalRelativePosixPathSchema } from '../contract/paths.ts';
import { createCommandMigrationAdapter } from './command-migrations.ts';
import { resolvePrismaExecutionCwd } from './prisma-workspace.ts';

/** A column or table name as SQL writes it: `"quoted"` (with `""` inside), MySQL's `` `quoted` ``, or a bare word. */
const SQL_IDENTIFIER = '(?:"(?:[^"]|"")+"|`[^`]+`|\\w+)';

/**
 * The rest of one column's definition in an `ALTER TABLE` clause list: up to the comma or semicolon
 * that ends it, a parenthesised type argument (`DECIMAL(65,30)`) read whole.
 */
const SQL_COLUMN_CLAUSE = '(?:[^,;()]|\\([^()]*\\))*';

/** A name that may carry its schema: `"public"."User"`. */
const SQL_QUALIFIED_IDENTIFIER = `${SQL_IDENTIFIER}(?:\\s*\\.\\s*${SQL_IDENTIFIER})?`;

/**
 * Default destructive SQL pattern for Prisma migrations: what a running previous version of the
 * application cannot survive.
 *
 * Matches `DROP TABLE`, `DROP COLUMN`, `DROP SCHEMA`, `DROP DATABASE`, `DROP VIEW` and
 * `DROP MATERIALIZED VIEW` (the old version still reads it), `TRUNCATE`, a column's type
 * change (`ALTER COLUMN <name> TYPE` and `ALTER COLUMN <name> SET DATA TYPE`, as Prisma writes it),
 * a column made required (`ALTER COLUMN <name> SET NOT NULL`, which refuses the old version's
 * inserts), a required column added without a default (`ADD COLUMN <name> <type> NOT NULL`, which
 * a table with rows refuses and the old version's inserts fail; Prisma warns "This is not possible
 * if the table is not empty"; a `DEFAULT`, an identity or a `SERIAL` fills it), and a rename of a
 * column or a table (`RENAME COLUMN`, `ALTER TABLE <name> RENAME TO`), and a rename of a type or
 * of an enum value (`ALTER TYPE <name> RENAME TO`, `RENAME VALUE`: the old version still writes
 * the old name), across lines. A new enum value (`ALTER TYPE <name> ADD VALUE`) is admitted. The keyword must follow the column's own name, so a column named `type` with a
 * new default (`ALTER COLUMN "type" SET DEFAULT`) is not a type change, and an index rename
 * (`ALTER INDEX ... RENAME TO`, which Prisma writes for a renamed `@@index`) is not a table rename.
 */
export const DEFAULT_PRISMA_UNSAFE_SQL_PATTERN = [
  '\\b(?:DROP\\s+(?:TABLE|COLUMN|SCHEMA|DATABASE|(?:MATERIALIZED\\s+)?VIEW)|TRUNCATE)\\b',
  `\\bALTER\\s+COLUMN\\s+${SQL_IDENTIFIER}\\s+(?:(?:SET\\s+DATA\\s+)?TYPE|SET\\s+NOT\\s+NULL)\\b`,
  '\\bRENAME\\s+COLUMN\\b',
  `\\bADD\\s+COLUMN\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${SQL_IDENTIFIER}(?!${SQL_COLUMN_CLAUSE}\\b(?:DEFAULT|GENERATED|(?:SMALL|BIG)?SERIAL)\\b)${SQL_COLUMN_CLAUSE}\\bNOT\\s+NULL\\b`,
  `\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${SQL_QUALIFIED_IDENTIFIER}\\s+RENAME\\s+TO\\b`,
  `\\bALTER\\s+TYPE\\s+${SQL_QUALIFIED_IDENTIFIER}\\s+RENAME\\b`,
].join('|');

const PRISMA_ADAPTER_DEFAULT_ID = 'prisma';
const PRISMA_MIGRATION_FILE = 'migration.sql';
const PRISMA_MIGRATION_ID_PATTERN = '^[0-9]{14}_[A-Za-z0-9_-]+$';
const PRISMA_MIGRATION_ID_RE = /^[0-9]{14}_[A-Za-z0-9_-]+$/;
const PRISMA_PENDING_HEADER_RE = /Following migrations? have not yet been applied:/i;

const PRISMA_UNHEALTHY_STATUS_PATTERNS: ReadonlyArray<{
  readonly kind: string;
  readonly pattern: RegExp;
}> = [
  {
    kind: 'failed migrations',
    pattern:
      /(?:following\s+migrations?\s+have\s+failed|migration(?:\(s\)|s)?\s+(?:have\s+)?failed|found\s+failed\s+migrations)/i,
  },
  {
    kind: 'modified applied migrations',
    pattern: /modified\s+after\s+they\s+were\s+applied/i,
  },
  {
    kind: 'missing local migrations',
    pattern: /missing\s+from\s+the\s+local\s+migrations\s+directory/i,
  },
  {
    kind: 'diverged migration history',
    pattern:
      /(?:\bdiverged\b|local\s+migration\s+history\s+and\s+the\s+migrations\s+table.*different|the\s+last\s+common\s+migration\s+is:|not\s+(?:found|applied)\s+locally)/i,
  },
];

const EnvironmentVariableNameSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'environment variable name must match ^[A-Z][A-Z0-9_]*$');

const NonBlankStringSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, {
    error: 'value must not be blank',
  });

const PrismaMaintenanceVerdictSchema = z.strictObject({
  migration: z.string().min(1),
  sha256: Sha256HexSchema,
  reason: z.string().min(1),
});

const PrismaCompatibilityVerdictSchema = z.strictObject({
  migration: z.string().min(1),
  sha256: Sha256HexSchema,
  compatibility: z.enum(['online-compatible', 'maintenance-required']),
  reason: z.string().min(1),
});

/**
 * Configuration input accepted by `createPrismaMigrationAdapter`.
 *
 * All path fields (`schema`, `migrationsRoot`, `cwd`, `config`) are uniformly relative to the
 * repository/release root. Pass `cwd: '.'` to explicitly pin execution to the release root and
 * disable Prisma 7 workspace auto-discovery.
 */
export const PrismaMigrationAdapterInputSchema = z
  .strictObject({
    schema: CanonicalRelativePosixPathSchema,
    migrationsRoot: CanonicalRelativePosixPathSchema.optional(),
    cwd: z.union([z.literal('.'), CanonicalRelativePosixPathSchema]).optional(),
    config: CanonicalRelativePosixPathSchema.optional(),
    databaseUrlEnv: EnvironmentVariableNameSchema.optional(),
    id: NonBlankStringSchema.optional(),
    unsafeSqlPattern: NonBlankStringSchema.optional(),
    maintenanceVerdicts: z.array(PrismaMaintenanceVerdictSchema).optional(),
    compatibilityVerdicts: z.array(PrismaCompatibilityVerdictSchema).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.cwd !== undefined && value.cwd !== '.') {
      if (value.cwd === value.schema) {
        ctx.addIssue({
          code: 'custom',
          path: ['cwd'],
          message: 'cwd must name a directory rather than the schema path itself',
        });
      }
      if (value.config !== undefined && value.cwd === value.config) {
        ctx.addIssue({
          code: 'custom',
          path: ['cwd'],
          message: 'cwd must name a directory rather than the config file itself',
        });
      }
    }
    if (value.config !== undefined) {
      if (value.config === value.schema) {
        ctx.addIssue({
          code: 'custom',
          path: ['config'],
          message: 'config must name a Prisma config file rather than the schema path',
        });
      }
      if (
        value.cwd !== undefined &&
        value.cwd !== '.' &&
        value.cwd.startsWith(`${value.config}/`)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['cwd'],
          message: 'cwd cannot be nested under the Prisma config file path',
        });
      }
      if (value.schema.startsWith(`${value.config}/`)) {
        ctx.addIssue({
          code: 'custom',
          path: ['schema'],
          message: 'schema cannot be nested under the Prisma config file path',
        });
      }
    }
  });

/** Typed input for `createPrismaMigrationAdapter`. */
export type PrismaMigrationAdapterInput = z.input<
  typeof PrismaMigrationAdapterInputSchema
>;

function deriveMigrationsRoot(schema: string): string {
  const directory = path.posix.dirname(schema);
  return directory === '.' ? 'migrations' : `${directory}/migrations`;
}

function assertValidSqlPattern(source: string): void {
  try {
    new RegExp(source, 'i');
  } catch (error) {
    throw new Error(`Invalid Prisma migration unsafeSqlPattern: ${source}`, {
      cause: error,
    });
  }
}

/**
 * Resolves the inspection context, failing closed when a declared `databaseUrlEnv`
 * is missing or blank rather than falling through to an ambient `DATABASE_URL`.
 */
function resolveInspectionContext(
  context: ReleaseDatabaseInspectionContext,
  databaseUrlEnv: string | undefined,
): ReleaseDatabaseInspectionContext {
  if (databaseUrlEnv === undefined) return context;
  const url = context.environment[databaseUrlEnv];
  if (url === undefined || url.trim() === '') {
    throw new Error(
      `Prisma migration adapter requires non-empty release environment variable ${databaseUrlEnv}`,
    );
  }
  return {
    ...context,
    environment: { ...context.environment, DATABASE_URL: url },
  };
}

/**
 * Extracts pending migration names strictly from Prisma's unapplied-migrations block.
 *
 * Any failed, modified, missing, or diverged migration status fails closed even when
 * timestamped migration IDs also appear in the output.
 */
function parsePrismaPendingMigrations(details: string): string[] {
  const lines = details.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || PRISMA_MIGRATION_ID_RE.test(trimmed)) continue;
    const unhealthy = PRISMA_UNHEALTHY_STATUS_PATTERNS.find(({ pattern }) =>
      pattern.test(trimmed),
    );
    if (unhealthy !== undefined) {
      throw new Error(
        `Prisma migration status reported ${unhealthy.kind}; refusing to treat output as pending migrations:\n${details}`,
      );
    }
  }

  const headerIndices: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && PRISMA_PENDING_HEADER_RE.test(line.trim())) {
      headerIndices.push(index);
    }
  }
  const [headerIndex, extraHeaderIndex] = headerIndices;
  if (headerIndex === undefined || extraHeaderIndex !== undefined) {
    throw new Error(
      `Cannot determine pending Prisma migrations from status output:\n${details}`,
    );
  }

  const pending: string[] = [];
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (!PRISMA_MIGRATION_ID_RE.test(trimmed)) break;
    pending.push(trimmed);
  }
  if (pending.length === 0) {
    throw new Error(
      `Cannot determine pending Prisma migrations from status output:\n${details}`,
    );
  }
  if (new Set(pending).size !== pending.length) {
    throw new Error(
      `Prisma migration status reported duplicate pending migrations:\n${details}`,
    );
  }
  return pending;
}

function buildPrismaStatusCommand(input: {
  readonly schema: string;
  readonly effectiveCwd: string | undefined;
  readonly configPath: string | undefined;
}): ReleaseCommand {
  const schemaArg =
    input.effectiveCwd === undefined
      ? input.schema
      : path.posix.relative(input.effectiveCwd, input.schema);
  const args = ['x', '--no-install', 'prisma', 'migrate', 'status'];
  if (input.configPath !== undefined) {
    const configArg =
      input.effectiveCwd === undefined
        ? input.configPath
        : path.posix.relative(input.effectiveCwd, input.configPath);
    args.push('--config', configArg);
  }
  args.push('--schema', schemaArg);
  return {
    executable: 'bun',
    args,
    ...(input.effectiveCwd === undefined ? {} : { cwd: input.effectiveCwd }),
  };
}

/**
 * Creates a Prisma-configured `ReleaseDatabaseAdapter` over `createCommandMigrationAdapter`.
 *
 * Runs `bun x --no-install prisma migrate status`, resolving `--schema` and optional `--config`
 * relative to either the explicit `cwd` or an auto-discovered Prisma 7 workspace directory inside
 * the release root. Derives `migrationsRoot` from `schema` when omitted, validates `databaseUrlEnv`
 * fail-closed, and parses pending migrations strictly from Prisma's unapplied-migrations section.
 */
export function createPrismaMigrationAdapter(
  input: PrismaMigrationAdapterInput,
): ReleaseDatabaseAdapter {
  const config = PrismaMigrationAdapterInputSchema.parse(input);
  const id = config.id ?? PRISMA_ADAPTER_DEFAULT_ID;
  const migrationsRoot = config.migrationsRoot ?? deriveMigrationsRoot(config.schema);
  const unsafeSqlPattern = config.unsafeSqlPattern ?? DEFAULT_PRISMA_UNSAFE_SQL_PATTERN;
  assertValidSqlPattern(unsafeSqlPattern);

  const staticEffectiveCwd = config.cwd === '.' ? undefined : config.cwd;
  const buildInnerAdapter = (effectiveCwd: string | undefined): ReleaseDatabaseAdapter =>
    createCommandMigrationAdapter({
      id,
      status: buildPrismaStatusCommand({
        schema: config.schema,
        effectiveCwd,
        configPath: config.config,
      }),
      pendingLinePattern: PRISMA_MIGRATION_ID_PATTERN,
      migrationsRoot,
      migrationFile: PRISMA_MIGRATION_FILE,
      unsafeSqlPattern,
      ...(config.maintenanceVerdicts === undefined
        ? {}
        : { maintenanceVerdicts: config.maintenanceVerdicts }),
      ...(config.compatibilityVerdicts === undefined
        ? {}
        : { compatibilityVerdicts: config.compatibilityVerdicts }),
    });

  const inner = buildInnerAdapter(staticEffectiveCwd);

  return {
    id: inner.id,
    safetyPolicy: () => inner.safetyPolicy(),
    async inspect(context) {
      const effectiveContext = resolveInspectionContext(context, config.databaseUrlEnv);
      const effectiveCwd = await resolvePrismaExecutionCwd({
        releaseRoot: effectiveContext.releaseRoot,
        schema: config.schema,
        cwd: config.cwd,
        config: config.config,
      });
      const adapter =
        effectiveCwd === staticEffectiveCwd ? inner : buildInnerAdapter(effectiveCwd);
      const status = await adapter.inspect(effectiveContext);
      if (status.ready) return status;
      return {
        ...status,
        pending: parsePrismaPendingMigrations(status.details),
      };
    },
    assertSafe: (context, status) => inner.assertSafe(context, status),
  };
}
