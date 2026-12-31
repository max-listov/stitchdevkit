import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { CodedError } from '../../../src/coded-error.ts';
import { currentProcessEnvironment } from '../../../src/command.ts';
import { InstalledReleaseRefusal } from '../../../src/installed-release-refusal.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import type {
  StepOutputObserver,
  StepRefusalObserver,
} from '../../../src/step-output.ts';
import type { CommandRest } from '../node/command-rest.ts';
import type { runNodePlaceCli } from '../node/run-place-cli.ts';
import type { NodeUpdateInput } from '../node/update/update-lifecycle.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import type { DevkitStepHandle } from './cli-steps.ts';
import {
  becomeMachineRunLine,
  ProjectReleaseCommands,
  tryDelegateCompiledToProjectDevkit,
  tryDelegatePackageBinToMachineDevkit,
} from './compiled-delegation.ts';
import type { BegunStep } from './step-continued.ts';

interface DelegatedDispatchInput {
  readonly args: readonly string[];
  readonly signal?: AbortSignal;
  readonly cwd?: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowMachineDelegation?: boolean;
  readonly runPlace?: typeof runNodePlaceCli;
  /** This process was started for the command and for nothing else, so it may be another program meanwhile. */
  readonly ownsProcess?: boolean;
  readonly location?: Pick<NodeUpdateInput, 'platform' | 'targetRoot' | 'homeDirectory'>;
}

function writeLine(sink: (text: string) => void): (line: string) => void {
  return (line: string) => sink(`${line}\n`);
}

async function formatThrownError(
  command: string,
  error: unknown,
  stderr: (text: string) => void,
): Promise<number> {
  // load-on-demand: only a failed command words an error.
  const { codedMessage } = await loadOnDemand(() => import('./coded-message.ts'));
  // load-on-demand: only a failed command words an error.
  const { formatCliError, suggestNextCommand } = await loadOnDemand(
    () => import('./errors.ts'),
  );
  const message =
    error instanceof InstalledReleaseRefusal || error instanceof CodedError
      ? codedMessage(error)
      : error instanceof Error
        ? error.message
        : String(error);
  stderr(
    formatCliError({
      command,
      message,
      nextCommand: suggestNextCommand(command, error),
    }),
  );
  return 1;
}

/** Runs a command that refuses its own command line, and answers a request for its usage with it. */
async function answerNodeCommand(
  input: DelegatedDispatchInput,
  command: string,
  run: () => Promise<number>,
): Promise<number> {
  // load-on-demand: only a command that refuses its own command line needs its parser.
  const { NodeCliUsageError } = await loadOnDemand(
    () => import('../node/release/cli-arguments.ts'),
  );
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof NodeCliUsageError)) throw error;
    if (error.help) {
      input.stdout(`${error.message}\n`);
      return 0;
    }
    // load-on-demand: only a failed command words an error.
    const { formatCliError } = await loadOnDemand(() => import('./errors.ts'));
    input.stderr(
      formatCliError({
        command,
        message: error.message,
        nextCommand: `devkit ${command} --help`,
      }),
    );
    return 2;
  }
}

/** The flags that ask `devkit` itself, not a command: its help and its version. */
const DEVKIT_OWN_FLAGS: ReadonlySet<string> = new Set([
  '--help',
  '-h',
  '--version',
  '-v',
]);

/**
 * `devkit` without a command opens what a person on a node opens it for: the applications of the
 * node (`devkit apps`, a live view on a terminal, a list elsewhere). Flags without a command go to
 * it too (`devkit --json` is `devkit apps --json`); help and version stay `devkit`'s own. The state
 * of the DevKit installation is `devkit status`.
 */
export function withDefaultCommand(args: readonly string[]): readonly string[] {
  const [first] = args;
  if (first === undefined) return ['apps'];
  if (DEVKIT_OWN_FLAGS.has(first)) return args;
  /* A flag before a command is that command's (`devkit --json consumer-update …`). */
  if (args.every((arg) => arg.startsWith('-'))) return ['apps', ...args];
  return args;
}

