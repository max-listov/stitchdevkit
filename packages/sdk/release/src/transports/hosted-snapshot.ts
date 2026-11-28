import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { assertRequestedCommit } from '../engine/stages/fetch-source.ts';
import {
  type RevisionPublicationReceiptContext,
  RevisionSourceSchema,
} from '../node/revision/revision-contract.ts';
import { isSnapshotCommit } from '../product/production-forwardness.ts';
import { dispatchedWorkflowRunId } from './publication.ts';

/** The workflow receives the source SHA, branch base and first parent the operator captured. */
export function hostedSnapshotSource() {
  const raw = Bun.env.DEVKIT_RELEASE_HOSTED_SNAPSHOT;
  if (!raw) return null;
  dispatchedWorkflowRunId();
  const source = RevisionSourceSchema.parse(JSON.parse(raw));
  if (source.kind !== 'workspace-snapshot')
    throw new Error('The hosted snapshot input must name a workspace snapshot');
  return source;
}

export async function verifyHostedSnapshot(
  config: ReleaseDeployConfig,
  source: Extract<
    RevisionPublicationReceiptContext['source'],
    { kind: 'workspace-snapshot' }
  >,
  head: string,
): Promise<void> {
  if (config.project.productRelease)
    throw new Error('product-release-requires-committed-source');
  if (head !== source.sha)
    throw new Error('Hosted snapshot checkout differs from its source');
  const base = await runStageCommand({
    command: 'git',
    args: [
      '--no-replace-objects',
      'rev-parse',
      '--verify',
      `refs/heads/${config.project.branch}`,
    ],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  if (base.stdout !== source.baseSha)
    throw new Error('Hosted snapshot branch differs from its captured base');
  if (
    !(await isSnapshotCommit({
      repositoryRoot: config.projectRoot,
      sha: head,
      remote: 'origin',
    }))
  )
    throw new Error(`Hosted snapshot is not published: ${head}`);
  await assertRequestedCommit({
    project: { ...config.project, repositoryRoot: config.projectRoot },
    sha: head,
    snapshotBase: source.baseSha,
    snapshotParent: source.parentSha,
  });
}
