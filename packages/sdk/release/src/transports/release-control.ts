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

export async function cancelRemoteRelease(input: {
  config: ReleaseDeployConfig;
  sha: string;
  executables?: { ssh?: string; scp?: string };
}): Promise<void> {
  const ssh = input.executables?.ssh ?? 'ssh';
  const scp = input.executables?.scp ?? 'scp';
  const remoteRoot = `/tmp/stitchdevkit-release-control-${process.pid}-${Date.now()}`;
  await buildReleaseArtifact(input.config, input.sha);
  await runStageCommand({
    command: ssh,
    args: [
      input.config.project.sshHost,
      buildRemoteShellCommand(['install', '-d', '-m', '700', remoteRoot]),
    ],
    cwd: input.config.projectRoot,
    descendants: {
      leave:
        'an ssh ControlPersist master from the operator configuration serves the next connection',
    },
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  try {
    await runStageCommand({
      command: scp,
      args: [
        '-r',
        ...(await releaseArtifactTransferFiles(input.config.artifactRoot)).map((name) =>
          path.join(input.config.artifactRoot, name),
        ),
        `${input.config.project.sshHost}:${remoteRoot}/`,
      ],
      cwd: input.config.projectRoot,
      descendants: {
        leave:
          'an ssh ControlPersist master from the operator configuration serves the next connection',
      },
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: ssh,
      args: [
        input.config.project.sshHost,
        buildRemoteShellCommand(['bash', '-c', cancelNodeScript(remoteRoot, input.sha)]),
      ],
      cwd: input.config.projectRoot,
      descendants: {
        leave:
          'an ssh ControlPersist master from the operator configuration serves the next connection',
      },
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  } finally {
    const cleanup = await runStageCommand({
      command: ssh,
      args: [
        input.config.project.sshHost,
        buildRemoteShellCommand(['rm', '-rf', remoteRoot]),
      ],
      cwd: input.config.projectRoot,
      descendants: {
        leave:
          'an ssh ControlPersist master from the operator configuration serves the next connection',
      },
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
