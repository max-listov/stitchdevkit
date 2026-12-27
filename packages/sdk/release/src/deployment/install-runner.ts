import path from 'node:path';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../../src/node-target-root.ts';
import { buildReleaseArtifact } from '../artifact/bundle.ts';
import {
  LAUNCHER_REFUSAL_FILE,
  LAUNCHER_REFUSAL_FILE_ENVIRONMENT,
  readLauncherRefusal,
} from '../artifact/launcher-refusal.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { releaseNodeContextArguments } from '../runner/runner-node-context.ts';
import { DeploymentInstallPlanChanged } from './install-contract.ts';

export async function buildInstallRunner(
  config: ReleaseDeployConfig<ReleaseProject>,
  sha: string,
  expected: string,
): Promise<void> {
  await buildReleaseArtifact(config, sha);
  if (
    (await fileSha256(path.join(config.artifactRoot, 'release-runner.js'))) !== expected
  )
    throw new Error('deployment-install-runner-changed');
}

/** A checked engine runs in its own process so operator diagnostics cannot enter the DTO. */
export async function runInstallRunner(input: {
  projectRoot: string;
  runnerRoot: string;
  options: ReleaseOptions & { releaseArtifact: string; invocationId: string };
  environmentBytes?: Uint8Array;
  targetRoot?: string;
}): Promise<void> {
  const { options, runnerRoot } = input;
  if (!options.plan || !options.deploymentInstall || !options.runnerSha256)
    throw new Error('deployment-install-runner-input-missing');
  const installFile = path.join(runnerRoot, 'deployment-install.json');
  await writeFileExactMode(installFile, JSON.stringify(options.deploymentInstall), {
    mode: 0o600,
  });
  try {
    await runStageCommand({
      command: process.execPath,
      args: [
        '--no-env-file',
        path.join(runnerRoot, 'release-runner.js'),
        'auto',
        '--sha',
        options.sha,
        '--runner-sha256',
        options.runnerSha256,
        '--deployment-install-file',
        installFile,
        '--invocation-id',
        options.invocationId,
        '--transport-run-id',
        `local-${options.invocationId}`,
        '--release-artifact',
        options.releaseArtifact,
        ...releaseNodeContextArguments(options),
        ...(options.buildDataRoot ? ['--build-data-root', options.buildDataRoot] : []),
      ],
      cwd: input.projectRoot,
      env: {
        [LAUNCHER_REFUSAL_FILE_ENVIRONMENT]: path.join(runnerRoot, LAUNCHER_REFUSAL_FILE),
        ...(input.targetRoot === undefined
          ? {}
          : { [NODE_ROOT_ENVIRONMENT]: input.targetRoot }),
      },
      ...(input.environmentBytes === undefined ? {} : { stdin: input.environmentBytes }),
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      output: 'operator',
    });
  } catch (cause) {
    const refusal = await readLauncherRefusal(runnerRoot);
    if (refusal?.code === 'deployment-install-plan-changed')
      throw new DeploymentInstallPlanChanged(null, new Error(refusal.detail, { cause }));
    throw cause;
  }
}
