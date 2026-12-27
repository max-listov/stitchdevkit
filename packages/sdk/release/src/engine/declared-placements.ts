import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { passportFacts, RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';

/** Read a proven commit, never turn a Git failure into an allocation request. */
export async function readReleasePassportAtSha(input: {
  repositoryRoot: string;
  sha: string;
}) {
  const sha = GitShaSchema.parse(input.sha);
  const git = (args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: input.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'judge' },
    });
  const repository = await git(['rev-parse', '--git-dir']);
  if (repository.exitCode !== 0)
    throw new Error(`release-source-repository-unreadable: ${input.repositoryRoot}`);
  const commit = await git(['cat-file', '-e', `${sha}^{commit}`]);
  if (commit.exitCode !== 0) throw new Error(`release-source-commit-unavailable: ${sha}`);
  const entry = await git(['ls-tree', sha, '--', RELEASE_PASSPORT_FILE]);
  if (entry.exitCode !== 0)
    throw new Error(
      `runtime-route-placement-unreadable: cannot inspect ${RELEASE_PASSPORT_FILE} at ${sha}`,
    );
  if (!entry.stdout.trim())
    throw new Error(
      `runtime-manifest-repository-undeclared: ${RELEASE_PASSPORT_FILE} is absent at ${sha}; declare identity.repositoryId before a release can acquire node bindings`,
    );
  if (!/^100(?:644|755) blob [0-9a-f]{40}\t\.passport\.json$/u.test(entry.stdout.trim()))
    throw new Error(
      `runtime-route-placement-unreadable: ${RELEASE_PASSPORT_FILE} at ${sha} must be a regular file`,
    );
  const blob = await git(['show', `${sha}:${RELEASE_PASSPORT_FILE}`]);
  const described = `${RELEASE_PASSPORT_FILE} at ${sha}`;
  if (blob.exitCode !== 0)
    throw new Error(`runtime-route-placement-unreadable: cannot read ${described}`);
  let written: unknown;
  try {
    written = JSON.parse(blob.stdout);
  } catch (error) {
    throw new Error(
      `runtime-route-placement-unreadable: ${described} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { source: blob.stdout, ...passportFacts(written, described) };
}
