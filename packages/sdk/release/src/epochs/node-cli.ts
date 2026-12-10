#!/usr/bin/env bun
import { defineCliCommand } from 'stitchkit/cli';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { causeTree } from '../terminal/cause-tree.ts';
import { runTerminalCli } from '../terminal/terminal-cli.ts';
import {
  NODE_EPOCH_INPUTS,
  type NodeEpochRequest,
  NodeEpochRequestSchema,
  NodeEpochResponseSchema,
} from './node-contract.ts';
import {
  executeNodeEpoch,
  installedNodeEpochEnvironment,
  type NodeEpochEnvironment,
} from './node-ops.ts';

/** What `--help` says about each operation; the flags are `NODE_EPOCH_INPUTS`. */
const DESCRIPTIONS: Record<NodeEpochRequest['op'], string> = {
  subject: 'The release the node serves for a deployment, and the node clock.',
  'baseline-read': "The deployment's active epoch baseline, or none.",
  'baseline-write': 'Record the start of an epoch; the node clock sets startedAt.',
  window: 'Counts of the window from --from to now, from the project logs.',
  'reset-preview': 'The exact project log files a reset would change, with a digest.',
  'reset-execute': 'Empty exactly the previewed files; refused when the list changed.',
};

/** Every failure with its stack, for the operator's stderr: the whole tree, each object once. */
function describeFailure(error: unknown): string {
  return [...causeTree(error)]
    .map((value) =>
      value instanceof Error ? (value.stack ?? value.message) : String(value),
    )
    .join('\ncaused by: ');
}

/**
 * `node-epoch <operation> --flag value … --json`: the node half of epochs, as root.
 *
 * One JSON document per call on stdout, whatever happens: a result, or a refusal that
 * names its code. The exit status is 0 for a result and 1 for a refusal; an unexpected
 * failure writes its full cause to stderr and the framework's error envelope to stdout.
 * Run by the repository side over ssh; see `remote.ts`.
 */
function operation(name: NodeEpochRequest['op'], environment: NodeEpochEnvironment) {
  return defineCliCommand({
    name,
    description: DESCRIPTIONS[name],
    input: NODE_EPOCH_INPUTS[name],
    output: NodeEpochResponseSchema,
    handler: async ({ input: flags, stderr }) => {
      try {
        const request = NodeEpochRequestSchema.parse({ op: name, ...flags });
        return await executeNodeEpoch(request, environment);
      } catch (error) {
        stderr(`node-epoch ${name} failed: ${describeFailure(error)}\n`);
        throw error;
      }
    },
    present: ({ result }) => `${JSON.stringify(result)}\n`,
    exitCode: (result) => (result.schema === 'node-epoch-refusal/v1' ? 1 : 0),
  });
}

export async function runNodeEpoch(input: {
  args: string[];
  environment?: NodeEpochEnvironment;
  write?: (value: string) => void;
  stderr?: (value: string) => void;
}): Promise<number> {
  let exitCode = 0;
  await runTerminalCli({
    name: 'node-epoch',
    version: packageMetadata.version,
    argv: input.args,
    stdout: input.write ?? ((value) => void process.stdout.write(value)),
    stderr: input.stderr ?? ((value) => void process.stderr.write(value)),
    exit: (code) => {
      exitCode = code;
    },
    commands: NodeEpochRequestSchema.options.map((option) =>
      operation(
        option.shape.op.value,
        input.environment ?? installedNodeEpochEnvironment(),
      ),
    ),
  });
  return exitCode;
}

if (import.meta.main) process.exitCode = await runNodeEpoch({ args: Bun.argv.slice(2) });
