import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../../src/cli-run.ts';
import { SUITE_TASK_REQUIREMENTS } from '../../src/task-header-fields.ts';
import { ownerEnvironment } from './owner-zone.ts';
import { statedTask } from './stated-task.ts';

const roots = temporaryRoots();

/** A real repository boundary for the checker and its CLI repair. */
export async function backlogProject(rules: Record<string, unknown> = {}) {
  const root = await roots('backlog-policy-');
  const put = async (file: string, text: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, statedTask(target, text));
  };
  await put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      /* The fixtures are written in Russian; a test of an undeclared vocabulary passes `vocabulary: undefined`. */
      rules: { vocabulary: 'ru', ...rules },
    }),
  );
  const environment = await ownerEnvironment();
  const invoke = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSemanticCli(args, {
      cwd: root,
      packageRoot: root,
      environment,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return {
    root,
    put,
    invoke,
    run: (args: string[] = []) => invoke(['backlog', '.', ...args]),
    read: (file: string) => readFile(path.join(root, file), 'utf8'),
  };
}

/** What a report says it applied when the passport asks nothing of its own. */
export const suiteRequirements = SUITE_TASK_REQUIREMENTS.map(
  ({ field, since, basis = 'created' }) => ({ field, since, basis }),
);

/** A task with a journal and every date, so what a test leaves out of the rest is what it is about. */
export function categoryTask(
  input: {
    category?: string;
    priority?: string | null;
    stage?: string;
    created?: string | null;
    updated?: string;
    extra?: string;
  } = {},
): string {
  const stage = input.stage ?? 'planned';
  const created = input.created === undefined ? '2026-11-04 18:00 +07:00' : input.created;
  return [
    '---',
    'title: A task result',
    'description: The result is not there',
    `status: ${stage}`,
    ...(created === null ? [] : [`created: ${created}`]),
    `updated: ${input.updated ?? '2026-11-04 18:00 +07:00'}`,
    ...(stage === 'done' ? ['completed: 2026-11-04 18:00 +07:00'] : []),
    'participants:',
    '  - role: authored',
    '    harness: Harness',
    '    model: Model',
    '    at: 2026-11-04 18:00 +07:00',
    ...(input.category === undefined ? [] : [`category: ${input.category}`]),
    ...(input.extra === undefined ? [] : [input.extra]),
    ...(input.priority === null ? [] : [`priority: ${input.priority ?? 'normal'}`]),
    '---',
    '',
    'Authored body remains unchanged.',
    '',
  ].join('\n');
}