function looksLikeReleaseHelpRequest(command: string, rest: readonly string[]): boolean {
  if (command === 'release' && rest[0] === 'help') return true;
  for (const token of rest) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

// load-on-demand: only a request for help reads the usage texts.
async function maybePrintReleaseHelp(
  command: string,
  rest: readonly string[],
  stdout: (text: string) => void,
): Promise<boolean> {
  if (
    !ProjectReleaseCommands.has(command) ||
    !looksLikeReleaseHelpRequest(command, rest)
  ) {
    return false;
  }
  const releaseArgs = command === 'release' ? [...rest] : [command, ...rest];
  const { offlineReleaseCommandHelp } = await loadOnDemand(
    () => import('../release/project-command-usage.ts'),
  );
  const help = offlineReleaseCommandHelp(releaseArgs, 'devkit release');
  if (help === null) return false;
  stdout(`${help}\n`);
  return true;
}

/** What the compiled program has not: the parsers of the source rules and the bundler of a release. */
const PROJECT_INSTALL_COMMANDS: ReadonlySet<string> = new Set([
  'quality',
  'land',
  'installable',
  'verify --gate',
]);

function insidePackage(directory: string): boolean {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, 'package.json'))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/**
 * The compiled program gives a command of a project to the DevKit that project installed. Asked where there is
 * none, it says so for the commands it cannot run itself, instead of failing on a file it does not carry.
 * Outside every project there is nothing to install, so the refusal sends the caller to one.
 *
 * `quality stamp` needs none of the parsers and runs anywhere: a task for another project is often written
 * outside all of them.
 */
function refuseWithoutProjectInstall(
  command: string,
  rest: readonly string[],
  cwd: string,
): void {
  if (!Bun.main.includes('$bunfs')) return;
  if (command === 'quality' && rest[0] === 'stamp') return;
  const asked =
    command === 'verify' && rest.includes('--gate') ? 'verify --gate' : command;
  if (!PROJECT_INSTALL_COMMANDS.has(asked)) return;
  if (!insidePackage(cwd))
    throw new CodedError(
      `${command}-project-required`,
      `devkit ${asked} runs in a project with stitchdevkit installed, and ${cwd} is in none`,
    );
  throw new CodedError(
    `${command}-project-install-required`,
    `devkit ${asked} runs in a project with stitchdevkit installed; run bun install in the project first`,
  );
}

