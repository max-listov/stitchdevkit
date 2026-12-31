import { rm } from 'node:fs/promises';
import path from 'node:path';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { lstatOrNull } from '../fs-presence.ts';
import { writeProjectFile } from '../project-file.ts';
import {
  APP_DECLARATION_MODULE,
  RELEASE_RUNNER_PATH,
  resolveReleaseProjectModule,
} from '../release-project-modules.ts';
import {
  inspectDeclarationDeployConfigExport,
  migrateLintScriptToUniversalGatesSource,
} from './mechanical-lint-migration.ts';
import {
  type ConsumerMechanicalMigration,
  ConsumerMechanicalMigrationSchema,
} from './mechanical-migrations-schema.ts';
import { rerenderQualityPlugins } from './mechanical-plugins-migration.ts';
import {
  classifyReleaseRunnerSource,
  rewritePackageScriptsForDevkitRelease,
} from './mechanical-runner-migration.ts';
import { assertConsumerPath } from './paths.ts';
import { planPassportMigration } from './plan-passport.ts';

const MAX_MIGRATION_FILE_BYTES = 1_048_576;

function recordMigration(
  entry: ConsumerMechanicalMigration,
): ConsumerMechanicalMigration {
  return ConsumerMechanicalMigrationSchema.parse(entry);
}

async function migratePassport(
  consumerRoot: string,
  mode: 'dry-run' | 'apply',
): Promise<{
  migration: ConsumerMechanicalMigration | null;
  nextPassportText?: string | undefined;
}> {
  const passportFile = path.join(consumerRoot, PASSPORT_FILE);
  const currentText = await readBoundedRegularFileOrNull(
    passportFile,
    MAX_MIGRATION_FILE_BYTES,
  );
  if (currentText === null) return { migration: null };

  const packageContents = new Map<string, string>();
  let planned: Awaited<ReturnType<typeof planPassportMigration>>;
  try {
    planned = await planPassportMigration({
      consumerRoot,
      packageContents,
      apply: true,
    });
  } catch (error) {
    // tolerates: invalid or unsupported passport must never be mutated; reported as warning.
    return {
      migration: recordMigration({
        id: 'align-passport',
        status: 'warning',
        files: [PASSPORT_FILE],
        detail: `skipped ${PASSPORT_FILE} alignment: ${error instanceof Error ? error.message : String(error)}`,
      }),
    };
  }
  const nextText = packageContents.get(passportFile);
  if (nextText === undefined || nextText === currentText) return { migration: null };

  const reasons: string[] = [];
  if (planned.passport?.applied)
    reasons.push(`removed retired ${planned.passport.removed.join(', ')}`);
  if (planned.vocabulary?.applied) {
    reasons.push(`declared ${planned.vocabulary.declared}`);
  }
  const detail = reasons.join('; ') || `aligned ${PASSPORT_FILE}`;
  if (mode === 'apply') {
    await assertConsumerPath(consumerRoot, passportFile, 'passport migration');
    await writeProjectFile(passportFile, nextText);
  }
  return {
    migration: recordMigration({
      id: 'align-passport',
      status: mode === 'apply' ? 'applied' : 'planned',
      files: [PASSPORT_FILE],
      detail,
    }),
    nextPassportText: nextText,
  };
}

async function migrateLintScript(
  consumerRoot: string,
  mode: 'dry-run' | 'apply',
): Promise<ConsumerMechanicalMigration | null> {
  const resolved = await resolveReleaseProjectModule(consumerRoot);
  if (resolved.status === 'absent') return null;
  if (resolved.status === 'invalid') {
    return recordMigration({
      id: 'migrate-lint-to-universal-gates',
      status: 'warning',
      files: ['package.json'],
      detail: `skipped lint gate migration: invalid stitchdevkit.releaseModule (${resolved.reason})`,
    });
  }
  if (resolved.module === APP_DECLARATION_MODULE) return null;

  const declarationPath = path.join(consumerRoot, resolved.module);
  await assertConsumerPath(consumerRoot, declarationPath, 'release declaration');
  const source = await readBoundedRegularFileOrNull(
    declarationPath,
    MAX_MIGRATION_FILE_BYTES,
  );
  if (source === null) return null;

  const outcome = migrateLintScriptToUniversalGatesSource(source, resolved.module);
  if (outcome.status === 'unchanged') return null;
  if (outcome.status === 'warning') {
    return recordMigration({
      id: 'migrate-lint-to-universal-gates',
      status: 'warning',
      files: [resolved.module],
      detail: outcome.detail,
    });
  }
  if (mode === 'apply') {
    await writeProjectFile(declarationPath, outcome.nextSource);
  }
  return recordMigration({
    id: 'migrate-lint-to-universal-gates',
    status: mode === 'apply' ? 'applied' : 'planned',
    files: [resolved.module],
    detail: outcome.detail,
  });
}

