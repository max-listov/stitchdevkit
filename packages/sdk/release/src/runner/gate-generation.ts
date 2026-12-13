import { resolveReleaseCommand } from '../contract/environment.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { isGitCheckout } from './pre-deploy-check.ts';

/**
 * The code generation a release runs before its gates, run in the checkout the gates are about to
 * judge.
 *
 * A node installs the release and runs `commands.generate` (a Prisma client, for one) before it
 * builds; the gates of `devkit release gate` run in the working tree as it is. Without this step a
 * fresh checkout failed its gates with `Cannot find module '.prisma/client/default'` while the same
 * commit released green, and a checkout whose schema moved since its last generation was judged
 * against the old client. What generation writes is derived state; a tracked file it changes is
 * refused, because the gates would then prove a tree other than the one the commit holds. A root
 * outside Git tracks no file, so there is nothing generation could change behind a commit.
 */
export async function generateBeforeGates(
  project: Pick<RepositoryReleaseProject, 'commands'>,
  root: string,
): Promise<void> {
  const generate = project.commands.generate;
  if (!generate) return;
  const tracked = await isGitCheckout(root);
  const before = tracked ? await trackedChanges(root) : '';
  await runStageCommand({
    ...resolveReleaseCommand(root, generate),
    disableBunAutoInstall: true,
    preserveFailureOutput: true,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const after = tracked ? await trackedChanges(root) : '';
  if (after !== before) {
    throw new Error(
      `gate-generation-changed-tracked: ${[generate.executable, ...generate.args].join(' ')} changed tracked files before the gates:\n${after}\nCommit what generation writes, or move its output out of the tracked tree`,
    );
  }
}

async function trackedChanges(root: string): Promise<string> {
  return (
    await runStageCommand({
      command: 'git',
      args: ['status', '--porcelain=v1', '--untracked-files=no'],
      cwd: root,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
}
