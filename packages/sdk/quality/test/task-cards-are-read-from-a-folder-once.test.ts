import { expect, test } from 'bun:test';
import { mkdir, readFile, rename, symlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createTaskCardReader } from '../src/task-card-reader.ts';

const roots = temporaryRoots();
const text = (title: string) => `---\ntitle: ${title}\n---\n\n## Plan\n\n- [x] done\n`;

async function repository(passport: unknown = {}) {
  const root = await roots('task-cards-');
  const write = async (file: string, content: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await Bun.write(target, content);
    /* The memory does not trust a file changed within the last clock ticks. */
    const settled = new Date(Date.now() - 60_000);
    await utimes(target, settled, settled);
  };
  if (passport !== null)
    await write(
      '.passport.json',
      typeof passport === 'string'
        ? passport
        : JSON.stringify({
            schemaVersion: 1,
            identity: { repositoryId: 'example/example' },
            ...passport,
          }),
    );
  await write('docs/backlog/planned/2026-12-01-a.md', text('A'));
  await write('docs/backlog/done/2026-12-02-b.md', text('B'));
  const opened: string[] = [];
  const reader = (vocabulary?: 'en') =>
    createTaskCardReader({
      ...(vocabulary === undefined ? {} : { vocabulary }),
      readText: (file) => {
        opened.push(path.basename(file));
        return readFile(file, 'utf8');
      },
    });
  return { root, write, opened, reader };
}

/** `ctime` cannot be set back, so the first readings happen inside the window the memory distrusts. */
async function settle(read: () => Promise<unknown>, opened: string[]) {
  const limit = Date.now() + 10_000;
  do {
    opened.length = 0;
    await read();
  } while (opened.length > 0 && Date.now() < limit);
}

test('a second pass opens no task, a changed one is read again and a moved one is moved', async () => {
  const { root, write, opened, reader } = await repository();
  const tasks = reader('en');
  const names = async () =>
    (await tasks.read(root)).cards.map(({ file, title }) => `${file} ${title}`);
  await settle(names, opened);
  expect(await names()).toEqual([
    'docs/backlog/planned/2026-12-01-a.md A',
    'docs/backlog/done/2026-12-02-b.md B',
  ]);
  expect(opened).toEqual([]);
  await write('docs/backlog/planned/2026-12-01-a.md', text('Changed'));
  expect((await names())[0]).toEndWith('Changed');
  await rename(
    path.join(root, 'docs/backlog/planned/2026-12-01-a.md'),
    path.join(root, 'docs/backlog/done/2026-12-01-a.md'),
  );
  expect(await names()).toEqual([
    'docs/backlog/done/2026-12-01-a.md Changed',
    'docs/backlog/done/2026-12-02-b.md B',
  ]);
});

test('only the stages asked for are opened', async () => {
  const { root, opened, reader } = await repository();
  const { cards } = await reader('en').read(root, { stages: ['planned'] });
  expect(cards.map(({ title }) => title)).toEqual(['A']);
  expect(opened).toEqual(['2026-12-01-a.md']);
});

test('a task outside every stage, a draft and a link are answered and not lost', async () => {
  const { root, write, reader } = await repository();
  await write('docs/backlog/loose.md', text('Loose'));
  await write('docs/backlog/planned/deeper/2026-12-03-c.md', text('Deeper'));
  await write('docs/outbox/library/draft.md', text('Draft'));
  await symlink('2026-12-02-b.md', path.join(root, 'docs/backlog/done/2026-12-04-d.md'));
  const { cards, unreadable } = await reader('en').read(root, { outbox: true });
  expect(
    cards.map(({ title, stage, outboxRecipient }) => [title, stage, outboxRecipient]),
  ).toEqual([
    ['A', 'planned', null],
    ['B', 'done', null],
    ['Loose', null, null],
    ['Deeper', null, null],
    ['Draft', null, 'library'],
  ]);
  expect(unreadable).toEqual(['docs/backlog/done/2026-12-04-d.md']);
});

test('the vocabulary and the roots are the passport’s, and a change of it is seen', async () => {
  const { root, write, reader } = await repository();
  const tasks = reader();
  const plan = async () => (await tasks.read(root)).cards[0]?.progress?.plan ?? null;
  expect(await plan()).toBeNull();
  await write(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/example' },
      rules: { vocabulary: 'en' },
    }),
  );
  expect(await plan()).toEqual({ done: 1, total: 1 });
});

test('a passport that cannot be read is said, and the tasks are still read', async () => {
  const { root, reader } = await repository('{ not json');
  const { cards, passportError } = await reader().read(root);
  expect(cards).toHaveLength(2);
  expect(passportError).toBeString();
  const { root: bare, reader: other } = await repository(null);
  expect(await other().read(bare)).toMatchObject({
    passportError: null,
    roots: ['docs/backlog'],
  });
});

test('a repository without a backlog has no tasks', async () => {
  const root = await roots('no-tasks-');
  expect(await createTaskCardReader().read(root, { outbox: true })).toEqual({
    cards: [],
    unreadable: [],
    roots: [],
    passportError: null,
  });
});