async function retireBoilerplateRunner(
  consumerRoot: string,
  mode: 'dry-run' | 'apply',
): Promise<ConsumerMechanicalMigration[]> {
  const resolved = await resolveReleaseProjectModule(consumerRoot);
  const candidates = [RELEASE_RUNNER_PATH];
  if (resolved.status === 'found' && resolved.module !== APP_DECLARATION_MODULE) {
    const sibling = path.posix.join(path.posix.dirname(resolved.module), 'runner.ts');
    if (sibling !== 'runner.ts' && !candidates.includes(sibling)) {
      candidates.push(sibling);
    }
  }

  const results: ConsumerMechanicalMigration[] = [];
  for (const runnerRel of candidates) {
    const runnerAbs = path.join(consumerRoot, runnerRel);
    const runnerStat = await lstatOrNull(runnerAbs);
    if (runnerStat === null) continue;
    if (runnerStat.isSymbolicLink() || !runnerStat.isFile()) {
      results.push(
        recordMigration({
          id: 'retire-boilerplate-release-runner',
          status: 'warning',
          files: [runnerRel],
          detail: `kept ${runnerRel}: not a regular file`,
        }),
      );
      continue;
    }
    if (resolved.status !== 'found') {
      results.push(
        recordMigration({
          id: 'retire-boilerplate-release-runner',
          status: 'warning',
          files: [runnerRel],
          detail: `kept ${runnerRel}: no release declaration module found for devkit`,
        }),
      );
      continue;
    }

    const runnerDir = path.posix.dirname(runnerRel);
    const declDir = path.posix.dirname(resolved.module);
    const declSameDir = runnerDir === declDir;
    const expectedBasenames = declSameDir
      ? [path.posix.basename(resolved.module)]
      : ['project-config.ts', 'declaration.ts'];
    const runnerSource = await readBoundedRegularFileOrNull(
      runnerAbs,
      MAX_MIGRATION_FILE_BYTES,
    );
    if (runnerSource === null) continue;
    const classification = classifyReleaseRunnerSource(
      runnerSource,
      runnerRel,
      expectedBasenames,
    );
    if (classification.kind !== 'boilerplate') {
      results.push(
        recordMigration({
          id: 'retire-boilerplate-release-runner',
          status: 'warning',
          files: [runnerRel],
          detail: `kept ${runnerRel} because it contains custom logic (${classification.reason})`,
        }),
      );
      continue;
    }
    if (declSameDir) {
      const declText = await readBoundedRegularFileOrNull(
        path.join(consumerRoot, resolved.module),
        MAX_MIGRATION_FILE_BYTES,
      );
      if (declText !== null) {
        const exportCheck = inspectDeclarationDeployConfigExport(
          declText,
          resolved.module,
        );
        if (exportCheck !== 'no') {
          results.push(
            recordMigration({
              id: 'retire-boilerplate-release-runner',
              status: 'warning',
              files: [runnerRel],
              detail:
                exportCheck === 'yes'
                  ? `kept ${runnerRel}: ${resolved.module} exports releaseDeployConfig`
                  : `kept ${runnerRel}: ${resolved.module} has TypeScript syntax errors`,
            }),
          );
          continue;
        }
      }
    }

    const packageJsonPath = path.join(consumerRoot, 'package.json');
    const packageRaw = await readBoundedRegularFileOrNull(
      packageJsonPath,
      MAX_MIGRATION_FILE_BYTES,
    );
    const scriptRewrite: ReturnType<typeof rewritePackageScriptsForDevkitRelease> =
      packageRaw !== null
        ? rewritePackageScriptsForDevkitRelease(packageRaw, runnerRel)
        : { status: 'unchanged' };
    if (scriptRewrite.status === 'invalid') {
      results.push(
        recordMigration({
          id: 'retire-boilerplate-release-runner',
          status: 'warning',
          files: [runnerRel, 'package.json'],
          detail: `kept ${runnerRel}: ${scriptRewrite.detail}`,
        }),
      );
      continue;
    }

    const touchedFiles = [
      runnerRel,
      ...(scriptRewrite.status === 'changed' ? ['package.json'] : []),
    ];
    const scriptsNote =
      scriptRewrite.status === 'changed'
        ? ` and updated package.json scripts (${scriptRewrite.updatedScripts.join(', ')}) to devkit`
        : '';
    if (mode === 'apply') {
      await assertConsumerPath(consumerRoot, runnerAbs, 'boilerplate release runner');
      if (scriptRewrite.status === 'changed') {
        await assertConsumerPath(consumerRoot, packageJsonPath, 'package.json');
        await writeProjectFile(packageJsonPath, scriptRewrite.nextContent);
      }
      await rm(runnerAbs, { force: true });
    }
    results.push(
      recordMigration({
        id: 'retire-boilerplate-release-runner',
        status: mode === 'apply' ? 'applied' : 'planned',
        files: touchedFiles,
        detail: `retired boilerplate ${runnerRel}${scriptsNote}`,
      }),
    );
  }
  return results;
}

