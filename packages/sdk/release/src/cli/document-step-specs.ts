import path from 'node:path';
import { z } from 'zod';
import { DocCheckStepOutputSchema } from '../../../quality/src/doc-check-step.ts';
import { parseDocCheckArgs } from '../../../quality/src/doc-cli-arguments.ts';
import {
  parseTaskArguments,
  type TaskCommand,
} from '../../../quality/src/task-cli-arguments.ts';
import { TaskStepOutputSchema } from '../../../quality/src/task-step.ts';
import { type DevkitStepSpec, readOr } from './cli-step-spec.ts';

const TITLE = { name: 'Title', value: '{output.title}' };
const MOVED = [
  { name: 'Stage before', value: '{output.before}' },
  { name: 'Stage after', value: '{output.after}' },
];
const LEFT = { name: 'Items left', value: '{output.left}' };

/**
 * A step of `devkit task`: which task by its whole path, and what became of it. Refused, it still has the task
 * when the command found one.
 */
function taskStep(
  command: TaskCommand,
  name: string,
  items: readonly { readonly name: string; readonly value: string }[],
  effect: 'read' | 'write' = 'write',
): DevkitStepSpec {
  return {
    operation: `task ${command}`,
    effect,
    shown: {
      name,
      place: ['{output.name}', '{input.task}'],
      main: '{output.file}',
      result: { kind: 'numbers', items: [TITLE, ...items] },
    },
    schemas: {
      input: z.strictObject({ task: z.string().optional() }),
      output: TaskStepOutputSchema,
    },
    readInput: (rest) =>
      readOr({}, () => {
        const [task] = parseTaskArguments(rest).rest;
        return task === undefined ? {} : { task: path.basename(task, '.md') };
      }),
  };
}

/** The steps of the commands that read and change documents. */
export const DOCUMENT_STEP_SPECS = {
  'task new': taskStep('new', 'Write a new task', MOVED),
  'task take': taskStep('take', 'Take a task into work', MOVED),
  'task hold': taskStep('hold', 'Put a task off', MOVED),
  'task done': taskStep('done', 'Close a task', MOVED),
  'task freeze': taskStep('freeze', 'Freeze a task', MOVED),
  'task tick': taskStep('tick', 'Close items of a task', [
    ...MOVED,
    { name: 'Items closed', value: '{output.closed}' },
    LEFT,
  ]),
  'task check': taskStep('check', 'Leave a task to a run', [...MOVED, LEFT]),
  'task show': taskStep(
    'show',
    'Read a task',
    [{ name: 'Stage', value: '{output.after}' }, LEFT],
    'read',
  ),
  'doc check': {
    operation: 'doc check',
    effect: 'read',
    shown: {
      place: '{input.target}',
      action: {
        of: '{input.what}',
        cases: {
          document: {
            name: 'Check a document',
            main: '{input.file}',
            result: {
              kind: 'numbers',
              items: [{ name: 'To fix', value: '{output.findings}' }],
            },
          },
          documents: {
            name: 'Check documents',
            main: '{output.said}',
            result: {
              kind: 'list',
              items: '{output.documents}',
              item: {
                title: '{item.file}',
                note: '{item.message}',
                value: '{item.findings}',
              },
              total: '{output.wrong}',
            },
          },
        },
      },
    },
    schemas: {
      input: z.strictObject({
        what: z.enum(['document', 'documents']),
        target: z.string().optional(),
        file: z.string().optional(),
      }),
      output: DocCheckStepOutputSchema,
    },
    readInput: (rest, cwd) =>
      readOr({ what: 'documents' }, () => {
        const { targets } = parseDocCheckArgs(rest.slice(1));
        const [first] = targets;
        if (first === undefined) return { what: 'documents' };
        if (targets.length > 1)
          return { what: 'documents', target: `${targets.length} paths` };
        const file = path.resolve(cwd, first);
        return first.endsWith('.md')
          ? { what: 'document', target: path.basename(file), file }
          : { what: 'documents', target: path.basename(file) };
      }),
  },
} as const satisfies Record<string, DevkitStepSpec>;
