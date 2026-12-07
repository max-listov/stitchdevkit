import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { type CommandEnvironment, signalExitStatus } from '../../../src/index.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { heldNodeRun } from '../node/held-run.ts';
import { NodeRunInterruptedError, withNodeRunPlace } from '../node/run-place.ts';
import { runNodeRunCommand } from '../node/run-place-command.ts';
import { verifyHeldQueueRun } from '../run/held-queue-run.ts';
import type { OperatorDeployMode } from '../transports/schemas.ts';
import {
  extractReleaseProfileArgs,
  getActiveReleaseProfileContext,
  ReleaseProfileError,
} from './release-profile.ts';
import { rerunArgv } from './release-runner-program.ts';

/** Marks a re-executed runner invocation that already passed through node run admission. */
export const RUNNER_ADMITTED_ENVIRONMENT = 'DEVKIT_RUNNER_ADMITTED';

/** Long enough for full release checks, component gate suites and operator deploys without hanging forever. */
const RUNNER_RUNTIME_MAX_SECONDS = 7_200;

const RUNNER_COMMAND_KIND: Readonly<
  Record<'release-check' | 'gate' | 'deploy', RunProgressKind>
> = {
  'release-check': 'verify',
  gate: 'gate',
  deploy: 'release',
};

const LIGHTWEIGHT_DEPLOY_SUBCOMMANDS = new Set([
  'deployment-install',
  'prepare',
  'result',
  'plan',
  'recover-deployment-reservations',
  'recover-database-maintenance',
  'prewarm',
  'mirror-sync',
  'cancel',
  'verify',
  'gc',
]);

const LIGHTWEIGHT_DEPLOY_FLAGS = new Set([
  '--help',
  '-h',
  '--rollback',
  '--repair-history',
  '--reanchor-equivalent-history',
  '--actions',
  '--dispatched',
]);

/**
 * Whether a `deploy` invocation may execute heavy local source gates or producer builds
 * on this node and must therefore enter the shared `devkit-run` queue.
 *
 * Read-only queries, history maintenance, rollbacks, help and hosted Actions dispatches
 * run no local gates or builds and bypass the queue.
 */
export function deployNeedsNodeRunPlace(
  args: readonly string[],
  defaultMode: OperatorDeployMode = 'direct',
): boolean {
  const first = args[0];
  if (first !== undefined && LIGHTWEIGHT_DEPLOY_SUBCOMMANDS.has(first)) return false;
  if (args.some((arg) => LIGHTWEIGHT_DEPLOY_FLAGS.has(arg))) return false;
  if (
    defaultMode === 'actions' &&
    !args.includes('--direct') &&
    !args.includes('--local')
  ) {
    return false;
  }
  return true;
}

function sanitizeRunLabel(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'release-runner';
}

function addAdmittedMarker(
  environment: CommandEnvironment,
  ambient: Readonly<Record<string, string | undefined>>,
): CommandEnvironment {
  if (environment === 'ambient') {
    return ambientEnvironmentWithoutInspector(
      { [RUNNER_ADMITTED_ENVIRONMENT]: '1' },
      ambient,
    );
  }
  return {
    declared: {
      ...environment.declared,
      [RUNNER_ADMITTED_ENVIRONMENT]: '1',
    },
  };
}

function isDirectCliInvocation(
  args: readonly string[],
  cliArgv: readonly string[],
): boolean {
  const command = args[0];
  if (command === undefined) return false;
  const rawCliArgs = cliArgv.slice(2);
  let remainingArgs: readonly string[];
  try {
    remainingArgs = extractReleaseProfileArgs(rawCliArgs).remainingArgs;
  } catch (error) {
    if (!(error instanceof ReleaseProfileError)) throw error;
    // tolerates: malformed --profile/--env flags in unrelated CLI invocations fall back to raw argv matching.
    remainingArgs = rawCliArgs;
  }
  return remainingArgs[0] === command;
}

/**
 * Admit direct CLI invocations of heavy runner commands (`check`, `gate`, `deploy`) into the
 * node's shared run queue and bounded scope.
 *
 * Re-entrant: a runner already started inside `devkit-run`, `devkit-verify --gate` or
 * a release scope sees `heldNodeRun() !== null` and runs directly without queuing twice. An
 * in-process library or unit-test call whose `Bun.argv` is not the runner CLI also runs directly.
 */
export async function withRunnerNodeRunPlace(input: {
  projectId: string;
  command: 'release-check' | 'gate' | 'deploy';
  args: readonly string[];
  /** What runs this runner again (`ReleaseRunnerProgram.invocation`); the executing program by default. */
  invocation?: readonly string[];
  action: () => Promise<void>;
  deps?: {
    env?: Readonly<Record<string, string | undefined>>;
    cliArgv?: readonly string[];
    execPath?: string;
    mainScript?: string;
    held?: typeof heldNodeRun;
    withPlace?: typeof withNodeRunPlace;
    execute?: typeof runNodeRunCommand;
    report?: (line: string) => void;
  };
}): Promise<void> {
  const env = input.deps?.env ?? Bun.env;
  if (
    env[RUNNER_ADMITTED_ENVIRONMENT] === '1' ||
    (input.deps?.held ?? heldNodeRun)() !== null ||
    (input.deps?.held === undefined && (await verifyHeldQueueRun(env)) !== null)
  ) {
    await input.action();
    return;
  }
  const cliArgv = input.deps?.cliArgv ?? Bun.argv;
  if (!isDirectCliInvocation(input.args, cliArgv)) {
    await input.action();
    return;
  }
  const report = input.deps?.report ?? ((line: string) => console.error(line));
  const execPath = input.deps?.execPath ?? process.execPath;
  const activeProfile = getActiveReleaseProfileContext();
  const rerunArgs = [
    ...(activeProfile?.profilePath ? ['--profile', activeProfile.profilePath] : []),
    ...(activeProfile?.envName ? ['--env', activeProfile.envName] : []),
    ...input.args,
  ];
  const runnerArgv = rerunArgv(
    execPath,
    input.invocation ?? [input.deps?.mainScript ?? Bun.main],
    rerunArgs,
  );
  const execute = input.deps?.execute ?? runNodeRunCommand;
  try {
    const outcome = await (input.deps?.withPlace ?? withNodeRunPlace)({
      label: sanitizeRunLabel(`${input.projectId}-${input.command}`),
      projectId: input.projectId,
      kind: RUNNER_COMMAND_KIND[input.command],
      runtimeMaxSeconds: RUNNER_RUNTIME_MAX_SECONDS,
      report,
      inside: async () => {
        await input.action();
        return 0;
      },
      unmanaged: async () => {
        await input.action();
        return 0;
      },
      granted: async (run) => {
        const [head, ...rest] = [...run.wrapper, ...runnerArgv];
        if (head === undefined) throw new Error('runner-run-place-empty-command');
        return await execute(
          [head, ...rest],
          addAdmittedMarker(run.environment, env),
          run.signal,
        );
      },
    });
    if (outcome.status === 'refused') {
      throw new Error(outcome.message);
    }
    if (outcome.value !== 0) {
      process.exitCode = outcome.value;
    }
  } catch (error) {
    if (error instanceof TerminalCommandSignal) {
      process.exitCode = signalExitStatus(error.signal);
      return;
    }
    if (error instanceof NodeRunInterruptedError) {
      report('interrupted while waiting for the run place; the command was not started');
      process.exitCode = 130;
      return;
    }
    throw error;
  }
}
