import { expect, test } from 'bun:test';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FIRST,
  owner,
  SECOND,
  taskBacklog,
} from '../../quality/test/fixtures/task-backlog.ts';
import { readStepLines, runDevkit } from './fixtures/step-records.ts';

const NEW = [
  ...['new', 'one-format', '--title', 'Keep one format', '--category', 'improvement'],
  ...['--description', 'Two readers disagree about a file.', '--priority', 'normal'],
  ...['--text', 'body.md'],
];

/** A backlog, and the two lines each command leaves about itself. */
async function told() {
  const { root, tasks } = await taskBacklog();
  const steps = path.join(root, 'steps.jsonl');
  const step = async (...args: string[]) => {
    await rm(steps, { force: true });
    const { exitCode, stderr } = await runDevkit(args, root, steps, owner);
    const [begun, ended, ...more] = await readStepLines(steps);
    expect(more).toEqual([]);
    return { exitCode, stderr, begun, ended };
  };
  const at = async (stage: string) => {
    const [name = ''] = await readdir(path.join(tasks, stage));
    return path.join(tasks, stage, name);
  };
  return {
    root,
    tasks,
    at,
    step,
    task: (as: string, ...args: string[]) => step('task', ...args, '--as', as),
  };
}

const items = (step: Awaited<ReturnType<typeof readStepLines>>[number] | undefined) =>
  Object.fromEntries(
    (step?.result?.items ?? []).map(({ name, value }) => [String(name), value]),
  );

test('each change of a task is told with its name, the path it has now and what became of it', async () => {
  const { task, at } = await told();
  const Title = 'Keep one format';

  const written = await task(FIRST, ...NEW);
  expect(written.exitCode, written.stderr).toBe(0);
  expect(written.begun).toMatchObject({
    state: 'running',
    operation: 'task new',
    name: 'Write a new task',
    place: 'one-format',
    reads: false,
  });
  const inbox = await at('inbox');
  expect(written.ended).toMatchObject({
    state: 'succeeded',
    main: inbox,
    place: path.basename(inbox, '.md'),
  });
  expect(items(written.ended)).toEqual({ Title, 'Stage after': 'inbox' });

  const taken = await task(FIRST, 'take', 'one-format');
  /* The path is the one after the move: the old one leads nowhere. */
  expect(taken.ended?.main).toBe(await at('in-progress'));
  expect(items(taken.ended)).toEqual({
    Title,
    'Stage before': 'inbox',
    'Stage after': 'in-progress',
  });

  const checked = await task(FIRST, 'check', 'one-format', '--run', 'example-tests');
  expect(checked.begun?.name).toBe('Leave a task to a run');
  expect(items(checked.ended)).toMatchObject({ 'Items left': 3 });

  const ticked = await task(
    FIRST,
    ...['tick', 'one-format', 'p1', 'reader.ts', 'Write the writer', 'writer.ts'],
  );
  expect(items(ticked.ended)).toEqual({
    Title,
    'Stage before': 'in-progress',
    'Stage after': 'in-progress',
    'Items closed': 'p1, p2',
    'Items left': 1,
  });

  const shown = await task(FIRST, 'show', 'one-format');
  expect(shown.begun).toMatchObject({ name: 'Read a task', reads: true });
  expect(shown.ended?.main).toBe(await at('in-progress'));
  expect(items(shown.ended)).toEqual({ Title, Stage: 'in-progress', 'Items left': 1 });

  const held = await task(
    FIRST,
    ...['hold', 'one-format', '--for', 'event: the next release'],
  );
  expect(held.ended?.main).toBe(await at('planned'));
  expect(items(held.ended)).toMatchObject({ 'Stage after': 'planned' });

  const frozen = await task(
    FIRST,
    ...['freeze', 'one-format', '--reason', 'nobody asks', '--until', 'somebody asks'],
  );
  expect(frozen.ended?.main).toBe(await at('icebox'));

  await task(FIRST, 'take', 'one-format');
  await task(FIRST, 'tick', 'one-format', 'a1', '`bun test` read both files');
  const closed = await task(FIRST, 'done', 'one-format');
  expect(closed.exitCode, closed.stderr).toBe(0);
  expect(closed.ended?.main).toBe(await at('done'));
  expect(items(closed.ended)).toEqual({
    Title,
    'Stage before': 'in-progress',
    'Stage after': 'done',
  });
});

test('a refused command says why, and which task it was about when there is one', async () => {
  const { task, at } = await told();
  await task(FIRST, ...NEW);
  await task(FIRST, 'take', 'one-format');

  const taken = await task(SECOND, 'take', 'one-format');
  expect(taken.exitCode).toBe(1);
  expect(taken.ended).toMatchObject({
    state: 'refused',
    code: 'task-taken',
    reason: expect.stringContaining('node:first#aaaa1111 does'),
    main: await at('in-progress'),
  });
  /* Nothing moved, so there is no stage after. */
  expect(items(taken.ended)).toEqual({
    Title: 'Keep one format',
    'Stage before': 'in-progress',
  });

  const open = await task(FIRST, 'done', 'one-format');
  expect(open.ended).toMatchObject({ state: 'refused', code: 'task-not-finished' });
  expect(open.ended?.reason).toContain('Write the reader');
  expect(open.ended?.reason).toMatch(/nothing was changed; 1 of \d+: /u);

  const absent = await task(FIRST, 'take', 'no-such-task');
  expect(absent.ended).toMatchObject({
    state: 'refused',
    code: 'task-not-found',
    place: 'no-such-task',
    reason: expect.stringContaining('no-such-task is no task of the project'),
  });
  expect(absent.ended?.main).toBeUndefined();

  const unread = await task(FIRST, 'freeze', 'one-format', '--reason', 'later');
  expect(unread).toMatchObject({
    exitCode: 2,
    ended: { state: 'refused', code: 'INVALID_ARGUMENTS', reason: '--until is required' },
  });
});

test('a check of documents says how many it read and which have something to fix', async () => {
  const { root, step, task, at } = await told();
  await task(FIRST, ...NEW);
  const good = await at('inbox');
  const bad = path.join(root, 'docs/bad.md');
  await writeFile(bad, '# Bad\n\n[one](./absent-1.md)\n\n[two](./absent-2.md)\n');

  const one = await step('doc', 'check', good);
  expect(one.begun).toMatchObject({
    operation: 'doc check',
    name: 'Check a document',
    main: good,
    reads: true,
  });
  expect(one.ended).toMatchObject({ state: 'succeeded', main: good });
  expect(items(one.ended)).toEqual({ 'To fix': 0 });

  /* It read them and found something: the check did its work, and its exit code is still 1. */
  const several = await step('doc', 'check', good, bad);
  expect(several.exitCode).toBe(1);
  expect(several.begun).toMatchObject({ name: 'Check documents', place: '2 paths' });
  expect(several.ended).toMatchObject({
    state: 'succeeded',
    main: '2 checked, 1 to fix',
    result: { kind: 'list', total: 1, items: [{ title: bad, value: 2 }] },
  });
  expect(several.ended?.result?.items?.[0]?.note).toBeString();

  const refused = await step('doc', 'check', '--no-such-option');
  expect(refused.ended).toMatchObject({
    state: 'refused',
    code: 'document-check-unknown-option',
    reason: 'doc check does not accept --no-such-option',
  });
});
