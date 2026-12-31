import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { keepRunTime, type RunTime, RunTimeSchema } from '../../src/run-times.ts';
import { readWorktreeRevision } from '../../src/worktree-revision.ts';
import {
  checkListEntries,
  parseHow,
  parseRunName,
  withCarriedItems,
} from '../src/check-list.ts';
import { commonListRefusal } from '../src/check-list-batch.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { DevkitTaskOutputSchema } from '../src/task-answer.ts';
import { FIRST, SECOND, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * Nine sessions wrote in one tree and one of them checked it. The checks of closed tasks were copied into one
 * list by hand, with a script of its own in another repository, and nothing stopped a release past an open one.
 */

const LIST = 'check-all';
const en = documentVocabulary('en');

/** A backlog with a common list and tasks whose plan is done, so only their acceptance is open. */
async function batch(...names: string[]) {
  const at = await taskBacklog();
  await at.create(LIST);
  const inbox = path.join(at.tasks, 'inbox');
  const [file = ''] = await readdir(inbox);
  const list = path.join(inbox, file);
  const written = await readFile(list, 'utf8');
  await writeFile(
    list,
    `${written.slice(0, written.indexOf('## Plan'))}## Acceptance\n\n- [ ] The list is empty.\n`,
  );
  for (const name of names) {
    await at.create(name);
    await at.task(FIRST, 'take', name);
    await at.task(FIRST, 'tick', name, 'p1', '`body.md`', 'p2', '`body.md`');
  }
  const readList = () => readFile(list, 'utf8');
  const entries = async () => checkListEntries(await readList(), en);
  const ran = async (
    label: string,
    minutesLater: number,
    status: 'passed' | 'failed',
    more: Partial<RunTime> = {},
  ) => {
    const taken = new Date(Date.now() + minutesLater * 60_000).toISOString();
    const run = RunTimeSchema.parse({
      schema: 'run-time/v1',
      id: crypto.randomUUID(),
      label,
      project: 'example',
      kind: 'test',
      status,
      startedAt: taken,
      finishedAt: taken,
      durationMs: 1_000,
      failedStep: status === 'failed' ? 'unit' : null,
      steps: [
        {
          name: 'unit',
          wave: 1,
          status,
          startedAt: taken,
          finishedAt: taken,
          durationMs: 0,
        },
      ],
      stepsJudged: true,
      ...more,
    });
    await keepRunTime(at.progressRoot, run, 'private');
    return run;
  };
  return { ...at, list, readList, entries, ran };
}

test('what is still to check goes word for word into the list, and no box is ticked', async () => {
  const { task, places, read, readList, entries, checked } = await batch('one');
  const said = await task(
    FIRST,
    ...['written', 'one', 'a1', 'open both and compare', '--to', LIST],
  );
  expect(said).toMatchObject({ exitCode: 0 });
  expect(said.said).toContain('1 to check in');
  expect(await places()).toMatchObject({ done: ['one.md'], inbox: [`${LIST}.md`] });

  const list = await readList();
  expect(list).toMatch(
    /- \[ \] Both read one file\.\n {2}From: `[\d-]+-one\.md`, a1, `node:first#aaaa1111`, [\d-]+ [\d:]{8} [+-][\d:]+\n {2}Check: open both and compare\n$/,
  );
  expect(list).not.toContain('[x]');
  expect(list).toContain('- [ ] The list is empty.\n- [ ] Both read one file.');
  expect(await entries()).toMatchObject([
    { taskItem: 'a1', session: 'node:first#aaaa1111', how: { isAfterRelease: false } },
  ]);
  const card = await read('done');
  expect(card).toMatch(/- Moved: Both read one file\. → [\d-]+-check-all\.md/);
  expect(card.match(/\[x\]/g)).toHaveLength(3);
  expect(await checked()).toMatchObject({ exitCode: 0 });
});

test('an open item of the plan, or a check without what proves it, refuses and changes neither file', async () => {
  const at = await batch('one');
  const unchanged = async (...args: string[]) => {
    const files = async () => [await at.readList(), await at.read('in-progress')];
    const before = await files();
    const said = await at.task(FIRST, 'written', 'one', ...args, '--to', LIST);
    expect(said.exitCode).not.toBe(0);
    expect(await files()).toEqual(before);
    return said.said;
  };
  expect(await unchanged()).toContain('task-check-how-required');
  expect(await unchanged('a1', ' ')).toContain('what proves an item is not empty');
  expect(await unchanged('p1', 'look')).toContain('task-item-not-open: p1');

  await at.create('two');
  await at.task(SECOND, 'take', 'two');
  const list = await at.readList();
  const open = await at.task(SECOND, 'written', 'two', 'a1', 'look', '--to', LIST);
  expect(open.exitCode).toBe(1);
  expect(open.said).toContain('task-not-written');
  expect(open.said).toContain('p1 Write the reader.');
  expect(await at.readList()).toBe(list);
  expect((await at.places())['in-progress']?.toSorted()).toEqual(['one.md', 'two.md']);
});

test('sessions that close at once leave everything in the list, and nothing twice', async () => {
  const names = ['one', 'two', 'three', 'four'];
  const { task, places, entries, list, readList } = await batch(...names);
  const said = await Promise.all(
    names.map((name) => task(FIRST, 'written', name, '--run', 'round', '--to', LIST)),
  );
  expect(said.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0]);
  expect((await entries()).map(({ task: name }) => name.slice(11)).toSorted()).toEqual(
    names.map((name) => `${name}.md`).toSorted(),
  );
  expect(await places()).toMatchObject({ done: expect.any(Array) });

  /* A try that wrote the list and was killed before the task closed: the next one finds its lines. */
  const [first] = await entries();
  if (first === undefined) throw new Error('the list is empty');
  const again = withCarriedItems(
    await readList(),
    [
      {
        task: first.task,
        taskItem: 'a1',
        session: null,
        since: '2030-01-01 00:00:00 +00:00',
        how: { text: 'look', isAfterRelease: false },
        block: ['- [ ] Both read one file.'],
      },
    ],
    en,
  );
  expect(again).toBe(await readFile(list, 'utf8'));
});

