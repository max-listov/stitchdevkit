import {
  type ReleasePublicSummary,
  ReleasePublicSummarySchema,
} from '../../../src/release-transition.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { runStageCommand } from '../engine/command.ts';
import {
  isProductVersionSubject,
  PRODUCT_VERSION_COMMIT_FORMAT,
} from '../product/product-version-commit.ts';
import { isSnapshotCommit } from '../product/production-forwardness.ts';

/** Optional metadata cannot hold the terminal phase behind an unavailable Git remote. */
const SUMMARY_QUERY_TIMEOUT_MS = 5_000;

/**
 * Read only the subject of the exact release commit, and only when the project
 * declares it public. HEAD, a commit body and an internal release intent are
 * never substitutes. Failure remains a closed reason code in the delivered data.
 */
export async function readReleasePublicSummary(input: {
  config: Pick<ReleaseDeployConfig, 'projectRoot' | 'releaseTransition'>;
  sha: string;
  command?: 'deploy' | 'rollback';
  snapshot?: boolean;
  sourceKnown?: boolean;
}): Promise<ReleasePublicSummary> {
  const source = input.config.releaseTransition?.publicSummary;
  if (source === undefined) return { status: 'unavailable', reason: 'not-declared' };
  if (source === 'none') return { status: 'none' };
  if (input.sourceKnown === false)
    return { status: 'unavailable', reason: 'source-unavailable' };
  const sha = GitShaSchema.safeParse(input.sha);
  if (!sha.success) return { status: 'unavailable', reason: 'invalid-source' };
  try {
    const snapshot = {
      repositoryRoot: input.config.projectRoot,
      sha: sha.data,
      timeoutMs: SUMMARY_QUERY_TIMEOUT_MS,
    };
    if (
      input.snapshot ||
      (await isSnapshotCommit(snapshot)) ||
      (input.command === 'rollback' &&
        (await isSnapshotCommit({ ...snapshot, remote: 'origin' })))
    )
      return { status: 'unavailable', reason: 'synthetic-source' };
    const subject = await runStageCommand({
      command: 'git',
      args: [
        '--no-replace-objects',
        'show',
        '--no-patch',
        '--no-show-signature',
        `--format=${PRODUCT_VERSION_COMMIT_FORMAT}`,
        `${sha.data}^{commit}`,
        '--',
      ],
      cwd: input.config.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: SUMMARY_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: 4096 }, exit: 'judge' },
    });
    if (subject.exitCode !== 0)
      throw new Error(
        `Git public subject query failed (${subject.exitCode}): ${subject.stderr || subject.stdout}`,
      );
    const [commit, text, ...trailer] = subject.stdout.split('\n');
    const provenance = trailer.join('\n').trim();
    if (commit !== sha.data || trailer.filter((line) => line !== '').length > 1)
      return { status: 'unavailable', reason: 'invalid-source' };
    if (provenance === 'none' || (text !== undefined && isProductVersionSubject(text)))
      return { status: 'unavailable', reason: 'synthetic-source' };
    if (provenance !== '') {
      if (!GitShaSchema.safeParse(provenance).success)
        return { status: 'unavailable', reason: 'invalid-source' };
      const parent = await runStageCommand({
        command: 'git',
        args: ['--no-replace-objects', 'rev-parse', `${sha.data}^`],
        cwd: input.config.projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: SUMMARY_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: 4096 }, exit: 'require-zero' },
      });
      if (parent.stdout !== provenance)
        return { status: 'unavailable', reason: 'invalid-source' };
    }
    const summary = ReleasePublicSummarySchema.safeParse({
      status: 'available',
      text,
      source: { kind: 'commit-subject', sha: sha.data },
    });
    return summary.success
      ? summary.data
      : { status: 'unavailable', reason: 'invalid-source' };
  } catch (error) {
    console.error(
      'release-public-summary-source-unavailable',
      { sha: sha.data, command: input.command ?? 'deploy' },
      error,
    );
    return { status: 'unavailable', reason: 'source-unavailable' };
  }
}
