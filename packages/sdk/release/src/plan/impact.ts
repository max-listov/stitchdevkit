import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseImpactPolicy } from '../contract/adapters.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { assertReleaseMovesForward } from '../product/production-forwardness.ts';
import { matchesReleasePath } from './release-path-pattern.ts';

/** Every file the commit `sha` tracks: the inputs of a release measured from nothing. */
export async function listTrackedPathsAtSha(
  projectRoot: string,
  sha: string,
): Promise<string[]> {
  const output = await runStageCommand({
    command: 'git',
    args: ['ls-tree', '-r', '--name-only', GitShaSchema.parse(sha)],
    cwd: projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'require-zero' },
  });
  return output.stdout ? output.stdout.split('\n').filter(Boolean) : [];
}

type ReleaseImpact =
  | { decision: 'release'; changedPaths: string[] }
  | { decision: 'no-op'; changedPaths: string[] };

export async function analyzeReleaseImpact(input: {
  projectRoot: string;
  branch: string;
  fromSha: string;
  toSha: string;
  policy: ReleaseImpactPolicy;
}): Promise<ReleaseImpact> {
  /*
   * Every ignored path comes from the consumer; the engine owns no assumptions
   * about accountability files or repository layout.
   */
  const ignoredPaths = input.policy.ignoredPaths;
  const fromSha = GitShaSchema.parse(input.fromSha);
  const toSha = GitShaSchema.parse(input.toSha);
  for (const sha of [fromSha, toSha]) {
    const exists = await runStageCommand({
      command: 'git',
      args: ['cat-file', '-e', `${sha}^{commit}`],
      cwd: input.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (exists.exitCode !== 0) {
      throw new Error(`Impact boundary commit is unavailable: ${sha}`);
    }
  }

  if (fromSha === toSha) return { decision: 'no-op', changedPaths: [] };
  await assertReleaseMovesForward({
    repositoryRoot: input.projectRoot,
    branch: input.branch,
    activeSha: fromSha,
    targetSha: toSha,
  });

  const output = (
    await runStageCommand({
      command: 'git',
      args: ['diff', '--name-only', '--diff-filter=ACDMRTUXB', `${fromSha}..${toSha}`],
      cwd: input.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: {
        capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES },
        exit: 'require-zero',
      },
    })
  ).stdout;
  const changedPaths = output ? output.split('\n').filter(Boolean) : [];
  if (changedPaths.every((pathname) => matchesReleasePath(pathname, ignoredPaths))) {
    return { decision: 'no-op', changedPaths };
  }
  return { decision: 'release', changedPaths };
}
