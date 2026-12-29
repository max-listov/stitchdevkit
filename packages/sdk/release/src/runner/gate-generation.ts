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
 * against the old client. What generation writes is derived state; a tracked file that changes
 * meanwhile is refused, because the gates would then prove a tree other than the one the commit
 * holds. Git says what changed and not who did it, so the refusal names both causes. A root
 * outside Git tracks no file, so there is nothing generation could change behind a commit.
 */
export async function generateBeforeGates(
  project: Pick<RepositoryReleaseProject, 'commands'>,
  root: string,
): Promise<void> {
  const generate = project.commands.generate;
  if (!generate) return;
  const tracked = await isGitCheckout(root);
  const before = tracked ? await trackedChanges(root) : [];
  await runStageCommand({
    ...resolveReleaseCommand(root, generate),
    disableBunAutoInstall: true,
    preserveFailureOutput: true,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const after = tracked ? await trackedChanges(root) : [];
  const changed = [
    ...before.filter((line) => !after.includes(line)).map((line) => `- ${line}`),
    ...after.filter((line) => !before.includes(line)).map((line) => `+ ${line}`),
  ];
  if (changed.length > 0) {
    throw new Error(
      [
        `gate-generation-changed-tracked: tracked files changed while ${[generate.executable, ...generate.args].join(' ')} ran before the gates (git status, - before, + after):`,
        ...changed,
        'If generation wrote them, commit them or move its output out of the tracked tree. If somebody else edited them meanwhile, run the gate again',
      ].join('\n'),
    );
  }
}

/** The lines of `git status` about tracked files, whose first column may be a space. */
async function trackedChanges(root: string): Promise<string[]> {
  const { stdout } = await runStageCommand({
    command: 'git',
    args: ['status', '--porcelain=v1', '--untracked-files=no'],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: {
      capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES, trim: false },
      exit: 'require-zero',
    },
  });
  return stdout.split('\n').filter((line) => line !== '');
}
