import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

export const SNAPSHOT_REF_PREFIX = 'refs/devkit/snapshots';

/** The working tree as a git tree object, staged through the scratch index. */
export async function captureTree(
  root: string,
  environment: Record<string, string>,
  gitExecutable: string,
): Promise<string> {
  await runStageCommand({
    command: gitExecutable,
    args: ['add', '--all'],
    cwd: root,
    env: environment,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return (
    await runStageCommand({
      command: gitExecutable,
      args: ['write-tree'],
      cwd: root,
      env: environment,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
}

/** Replace the locally retained snapshot identity as one ref transaction. */
export async function replaceSnapshotRef(input: {
  root: string;
  sha: string;
  staleRefs: string[];
  gitExecutable: string;
}): Promise<void> {
  const target = `${SNAPSHOT_REF_PREFIX}/${input.sha}`;
  const transaction = [
    'start',
    `update ${target} ${input.sha}`,
    ...input.staleRefs.filter((ref) => ref !== target).map((ref) => `delete ${ref}`),
    'prepare',
    'commit',
    '',
  ].join('\n');
  await runStageCommand({
    command: input.gitExecutable,
    args: ['update-ref', '--stdin'],
    cwd: input.root,
    stdin: transaction,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
}
