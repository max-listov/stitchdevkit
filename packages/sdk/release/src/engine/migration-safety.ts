import type { ReleaseProject } from '../contract/project.ts';
import { operatorLine } from './command-output.ts';
import { assertIncomingMigrationsSafe } from './incoming-migrations.ts';

export async function refuseUnsafeIncomingMigrations(input: {
  database: ReleaseProject['database'];
  databaseImpact: boolean | undefined;
  repositoryRoot: string;
  sha: string;
  previousSha: string | null;
}): Promise<void> {
  if (!input.database || input.databaseImpact === false) return;
  await assertIncomingMigrationsSafe({
    adapter: input.database.adapter,
    repositoryRoot: input.repositoryRoot,
    sha: input.sha,
    previousSha: input.previousSha,
    announce: (message) => operatorLine(message),
  });
}
