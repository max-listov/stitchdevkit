import path from 'node:path';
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
import { targetScp, targetSsh } from './target-ssh.ts';

export async function cancelRemoteRelease(input: {
  config: ReleaseDeployConfig;
  sha: string;
  executables?: { ssh?: string; scp?: string };
}): Promise<void> {
  const ssh = input.executables?.ssh ?? 'ssh';
  const scp = input.executables?.scp ?? 'scp';
  const remoteRoot = `/tmp/stitchdevkit-release-control-${process.pid}-${Date.now()}`;
  await buildReleaseArtifact(input.config, input.sha);
  const target = input.config.project;
  const staging = await targetSsh({
    ssh,
    target,
    remote: buildRemoteShellCommand(['install', '-d', '-m', '700', remoteRoot]),
  });
  await runStageCommand({
    command: staging.command,
    args: staging.args,
    cwd: input.config.projectRoot,
    descendants: staging.descendants,
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  try {
    const transfer = await targetScp({
      scp,
      target,
      recursive: true,
      sources: (await releaseArtifactTransferFiles(input.config.artifactRoot)).map(
        (name) => path.join(input.config.artifactRoot, name),
      ),
      destination: `${remoteRoot}/`,
    });
    await runStageCommand({
      command: transfer.command,
      args: transfer.args,
      cwd: input.config.projectRoot,
      descendants: transfer.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const cancel = await targetSsh({
      ssh,
      target,
      remote: buildRemoteShellCommand([
        'bash',
        '-c',
        cancelNodeScript(remoteRoot, input.sha),
      ]),
    });
    await runStageCommand({
      command: cancel.command,
      args: cancel.args,
      cwd: input.config.projectRoot,
      descendants: cancel.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  } finally {
    const remove = await targetSsh({
      ssh,
      target,
      remote: buildRemoteShellCommand(['rm', '-rf', remoteRoot]),
    });
    const cleanup = await runStageCommand({
      command: remove.command,
      args: remove.args,
      cwd: input.config.projectRoot,
      descendants: remove.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (cleanup.exitCode !== 0) {
      console.error(`Remote release-control cleanup failed: ${cleanup.stderr}`);
    }
  }
}

/** What the node runs to cancel a release: verify the staged runner, then ask it to cancel. */
export function cancelNodeScript(remoteRoot: string, sha: string): string {
  return portableNodeScript(
    `cd ${remoteRoot} && devkit_sha256_check_quiet checksums.sha256 && bun release-runner.js cancel --sha ${sha}`,
  );
}