// load-on-demand: one call runs one command, and each command loads its own code.
async function dispatchRepositoryToolSubcommand(input: {
  readonly command: string;
  readonly rest: readonly string[];
  readonly cwd: string;
  readonly dispatch: DelegatedDispatchInput;
  readonly onStepOutput?: StepOutputObserver;
  readonly onStepRefusal?: StepRefusalObserver;
}): Promise<number | null> {
  const { command, rest, cwd, dispatch, onStepOutput, onStepRefusal } = input;
  const toStep = {
    ...(onStepOutput ? { onStepOutput } : {}),
    ...(onStepRefusal ? { onStepRefusal } : {}),
  };
  refuseWithoutProjectInstall(command, rest, cwd);
  if (command === 'doctor') {
    const { runDoctorCli } = await loadOnDemand(
      () => import('../../../src/doctor-cli.ts'),
    );
    return await runDoctorCli(rest, {
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'site') {
    const { runSiteCli } = await loadOnDemand(() => import('../site/cli.ts'));
    return await runSiteCli(rest, { ...dispatch, cwd });
  }

  if (command === 'installable') {
    const { runInstallableReleaseCli } = await loadOnDemand(
      () => import('../installable-release/cli.ts'),
    );
    const environment = dispatch.env ?? currentProcessEnvironment();
    return await runInstallableReleaseCli(rest, {
      ...dispatch,
      cwd,
      environment,
      home: environment.HOME || homedir(),
    });
  }

  if (command === 'verify') {
    const { runVerifyCli } = await loadOnDemand(
      () => import('../../../src/consumer-verify-cli.ts'),
    );
    return await runVerifyCli(rest, {
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'quality' && rest[0] === 'stamp') {
    const { runStampCli } = await loadOnDemand(
      () => import('../../../quality/src/cli-stamp.ts'),
    );
    return await runStampCli(rest.slice(1), {
      cwd,
      environment: dispatch.env ?? currentProcessEnvironment(),
      ...(onStepOutput ? { onStepOutput } : {}),
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'quality') {
    const { runQualityCli } = await loadOnDemand(
      () => import('../../../quality/src/semantic-cli.ts'),
    );
    const io = {
      ...(onStepOutput ? { onStepOutput } : {}),
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    };
    const environment = dispatch.env ?? currentProcessEnvironment();
    const [operation, ...args] = rest;
    if (operation !== 'check' || args.includes('--help') || args.includes('-h'))
      return await runQualityCli(rest, { cwd, environment, ...io });
    const { runQualityCheck } = await loadOnDemand(
      () => import('../node/quality-check-run.ts'),
    );
    return await runQualityCheck({
      ...io,
      args,
      cwd,
      project: await passportProjectOf(cwd),
      environment,
      check: (output) => runQualityCli(rest, { cwd, environment, ...output }),
    });
  }

  if (command === 'doc') {
    const { runDocCli } = await loadOnDemand(
      () => import('../../../quality/src/doc-cli.ts'),
    );
    return await runDocCli(rest, {
      cwd,
      ...toStep,
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'evidence') {
    const { runEvidenceCli } = await loadOnDemand(
      () => import('../../../quality/src/evidence-cli.ts'),
    );
    return await runEvidenceCli(rest, {
      cwd,
      environment: dispatch.env ?? currentProcessEnvironment(),
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'task') {
    const { runTaskCli } = await loadOnDemand(
      () => import('../../../quality/src/task-cli.ts'),
    );
    return await runTaskCli(rest, {
      cwd,
      ...toStep,
      environment: dispatch.env ?? currentProcessEnvironment(),
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'delivery') {
    const { runDeliveryCli } = await loadOnDemand(() => import('../run/delivery-cli.ts'));
    return await runDeliveryCli(rest, {
      cwd,
      environment: dispatch.env ?? currentProcessEnvironment(),
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'batch') {
    const { runBatchCli } = await loadOnDemand(() => import('../run/batch-cli.ts'));
    return await runBatchCli(rest, {
      cwd,
      environment: dispatch.env ?? currentProcessEnvironment(),
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'projects') {
    const { runMachineProjectsCli } = await loadOnDemand(
      () => import('../../../quality/src/project/machine-cli.ts'),
    );
    return await runMachineProjectsCli(rest, {
      cwd,
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'backup') {
    const { runBackupCli } = await loadOnDemand(() => import('../work-backup/cli.ts'));
    return await runBackupCli(rest, {
      cwd,
      out: writeLine(dispatch.stdout),
      err: writeLine(dispatch.stderr),
    });
  }

  if (command === 'preview') {
    const { runPackagePreviewCli } = await loadOnDemand(
      () => import('../../../src/package-preview-cli.ts'),
    );
    return await runPackagePreviewCli(rest, {
      stdout: writeLine(dispatch.stdout),
      ...(onStepOutput ? { onStepOutput } : {}),
    });
  }

  if (command === 'vendored') {
    const { runVendoredCli } = await loadOnDemand(
      () => import('../../../src/vendored-archives-cli.ts'),
    );
    return await runVendoredCli(rest, { stdout: writeLine(dispatch.stdout) });
  }

  if (command === 'artifact-gate') {
    const { runArtifactGateCli } = await loadOnDemand(
      () => import('../artifact-channel/gate-cli.ts'),
    );
    return await runArtifactGateCli(rest, {
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'land') {
    const { runBatchLandCli } = await loadOnDemand(
      () => import('../../../src/batch-land/cli.ts'),
    );
    return await runBatchLandCli(rest, {
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'deps') {
    const { runDepsCli } = await loadOnDemand(() => import('../../../src/deps-cli.ts'));
    return await runDepsCli(rest, {
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'sqlite') {
    const { runSqliteCli } = await loadOnDemand(
      () => import('../../../src/sqlite-cli.ts'),
    );
    return await runSqliteCli(rest, {
      cwd,
      env: dispatch.env ?? Bun.env,
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  if (command === 'prisma') {
    const { runPrismaCli } = await loadOnDemand(
      () => import('../../../src/prisma-cli.ts'),
    );
    return await runPrismaCli(rest, {
      cwd,
      ...(dispatch.env ? { env: dispatch.env } : {}),
      stdout: writeLine(dispatch.stdout),
      stderr: writeLine(dispatch.stderr),
    });
  }

  return null;
}

/**
 * Attempt to dispatch a top-level delegated `devkit <subcommand>`.
 * Returns `null` when the command belongs to `runTerminalCli` in `devkit-cli.ts`.
 */
// load-on-demand: one call runs one command, and each command loads its own code.
export async function dispatchDelegatedDevkitSubcommand(
  input: DelegatedDispatchInput,
): Promise<number | null> {
  const [command, ...rest] = withDefaultCommand(input.args);
  if (!command || command.startsWith('-')) return null;
  const cwd = input.cwd ?? process.cwd();

  const delegated = await tryDelegateCompiledToProjectDevkit({
    cwd,
    subcommand: command,
    args: rest,
    env: input.env,
    stderr: input.stderr,
  });
  if (delegated.delegated) return delegated.exitCode ?? 0;

  if (input.allowMachineDelegation) {
    await becomeMachineRunLine({ subcommand: command, args: rest });
    const machineDelegated = await tryDelegatePackageBinToMachineDevkit({
      cwd,
      subcommand: command,
      args: rest,
      env: input.env,
    });
    if (machineDelegated.delegated) return machineDelegated.exitCode ?? 0;
  }

  const sleep =
    input.ownsProcess && command === 'run'
      ? await (await loadOnDemand(() => import('../node/command-rest.ts'))).commandRest([
          command,
          ...rest,
        ])
      : undefined;
  const step = (input.env ?? currentProcessEnvironment()).STITCHKIT_STEPS
    ? await openStep(command, rest, cwd, sleep?.resumed?.state.step ?? null)
    : null;
  try {
    const code = await dispatchDelegatedBody(command, rest, cwd, input, step, sleep);
    step?.finishExit(code);
    return code;
  } finally {
    step?.dispose();
  }
}

/** Tell whoever started the command what it does, as the step a run that slept was told as before. */
async function openStep(
  command: string,
  rest: readonly string[],
  cwd: string,
  begun: BegunStep | null,
): Promise<DevkitStepHandle | null> {
  // load-on-demand: only a command that somebody wants to be told about words its step.
  const { openDevkitStep } = await loadOnDemand(() => import('./cli-steps.ts'));
  const open = () => openDevkitStep(command, rest, cwd);
  if (begun === null) return open();
  // load-on-demand: only a run that slept has a step to go on with.
  const { continueStep } = await loadOnDemand(() => import('./step-continued.ts'));
  return continueStep(begun, Bun.env, open);
}

// load-on-demand: one call runs one command, and each command loads its own code.
async function dispatchDelegatedBody(
  command: string,
  rest: readonly string[],
  cwd: string,
  input: DelegatedDispatchInput,
  step: DevkitStepHandle | null,
  sleep: CommandRest | undefined,
): Promise<number | null> {
  const onStepOutput = step?.onStepOutput;
  try {
    if (command === 'run') {
      if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
        const { RUN_USAGE } = await loadOnDemand(
          () => import('../node/run-place-args.ts'),
        );
        input.stdout(`${RUN_USAGE}\n`);
        return 0;
      }
      const runPlace =
        input.runPlace ??
        (await loadOnDemand(() => import('../node/run-place-cli.ts'))).runNodePlaceCli;
      return await runPlace(rest, {
        ...(onStepOutput ? { onStepOutput } : {}),
        ...(sleep ? { rest: sleep } : {}),
      });
    }

    if (command === 'dev') {
      const { runDevStandCli } = await loadOnDemand(() => import('../dev-stand/cli.ts'));
      const errorLines: string[] = [];
      const code = await runDevStandCli(rest, {
        cwd,
        hostSurface: true,
        write: writeLine(input.stdout),
        writeError: (line) => errorLines.push(line),
      });
      if (errorLines.length > 0) {
        const { formatCliError } = await loadOnDemand(() => import('./errors.ts'));
        for (const line of errorLines) {
          input.stderr(
            formatCliError({
              command: 'dev',
              message: line.replace(/^error:\s*/u, ''),
            }),
          );
        }
      }
      return code;
    }

    if (command === 'process') {
      const { runQuickRunCli } = await loadOnDemand(() => import('../quick-run/cli.ts'));
      return await runQuickRunCli({
        cwd,
        args: rest,
        program: 'devkit process',
        write: writeLine(input.stdout),
        ...(onStepOutput ? { onStepOutput } : {}),
      });
    }

    const repositoryToolCode = await dispatchRepositoryToolSubcommand({
      command,
      rest,
      cwd,
      dispatch: input,
      ...(step === null
        ? {}
        : { onStepOutput: step.onStepOutput, onStepRefusal: step.onStepRefusal }),
    });
    if (repositoryToolCode !== null) return repositoryToolCode;

    if (command === 'apps-install') {
      const { runHostAppsInstallProtocol } = await loadOnDemand(
        () => import('../host-apps/install-cli.ts'),
      );
      return await runHostAppsInstallProtocol({
        args: [...rest],
        ...(input.location?.platform ? { platform: input.location.platform } : {}),
        ...(input.location?.homeDirectory
          ? { homeDirectory: input.location.homeDirectory }
          : {}),
        write: writeLine(input.stdout),
      });
    }

    if (command === 'apps') {
      const { runHostAppsCli } = await loadOnDemand(() => import('../apps/cli.ts'));
      return await runHostAppsCli({
        args: [...rest],
        write: input.stdout,
        stderr: input.stderr,
        ...(input.env ? { env: input.env } : {}),
      });
    }

    if (command === 'settings') {
      const { runNodeSettingsCli } = await loadOnDemand(
        () => import('../node/settings/cli.ts'),
      );
      return await runNodeSettingsCli({
        args: rest,
        ...input.location,
        stdout: input.stdout,
        stderr: input.stderr,
      });
    }

    if (command === 'queue') {
      const { runNodeRunQueueCli } = await loadOnDemand(
        () => import('../node/run-queue-cli.ts'),
      );
      return await answerNodeCommand(input, command, () =>
        runNodeRunQueueCli({
          args: rest,
          ...(input.location?.targetRoot
            ? { targetRoot: input.location.targetRoot }
            : {}),
          write: writeLine(input.stdout),
          ...(input.env ? { env: input.env } : {}),
          ...(onStepOutput ? { onStepOutput } : {}),
        }),
      );
    }

    if (command === 'release-history') {
      const { runReleaseHistoryCli } = await loadOnDemand(
        () => import('../release-history/cli.ts'),
      );
      return await answerNodeCommand(input, command, () =>
        runReleaseHistoryCli({
          args: rest,
          write: writeLine(input.stdout),
          ...(onStepOutput ? { onStepOutput } : {}),
        }),
      );
    }

    if (command === 'env') {
      const { runDevkitEnvCommand } = await loadOnDemand(() => import('./env.ts'));
      const first = rest[0];
      const wantsHelp =
        !first ||
        first === '--help' ||
        first === '-h' ||
        first === 'help' ||
        rest.includes('--help') ||
        rest.includes('-h');
      if (wantsHelp) {
        return await runDevkitEnvCommand({
          cwd,
          args: rest,
          write: writeLine(input.stdout),
        });
      }
      const { findReleaseProject } = await loadOnDemand(
        () => import('../runner/release-runner-bin.ts'),
      );
      const hasProject = await findReleaseProject(cwd)
        .then(() => true)
        // tolerates: cwd without a release declaration falls back to standalone `devkit env`.
        .catch(() => false);
      if (hasProject) {
        const { runReleaseRunnerCli } = await loadOnDemand(
          () => import('../runner/release-runner-cli.ts'),
        );
        return await runReleaseRunnerCli(['env', ...rest], {
          cwd,
          write: writeLine(input.stdout),
          writeError: writeLine(input.stderr),
          ...(input.location?.targetRoot
            ? { node: { targetRoot: input.location.targetRoot } }
            : {}),
        });
      }
      return await runDevkitEnvCommand({
        cwd,
        args: rest,
        ...(input.location?.targetRoot
          ? { node: { targetRoot: input.location.targetRoot } }
          : {}),
        write: writeLine(input.stdout),
      });
    }

    if (await maybePrintReleaseHelp(command, rest, input.stdout)) return 0;

    if (ProjectReleaseCommands.has(command)) {
      const { runReleaseRunnerCli } = await loadOnDemand(
        () => import('../runner/release-runner-cli.ts'),
      );
      const releaseArgs = command === 'release' ? [...rest] : [command, ...rest];
      return await runReleaseRunnerCli(releaseArgs, {
        cwd,
        write: writeLine(input.stdout),
        writeError: writeLine(input.stderr),
        ...(input.location?.targetRoot
          ? { node: { targetRoot: input.location.targetRoot } }
          : {}),
      });
    }

    return null;
  } catch (error) {
    step?.finishError(error);
    return await formatThrownError(command, error, input.stderr);
  }
}
