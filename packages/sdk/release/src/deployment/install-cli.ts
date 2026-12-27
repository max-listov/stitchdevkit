import type { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  withDiagnosticCommandOutput,
  writeOperatorDescriptor,
} from '../engine/command-output.ts';
import { parseFixedNodeReleaseArguments } from '../node/release/cli-arguments.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import { applyDeploymentInstall, planDeploymentInstall } from './install.ts';
import {
  DeploymentInstallPlanChanged,
  DeploymentInstallResultSchema,
  DeploymentInstallSelectionSchema,
} from './install-contract.ts';
import { readBoundedEnvironmentStdin } from './install-environment.ts';

const USAGE = `Usage: deploy deployment-install plan|apply --node-id <id> --project <id> --deployment <id> --environment <name> --artifact-store <absolute-path> [--build-data-root <absolute-path>] [--version <version>] [--confirm <plan-digest>] [--environment-path <absolute-path> --environment-stdin]
Run on the prepared target node. Apply requires --confirm. Results are JSON on stdout.`;

function parseInstallArguments(args: string[]) {
  const [mode, ...flags] = args;
  if (mode !== 'plan' && mode !== 'apply') throw new Error(USAGE);
  const options = parseFixedNodeReleaseArguments(flags, {
    '--node-id': 'string',
    '--project': 'string',
    '--deployment': 'string',
    '--environment': 'string',
    '--artifact-store': 'string',
    '--build-data-root': 'string',
    '--version': 'string',
    ...(mode === 'apply'
      ? {
          '--confirm': 'string',
          '--environment-path': 'string',
          '--environment-stdin': 'flag',
        }
      : {}),
  });
  const selection = DeploymentInstallSelectionSchema.parse({
    deployment: {
      schemaVersion: 1,
      projectId: options['--project'],
      deploymentId: options['--deployment'],
      environment: options['--environment'],
    },
    nodeId: options['--node-id'],
    artifactStore: options['--artifact-store'],
    buildDataRoot: options['--build-data-root'],
    version: options['--version'],
  });
  const rawEnvironmentPath = options['--environment-path'];
  const environmentStdin = options['--environment-stdin'] === true;
  if ((rawEnvironmentPath !== undefined) !== environmentStdin) {
    throw new Error(
      '--environment-path and --environment-stdin must be provided together',
    );
  }
  const environmentPath =
    rawEnvironmentPath !== undefined
      ? AbsolutePathSchema.parse(rawEnvironmentPath)
      : null;
  return {
    selection,
    digest: mode === 'apply' ? Sha256HexSchema.parse(options['--confirm']) : null,
    environmentPath,
  };
}

export async function runDeploymentInstallCli(
  config: ReleaseDeployConfig<ReleaseProject>,
  args: string[],
  targetRoot?: string,
): Promise<number> {
  if (args.length <= 2 && args.some((flag) => flag === '--help' || flag === '-h')) {
    console.log(USAGE);
    return 0;
  }
  const { result, exitCode } = await executeInstall(config, args, targetRoot);
  const bytes = `${JSON.stringify(DeploymentInstallResultSchema.parse(result))}\n`;
  await writeOperatorDescriptor(1, new TextEncoder().encode(bytes));
  return exitCode;
}

async function executeInstall(
  config: ReleaseDeployConfig<ReleaseProject>,
  args: string[],
  targetRoot?: string,
): Promise<{
  result: z.input<typeof DeploymentInstallResultSchema>;
  exitCode: number;
}> {
  let request: ReturnType<typeof parseInstallArguments> | undefined;
  try {
    request = parseInstallArguments(args);
    const { selection, digest, environmentPath } = request;
    const environment =
      environmentPath !== null
        ? {
            targetPath: environmentPath,
            bytes: await readBoundedEnvironmentStdin(process.stdin, {
              sourceLabel: 'deployment-install --environment-stdin',
            }),
          }
        : undefined;
    const result = await withDiagnosticCommandOutput(() =>
      digest
        ? applyDeploymentInstall(config, selection, digest, environment, targetRoot)
        : planDeploymentInstall(config, selection, targetRoot),
    );
    return { result, exitCode: 0 };
  } catch (error) {
    console.error(describeFailure(error));
    const result: z.input<typeof DeploymentInstallResultSchema> = {
      schema: 'deployment-install-result/v1',
      status: 'refused',
      code: !request
        ? 'invalid-request'
        : error instanceof DeploymentInstallPlanChanged
          ? 'plan-changed'
          : request.digest
            ? 'installation-failed'
            : 'plan-unavailable',
      confirmedDigest: request?.digest ?? null,
      currentDigest:
        error instanceof DeploymentInstallPlanChanged ? error.currentDigest : null,
    };
    return { result, exitCode: request ? 1 : 2 };
  }
}
