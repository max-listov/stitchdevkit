#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../run-policy.ts';
import { accountRunQueuePolicyDirectory } from '../run-queue-policy.ts';
import { hostLayoutReceiptPath } from './layout.ts';
import {
  NODE_POLICY_HISTORY_DIRECTORY,
  type NodePolicyDependencies,
  type NodePolicyRequest,
  type NodePolicyShowRequest,
  runNodePolicy,
  showNodePolicy,
} from './policy.ts';
import {
  type NodePolicySetPatch,
  type NodePolicySetRequest,
  setRunEnvelopePolicy,
} from './set-envelope.ts';

const USAGE_TEXT = [
  'usage: devkit node-policy <show|check|write|set> [options]',
  'subcommands:',
  '  show  [--to <dir>] [--layout <file>] [--json]',
  '  check [--from <dir> | --file <file>] [--to <dir>] [--layout <file>] [--json]',
  '  write (--from <dir> | --file <file>) [--to <dir>] [--layout <file>] [--history-dir <dir>] [--json]',
  '  set   [--memory-mb <n>] [--concurrent-runs <n>] [--cpu-percent <n>] [--scratch-mb <n>]',
  '        [--slice <name>] [--slice-percent <n>] [--to <dir>] [--layout <file>] [--history-dir <dir>] [--check] [--json]',
  'exit: 0 sound/written, 1 refused, 2 invalid arguments',
].join('\n');

export const DevkitNodePolicyActionOutputSchema = z.strictObject({
  schema: z.literal('devkit-node-policy/v1'),
  subcommand: z.enum(['check', 'write', 'set']),
  ok: z.boolean(),
  exitCode: z.number().int().nonnegative(),
  lines: z.array(z.string()),
});
export type DevkitNodePolicyActionOutput = z.infer<
  typeof DevkitNodePolicyActionOutputSchema
>;

const POSITIVE_INT = z.coerce.number().int().positive();
const SLICE_PERCENT = z.coerce.number().int().min(1).max(100);
const NON_EMPTY_STRING = z.string().min(1);

export interface NodePolicyDefaults {
  to: string;
  layout: string;
  historyDir: string;
  /** Where the queue's own files are, when the active queue policy is not in `to`. */
  queueDir?: string | null;
}

export type ParsedNodePolicyCommand =
  | { kind: 'show'; request: NodePolicyShowRequest; json: boolean }
  | { kind: 'policy'; request: NodePolicyRequest; json?: boolean }
  | { kind: 'set'; request: NodePolicySetRequest; json?: boolean };

function usageError(message: string, help = false): NodeCliUsageError {
  return new NodeCliUsageError(message, null, help);
}

function resolveHistoryDir(
  explicitHistory: string | undefined,
  explicitTo: string | undefined,
  defaults: NodePolicyDefaults,
): string | null {
  if (explicitHistory !== undefined) return path.resolve(explicitHistory);
  if (explicitTo !== undefined) return null;
  return defaults.historyDir;
}

