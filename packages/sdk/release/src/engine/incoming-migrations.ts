import path from 'node:path';
import type { ReleaseDatabaseAdapter } from '../contract/database-adapters.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';

function compilePattern(pattern: string): RegExp {
  return new RegExp(pattern, 'i');
}

/**
 * Migration directories this release introduces or edits, read out of the mirror
 * without a worktree — the release is not prepared yet, and not preparing it is
 * the point.
 */
async function changedMigrations(input: {
  repositoryRoot: string;
  previousSha: string;
  sha: string;
  migrationsRoot: string;
  migrationFile: string;
}): Promise<string[]> {
  const diff = await runStageCommand({
    command: 'git',
    args: [
      'diff',
      '--name-only',
      '--diff-filter=ACMR',
      `${input.previousSha}..${input.sha}`,
      '--',
      input.migrationsRoot,
    ],
    cwd: input.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: {
      capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES },
      exit: 'require-zero',
    },
  });
  const suffix = `/${input.migrationFile}`;
  const migrations = new Set<string>();
  for (const line of diff.stdout.split('\n')) {
    const file = line.trim();
    if (!file.endsWith(suffix)) continue;
    migrations.add(path.basename(path.dirname(file)));
  }
  return [...migrations].sort();
}

/** Whether the mirror can still name the release production is running. */
async function commitIsKnown(repositoryRoot: string, sha: string): Promise<boolean> {
  const commit = await runStageCommand({
    command: 'git',
    args: ['cat-file', '-e', `${sha}^{commit}`],
    cwd: repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  return commit.exitCode === 0;
}

/**
 * Demands the verdict a destructive migration needs while refusing is still free.
 *
 * Production remains authoritative and unchanged: only it knows what is still
 * pending, and only it can compare a verdict against the exact reviewed bytes.
 * The question answered here needs no database — the SQL and the verdicts both
 * live in the repository — and its answer does not change on the way to the
 * migrate stage, so asking it early costs two git commands instead of a prepared
 * candidate and a full gate wave.
 *
 * The window is what this release introduces: migrations added or edited between
 * the release production runs and the one being released. Judging every migration
 * instead would demand a retroactive verdict for every destructive migration a
 * project ever applied, which reviews nothing and blocks everything.
 *
 * Byte-exactness stays on production deliberately: captured command output is
 * trimmed, so hashing it here would refuse every correct verdict whose file ends
 * in a newline. A declared verdict therefore ends the question here, and whether
 * its bytes still match is asked where the file itself can be read.
 */
export async function assertIncomingMigrationsSafe(input: {
  adapter: ReleaseDatabaseAdapter;
  repositoryRoot: string;
  sha: string;
  previousSha: string | null;
  announce: (message: string) => void;
}): Promise<void> {
  /* A first release has no window; production judges it. */
  if (!input.previousSha || input.previousSha === input.sha) return;
  /*
   * Rewritten or pruned history can leave the running release unnameable here.
   * That is a window this check cannot compute, never a clean bill of health, so
   * it says so instead of passing silently.
   */
  if (!(await commitIsKnown(input.repositoryRoot, input.previousSha))) {
    input.announce(
      `→ incoming migration scan skipped: ${input.previousSha} is unknown to this repository; production remains the judge`,
    );
    return;
  }

  const policy = input.adapter.safetyPolicy();
  if (policy === null) return;
  const reviewed = new Set(policy.reviewedMigrations);
  const unsafe = compilePattern(policy.unsafeSqlPattern);

  const unverdicted: string[] = [];
  for (const migration of await changedMigrations({
    repositoryRoot: input.repositoryRoot,
    previousSha: input.previousSha,
    sha: input.sha,
    migrationsRoot: policy.migrationsRoot,
    migrationFile: policy.migrationFile,
  })) {
    if (reviewed.has(migration)) continue;
    if (policy.compatibilityVerdictsRequired) {
      unverdicted.push(migration);
      continue;
    }
    const file = path.join(policy.migrationsRoot, migration, policy.migrationFile);
    const sql = (
      await runStageCommand({
        command: 'git',
        args: ['show', `${input.sha}:${file}`],
        cwd: input.repositoryRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: {
          capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES },
          exit: 'require-zero',
        },
      })
    ).stdout;
    const match = unsafe.exec(sql);
    if (match) {
      throw new Error(
        `Migration ${migration} requires a maintenance verdict: detected ${match[0]}`,
      );
    }
  }
  /* Production refuses each of these at preflight, one release attempt per migration; all are named here at once. */
  if (unverdicted.length > 0)
    throw new Error(
      `Migration compatibility is unknown: ${unverdicted.join(', ')} ${unverdicted.length === 1 ? 'has' : 'have'} no exact-byte compatibility verdict; declare one per migration in the database adapter`,
    );
}
