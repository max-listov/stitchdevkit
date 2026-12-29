import path from 'node:path';
import type { CliStepOptions } from 'stitchkit/cli';
import { z } from 'zod';
import { parseArguments } from '../../../quality/src/cli-arguments.ts';
import { parsePackagePreviewArgs } from '../../../src/package-preview-cli.ts';
import { parseHistoryArguments } from '../node/run-history-cli.ts';
import { parseRunArguments } from '../node/run-place-args.ts';
import { parseQueueInvocation } from '../node/run-queue-cli.ts';

export interface DevkitStepSpec {
  readonly operation: string;
  readonly effect?:
    | CliStepOptions['effect']
    | ((input: Readonly<Record<string, unknown>>) => CliStepOptions['effect']);
  readonly shown: NonNullable<CliStepOptions['shown']>;
  readonly schemas: {
    readonly input: z.ZodType;
    readonly output: z.ZodType;
  };
  readonly readInput: (rest: readonly string[], cwd: string) => Record<string, unknown>;
}

/** The input by the command's own parser; a line it refuses is told by the command, and the step has none. */
function readOr(
  refused: Record<string, unknown>,
  read: () => Record<string, unknown>,
): Record<string, unknown> {
  try {
    return read();
  } catch {
    // tolerates: the command reads the same line next and answers its refusal itself.
    return refused;
  }
}

const RunInputSchema = z.strictObject({
  label: z.string().optional(),
  kind: z.string().optional(),
  project: z.string().optional(),
});

const RunOutputSchema = z.strictObject({
  status: z.enum(['passed', 'failed', 'refused', 'interrupted', 'expired']),
  exitCode: z.number().int(),
});

const RunHistoryInputSchema = z.strictObject({
  label: z.string().optional(),
  project: z.string().optional(),
  allProjects: z.boolean(),
});

const RunHistoryOutputSchema = z.strictObject({
  labels: z.number().int().min(0),
  runs: z.number().int().min(0),
  items: z.array(
    z.strictObject({
      label: z.string(),
      runs: z.number().int().min(0),
      lastStatus: z.string(),
    }),
  ),
});

const QueueInputSchema = z.strictObject({
  action: z.enum(['show', 'raise', 'lower']),
  target: z.string().optional(),
});

const QueueOutputSchema = z.strictObject({
  status: z.enum(['ok', 'unmanaged', 'unavailable', 'raised', 'lowered']),
  holders: z.number().int().min(0).optional(),
  concurrentRuns: z.number().int().min(0).optional(),
  waiters: z.number().int().min(0).optional(),
  raises: z.number().int().min(0).optional(),
  coveredRuns: z.number().int().min(0).optional(),
});

const QualityStampInputSchema = z.strictObject({
  mode: z.enum(['date', 'participant']),
  target: z.string().optional(),
  fileCount: z.number().int().min(0),
});

const QualityStampOutputSchema = z.strictObject({
  stamped: z.number().int().min(0),
  findings: z.number().int().min(0),
});

const QualityCheckInputSchema = z.strictObject({
  root: z.string(),
});

const QualityCheckOutputSchema = z.strictObject({
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  total: z.number().int().min(0),
});

const PreviewAddInputSchema = z.strictObject({
  source: z.string().optional(),
  confirm: z.boolean(),
});

const PreviewAddOutputSchema = z.strictObject({
  name: z.string(),
  version: z.string(),
  status: z.enum(['previewed', 'dry-run']),
  warnings: z.number().int().min(0),
  skipped: z.number().int().min(0),
});

const ProcessListInputSchema = z.strictObject({});

const ProcessListOutputSchema = z.strictObject({
  total: z.number().int().min(0),
  running: z.number().int().min(0),
  items: z.array(
    z.strictObject({
      name: z.string(),
      state: z.string(),
    }),
  ),
});

const RELEASE_HISTORY_STEPS = {
  list: { name: 'List releases', effect: 'read' },
  show: { name: 'Read a release', effect: 'read' },
  accept: { name: 'Take in releases', effect: 'write' },
} as const;

/** A step of `devkit release-history`: it says how many releases it answered with or took in. */
function releaseHistoryStep(
  operation: string,
  action: keyof typeof RELEASE_HISTORY_STEPS,
): DevkitStepSpec {
  const { name, effect } = RELEASE_HISTORY_STEPS[action];
  return {
    operation,
    effect,
    shown: {
      name,
      main: '{output.shown}',
      result: {
        kind: 'numbers',
        items: [{ name: 'In all', value: '{output.total}' }],
      },
    },
    schemas: {
      input: z.strictObject({}),
      output: z.strictObject({
        total: z.number().int().min(0),
        shown: z.number().int().min(0),
      }),
    },
    readInput: () => ({}),
  };
}

