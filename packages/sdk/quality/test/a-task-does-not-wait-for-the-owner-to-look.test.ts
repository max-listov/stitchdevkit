import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { createTaskCardReader } from '../src/task-card-reader.ts';
import { runTaskCli } from '../src/task-cli.ts';
import { findTask } from '../src/task-find.ts';
import { inspectOwnerWitness } from '../src/task-owner-witness.ts';
import { CLI, FIRST, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * Five finished tasks stood open for «the owner has used it»: their checks were green, nobody but the owner could
 * tick the item, and the owner had never been asked and needed none of it.
 */

const tempRoot = temporaryRoots();

const taskOf = (item: string, wait = '', section = 'Приёмка') =>
  `---\ntitle: T\nstatus: planned\n${wait}---\n\n# T\n\n## ${section}\n\n- [ ] ${item}\n`;

const ru = documentVocabulary('ru');
const en = documentVocabulary('en');
const found = (text: string, vocabulary = ru) =>
  inspectOwnerWitness('docs/backlog/planned/t.md', text, vocabulary, ['AB']).map(
    ({ reason }) => reason,
  );

test('an open item that waits for the owner to see, try or be pleased is refused', () => {
  for (const item of [
    'AB увидел новую карточку.',
    'Владелец попробовал на телефоне.',
    'AB впервые сам воспользовался этим.',
    '**AB** доволен.',
  ])
    expect([item, found(taskOf(item))]).toEqual([item, ['owner-as-witness']]);
  for (const item of ['The owner has tried it.', 'AB is happy with the page.'])
    expect([item, found(taskOf(item, '', 'Acceptance'), en)]).toEqual([
      item,
      ['owner-as-witness'],
    ]);
});

test('an act of the owner, a function of the product and the words of others are left alone', () => {
  for (const item of [
    'AB дал слово на выпуск.',
    'AB ввёл пароль подписи на своей машине.',
    'Владелец видит идущий релиз с телефона.',
    'Экран, который AB увидел утром, исправлен и снят с устройства.',
    'Надпись «AB увидел» убрана.',
    'Абонент попробовал позвонить.',
  ])
    expect([item, found(taskOf(item))]).toEqual([item, []]);
  expect(
    found(taskOf('The owner sees who holds the phone.', '', 'Acceptance'), en),
  ).toEqual([]);
  /* It is closed: what it once waited for is history. */
  expect(found(taskOf('AB увидел новую карточку.').replace('[ ]', '[x]'))).toEqual([]);
});

test('a wait for the owner to look is refused, and a wait for an act is not', () => {
  const wait = (who: string, what: string) =>
    found(taskOf('Кадр снят.', `waiting-on:\n  - who: ${who}\n    what: ${what}\n`));
  expect(wait('event', 'AB впервые воспользовался этим')).toEqual(['owner-as-witness']);
  expect(wait('event', 'пока AB увидит экран')).toEqual(['owner-as-witness']);
  expect(wait('owner', 'посмотреть на телефоне')).toEqual(['owner-as-witness']);
  expect(wait('owner', 'слово на выпуск')).toEqual([]);
  expect(wait('owner', 'пароль от ключа подписи')).toEqual([]);
  expect(wait('event', 'вышла версия 2.0')).toEqual([]);
});

test('hold and the backlog check refuse it by the names of the owner file, and nothing moves', async () => {
  const { root, create, tasks } = await taskBacklog();
  await create('keep-one-format');
  const home = await tempRoot('owner-home-');
  await mkdir(path.join(home, '.config/devkit'), { recursive: true });
  await writeFile(
    path.join(home, '.config/devkit/owner.json'),
    JSON.stringify({
      schema: 'devkit-owner/v1',
      timeZone: 'Europe/Berlin',
      names: ['AB'],
    }),
  );
  const hold = async (what: string) => {
    const said: string[] = [];
    const exitCode = await runTaskCli(
      ['hold', 'keep-one-format', '--for', `event:${what}`, '--as', FIRST],
      {
        cwd: root,
        environment: { HOME: home },
        out: (line) => said.push(line),
        err: (line) => said.push(line),
      },
    );
    return { exitCode, said: said.join('\n') };
  };
  const inbox = await readdir(path.join(tasks, 'inbox'));
  const refused = await hold('AB has tried it');
  expect(refused.exitCode).toBe(1);
  expect(refused.said).toContain('owner-as-witness «AB has tried it»');
  expect(await readdir(path.join(tasks, 'inbox'))).toEqual(inbox);
  expect(await hold('the phone is free')).toMatchObject({ exitCode: 0 });

  const file = path.join(tasks, 'planned', inbox[0] ?? '');
  const text = await readFile(file, 'utf8');
  await writeFile(
    file,
    text.replace('Both read one file.', 'AB saw both read one file.'),
  );
  const checked = await runProcess(
    [process.execPath, '--no-env-file', CLI, 'quality', 'backlog'],
    root,
    { environmentWith: { HOME: home, XDG_CONFIG_HOME: '' } },
  );
  expect(checked.exitCode).toBe(1);
  expect(checked.stdout).toContain('owner-as-witness');
  /* The last line counts every kind, for a reader who sees only the end of a long list. */
  expect(checked.stdout.trim().split('\n').at(-1)).toMatch(
    /^\d+ findings by kind: .*1 owner-as-witness/,
  );
});

test('a command that names one task opens that one and none of the closed thousands', async () => {
  const { root, create } = await taskBacklog();
  for (const name of ['keep-one-format', 'draw-the-line', 'name-the-file'])
    await create(name);
  const opened: string[] = [];
  const reader = createTaskCardReader({
    readText: (file) => {
      opened.push(path.basename(file));
      return readFile(file, 'utf8');
    },
  });
  const { card } = await findTask(root, 'draw-the-line', reader);
  expect(card.name).toEndWith('draw-the-line.md');
  expect(opened).toEqual([card.name]);
  /* The reader still knows the others when it is asked for all of them. */
  expect((await reader.read(root)).cards).toHaveLength(3);
});
