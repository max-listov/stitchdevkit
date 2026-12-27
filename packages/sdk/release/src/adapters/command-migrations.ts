import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseCommandSchema } from '../contract/command-schema.ts';
import type {
  AdapterMigrationSafety,
  DatabaseStatus,
  JudgingDatabaseAdapter,
  ReleaseDatabaseAdapter,
  ReleaseDatabaseInspectionContext,
} from '../contract/database-adapters.ts';
import { resolveReleaseCommand } from '../contract/environment.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';

/** What a migration is judged by before it runs, whoever says which ones are pending. */
const JudgedMigrationsConfigSchema = z.object({
  id: z.string().min(1),
  migrationsRoot: z.string().min(1),
  migrationFile: z.string().min(1),
  unsafeSqlPattern: z.string().min(1),
  maintenanceVerdicts: z
    .array(
      z.object({
        migration: z.string().min(1),
        sha256: Sha256HexSchema,
        reason: z.string().min(1),
      }),
    )
    .default([]),
  compatibilityVerdicts: z
    .array(
      z.object({
        migration: z.string().min(1),
        sha256: Sha256HexSchema,
        compatibility: z.enum(['online-compatible', 'maintenance-required']),
        reason: z.string().min(1),
      }),
    )
    .optional(),
});

const CommandMigrationAdapterConfigSchema = JudgedMigrationsConfigSchema.extend({
  status: ReleaseCommandSchema,
  pendingLinePattern: z.string().min(1),
});

/**
 * Derived from the schema instead of declared twice.
 *
 * The hand-written twin had drifted: it marked `maintenanceVerdicts` optional
 * while the schema defaults it to an array, which forced a defensive `?.` on a
 * value that is never undefined.
 */
type CommandMigrationAdapterConfig = z.infer<typeof CommandMigrationAdapterConfigSchema>;

/** What a caller may pass: optional fields are still optional before parsing. */
type CommandMigrationAdapterInput = z.input<typeof CommandMigrationAdapterConfigSchema>;

function compilePattern(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error(`Invalid migration adapter pattern: ${source}`, {
      cause: error,
    });
  }
}