test('a run ticks its checks in the list, and a red one goes back to the session that wrote it', async () => {
  const { task, ran, entries, readList, read } = await batch('one', 'two');
  await task(FIRST, 'written', 'one', 'a1', 'run:round/unit', '--to', LIST);
  await task(SECOND, 'written', 'two', 'a1', 'open it by hand', '--to', LIST);
  const settle = async () =>
    DevkitTaskOutputSchema.parse(JSON.parse((await task(FIRST, 'settle', '--json')).said))
      .lists;

  /* A run that began before the code was written says nothing about it. */
  await ran('round', -60, 'passed');
  expect(await settle()).toEqual([]);

  const red = await ran('round', 1, 'failed');
  expect(await settle()).toMatchObject([
    {
      passed: 0,
      open: 2,
      returned: [
        {
          session: 'node:first#aaaa1111',
          item: 'a1',
          said: expect.stringContaining(red.id),
        },
      ],
    },
  ]);
  expect((await entries()).map(({ item }) => item.state)).toEqual(['open', 'open']);
  expect(await settle()).toEqual([]);

  const green = await ran('round', 2, 'passed');
  expect(await settle()).toMatchObject([{ passed: 1, open: 1, returned: [] }]);
  const list = await readList();
  expect(list).toContain(green.id);
  expect(list).not.toContain(red.id);
  expect((await entries()).map(({ item }) => item.state)).toEqual(['done', 'open']);
  expect(await read('done')).toContain('- Moved:');

  /* The last round is the one that counts, also when an earlier one was green. */
  await ran('round', 3, 'failed');
  expect(await settle()).toMatchObject([{ passed: 0, open: 2 }]);
  expect(await readList()).not.toContain(green.id);
});

test('a list lets a tree out when its checks were green on that very tree', async () => {
  const { root, task, ran, tasks } = await batch('one', 'two');
  await task(FIRST, 'written', 'one', '--run', 'round', '--to', LIST);
  await task(FIRST, 'written', 'two', 'a1', 'after:the phone shows it', '--to', LIST);
  const source = path.join(root, '../source');
  await mkdir(source);
  await git(source, 'init', '--quiet');
  await writeFile(
    path.join(source, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/source',
        project: 'example',
        policy: 'own-private',
      },
    }),
  );
  await writeFile(path.join(source, 'code.ts'), 'export const one = 1;\n');
  await git(source, 'add', '--all');
  await commit(source, 'the code');
  const [name = ''] = await readdir(path.join(tasks, 'inbox'));
  const progressRoot = path.join(root, '../run-progress');
  const refusal = (repository = 'example/source') =>
    commonListRefusal(source, {
      batches: [{ repository, project: null, list: path.join(tasks, 'inbox', name) }],
      progressRoot,
    });
  const round = async (minutes: number) => {
    await ran('round', minutes, 'passed', {
      repository: 'example/source',
      revision: await readWorktreeRevision(source),
    });
    await task(FIRST, 'settle');
  };

  const open = await refusal();
  expect(open).toContain('check-list-open: 1 of');
  expect(open).toContain('1 to see after the release');
  expect(open).toContain('a1 of ');
  expect(open).not.toContain('two.md');
  expect(await refusal('example/other')).toBeNull();

  await round(1);
  expect(await refusal()).toBeNull();

  await writeFile(path.join(source, 'code.ts'), 'export const one = 2;\n');
  expect(await refusal()).toContain('was of another tree than the one released');
});

test('a list in the tree it lets out is refused by name', async () => {
  const { root, list } = await batch();
  await expect(
    commonListRefusal(root, {
      batches: [{ repository: 'example/tasks', project: null, list }],
      progressRoot: path.join(root, '../run-progress'),
    }),
  ).rejects.toThrow('check-list-in-released-tree');
});

test('a check is given in words, as a run with its parts, or as one for after the release', () => {
  expect(parseRunName('run:round/unit,types@other')).toEqual({
    run: 'round',
    parts: ['unit', 'types'],
    project: 'other',
  });
  expect(parseRunName('run the round')).toBeNull();
  expect(parseHow('run:round')).toEqual({ text: '`run:round`', isAfterRelease: false });
  expect(parseHow('after: look  at it')).toEqual({
    text: 'look at it',
    isAfterRelease: true,
  });
  expect(parseHow('after:')).toBeNull();
});

test('a list kept by hand is read with both labels on one line', () => {
  const entries = checkListEntries(
    '## Приёмка\n\n- [ ] Работает.\n  Откуда: `2026-01-01-one.md`, a3. Чем: `run:round`\n- [ ] Своё.\n',
    documentVocabulary('ru'),
  );
  expect(entries).toMatchObject([
    { task: '2026-01-01-one.md', taskItem: 'a3', since: null, runs: [{ run: 'round' }] },
  ]);
});
