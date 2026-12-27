import path from 'node:path';
import { z } from 'zod';
import { RunProgressKindSchema } from '../../../src/run-progress-contract.ts';
import { shellQuote } from '../../../src/shell-quote.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { RunTaskSchema } from '../run/run-origin.ts';
import {
  RUN_MEMORY_MB_MAX,
  RUN_WAIT_SECONDS_MAX,
  RunLabelSchema,
  RunProjectSchema,
} from './run-place-args.ts';
import { COMMAND_NOT_STARTED_PREFIX, RUN_REFUSED_EXIT } from './script-run.ts';

const RemoteDevkitRunInputSchema = z
  .strictObject({
    command: z
      .string()
      .refine((value) => value.trim().length > 0, 'command must not be blank')
      .refine((value) => !value.includes('\0'), 'command must not contain NUL bytes'),
    label: RunLabelSchema,
    kind: RunProgressKindSchema,
    project: RunProjectSchema.refine(
      (value) => value !== '--' && !value.includes('\0'),
      'project must not be "--" or contain NUL bytes',
    ).optional(),
    task: RunTaskSchema.refine(
      (value) => value !== '--' && !value.includes('\0'),
      'task must not be "--" or contain NUL bytes',
    ).optional(),
    memoryMb: z.number().int().min(1).max(RUN_MEMORY_MB_MAX).optional(),
    waitSeconds: z.number().int().min(0).max(RUN_WAIT_SECONDS_MAX).optional(),
    observeOnly: z.boolean().optional(),
    /** How long a command of kind `wait` waits; every wait has one, and nothing else does. */
    deadlineSeconds: z.number().int().min(1).max(RUN_WAIT_SECONDS_MAX).optional(),
  })
  .superRefine((value, context) => {
    if ((value.kind === 'wait') !== (value.deadlineSeconds !== undefined)) {
      context.addIssue({
        code: 'custom',
        path: ['deadlineSeconds'],
        message: 'a wait has deadlineSeconds, and nothing else does',
      });
    }
    if (
      value.kind === 'wait' &&
      (value.observeOnly === true ||
        value.waitSeconds !== undefined ||
        value.memoryMb !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['kind'],
        message:
          'a wait takes no place: observeOnly, waitSeconds and memoryMb do not apply',
      });
    }
    if (value.observeOnly === true && value.waitSeconds !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['waitSeconds'],
        message: 'observeOnly and waitSeconds are mutually exclusive',
      });
    }
    if (value.observeOnly === true && value.memoryMb !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['memoryMb'],
        message: 'observeOnly and memoryMb are mutually exclusive',
      });
    }
  });

/** Parameters for wrapping a remote POSIX shell command in the remote host's `devkit run` queue. */
export type RemoteDevkitRunInput = z.input<typeof RemoteDevkitRunInputSchema>;

/** Exit status and stderr returned by `spawnSync`, `Bun.spawnSync`, `runFiniteCommand`, or `runProcess`. */
export type RemoteDevkitRunExit =
  | {
      readonly status: number | null;
      readonly exitCode?: never;
      readonly stderr?: string | Uint8Array | null;
    }
  | {
      readonly exitCode: number | null;
      readonly status?: never;
      readonly stderr?: string | Uint8Array | null;
    };

const DEFAULT_SYSTEM_BIN_DIRS: readonly string[] = [
  hostAppsPlatformPaths({ platform: 'linux', targetRoot: '/' }).binRoot,
];

function validateBinDirs(dirs: readonly string[]): readonly string[] {
  for (const dir of dirs) {
    if (!path.isAbsolute(dir) || dir.includes('\0')) {
      throw new Error(`remote-devkit-run-bin-dir-invalid: ${dir}`);
    }
  }
  return dirs;
}

/** Where `devkit` may be on the host, in order, each place starting its `run` when it is there. */
function devkitRunBranches(systemBinDirs: readonly string[]): string[] {
  const suffix = 'run "$@"';
  const branches: string[] = [
    `_devkit_bin=$(command -v devkit 2>/dev/null) && case "$_devkit_bin" in -*) false ;; */*) [ -f "$_devkit_bin" ] && [ -x "$_devkit_bin" ] ;; *) false ;; esac; then exec "$_devkit_bin" ${suffix}`,
  ];
  for (const dir of systemBinDirs) {
    const candidate = shellQuote(path.posix.join(dir, 'devkit'));
    branches.push(
      `[ -f ${candidate} ] && [ -x ${candidate} ]; then exec ${candidate} ${suffix}`,
    );
  }
  branches.push(
    `case "\${HOME:-}" in /*) [ -f "\${HOME}/.local/bin/devkit" ] && [ -x "\${HOME}/.local/bin/devkit" ] ;; *) false ;; esac; then exec "\${HOME}/.local/bin/devkit" ${suffix}`,
  );
  return branches;
}

