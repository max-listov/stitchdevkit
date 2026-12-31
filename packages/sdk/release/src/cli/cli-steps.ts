import { type CliStep, type CliStepOptions, startCliStep } from 'stitchkit/cli';
import { QUALITY_OPERATIONS } from '../../../quality/src/quality-operations.ts';
import { TASK_COMMANDS } from '../../../quality/src/task-cli-arguments.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { InstalledReleaseRefusal } from '../../../src/installed-release-refusal.ts';
import type {
  StepOutputObserver,
  StepRefusal,
  StepRefusalObserver,
} from '../../../src/step-output.ts';
import { DEV_STAND_COMMANDS } from '../dev-stand/bin-args.ts';
import { NodeCliUsageError } from '../node/release/cli-arguments.ts';
import { RUN_REFUSED_EXIT } from '../node/script-run.ts';
import { isQuickRunCommand } from '../quick-run/cli-args.ts';
import { QuickRunRefusal } from '../quick-run/contract.ts';
import type { DevkitStepSpec } from './cli-step-spec.ts';
import { DEVKIT_STEP_SPECS } from './cli-step-specs.ts';
import { DELEGATED_COMMAND_NAMES } from './delegated-help.ts';
import { DEVKIT_PROGRAM } from './program-identity.ts';
import { bindStepInterruptHandlers } from './step-interrupt.ts';

/** The code of a refusal that a command tells by its exit code alone. */
const REFUSED_AS: Readonly<Record<string, string>> = {
  queue: 'QUEUE_UNAVAILABLE',
  'release-history show': 'RELEASE_NOT_IN_HISTORY',
  'quality check': 'QUALITY_CHECK_FAILED',
  'quality stamp': 'STAMP_REFUSED',
};
const DEADLINE_EXIT_CODE = 124;

/** Known subcommands per multi-action `devkit` command so arbitrary positionals never enter `operation`. */
const KNOWN_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  run: new Set(['history']),
  preview: new Set(['add', 'retire']),
  sqlite: new Set(['migrate', 'prepare', 'copy', 'check']),
  prisma: new Set(['generate']),
  site: new Set(['verify', 'compare']),
  projects: new Set(['folder']),
  delivery: new Set(['start', 'end', 'stop', 'show']),
  task: new Set(TASK_COMMANDS),
  doc: new Set(['check', 'status', 'attach']),
  evidence: new Set(['build', 'check', 'collage']),
  'release-history': new Set([
    'list',
    'show',
    'upcoming',
    'note',
    'take',
    'settle',
    'accept',
  ]),
  installable: new Set([
    'seal',
    'verify',
    'prove',
    'script',
    'notarize',
    'publish',
    'new-key',
    'identity',
  ]),
  env: new Set(['list', 'get', 'set', 'unset', 'diff']),
  dev: DEV_STAND_COMMANDS,
  quality: QUALITY_OPERATIONS,
};

/** Tokens before `--` belong to `devkit` itself; everything after `--` is the inner command. */
function ownTokens(args: readonly string[]): readonly string[] {
  const separator = args.indexOf('--');
  return separator === -1 ? args : args.slice(0, separator);
}

/**
 * Resolve canonical operation name (`devkit <command>` or `<command> <known-subcommand>`).
 * Positional arguments such as stand names, packages or file paths are never included.
 */
export function resolveDevkitOperation(command: string, rest: readonly string[]): string {
  const sub = rest[0];
  if (sub === undefined) return command;
  if (command === 'process') {
    if (sub === 'ls') return 'process list';
    return isQuickRunCommand(sub) ? `process ${sub}` : command;
  }
  const known = KNOWN_SUBCOMMANDS[command];
  return known?.has(sub) ? `${command} ${sub}` : command;
}

/**
 * Commands that print help, run dry-run previews, stream indefinitely, or execute through
 * `runTerminalCli` (which records its own single step) do not open a step in `dispatch.ts`.
 */
export function shouldSkipDevkitStep(command: string, rest: readonly string[]): boolean {
  if (
    !DELEGATED_COMMAND_NAMES.has(command) ||
    command === 'apps' ||
    command === 'settings'
  )
    return true;
  if (command === 'process' && rest.length === 0) return true;
  const own = ownTokens(rest);
  if (own[0] === 'help') return true;
  for (const token of own) {
    if (
      token === '--help' ||
      token === '-h' ||
      token === '--schema' ||
      token === '--dry-run' ||
      token === '--watch'
    ) {
      return true;
    }
  }
  return (
    (command === 'dev' || command === 'process') &&
    own[0] === 'logs' &&
    own.some((token) => token === '-f' || token === '--follow')
  );
}

/** Build `startCliStep` options for one dispatched `devkit` command from `DEVKIT_STEP_SPECS`. */
export function buildDevkitStepOptions(
  command: string,
  rest: readonly string[],
  cwd: string,
): CliStepOptions {
  const operation = resolveDevkitOperation(command, rest);
  const specs: Readonly<Record<string, DevkitStepSpec>> = DEVKIT_STEP_SPECS;
  const spec = specs[operation];
  if (spec === undefined) {
    return { program: DEVKIT_PROGRAM, operation };
  }
  const input = spec.readInput(rest, cwd);
  const effect = typeof spec.effect === 'function' ? spec.effect(input) : spec.effect;
  return {
    program: DEVKIT_PROGRAM,
    operation: spec.operation,
    ...(effect === undefined ? {} : { effect }),
    shown: spec.shown,
    schemas: spec.schemas,
    input,
  };
}