export interface RunConsumerMechanicalMigrationsInput {
  consumerRoot: string;
  mode: 'dry-run' | 'apply';
  /** Include `.passport.json` alignment (retired keys & owed vocabulary); default `true`. */
  includePassport?: boolean | undefined;
  /** Include `.devkit/plugins` re-rendering; default `true`. */
  includeQualityPlugins?: boolean | undefined;
  /** Override quality package root (defaults to consumer's installed stitchdevkit/quality, then running DevKit). */
  qualityPackageRoot?: string | undefined;
  /** Optional runner to execute the installed `devkit quality plugins` command during `apply`. */
  runQualityPlugins?: ((relativeDirectory: string) => Promise<void>) | undefined;
}

/**
 * Plan (`mode: 'dry-run'`) or execute (`mode: 'apply'`) safe, idempotent mechanical consumer
 * migrations: passport alignment, `scripts.lint` -> `universalGates`, boilerplate
 * `scripts/release/runner.ts` retirement, and `.devkit/plugins/*.grit` re-rendering.
 */
export async function runConsumerMechanicalMigrations(
  input: RunConsumerMechanicalMigrationsInput,
): Promise<ConsumerMechanicalMigration[]> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const migrations: ConsumerMechanicalMigration[] = [];
  let overridePassportText: string | undefined;

  if (input.includePassport !== false) {
    const passport = await migratePassport(consumerRoot, input.mode);
    if (passport.migration !== null) migrations.push(passport.migration);
    if (input.mode === 'dry-run' && passport.nextPassportText !== undefined) {
      overridePassportText = passport.nextPassportText;
    }
  }

  const lint = await migrateLintScript(consumerRoot, input.mode);
  if (lint !== null) migrations.push(lint);

  migrations.push(...(await retireBoilerplateRunner(consumerRoot, input.mode)));

  if (input.includeQualityPlugins !== false) {
    const plugins = await rerenderQualityPlugins({
      consumerRoot,
      mode: input.mode,
      qualityPackageRoot: input.qualityPackageRoot,
      overridePassportText,
      runQualityPlugins: input.runQualityPlugins,
    });
    if (plugins !== null) migrations.push(plugins);
  }

  return migrations;
}

/** Format recorded mechanical migrations as human-readable summary lines (empty when none). */
export function formatMechanicalMigrations(
  migrations: readonly ConsumerMechanicalMigration[],
): string[] {
  if (migrations.length === 0) return [];
  const lines = [`Mechanical migrations (${migrations.length}):`];
  for (const migration of migrations) {
    const files = migration.files.length > 0 ? ` [${migration.files.join(', ')}]` : '';
    lines.push(`  [${migration.status}] ${migration.id}: ${migration.detail}${files}`);
  }
  return lines;
}
