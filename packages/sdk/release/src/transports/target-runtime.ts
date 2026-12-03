import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { readGitText } from '../system/repository-path.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import type { DeployMode } from './schemas.ts';
import { targetSsh } from './target-ssh.ts';

const DECLARATION_MAX_BYTES = 1024 * 1024;

/**
 * Asks the node a release targets which runtime it would run, and refuses before anything is
 * published, named or sent when that is not the runtime the commit declares.
 *
 * The node's own preflight asks the same question, but only once the commit is on origin and the
 * candidate is on its way: a project that raised its `packageManager` before the node's Bun was
 * upgraded learned it there, after paying for publication. The node is asked the way its release
 * launcher finds the runtime — the same non-interactive shell — so the answer is the one the
 * release would meet.
 */
export async function assertTargetRuntime(input: {
  config: ReleaseDeployConfig;
  mode: Exclude<DeployMode, 'actions'>;
  sha: string;
  ssh?: string;
}): Promise<void> {
  const { config } = input;
  const runtime = config.project.runtime;
  const question = runtime.node;
  if (!question) return;
  const declared = await question.declaredVersion((pathname) =>
    readGitText({
      projectRoot: config.projectRoot,
      sha: input.sha,
      pathname,
      maxBytes: DECLARATION_MAX_BYTES,
    }),
  );
  const [command, ...args] = question.versionCommand;
  const local = input.mode === 'local';
  const target = local ? 'this node' : config.project.sshHost;
  const remote = local
    ? null
    : await targetSsh({
        ssh: input.ssh ?? 'ssh',
        target: config.project,
        remote: buildRemoteShellCommand([command, ...args]),
      });
  const answer = await runStageCommand({
    command: remote ? remote.command : command,
    args: remote ? remote.args : args,
    cwd: config.projectRoot,
    descendants: remote ? remote.descendants : 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const actual = answer.stdout.trim();
  if (answer.exitCode === 0 && actual === declared) return;
  const observed =
    answer.exitCode === 0
      ? `runs ${runtime.id} ${actual || '(an empty answer)'}`
      : `does not answer \`${question.versionCommand.join(' ')}\` (exit ${answer.exitCode}${answer.stderr.trim() ? `: ${answer.stderr.trim().split('\n')[0]}` : ''})`;
  throw new Error(
    `release-node-runtime-drift: ${target} ${observed}, and ${input.sha.slice(0, 12)} declares ${runtime.id} ${declared}. ${question.remediation(declared)}`,
  );
}
