import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  declaredEnvironment,
  signalExitStatus,
} from '../../../src/command.ts';
import type { RunWorkKind } from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { extractEnvironmentFlag } from '../app/release-env-flag.ts';
import { heldNodeRun } from '../node/held-run.ts';
import { NodeRunInterruptedError, withNodeRunPlace } from '../node/run-place.ts';
import { runNodeRunCommand } from '../node/run-place-command.ts';
import { verifyHeldQueueRun } from '../run/held-queue-run.ts';
import type { OperatorDeployMode } from '../transports/schemas.ts';
import { rerunArgv } from './release-runner-program.ts';

/** Marks a re-executed runner invocation that already passed through node run admission. */
export const RUNNER_ADMITTED_ENVIRONMENT = 'DEVKIT_RUNNER_ADMITTED';

/** Long enough for full release checks, component gate suites and operator deploys without hanging forever. */
const RUNNER_RUNTIME_MAX_SECONDS = 7_200;

const RUNNER_COMMAND_KIND: Readonly<
  Record<'release-check' | 'gate' | 'deploy' | 'setup', RunWorkKind>
> = {
  'release-check': 'verify',
  gate: 'gate',
  deploy: 'release',
  setup: 'release',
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
 * on this node and must therefore enter the shared `devkit run` queue.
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
  /* The same command again: its step is the one the first process has open. */
  const additions = { [RUNNER_ADMITTED_ENVIRONMENT]: '1', STITCHKIT_STEPS: undefined };
  return environment === 'ambient'
    ? ambientEnvironmentWithoutInspector(additions, ambient)
    : declaredEnvironment({ ...environment.declared, ...additions });
}

/**
 * The words before the runner's command that a CLI takes off before it calls the runner:
 * `devkit release gate` reaches it as `gate` (`cli/dispatch.ts`). Running it again has to say them.
 */
const CLI_COMMAND_PREFIXES: readonly (readonly string[])[] = [[], ['release']];

function withoutEnvironmentFlag(words: readonly string[]): {
  words: readonly string[];
  environment: string | undefined;
} {
  const extracted = extractEnvironmentFlag(words);
  return extracted.error === undefined
    ? { words: extracted.args, environment: extracted.environment }
    : { words, environment: undefined };
}

/**
 * The arguments that run this invocation again, when the process is the CLI whose command is
 * `args[0]` (first, or after `devkit release`), with the environment flag carried across; null
 * when the process is something else (a library call, a test), which runs the action in place.
 * The words before the command are said again only to the program that took them off.
 */
function directCliInvocationArgs(
  args: readonly string[],
  cliArgv: readonly string[],
  rerunsThisProgram: boolean,
): string[] | null {
  if (args[0] === undefined) return null;
  const raw = withoutEnvironmentFlag(cliArgv.slice(2));
  const own = withoutEnvironmentFlag(args);
  const prefix = CLI_COMMAND_PREFIXES.find((words) =>
    [...words, args[0]].every((word, index) => raw.words[index] === word),
  );
  if (prefix === undefined) return null;
  const environment = own.environment ?? raw.environment;
  return [
    ...(rerunsThisProgram ? prefix : []),
    ...own.words,
    ...(environment !== undefined ? ['-e', environment] : []),
  ];
}

/**
 * Admit direct CLI invocations of heavy runner commands (`check`, `gate`, `deploy`, `setup`) into the
 * node's shared run queue and bounded scope.
 *
 * Re-entrant: a runner already started inside `devkit run`, `devkit verify --gate` or
 * a release scope sees `heldNodeRun() !== null` and runs directly without queuing twice. An
 * in-process library or unit-test call whose `Bun.argv` is not the runner CLI also runs directly.
 */
export async function withRunnerNodeRunPlace(input: {
  projectId: string;
  command: 'release-check' | 'gate' | 'deploy' | 'setup';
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
  const program = input.invocation ?? [input.deps?.mainScript ?? Bun.main];
  const rerunArgs = directCliInvocationArgs(
    input.args,
    cliArgv,
    program.length === 1 && program[0] === cliArgv[1],
  );
  if (rerunArgs === null) {
    await input.action();
    return;
  }
  const report = input.deps?.report ?? ((line: string) => console.error(line));
  const execPath = input.deps?.execPath ?? process.execPath;
  const runnerArgv = rerunArgv(execPath, program, rerunArgs);
  const execute = input.deps?.execute ?? runNodeRunCommand;
  try {
    const outcome = await (input.deps?.withPlace ?? withNodeRunPlace)({
      label: sanitizeRunLabel(`${input.projectId}-${input.command}`),
      projectId: input.projectId,
      kind: RUNNER_COMMAND_KIND[input.command],
      argv: ['devkit', input.command, ...input.args.slice(1)],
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
