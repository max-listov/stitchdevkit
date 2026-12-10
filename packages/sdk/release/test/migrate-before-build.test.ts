import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseDatabaseCapability } from '../src/contract/database-adapters.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A database whose whole state is one file outside every release tree. The
 * build script refuses to run until that file says "migrated", which is the
 * exact shape of a prerendering frontend: the build reads the database, so it
 * can only succeed after the migration has been applied.
 */
function fileDatabase(databaseState: string): ReleaseDatabaseCapability {
  return {
    adapter: {
      id: 'file-database',
      safetyPolicy: () => ({
        migrationsRoot: 'migrations',
        migrationFile: 'migration.sql',
        unsafeSqlPattern: 'DROP TABLE',
        reviewedMigrations: [],
      }),
      async inspect() {
        const migrated = await Bun.file(databaseState).exists();
        return migrated
          ? { ready: true, pending: [], details: 'migrated' }
          : { ready: false, pending: ['001_add_column'], details: 'pending' };
      },
      async assertSafe(_releaseRoot, status) {
        return status.pending.map((migration) => ({
          migration,
          basis: 'sql-scan',
          reason: null,
        }));
      },
    },
    migrate: {
      executable: 'bun',
      args: ['-e', `await Bun.write(${JSON.stringify(databaseState)}, 'migrated')`],
    },
    seed: { executable: 'bun', args: ['scripts/seed.ts'] },
    ordering: 'migrate-before-build',
  };
}

async function commitDatabaseReadingBuild(
  publisherRoot: string,
  databaseState: string,
  { failing = false } = {},
): Promise<string> {
  const guard = failing
    ? "throw new Error('build broken after migration');"
    : [
        `const state = (await Bun.file(${JSON.stringify(databaseState)}).exists())`,
        `  ? await Bun.file(${JSON.stringify(databaseState)}).text() : '';`,
        "if (state !== 'migrated') throw new Error('build requires the migrated database');",
      ].join('\n');
  await writeFile(
    path.join(publisherRoot, 'scripts/build.ts'),
    [
      "import { mkdir } from 'node:fs/promises';",
      guard,
      "await mkdir('.build-cache', { recursive: true });",
      "await Bun.write('.build-cache/value', 'built');",
      "await Bun.write('build-output', 'built');",
    ].join('\n'),
  );
  await runStageCommand({
    command: 'git',
    args: ['add', '.'],
    cwd: publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', 'database-reading build'],
    cwd: publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['push', 'origin', 'main'],
    cwd: publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

function withFileDatabase(project: ReleaseProject, databaseState: string) {
  return boundReleaseProject({ ...project, database: fileDatabase(databaseState) });
}

describe('migrate-before-build ordering', () => {
  test('bootstrap migrates and seeds before a database-reading build, and records why', async () => {
    const fixture = await createReleaseFixture();
    const databaseState = path.join(fixture.root, 'database-state');
    const sha = await commitDatabaseReadingBuild(fixture.publisherRoot, databaseState);
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha,
      project: withFileDatabase(fixture.project, databaseState),
    });

    await runRelease(options);

    const layout = createReleaseLayout(options);
    expect(await getActiveReleaseSha(layout)).toBe(sha);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.stages.map((stage) => stage.id)).toEqual([
      'sync',
      'prepare',
      'migrate',
      'seed',
      'build',
      'preflight',
      'activate',
      'verify',
      'cleanup',
    ]);
    expect(attempt.database.ordering).toBe('migrate-before-build');
    expect(attempt.database.migrationsApplied).toBeTrue();
    expect(attempt.database.safety).toEqual([
      {
        migration: '001_add_column',
        basis: 'sql-scan',
        reason: null,
        compatibility: 'legacy-undetermined',
        sha256: null,
      },
    ]);
    expect(attempt.gateEvidence?.mode).toBe('executed');
  });

  test('auto orders migrate and seed before build ahead of sealing', async () => {
    const fixture = await createReleaseFixture();
    const databaseState = path.join(fixture.root, 'database-state');
    const sha = await commitDatabaseReadingBuild(fixture.publisherRoot, databaseState);
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha,
      project: withFileDatabase(fixture.project, databaseState),
    });

    await runRelease(options);

    const layout = createReleaseLayout(options);
    expect(await getActiveReleaseSha(layout)).toBe(sha);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.stages.map((stage) => stage.id)).toEqual([
      'sync',
      'prepare',
      'migrate',
      'seed',
      'build',
      'preflight',
      'candidate',
      'activate',
      'verify',
      'cleanup',
    ]);
    expect(attempt.database.ordering).toBe('migrate-before-build');
    expect(attempt.database.migrationsApplied).toBeTrue();
  });

  test('a build failing after migration activates nothing and stays honest about the mutation', async () => {
    const fixture = await createReleaseFixture();
    const databaseState = path.join(fixture.root, 'database-state');
    const sha = await commitDatabaseReadingBuild(fixture.publisherRoot, databaseState, {
      failing: true,
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha,
      project: withFileDatabase(fixture.project, databaseState),
    });

    await expect(runRelease(options)).rejects.toThrow('Release build wave 1 failed');

    const layout = createReleaseLayout(options);
    expect(await getActiveReleaseSha(layout)).toBeNull();
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('build');
    expect(attempt.processActivation).toBeNull();
    expect(attempt.database.migrationsApplied).toBeTrue();
    expect(await Bun.file(databaseState).text()).toBe('migrated');
  });

  test('rehearse and deploy refuse the ordering they cannot honour', async () => {
    const fixture = await createReleaseFixture();
    const databaseState = path.join(fixture.root, 'database-state');
    const refusals: Array<{ command: 'rehearse' | 'deploy'; candidateDigest?: string }> =
      [{ command: 'rehearse' }, { command: 'deploy', candidateDigest: '0'.repeat(64) }];
    for (const refusal of refusals) {
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        ...refusal,
        project: withFileDatabase(fixture.project, databaseState),
      });
      await expect(runRelease(options)).rejects.toThrow(
        'cannot honour migrate-before-build ordering',
      );
    }
  });

  test('the project contract rejects an unknown ordering', async () => {
    const fixture = await createReleaseFixture();
    const databaseState = path.join(fixture.root, 'database-state');
    const result = ReleaseProjectSchema.safeParse({
      ...fixture.project,
      database: { ...fileDatabase(databaseState), ordering: 'migrate-eventually' },
    });
    expect(result.success).toBeFalse();
    expect(JSON.stringify(result.error?.issues)).toContain(
      'database capability is invalid',
    );
  });
});
