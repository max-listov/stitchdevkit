import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { DevkitTaskOutputSchema } from '../src/task-answer.ts';
import { CLI, FIRST, owner, SECOND, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * A task was moved by hand in four steps: the file, `status`, the dates and the row of the journal. A step
 * left out made a card that contradicts itself, and nothing said so until the next check.
 */

const rows = (text: string) =>
  [...text.matchAll(/^ {2}- role: (\w+)$/gm)].map((match) => match[1]);

test('a task goes from new to done, and the backlog check agrees with every step', async () => {
  const { root, task, create, places, read, checked } = await taskBacklog();
  const index = await git(root, 'ls-files', '--stage');
  const green = async () => {
    const report = await checked();
    expect(`${report.stdout}${report.stderr}`).toContain('✅ backlog contract');
    expect(report.exitCode).toBe(0);
  };
  expect(await create('one-format')).toMatchObject({ exitCode: 0 });
  expect(await places()).toEqual({ inbox: ['one-format.md'] });
  await green();

  expect(await task(FIRST, 'take', 'one-format')).toMatchObject({ exitCode: 0 });
  expect(await places()).toEqual({ 'in-progress': ['one-format.md'] });
  expect(await read('in-progress')).toContain('status: in-progress\n');
  expect(rows(await read('in-progress'))).toEqual(['authored', 'implemented']);
  await green();

  const waiting = await task(
    FIRST,
    'hold',
    'one-format',
    '--for',
    'owner:the name: which one',
  );
  expect(waiting.exitCode).toBe(0);
  expect(await places()).toEqual({ planned: ['one-format.md'] });
  expect(await read('planned')).toContain(
    '  - who: owner\n    what: "the name: which one"\n',
  );
  await green();

  const again = await task(FIRST, 'take', 'one-format');
  expect(again.said).toContain('no longer waits for owner: the name: which one');
  expect(await read('in-progress')).not.toContain('waiting-on');

  const early = await task(FIRST, 'done', 'one-format');
  expect(early.exitCode).toBe(1);
  expect(early.said).toContain('nothing was changed');
  expect(early.said.match(/open-box-in-closed-record/g)).toHaveLength(3);
  expect(await places()).toEqual({ 'in-progress': ['one-format.md'] });

  const ticked = await task(
    FIRST,
    ...[
      'tick',
      'one-format',
      'p1',
      '`body.md` holds it',
      'the writer',
      '`body.md` again\nin two lines',
    ],
    ...['a1', 'both read 3 records'],
  );
  expect(ticked).toMatchObject({ exitCode: 0 });
  const text = await read('in-progress');
  expect(text).toContain(
    '- [x] Write the reader.\n  Done: `body.md` holds it\n- [x] Write the writer.\n',
  );
  expect(text).toContain(
    '  - [x] choose the format\n  Done: `body.md` again\n  in two lines\n',
  );
  expect(text).toContain('- [x] Both read one file.\n  Verified: both read 3 records\n');

  expect(await task(FIRST, 'done', 'one-format')).toMatchObject({ exitCode: 0 });
  expect(await places()).toEqual({ done: ['one-format.md'] });
  const closed = await read('done');
  expect(closed).toMatch(/^completed: \d{4}-\d\d-\d\d \d\d:\d\d [+-]\d\d:\d\d$/m);
  /* One session took it, put it off, took it again and closed it: one row says all of it. */
  expect(rows(closed)).toEqual(['authored', 'implemented']);
  await green();
  expect(await git(root, 'ls-files', '--stage')).toBe(index);
  expect((await task(FIRST, 'take', 'one-format')).said).toContain('task-not-open');
});

test('of two sessions that take one task at once, one has it and the other is told who', async () => {
  const { root, task, create, places, read } = await taskBacklog();
  await create('shared');
  const both = await Promise.all(
    [FIRST, SECOND].map((as) =>
      runProcess([process.execPath, CLI, 'task', 'take', 'shared', '--as', as], root, {
        environmentWith: owner,
      }),
    ),
  );
  expect(both.map(({ exitCode }) => exitCode).sort()).toEqual([0, 1]);
  const refused = both.find(({ exitCode }) => exitCode === 1)?.stderr ?? '';
  expect(refused).toMatch(/task-taken: node:(first|second)#|task-moved-away: /);
  expect(await places()).toEqual({ 'in-progress': ['shared.md'] });
  expect(rows(await read('in-progress'))).toEqual(['authored', 'implemented']);

  const other =
    (await read('in-progress')).includes(
      'node:first#aaaa1111\n    project: example\n    at',
    ) && !(await read('in-progress')).includes('bbbb2222')
      ? SECOND
      : FIRST;
  const late = await task(other, 'take', 'shared');
  expect(late.exitCode).toBe(1);
  expect(late.said).toContain('--take-over');
  expect(await task(other, 'take', 'shared', '--take-over')).toMatchObject({
    exitCode: 0,
  });
  expect(rows(await read('in-progress'))).toEqual([
    'authored',
    'implemented',
    'implemented',
  ]);
});

test('a refused or failed move leaves the one file it began with', async () => {
  const { tasks, task, create, places, read } = await taskBacklog();
  await create('kept');
  const before = await read('inbox');
  const [name = ''] = await readdir(path.join(tasks, 'inbox'));
  await mkdir(path.join(tasks, 'in-progress'));
  await writeFile(path.join(tasks, 'in-progress', name), 'another file');
  expect((await task(FIRST, 'take', `docs/backlog/inbox/${name}`)).said).toContain(
    'task-exists',
  );
  expect(await read('inbox')).toBe(before);
  expect(await read('in-progress')).toBe('another file');

  const exact = await loadOnDemand(() => import('../../src/exact-mode-file.ts'));
  const { spyOn } = await loadOnDemand(() => import('bun:test'));
  const spy = spyOn(exact, 'writeFileExactMode').mockRejectedValue(
    new Error('disk full'),
  );
  try {
    const failed = await task(
      FIRST,
      'freeze',
      `docs/backlog/inbox/${name}`,
      '--reason',
      'r',
      '--until',
      'u',
    );
    expect(failed).toEqual({ exitCode: 1, said: 'disk full' });
  } finally {
    spy.mockRestore();
  }
  expect(await read('inbox')).toBe(before);
  expect((await places()).icebox).toBeUndefined();
  expect((await readdir(path.join(tasks, 'inbox'))).length).toBe(1);
});

test('a frozen task says why and until when, and loses both when it is taken', async () => {
  const { task, create, read, checked } = await taskBacklog();
  await create('frozen');
  expect((await task(FIRST, 'freeze', 'frozen', '--reason', 'no node')).exitCode).toBe(2);
  await task(
    FIRST,
    'freeze',
    'frozen',
    '--reason',
    'no node has it',
    '--until',
    'the next node',
  );
  expect(await read('icebox')).toContain('because: no node has it\n');
  expect(await read('icebox')).toContain('defrost: the next node\n');
  expect((await checked()).exitCode).toBe(0);
  await task(SECOND, 'take', 'frozen');
  expect(await read('in-progress')).not.toMatch(/^(because|defrost):/m);
  expect((await checked()).exitCode).toBe(0);
});

test('a new task that the check would refuse is not written, and who signs is never invented', async () => {
  const { root, tasks, task, create } = await taskBacklog();
  const bad = await create('bad', 'chore');
  expect(bad.exitCode).toBe(1);
  expect(bad.said).toContain('task-header-invalid');
  const nameless = await task(
    null,
    'new',
    'x',
    '--title',
    't',
    '--description',
    'd',
    '--category',
    'bug',
    '--priority',
    'low',
  );
  expect(nameless.exitCode).toBe(1);
  expect(nameless.said).toContain('task-signer-unknown');
  expect(await readdir(path.join(tasks, 'inbox'))).toEqual([]);
  expect((await task(FIRST, 'take', 'absent')).said).toContain('task-not-found');
  expect((await task(FIRST, 'take', 'x', '--reason', 'y')).exitCode).toBe(2);

  await create('mine');
  await create('theirs');
  await task(FIRST, 'take', 'mine');
  await task(SECOND, 'hold', 'theirs', '--after', 'mine');
  const list = async (...args: string[]) =>
    DevkitTaskOutputSchema.parse(
      JSON.parse((await task(FIRST, 'list', '--json', ...args)).said),
    ).tasks;
  expect((await list()).map(({ stage, plan }) => ({ stage, plan }))).toEqual([
    { stage: 'in-progress', plan: '0/2' },
  ]);
  expect((await list('--all')).flatMap(({ waits }) => waits)).toEqual([
    expect.stringMatching(/^task: \d{4}-\d\d-\d\d-mine\.md$/),
  ]);
  expect((await task(FIRST, 'show', 'mine')).said).toContain(
    '  a1 [ ] Both read one file.',
  );
  expect(existsSync(path.join(root, 'docs/backlog/done'))).toBe(false);
});