/** Single table of described `devkit` commands, keyed by resolved operation name. */
export const DEVKIT_STEP_SPECS = {
  run: {
    operation: 'run',
    shown: {
      name: 'Run command',
      place: '{input.label}',
      main: {
        of: '{output.status}',
        words: {
          passed: 'Passed',
          failed: 'Failed',
          refused: 'Refused',
          interrupted: 'Interrupted',
          expired: 'Expired',
        },
      },
      result: {
        kind: 'numbers',
        items: [{ name: 'Exit code', value: '{output.exitCode}' }],
      },
    },
    schemas: { input: RunInputSchema, output: RunOutputSchema },
    readInput: (rest) =>
      readOr({}, () => {
        const { label, kind, projectId } = parseRunArguments(rest);
        return {
          label,
          kind,
          ...(projectId === undefined ? {} : { project: projectId }),
        };
      }),
  },
  'run history': {
    operation: 'run history',
    effect: 'read',
    shown: {
      name: 'Inspect run history',
      place: '{input.label}',
      main: '{output.runs}',
      result: {
        kind: 'list',
        items: '{output.items}',
        item: {
          title: '{item.label}',
          note: '{item.lastStatus}',
          value: '{item.runs}',
        },
        total: '{output.labels}',
      },
    },
    schemas: { input: RunHistoryInputSchema, output: RunHistoryOutputSchema },
    readInput: (rest) =>
      readOr({ allProjects: false }, () => {
        const { label, project, allProjects } = parseHistoryArguments(rest.slice(1));
        return {
          ...(label === undefined ? {} : { label }),
          ...(project === undefined ? {} : { project }),
          allProjects,
        };
      }),
  },
  queue: {
    operation: 'queue',
    shown: {
      place: '{input.target}',
      action: {
        of: '{input.action}',
        cases: {
          show: {
            name: 'Inspect run queue',
            effect: 'read',
            main: '{output.waiters}',
            result: {
              kind: 'numbers',
              items: [
                { name: 'Running', value: '{output.holders}' },
                { name: 'Places', value: '{output.concurrentRuns}' },
                { name: 'Raised', value: '{output.raises}' },
              ],
            },
          },
          raise: {
            name: 'Raise in run queue',
            effect: 'write',
            main: '{output.coveredRuns}',
          },
          lower: {
            name: 'Lower in run queue',
            effect: 'write',
            main: '{output.coveredRuns}',
          },
        },
      },
    },
    schemas: { input: QueueInputSchema, output: QueueOutputSchema },
    readInput: (rest) => {
      const parsed = parseQueueInvocation(rest);
      const action =
        parsed.subcommand === 'raise' || parsed.subcommand === 'lower'
          ? parsed.subcommand
          : 'show';
      return {
        action,
        ...(parsed.target === undefined ? {} : { target: parsed.target }),
      };
    },
  },
  'release-history': releaseHistoryStep('release-history', 'list'),
  'release-history list': releaseHistoryStep('release-history list', 'list'),
  'release-history show': releaseHistoryStep('release-history show', 'show'),
  'release-history accept': releaseHistoryStep('release-history accept', 'accept'),
  'quality stamp': {
    operation: 'quality stamp',
    effect: 'write',
    shown: {
      name: 'Stamp document',
      place: '{input.target}',
      main: '{output.stamped}',
      result: {
        kind: 'numbers',
        items: [{ name: 'Findings', value: '{output.findings}' }],
      },
    },
    schemas: { input: QualityStampInputSchema, output: QualityStampOutputSchema },
    readInput: (rest) => {
      const parsed = parseArguments(rest.slice(1));
      if (parsed.status === 'refused') return { mode: 'date', fileCount: 0 };
      const mode = parsed.options.has('--participant') ? 'participant' : 'date';
      const target =
        parsed.paths.length === 1 && parsed.paths[0] !== undefined
          ? path.basename(parsed.paths[0])
          : parsed.paths.length > 1
            ? `${parsed.paths.length} files`
            : undefined;
      return {
        mode,
        ...(target === undefined ? {} : { target }),
        fileCount: parsed.paths.length,
      };
    },
  },
  'quality backlog': {
    operation: 'quality backlog',
    effect: ({ write }) => (write === true ? 'write' : 'read'),
    shown: {
      name: 'Check the backlog',
      place: '{input.root}',
      main: '{output.said}',
    },
    schemas: {
      input: z.strictObject({ root: z.string(), write: z.boolean() }),
      output: z.strictObject({
        findings: z.number().int().min(0),
        said: z.string(),
      }),
    },
    readInput: (rest, cwd) => {
      const parsed = parseArguments(rest.slice(1));
      const [root = cwd] = parsed.status === 'refused' ? [] : parsed.paths;
      return {
        root: path.basename(path.resolve(cwd, root)) || cwd,
        write: parsed.status !== 'refused' && parsed.options.has('--write'),
      };
    },
  },
  'quality check': {
    operation: 'quality check',
    effect: 'read',
    shown: {
      name: 'Check repository quality',
      place: '{input.root}',
      main: '{output.passed} of {output.total}',
      result: {
        kind: 'numbers',
        items: [
          { name: 'Failed', value: '{output.failed}' },
          { name: 'Skipped', value: '{output.skipped}' },
        ],
      },
    },
    schemas: { input: QualityCheckInputSchema, output: QualityCheckOutputSchema },
    readInput: (_rest, cwd) => ({ root: path.basename(cwd) || cwd }),
  },
  'preview add': {
    operation: 'preview add',
    effect: (input) => (input.confirm === true ? 'write' : 'read'),
    shown: {
      name: 'Preview package',
      place: ['{output.name}', '{input.source}'],
      main: '{output.version}',
      result: {
        kind: 'numbers',
        items: [
          { name: 'Warnings', value: '{output.warnings}' },
          { name: 'Skipped manifests', value: '{output.skipped}' },
        ],
      },
    },
    schemas: { input: PreviewAddInputSchema, output: PreviewAddOutputSchema },
    readInput: (rest) =>
      readOr({ confirm: false }, () => {
        const { confirm, positionals } = parsePackagePreviewArgs(rest);
        const source = positionals[1];
        return {
          ...(source === undefined ? {} : { source: path.basename(source) }),
          confirm,
        };
      }),
  },
  'process list': {
    operation: 'process list',
    effect: 'read',
    shown: {
      name: 'List managed processes',
      main: '{output.total}',
      result: {
        kind: 'list',
        items: '{output.items}',
        item: {
          title: '{item.name}',
          note: '{item.state}',
        },
        total: '{output.total}',
      },
    },
    schemas: { input: ProcessListInputSchema, output: ProcessListOutputSchema },
    readInput: () => ({}),
  },
} as const satisfies Record<string, DevkitStepSpec>;