/**
 * The text of the error stays out: StitchKit leaves out a text that quotes an argument it knows, and `readInput`
 * names only some of them, so the words of a command that `devkit run` starts could pass.
 */
function finishThrownError(step: CliStep, error: unknown, output: unknown): void {
  if (error instanceof CodedError || error instanceof InstalledReleaseRefusal) {
    step.refuse({ code: error.code, output });
    return;
  }
  if (error instanceof QuickRunRefusal) {
    if (
      error.code === 'quick-run-command-failed' ||
      error.code === 'quick-run-readiness-failed'
    ) {
      step.fail({ code: error.code, output });
    } else {
      step.refuse({ code: error.code, output });
    }
    return;
  }
  if (error instanceof NodeCliUsageError) {
    step.refuse({ code: 'INVALID_ARGUMENTS', output });
    return;
  }
  step.fail({ code: 'UNEXPECTED_ERROR', output });
}

interface StepOutcome {
  readonly end: 'succeed' | 'refuse' | 'fail';
  readonly code: string;
  readonly status: 'passed' | 'failed' | 'refused' | 'interrupted' | 'expired';
}

/**
 * Checks that say what they found. One that ran to its end did what it was asked, with an exit code of 1 when
 * there is something to fix; `refused` is left to a command that would not do its work.
 */
const TELLS_FINDINGS: ReadonlySet<string> = new Set([
  'doc check',
  'quality backlog',
  'quality check',
]);

/** How a step ends by the exit code of its command. */
function outcomeOf(operation: string, exitCode: number): StepOutcome {
  if (exitCode === 0) return { end: 'succeed', code: '', status: 'passed' };
  if (exitCode === DEADLINE_EXIT_CODE)
    return { end: 'fail', code: 'DEADLINE_EXPIRED', status: 'expired' };
  if (exitCode > 128) return { end: 'fail', code: 'INTERRUPTED', status: 'interrupted' };
  if (exitCode === 64)
    return { end: 'refuse', code: 'INVALID_ARGUMENTS', status: 'refused' };
  /* `devkit run` passes on the code of the command it ran, a 1 and a 2 of it among them. */
  if (operation === 'run')
    return exitCode === RUN_REFUSED_EXIT
      ? { end: 'refuse', code: 'RUN_REFUSED', status: 'refused' }
      : { end: 'fail', code: 'COMMAND_FAILED', status: 'failed' };
  const code =
    exitCode === 2 ? 'INVALID_ARGUMENTS' : (REFUSED_AS[operation] ?? 'COMMAND_REFUSED');
  return { end: 'refuse', code, status: 'refused' };
}

function finishExitCode(
  step: CliStep,
  operation: string,
  exitCode: number,
  reported: unknown,
  refusal: StepRefusal | null,
): void {
  if (exitCode === 1 && reported !== undefined && TELLS_FINDINGS.has(operation)) {
    step.succeed(reported);
    return;
  }
  const { end, code, status } = outcomeOf(operation, exitCode);
  const output = operation === 'run' ? { status, exitCode } : reported;
  if (end === 'succeed') step.succeed(output);
  else
    step[end]({
      code: refusal?.code ?? code,
      reason: refusal?.reason,
      output,
    });
}

/** Active `STITCHKIT_STEPS` handle for one dispatched `devkit` invocation. */
export interface DevkitStepHandle {
  readonly onStepOutput: StepOutputObserver;
  /** Why the command says no: the code and the words it prints itself. */
  readonly onStepRefusal: StepRefusalObserver;
  finishExit(code: number | null): void;
  finishError(error: unknown): void;
  dispose(): void;
}

/** Open a `STITCHKIT_STEPS` step for `command`, or return `null` when skipped. */
export function openDevkitStep(
  command: string,
  rest: readonly string[],
  cwd: string,
): DevkitStepHandle | null {
  if (shouldSkipDevkitStep(command, rest)) return null;
  const options = buildDevkitStepOptions(command, rest, cwd);
  const step = startCliStep(options);
  const unbindSignals = bindStepInterruptHandlers(
    step,
    options.operation === 'run'
      ? (signal) => ({
          status: 'interrupted',
          exitCode: signal === 'SIGINT' ? 130 : 143,
        })
      : undefined,
  );
  let reportedOutput: unknown;
  let refusal: StepRefusal | null = null;
  return {
    onStepOutput: (output) => {
      reportedOutput = output;
    },
    onStepRefusal: (said) => {
      refusal = said;
    },
    finishExit: (code) => {
      if (code !== null)
        finishExitCode(step, options.operation, code, reportedOutput, refusal);
    },
    finishError: (error) => {
      finishThrownError(step, error, reportedOutput);
    },
    dispose: unbindSignals,
  };
}
