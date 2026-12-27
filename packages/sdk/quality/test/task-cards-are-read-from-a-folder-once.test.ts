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

test('cached task cards detach sliced strings and do not retain full markdown bodies in JSC heap', async () => {
  const root = await roots('task-cards-heap-');
  const doneDir = path.join(root, 'docs/backlog/done');
  await mkdir(doneDir, { recursive: true });
  const count = 300;
  const bodySize = 150_000;
  const pad = 'p'.repeat(bodySize);
  const files = Array.from(
    { length: count },
    (_, i) => `2026-12-01-item-${String(i).padStart(4, '0')}.md`,
  );
  await Promise.all(files.map((name) => Bun.write(path.join(doneDir, name), 'x')));

  const measureHeap = () => {
    Bun.gc(true);
    Bun.gc(true);
    return process.memoryUsage().heapUsed;
  };

  // Negative/red control: keeping short slices of 150 KB strings without detaching pins ~45 MB in JSC.
  const controlBefore = measureHeap();
  let pinnedSlices: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = `title: Pinned slice entry number ${i} long enough\n${pad}${i}`;
    pinnedSlices.push(raw.slice(7, 45));
  }
  const pinnedDelta = measureHeap() - controlBefore;
  expect(pinnedSlices).toHaveLength(count);
  pinnedSlices = [];
  measureHeap();
  expect(pinnedDelta).toBeGreaterThan(20 * 1024 * 1024);

  // Positive check: reading 300 large markdown tasks (1-line header, body heading, and YAML header)
  // through createTaskCardReader retains only the detached card fields, not the ~45 MB markdown bodies.
  const reader = createTaskCardReader({
    vocabulary: 'en',
    readText: async (file) => {
      const idx = Number(path.basename(file).slice(-7, -3));
      const kind = idx % 3;
      if (kind === 0) {
        return `---\ntitle: Single line header title ${idx} long enough\n---\n\n${pad}${idx}\n`;
      }
      if (kind === 1) {
        return `---\nstatus: done\ncreated: 2026-12-01 10:00 +04:00\n---\n\n# Body heading title ${idx} long enough\n\n${pad}${idx}\n`;
      }
      return `---\ntitle: "YAML header title ${idx} long enough" # comment\nstatus: done\ncreated: 2026-12-01 10:00 +04:00\ncompleted: 2026-12-01 12:00 +04:00\n---\n\n## Plan\n- [x] finished\n\n${pad}${idx}\n`;
    },
  });

  const beforeCards = measureHeap();
  const result = await reader.read(root, { stages: ['done'] });
  const afterCards = measureHeap();
  expect(result.cards).toHaveLength(count);
  expect(result.cards[0]?.title).toBe('Single line header title 0 long enough');
  expect(result.cards[1]?.title).toBe('Body heading title 1 long enough');
  expect(result.cards[2]?.title).toBe('YAML header title 2 long enough');
  expect(result.cards[2]?.completed).toBe('2026-12-01 12:00 +04:00');
  expect(afterCards - beforeCards).toBeLessThan(12 * 1024 * 1024);
});
