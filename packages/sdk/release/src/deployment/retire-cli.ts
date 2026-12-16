#!/usr/bin/env bun
import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { runNodeCommandMain } from '../node/commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import {
  type DeploymentRetirementDriver,
  describeDeploymentRetirement,
  retireDeployment,
} from './retirement.ts';
import {
  createInstalledDeploymentRetirementDriver,
  installedRetirementPaths,
} from './retirement-driver.ts';
import {
  describeDeploymentRetirementPreview,
  previewDeploymentRetirement,
} from './retirement-preview.ts';

/** The option that carries each field of the deployment's identity. */
const RETIRE_IDENTITY_OPTIONS: Readonly<Record<string, string>> = {
  projectId: '--project',
  deploymentId: '--deployment',
  environment: '--environment',
};

/**
 * The verb, as something a person can run.
 *
 * Retirement existed as a function and a schema, which meant the only way to
 * take a deployment off a node was to write a program. Everything else about the
 * operation was already decided — the fixed order, the durable checkpoint, the
 * refusal to be reachable from cleanup or rollback — and none of it mattered
 * while nobody could invoke it.
 *
 * The options are fixed for the same reason every other node command's are: the
 * caller names a deployment, never a path, a unit or a command.
 */
export async function runDeploymentRetireCli(input: {
  args: string[];
  /** Absent means the node builds its own from its profile and catalog. */
  driver?: DeploymentRetirementDriver;
  stateRoot?: string;
  /** The node profile a preview reads its paths from; absent means the installed one. */
  profileFile?: string;
  write?: (value: string) => void;
  now?: () => Date;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--project': 'string',
    '--deployment': 'string',
    '--environment': 'string',
    '--reason': 'string',
    /* Fixed options carry values, so the irreversible step is spelled out. */
    '--remove-data': 'string',
    '--dry-run': 'flag',
  });
  const named = ReleaseObservationIdentitySchema.safeParse({
    schemaVersion: 1,
    projectId: options['--project'],
    deploymentId: options['--deployment'],
    environment: options['--environment'],
  });
  if (!named.success)
    throw new NodeCliUsageError(
      `${RETIRE_IDENTITY_OPTIONS[String(named.error.issues[0]?.path[0])] ?? '--project, --deployment and --environment'} names the deployment to retire: ${named.error.issues[0]?.message ?? 'it does not'}`,
      null,
    );
  const identity = named.data;
  const write = input.write ?? console.log;
  if (options['--dry-run'] !== undefined) {
    const paths = await installedRetirementPaths({
      ...(input.stateRoot ? { stateRoot: input.stateRoot } : {}),
      ...(input.profileFile ? { profileFile: input.profileFile } : {}),
    });
    write(
      describeDeploymentRetirementPreview(
        await previewDeploymentRetirement({
          stateRoot: paths.stateRoot,
          catalogFile: paths.catalogFile,
          observationStateRoot: paths.observationStateRoot,
          identity,
        }),
      ),
    );
    return 0;
  }
  const reason = nodeOption(z.string().min(1), options, '--reason');
  const removeData = nodeOption(
    z.enum(['yes', 'no']).default('no'),
    options,
    '--remove-data',
  );
  const record = await retireDeployment({
    stateRoot: input.stateRoot ?? hostAppsPlatformPaths({}).stateRoot,
    identity,
    reason,
    driver:
      input.driver ??
      (await createInstalledDeploymentRetirementDriver(
        input.stateRoot ? { stateRoot: input.stateRoot } : {},
      )),
    ...(removeData === 'yes' ? { removeData: true } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  write(describeDeploymentRetirement(record));
  /*
   * A partial retirement is not a success. It exits non-zero so that whatever
   * ran it notices, and the record on disk lets the next call continue.
   */
  return record.stoppedAt === null ? 0 : 1;
}

if (import.meta.main)
  await runNodeCommandMain(
    'deployment-retire',
    () => runDeploymentRetireCli({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