async function inspectMigrations(
  context: ReleaseDatabaseInspectionContext,
  config: CommandMigrationAdapterConfig,
): Promise<DatabaseStatus> {
  const result = await runStageCommand({
    ...resolveReleaseCommand(context.releaseRoot, config.status),
    env: { ...context.environment },
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const details = [result.stdout, result.stderr].filter(Boolean).join('\n');
  if (result.exitCode === 0) return { ready: true, pending: [], details };

  const pendingPattern = compilePattern(config.pendingLinePattern, 'i');
  const pending = details
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => pendingPattern.test(line));
  if (pending.length === 0) {
    throw new Error(`Cannot determine migration status:\n${details}`);
  }
  return { ready: false, pending, details };
}

async function assertMigrationSafety(
  releaseRoot: string,
  config: z.infer<typeof JudgedMigrationsConfigSchema>,
  status: DatabaseStatus,
): Promise<AdapterMigrationSafety[]> {
  /* Reads migration files from the release root; it reaches no database. */
  const unsafePattern = compilePattern(config.unsafeSqlPattern, 'i');
  const verdicts = new Map(
    config.maintenanceVerdicts.map((verdict) => [verdict.migration, verdict]),
  );
  const compatibilityVerdicts =
    config.compatibilityVerdicts === undefined
      ? null
      : new Map(
          config.compatibilityVerdicts.map((verdict) => [verdict.migration, verdict]),
        );
  const evidence: AdapterMigrationSafety[] = [];
  for (const migration of status.pending) {
    const sqlPath = path.join(
      releaseRoot,
      config.migrationsRoot,
      migration,
      config.migrationFile,
    );
    const sqlBytes = await readFile(sqlPath);
    const sha256 = sha256Hex(sqlBytes);
    const compatibilityVerdict = compatibilityVerdicts?.get(migration);
    if (compatibilityVerdict) {
      if (sha256 !== compatibilityVerdict.sha256) {
        throw new Error(
          `Compatibility-reviewed migration changed: ${migration} (${sha256} != ${compatibilityVerdict.sha256})`,
        );
      }
      operatorLine(
        `✓ ${compatibilityVerdict.compatibility}: ${migration} — ${compatibilityVerdict.reason}`,
      );
      evidence.push({
        migration,
        basis: 'compatibility-verdict',
        reason: compatibilityVerdict.reason,
        compatibility: compatibilityVerdict.compatibility,
        sha256,
      });
      continue;
    }
    const verdict = verdicts.get(migration);
    if (verdict) {
      if (sha256 !== verdict.sha256) {
        throw new Error(
          `Maintenance-reviewed migration changed: ${migration} (${sha256} != ${verdict.sha256})`,
        );
      }
      operatorLine(`✓ maintenance verdict: ${migration} — ${verdict.reason}`);
      evidence.push(
        compatibilityVerdicts
          ? {
              migration,
              basis: 'maintenance-verdict',
              reason: verdict.reason,
              compatibility: 'maintenance-required',
              sha256,
            }
          : {
              migration,
              basis: 'maintenance-verdict',
              reason: verdict.reason,
            },
      );
      continue;
    }
    if (compatibilityVerdicts) {
      throw new Error(
        `Migration compatibility is unknown: ${migration} has no exact-byte compatibility verdict`,
      );
    }
    const sql = sqlBytes.toString('utf8');
    const match = unsafePattern.exec(sql);
    if (match) {
      throw new Error(
        `Migration ${migration} requires a maintenance verdict: detected ${match[0]}`,
      );
    }
    evidence.push({ migration, basis: 'sql-scan', reason: null });
  }
  return evidence;
}

/** An adapter that is told which migrations are pending by a command of the project. */
export function createCommandMigrationAdapter(
  input: CommandMigrationAdapterInput,
): JudgingDatabaseAdapter {
  const config = CommandMigrationAdapterConfigSchema.parse(input);
  return createJudgedMigrationAdapter(config, (context) =>
    inspectMigrations(context, config),
  );
}

/** An adapter over files of SQL: `inspect` names the pending ones, their bytes are judged here. */
export function createJudgedMigrationAdapter(
  input: z.input<typeof JudgedMigrationsConfigSchema>,
  inspect: ReleaseDatabaseAdapter['inspect'],
): JudgingDatabaseAdapter {
  const config = JudgedMigrationsConfigSchema.parse(input);
  const verdictNames = new Set(
    config.maintenanceVerdicts.map((verdict) => verdict.migration),
  );
  if (verdictNames.size !== config.maintenanceVerdicts.length) {
    throw new Error('Migration maintenance verdicts contain duplicate names');
  }
  const compatibilityVerdictNames = new Set(
    config.compatibilityVerdicts?.map((verdict) => verdict.migration) ?? [],
  );
  if (
    config.compatibilityVerdicts &&
    compatibilityVerdictNames.size !== config.compatibilityVerdicts.length
  ) {
    throw new Error('Migration compatibility verdicts contain duplicate names');
  }
  const overlappingVerdict = [...compatibilityVerdictNames].find((migration) =>
    verdictNames.has(migration),
  );
  if (overlappingVerdict) {
    throw new Error(
      `Migration has both maintenance and compatibility verdicts: ${overlappingVerdict}`,
    );
  }
  return {
    id: config.id,
    safetyPolicy: () => ({
      compatibilityVerdictsRequired: config.compatibilityVerdicts !== undefined,
      migrationsRoot: config.migrationsRoot,
      migrationFile: config.migrationFile,
      unsafeSqlPattern: config.unsafeSqlPattern,
      reviewedMigrations: [
        ...new Set([
          ...config.maintenanceVerdicts.map((verdict) => verdict.migration),
          ...(config.compatibilityVerdicts?.map((verdict) => verdict.migration) ?? []),
        ]),
      ].sort(),
    }),
    inspect,
    assertSafe: (context, status) =>
      assertMigrationSafety(context.releaseRoot, config, status),
  };
}