/** Parse arguments for `node-policy <show|check|write|set>`. */
export function parseNodePolicyArguments(
  argv: readonly string[],
  defaults: NodePolicyDefaults,
): ParsedNodePolicyCommand {
  const [subcommand, ...rest] = argv;
  if (subcommand === '--help' || subcommand === '-h') {
    throw usageError(USAGE_TEXT, true);
  }
  if (!subcommand) {
    throw usageError('subcommand is required (show|check|write|set)');
  }
  if (rest.some((token) => token === '--help' || token === '-h')) {
    throw usageError(USAGE_TEXT, true);
  }

  if (subcommand === 'show') {
    const options = parseFixedNodeReleaseArguments(
      rest,
      { '--to': 'string', '--layout': 'string', '--json': 'flag' },
      'show',
    );
    const explicitTo = nodeOption(NON_EMPTY_STRING.optional(), options, '--to');
    const explicitLayout = nodeOption(NON_EMPTY_STRING.optional(), options, '--layout');
    return {
      kind: 'show',
      json: options['--json'] === true,
      request: {
        configDir: path.resolve(explicitTo ?? defaults.to),
        ...(explicitTo === undefined && defaults.queueDir
          ? { queueDir: defaults.queueDir }
          : {}),
        layout: path.resolve(explicitLayout ?? defaults.layout),
        historyDir: resolveHistoryDir(undefined, explicitTo, defaults),
      },
    };
  }

  if (subcommand === 'check' || subcommand === 'write') {
    const allowed: Record<string, 'string' | 'flag'> =
      subcommand === 'write'
        ? {
            '--from': 'string',
            '--file': 'string',
            '--to': 'string',
            '--layout': 'string',
            '--history-dir': 'string',
            '--json': 'flag',
          }
        : {
            '--from': 'string',
            '--file': 'string',
            '--to': 'string',
            '--layout': 'string',
            '--json': 'flag',
          };
    const options = parseFixedNodeReleaseArguments(rest, allowed, subcommand);
    const from = nodeOption(NON_EMPTY_STRING.optional(), options, '--from');
    const file = nodeOption(NON_EMPTY_STRING.optional(), options, '--file');
    if (from !== undefined && file !== undefined) {
      throw usageError('--from and --file cannot be given together');
    }
    if (subcommand === 'write' && from === undefined && file === undefined) {
      throw usageError('write requires --from <directory> or --file <file>');
    }
    const explicitTo = nodeOption(NON_EMPTY_STRING.optional(), options, '--to');
    const explicitLayout = nodeOption(NON_EMPTY_STRING.optional(), options, '--layout');
    const explicitHistory =
      subcommand === 'write'
        ? nodeOption(NON_EMPTY_STRING.optional(), options, '--history-dir')
        : undefined;
    const source: NodePolicyRequest['source'] =
      file !== undefined
        ? { kind: 'file', file: path.resolve(file) }
        : from !== undefined
          ? { kind: 'directory', directory: path.resolve(from) }
          : { kind: 'in-place' };
    return {
      kind: 'policy',
      ...(options['--json'] === true ? { json: true } : {}),
      request: {
        mode: subcommand,
        source,
        to: path.resolve(explicitTo ?? defaults.to),
        ...(explicitTo === undefined && defaults.queueDir
          ? { queueDir: defaults.queueDir }
          : {}),
        layout: path.resolve(explicitLayout ?? defaults.layout),
        historyDir: resolveHistoryDir(explicitHistory, explicitTo, defaults),
      },
    };
  }

  if (subcommand === 'set') {
    const options = parseFixedNodeReleaseArguments(
      rest,
      {
        '--memory-mb': 'string',
        '--concurrent-runs': 'string',
        '--cpu-percent': 'string',
        '--scratch-mb': 'string',
        '--slice': 'string',
        '--slice-percent': 'string',
        '--to': 'string',
        '--layout': 'string',
        '--history-dir': 'string',
        '--check': 'flag',
        '--json': 'flag',
      },
      'set',
    );
    const patch: NodePolicySetPatch = {};
    const memoryMb = nodeOption(POSITIVE_INT.optional(), options, '--memory-mb');
    const concurrentRuns = nodeOption(
      POSITIVE_INT.optional(),
      options,
      '--concurrent-runs',
    );
    const cpuPercent = nodeOption(POSITIVE_INT.optional(), options, '--cpu-percent');
    const scratchMb = nodeOption(POSITIVE_INT.optional(), options, '--scratch-mb');
    const slice = nodeOption(NON_EMPTY_STRING.optional(), options, '--slice');
    const slicePercent = nodeOption(SLICE_PERCENT.optional(), options, '--slice-percent');
    if (memoryMb !== undefined) patch.memoryMb = memoryMb;
    if (concurrentRuns !== undefined) patch.concurrentRuns = concurrentRuns;
    if (cpuPercent !== undefined) patch.cpuPercent = cpuPercent;
    if (scratchMb !== undefined) patch.scratchMb = scratchMb;
    if (slice !== undefined) patch.slice = slice;
    if (slicePercent !== undefined) patch.slicePercent = slicePercent;
    if (Object.keys(patch).length === 0) {
      throw usageError(
        'set requires at least one of --memory-mb, --concurrent-runs, --cpu-percent, --scratch-mb, --slice or --slice-percent',
      );
    }
    const explicitTo = nodeOption(NON_EMPTY_STRING.optional(), options, '--to');
    const explicitLayout = nodeOption(NON_EMPTY_STRING.optional(), options, '--layout');
    const explicitHistory = nodeOption(
      NON_EMPTY_STRING.optional(),
      options,
      '--history-dir',
    );
    return {
      kind: 'set',
      ...(options['--json'] === true ? { json: true } : {}),
      request: {
        to: path.resolve(explicitTo ?? defaults.to),
        layout: path.resolve(explicitLayout ?? defaults.layout),
        historyDir: resolveHistoryDir(explicitHistory, explicitTo, defaults),
        check: options['--check'] === true,
        patch,
      },
    };
  }

  throw usageError(
    `unknown subcommand: ${subcommand} (expected show, check, write or set)`,
  );
}

