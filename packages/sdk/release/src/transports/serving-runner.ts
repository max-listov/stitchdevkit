import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { withRunScratch } from '../../../src/run-scratch.ts';
import {
  buildReleaseArtifact,
  releaseArtifactTransferFiles,
} from '../artifact/bundle.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { portableNodeScript } from './portable-userland.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { resolveActiveProductionSha } from './repository.ts';
import { targetScp, targetSsh } from './target-ssh.ts';

/**
 * Run one runner command on the node against the release it serves.
 *
 * The runner is built here, from this checkout's DevKit and the serving sha,
 * and shipped to a private directory on the node that is removed afterwards —
 * so a node reaches a fix in the engine without releasing again, and without
 * depending on a runner it may never have persisted. `lock` holds the
 * production lock every release takes; commands that yield to a release on
 * their own must not take it, or they would find themselves in their own way.
 */
export async function runServingRunner(input: {
  config: ReleaseDeployConfig;
  /** Arguments after `bun release-runner.js`, already safe for the shell. */
  command: string;
  lock: boolean;
  purpose: string;
  /** The commit whose runner is staged; the release production serves, unless a node has none yet. */
  sha?: string;
  /** Maintenance can outlast the short default used by captured host reads. */
  timeoutMs?: number;
  /**
   * Ends the network steps early, for a caller with a budget of its own. Removing the staged
   * directory is not one of them: it keeps its own deadline, so an abort leaves nothing behind.
   */
  signal?: AbortSignal;
  /** Local files staged beside the runner under their own names, for a command that reads one. */
  files?: readonly string[];
  /** The command is about to cross the execution boundary, after the runner is staged. */
  onInvoke?: () => void;
  /** Stream diagnostics and read this small answer from the staged runner's directory. */
  answerFile?: string;
  executables?: { ssh?: string; scp?: string };
}): Promise<{ sha: string; exitCode: number; stdout: string; stderr: string }> {
  return withRunScratch({ prefix: 'devkit-serving-runner' }, (scratch) =>
    runStagedServingRunner({
      ...input,
      config: { ...input.config, artifactRoot: path.join(scratch.root, 'runner') },
    }),
  );
}

async function runStagedServingRunner(input: Parameters<typeof runServingRunner>[0]) {
  const { config, signal } = input;
  const ssh = input.executables?.ssh ?? 'ssh';
  const scp = input.executables?.scp ?? 'scp';
  const sha = input.sha ?? (await resolveActiveProductionSha(config, ssh, signal));
  if (!sha)
    throw new Error(`${input.purpose} needs an active release; production is empty`);
  const remoteRoot = `/tmp/stitchdevkit-release-control-${process.pid}-${randomUUID()}`;
  let cleanupSafe = true;
  await buildReleaseArtifact(config, sha);
  const staging = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand(['install', '-d', '-m', '700', remoteRoot]),
  });
  await runStageCommand({
    command: staging.command,
    args: staging.args,
    cwd: config.projectRoot,
    descendants: staging.descendants,
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    signal,
  });
  try {
    const transfer = await targetScp({
      scp,
      target: config.project,
      recursive: true,
      sources: [
        ...(await releaseArtifactTransferFiles(config.artifactRoot)).map((name) =>
          path.join(config.artifactRoot, name),
        ),
        ...(input.files ?? []),
      ],
      destination: `${remoteRoot}/`,
    });
    await runStageCommand({
      command: transfer.command,
      args: transfer.args,
      cwd: config.projectRoot,
      descendants: transfer.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      signal,
    });
    input.onInvoke?.();
    const run = await targetSsh({
      ssh,
      target: config.project,
      remote: buildRemoteShellCommand([
        'bash',
        '-c',
        servingRunnerNodeScript({
          remoteRoot,
          lock: input.lock,
          command: input.command,
        }),
      ]),
    });
    if (input.answerFile) {
      cleanupSafe = false;
      await runStageCommand({
        command: run.command,
        args: run.args,
        cwd: config.projectRoot,
        descendants: run.descendants,
        output: 'operator',
        timeoutMs: input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
        signal,
      });
      cleanupSafe = true;
      const stdout = await readStagedAnswer({
        config,
        ssh,
        file: path.join(remoteRoot, input.answerFile),
      });
      return { sha, exitCode: 0, stdout, stderr: '' };
    }
    const outcome = await runStageCommand({
      command: run.command,
      args: run.args,
      cwd: config.projectRoot,
      timeoutMs: input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
      signal,
      descendants: run.descendants,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    return { sha, ...outcome };
  } finally {
    if (cleanupSafe)
      await cleanupServingRunner({ config, ssh, remoteRoot, purpose: input.purpose });
    else
      console.error(
        `Remote ${input.purpose} staging retained while node outcome is unknown: ${remoteRoot}`,
      );
  }
}

/**
 * The answer the shipped runner left in the private directory this release staged it in. That
 * directory is the release's own (made above with mode 700, removed below), not a file of the
 * deployment, so it is read back as what it is rather than asked of the node's evidence.
 */
async function readStagedAnswer(input: {
  config: ReleaseDeployConfig;
  ssh: string;
  file: string;
}): Promise<string> {
  const remote = await targetSsh({
    ssh: input.ssh,
    target: input.config.project,
    remote: buildRemoteShellCommand(['cat', input.file]),
  });
  return (
    await runStageCommand({
      command: remote.command,
      args: remote.args,
      cwd: input.config.projectRoot,
      descendants: remote.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
}

async function cleanupServingRunner(input: {
  config: ReleaseDeployConfig;
  ssh: string;
  remoteRoot: string;
  purpose: string;
}): Promise<void> {
  const { config, ssh, remoteRoot, purpose } = input;
  const remote = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand(['rm', '-rf', remoteRoot]),
  });
  const cleanup = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (cleanup.exitCode !== 0) {
    console.error(`Remote ${purpose} cleanup failed: ${cleanup.stderr}`);
  }
}

/** What the node runs for a serving-runner command: verify, optionally take the deploy lock, run. */
export function servingRunnerNodeScript(input: {
  remoteRoot: string;
  lock: boolean | undefined;
  command: string;
}): string {
  return portableNodeScript(
    [
      `cd ${input.remoteRoot}`,
      'devkit_sha256_check_quiet checksums.sha256',
      ...(input.lock
        ? [
            'LAUNCHER_SETTINGS=$(bun release-runner.js launcher-settings)',
            '{ IFS= read -r LOCK_FILE; IFS= read -r LOCK_WAIT; IFS= read -r _; } <<<"$LAUNCHER_SETTINGS"',
            '[ -n "$LOCK_FILE" ] && [ -n "$LOCK_WAIT" ]',
            'mkdir -p "$(dirname "$LOCK_FILE")"',
            'exec 9>"$LOCK_FILE"',
            'devkit_lock_descriptor "$LOCK_WAIT"',
          ]
        : []),
      `bun release-runner.js ${input.command}`,
    ].join(' && '),
  );
}