/**
 * Build the POSIX shell subshell that locates `devkit` on a remote host and runs
 * `input.command` inside `/bin/sh -c -- <command>` so inner redirects stay isolated from `devkit`
 * stderr diagnostics and missing DevKit fails closed with exit 75 (`RUN_REFUSED_EXIT`).
 */
export function buildRemoteDevkitRunCommand(
  input: RemoteDevkitRunInput,
  options: { systemBinDirs?: readonly string[] } = {},
): string {
  const parsed = RemoteDevkitRunInputSchema.parse(input);
  const systemBinDirs = validateBinDirs(options.systemBinDirs ?? DEFAULT_SYSTEM_BIN_DIRS);
  const devkitArgs: string[] = [
    '--label',
    parsed.label,
    '--kind',
    parsed.kind,
    ...(parsed.project === undefined ? [] : ['--project', parsed.project]),
    ...(parsed.task === undefined ? [] : ['--task', parsed.task]),
    ...(parsed.memoryMb === undefined ? [] : ['--memory-mb', String(parsed.memoryMb)]),
    ...(parsed.observeOnly === true ? ['--observe-only'] : []),
    ...(parsed.deadlineSeconds === undefined
      ? []
      : ['--deadline', String(parsed.deadlineSeconds)]),
    ...(parsed.waitSeconds === 0
      ? ['--no-wait']
      : parsed.waitSeconds !== undefined
        ? ['--wait', String(parsed.waitSeconds)]
        : []),
    '--',
    '/bin/sh',
    '-c',
    '--',
    parsed.command,
  ];
  const branches = devkitRunBranches(systemBinDirs);
  const searched = ['PATH', ...systemBinDirs, '$HOME/.local/bin'].join(', ');
  const missingMessage = shellQuote(
    `${COMMAND_NOT_STARTED_PREFIX}devkit is not installed on this host (searched ${searched})`,
  );
  const conditional = branches
    .map((branch, index) => `${index === 0 ? 'if' : 'elif'} ${branch}`)
    .join('; ');
  return `(set -- ${devkitArgs.map(shellQuote).join(' ')}; ${conditional}; else printf '%s\\n' ${missingMessage} >&2; exit ${RUN_REFUSED_EXIT}; fi)`;
}

/**
 * Wrap a remote POSIX shell command for non-interactive SSH execution through the remote node's
 * `devkit run` admission queue, resolving canonical installation paths and failing closed when
 * DevKit is absent or refuses admission.
 */
export function wrapRemoteDevkitRun(input: RemoteDevkitRunInput): string {
  return buildRemoteDevkitRunCommand(input);
}

const NOT_STARTED_MARKER = COMMAND_NOT_STARTED_PREFIX.trimEnd();

function decodeStderr(stderr: string | Uint8Array | null | undefined): string {
  if (stderr === null || stderr === undefined) return '';
  return typeof stderr === 'string' ? stderr : new TextDecoder().decode(stderr);
}

/**
 * Return true only when a remote `devkit run` invocation did not start the user command because
 * DevKit was missing on the remote host or refused run admission (`RUN_REFUSED_EXIT` or a
 * non-zero exit carrying a line beginning with `COMMAND_NOT_STARTED_PREFIX`).
 *
 * Returns false on `0` (even if `stderr` mentions the prefix), on signal termination (`null`),
 * and on ordinary command failures (such as `1`, `64`, `127`, `130`, `255`) without the prefix.
 */
export function isRemoteDevkitRunUnavailable(outcome: RemoteDevkitRunExit): boolean {
  const code = outcome.status !== undefined ? outcome.status : outcome.exitCode;
  if (typeof code !== 'number' || !Number.isInteger(code) || code === 0) {
    return false;
  }
  if (code === RUN_REFUSED_EXIT) {
    return true;
  }
  const text = decodeStderr(outcome.stderr);
  if (text.length === 0) {
    return false;
  }
  return text
    .split(/\r?\n|\r/u)
    .some((line) => line.replace(/^[ \t]+/u, '').startsWith(NOT_STARTED_MARKER));
}