/** CLI entrypoint for the installed `node-policy` command on a DevKit node. */
export async function runNodePolicyCli(input: {
  args: readonly string[];
  targetRoot?: string;
  write?: (line: string) => void;
  deps?: NodePolicyDependencies;
}): Promise<number> {
  const paths = hostAppsPlatformPaths(
    input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot },
  );
  const to = path.dirname(paths.profileFile);
  const defaults: NodePolicyDefaults = {
    to,
    /* An envelope is the node's queue, and its files lie beside it. */
    queueDir:
      (await lstatOrNull(path.join(to, NODE_RUN_ENVELOPE_FILE))) === null
        ? await accountRunQueuePolicyDirectory(
            to,
            input.targetRoot === undefined
              ? Bun.env
              : { [NODE_ROOT_ENVIRONMENT]: input.targetRoot },
          )
        : null,
    layout: hostLayoutReceiptPath(input.targetRoot),
    historyDir: path.join(paths.stateRoot, NODE_POLICY_HISTORY_DIRECTORY),
  };
  const parsed = parseNodePolicyArguments(input.args, defaults);
  const write = input.write ?? console.log;

  if (parsed.kind === 'show') {
    const outcome = await showNodePolicy(parsed.request, input.deps);
    if (parsed.json) {
      write(JSON.stringify(outcome.result));
    } else {
      for (const line of outcome.lines) write(`→ node policy: ${line}`);
    }
    return outcome.exitCode;
  }

  if (parsed.kind === 'set') {
    const outcome = await setRunEnvelopePolicy(parsed.request, input.deps);
    if (parsed.json) {
      write(
        JSON.stringify(
          DevkitNodePolicyActionOutputSchema.parse({
            schema: 'devkit-node-policy/v1',
            subcommand: 'set',
            ok: outcome.exitCode === 0,
            exitCode: outcome.exitCode,
            lines: outcome.lines,
          }),
        ),
      );
    } else {
      for (const line of outcome.lines) write(`→ node policy: ${line}`);
    }
    return outcome.exitCode;
  }

  const outcome = await runNodePolicy(parsed.request, input.deps);
  if (parsed.json) {
    write(
      JSON.stringify(
        DevkitNodePolicyActionOutputSchema.parse({
          schema: 'devkit-node-policy/v1',
          subcommand: parsed.request.mode,
          ok: outcome.exitCode === 0,
          exitCode: outcome.exitCode,
          lines: outcome.lines,
        }),
      ),
    );
  } else {
    for (const line of outcome.lines) write(`→ node policy: ${line}`);
  }
  return outcome.exitCode;
}

if (import.meta.main) {
  await runNodeCommandMain('node-policy', () =>
    runNodePolicyCli({ args: Bun.argv.slice(2) }),
  );
}
