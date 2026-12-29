import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DevkitTaskOutputSchema } from '../src/task-answer.ts';
import { readTaskCard } from '../src/task-card.ts';
import {
  type TaskDelivery,
  TaskDeliverySchema,
  taskDelivery,
} from '../src/task-delivery.ts';
import { FIRST, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * A build was put on a person's machine from an old copy of the sources: 58 files in it were older than the
 * tree, and every task closed that day counted as delivered.
 */

const at = (clock: string) => Date.parse(`2026-12-28T${clock}:00+00:00`);
const ROW = 'app/Sources/Window/WindowRow.swift';
const delivery = (differs: TaskDelivery['differs'], more = {}): TaskDelivery =>
  TaskDeliverySchema.parse({
    schema: 'task-delivery/v1',
    product: 'app',
    machine: 'desk',
    build: '1.2.0-abc',
    installedAt: '2026-12-28T18:45:00+00:00',
    covers: ['app/Sources/**'],
    differs,
    ...more,
  });
const newer = (path: string, copy: string, tree: string) => ({
  path,
  kind: 'newer' as const,
  copy: at(copy),
  tree: at(tree),
});

/** A task done between two moments of one day, and what it says of its files. */
function closed(
  from: string,
  to: string,
  files: { footprint?: readonly string[]; text?: string; completed?: string } = {},
) {
  const { footprint, text = '', completed = `2026-12-28 ${to} +00:00` } = files;
  const source = [
    '---',
    'title: A row',
    'status: done',
    `created: 2026-12-28 ${from} +00:00`,
    `completed: ${completed}`,
    ...(footprint === undefined
      ? []
      : [
          `footprint: ${JSON.stringify({ paths: footprint, ignoredFiles: 'exclude-git-ignored' })}`,
        ]),
    '---',
    text,
  ].join('\n');
  const card = readTaskCard({
    file: 'docs/backlog/done/2026-12-28-a-row.md',
    text: source,
    vocabulary: null,
  });
  return (against: TaskDelivery) => taskDelivery(card, source, against);
}

describe('a closed task against an installed build', () => {
  const old = delivery([newer(ROW, '09:00', '17:00')]);

  test('is not in it when a file it changed is older there than the task', () => {
    expect(closed('16:00', '17:30', { footprint: [ROW] })(old)).toEqual({
      state: 'not-delivered',
      certain: true,
      files: [ROW],
    });
  });

  test('may not be in it when its text only names the file', () => {
    const task = closed('16:00', '17:30', { text: 'See `WindowRow.swift`.' });
    expect(task(old)).toMatchObject({ state: 'not-delivered', certain: false });
    const other = closed('16:00', '17:30', { text: 'See `OldWindowRow.swift`.' });
    expect(other(old)).toMatchObject({ state: 'unknown' });
    /* A directory says where the task worked and not that it changed this file. */
    const wide = closed('16:00', '17:30', { footprint: ['app/Sources/**'] });
    expect(wide(old)).toMatchObject({ state: 'not-delivered', certain: false });
  });

  test('is in it when its files are the same there, and a later change is not its own', () => {
    const done = { state: 'delivered', certain: true, files: [] } as const;
    const other = 'app/Sources/Other.swift';
    expect(closed('16:00', '17:30', { footprint: [other] })(old)).toEqual(done);
    /* The installed file is from after the task: what differs was written later. */
    const later = delivery([newer(ROW, '12:00', '17:00')]);
    expect(closed('10:00', '11:00', { footprint: [ROW] })(later)).toEqual(done);
  });

  test('is likely in it when the files its text names by their whole path are the same there', () => {
    const cell = 'app/Sources/Cell.swift';
    const text = `Changed \`${cell}:12\`, ./${cell} and \`server/a.ts\`.`;
    const likely = { state: 'delivered', certain: false, files: [cell] } as const;
    expect(closed('16:00', '17:30', { text })(old)).toEqual(likely);
    /* One of them is older there than the task: the others do not outweigh it. */
    expect(closed('16:00', '17:30', { text: `${text} ${ROW}` })(old)).toMatchObject({
      state: 'not-delivered',
      files: [ROW],
    });
    /* The last change may be from after the installation, or nobody knows when the task was closed. */
    expect(closed('16:00', '19:00', { text })(old)?.state).toBe('unknown');
    expect(closed('16:00', '17:30', { text, completed: 'once' })(old)?.state).toBe(
      'unknown',
    );
    /* A name alone, a directory and the file of another repository or machine say nothing of this product. */
    for (const said of [
      '`Cell.swift`',
      '`app/Sources/`',
      '`server/Cell.swift`',
      `example/other:${cell}`,
      `/srv/copy/${cell}`,
      `../${cell}`,
      `https://example.com/${cell}`,
    ])
      expect([said, closed('16:00', '17:30', { text: said })(old)?.state]).toEqual([
        said,
        'unknown',
      ]);
    /* What the task says of its files itself is not widened by its text. */
    const elsewhere = closed('16:00', '17:30', { text, footprint: ['server/a.ts'] });
    expect(elsewhere(old)?.state).toBe('unknown');
  });

  test('is told apart when others changed its files after it was closed', () => {
    const since = { state: 'changed-since', certain: false, files: [ROW] } as const;
    /* Installed from the time of the task, and the tree changed the file later. */
    const text = 'See `WindowRow.swift`.';
    expect(closed('08:00', '10:00', { text })(old)).toEqual(since);
    expect(closed('08:00', '10:00', { footprint: [ROW] })(old)).toEqual(since);
    /* Changed again while the task was still open: that change is likely its own. */
    expect(closed('08:00', '17:30', { text })(old)?.state).toBe('not-delivered');
    /* One file from before the task is enough to say that the task is missing. */
    const both = delivery([
      newer(ROW, '09:00', '17:00'),
      newer('app/Sources/Cell.swift', '07:00', '17:00'),
    ]);
    expect(
      closed('08:00', '10:00', { text: `${text} And \`Cell.swift\`.` })(both),
    ).toMatchObject({ state: 'not-delivered', files: ['app/Sources/Cell.swift'] });
  });

  test('is not known when nothing decides it', () => {
    const unknown = { state: 'unknown', certain: false, files: [] } as const;
    const same = delivery([]);
    expect(closed('16:00', '17:30')(same)).toEqual(unknown);
    expect(closed('16:00', '17:30', { footprint: ['server/a.ts'] })(same)).toEqual(
      unknown,
    );
    /* Closed after the build was installed: its last change may be from after it too. */
    expect(closed('16:00', '19:00', { footprint: [ROW] })(same)).toEqual(unknown);
  });

  test('is judged by an old way to write its time, and not by a time that says nothing', () => {
    const text = 'See `WindowRow.swift`.';
    /* Each of them closed before the installed file was changed. */
    for (const completed of [
      '2026-12-28T08:41:31Z',
      '2026-12-28 15:41:31 +07:00',
      '2026-12-26 12:47',
      '2026-12-26',
      'long ago',
    ])
      expect([completed, closed('07:00', '', { text, completed })(old)?.state]).toEqual([
        completed,
        'unknown',
      ]);
    for (const completed of ['2026-12-28T17:41:31Z', '2026-12-28 17:41', '2026-12-28'])
      expect(closed('07:00', '', { text, completed })(old)).toMatchObject({
        state: 'not-delivered',
        certain: false,
      });
    const footprint = [ROW];
    const unread = closed('07:00', '', { footprint, completed: 'long ago' });
    expect(unread(old)).toMatchObject({ state: 'unknown' });
  });

  test('is not missing for a file of the same name in another directory', () => {
    const named = (text: string) => closed('16:00', '17:30', { text })(old)?.state;
    expect(named('In `server/Window/WindowRow.swift`.')).toBe('unknown');
    /* A longer name that ends with this one is another file, beside it too. */
    for (const other of [
      'OldWindowRow.swift',
      'old-WindowRow.swift',
      'Old.WindowRow.swift',
    ])
      expect([
        other,
        named(`In \`${other}\`.`),
        named(`In \`app/Sources/Window/${other}\`.`),
      ]).toEqual([other, 'unknown', 'delivered']);
    /* The file has moved within its part of the product since. */
    expect(named('In `app/Sources/Old/WindowRow.swift`.')).toBe('not-delivered');
    for (const text of [
      'In `Window/WindowRow.swift:12`.',
      'In `./WindowRow.swift`.',
      'In app/.../WindowRow.swift.',
      `In project/${ROW}.`,
    ])
      expect([text, named(text)]).toEqual([text, 'not-delivered']);
  });

  test('is judged by the installed file when the tree has moved it since', () => {
    const now = 'shared/Window/WindowRow.swift';
    const moved = delivery(
      [
        { path: ROW, kind: 'gone', copy: at('12:00'), tree: null },
        { path: now, kind: 'added', copy: null, tree: at('17:00') },
      ],
      { covers: ['app/Sources/**', 'shared/**'] },
    );
    const text = `In \`${ROW}\`.`;
    expect(closed('10:00', '11:00', { text })(moved)?.state).toBe('unknown');
    /* At another place now, so nothing says that all of the task is there. */
    expect(closed('10:00', '11:00', { footprint: [ROW] })(moved)?.state).toBe('unknown');
    expect(closed('16:00', '17:30', { footprint: [now] })(moved)).toEqual({
      state: 'not-delivered',
      certain: true,
      files: [now],
    });
  });

  test('is not asked of a task still open', () => {
    const card = readTaskCard({
      file: 'docs/backlog/in-progress/2026-12-28-a-row.md',
      text: '---\ntitle: A row\n---\n',
      vocabulary: null,
    });
    expect(taskDelivery(card, '', old)).toBeNull();
  });
});

test('an installer says once what it installed, and the closed tasks missing from it are named', async () => {
  const { root, task, create, tasks } = await taskBacklog();
  const none = await task(FIRST, 'delivered');
  expect(none).toEqual({
    exitCode: 0,
    said: 'delivery not known: no installer has said what is installed',
  });
  for (const name of ['row', 'other']) {
    await create(name);
    await task(FIRST, 'take', name);
    await task(FIRST, 'tick', name, 'p1', '`body.md`', 'p2', '`body.md`', 'a1', 'read 3');
    await task(FIRST, 'done', name);
  }
  expect((await task(FIRST, 'show', 'row')).said).toContain('delivery not known');
  const done = path.join(tasks, 'done');
  const [file = ''] = (await readdir(done)).filter((name) => name.endsWith('-row.md'));
  const text = await readFile(path.join(done, file), 'utf8');
  await writeFile(
    path.join(done, file),
    text.replace('## Plan', `In \`${ROW}\`.\n\n## Plan`),
  );

  const say = async (said: object) => {
    await writeFile(path.join(root, 'said.json'), JSON.stringify(said));
    return task(FIRST, 'delivered', '--from', 'said.json', '--json');
  };
  const now = Date.now();
  const missing = {
    path: ROW,
    kind: 'newer',
    copy: now - 86_400_000,
    tree: now,
  } as const;
  const said = delivery([missing], { installedAt: new Date(now).toISOString() });
  const answer = DevkitTaskOutputSchema.parse(JSON.parse((await say(said)).said));
  expect(answer.installed).toMatchObject([
    { product: 'app', differs: 1, delivered: 0, notDelivered: 1, unknown: 1 },
  ]);
  expect(answer.tasks.map(({ name }) => name)).toEqual([file]);
  expect((await task(FIRST, 'show', 'row')).said).toContain(
    `may not be in app 1.2.0-abc on desk: ${ROW}`,
  );
  expect((await task(FIRST, 'show', 'other')).said).toContain(
    'not known whether it is in',
  );

  /* A build with the same file, put there after the task was closed. */
  const later = new Date(Date.now() + 120_000).toISOString();
  await say(delivery([], { installedAt: later }));
  expect((await task(FIRST, 'show', 'row')).said).toContain(
    `is likely in app 1.2.0-abc on desk: ${ROW}`,
  );
  expect((await task(FIRST, 'delivered')).said).toContain('1 in it or likely');

  /* The next build takes the place of this one. */
  await say(delivery([], { build: '1.2.1' }));
  expect(await readdir(path.join(root, 'docs/deliveries'))).toEqual(['app.desk.json']);
  expect((await task(FIRST, 'delivered')).said).toContain('0 not in it or maybe not');
  expect((await say({ product: 'app' })).said).toContain('task-delivery-invalid');
});

test('a public repository keeps no delivery, because one names a machine', async () => {
  const { root, task } = await taskBacklog('public-source');
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await writeFile(path.join(root, 'said.json'), JSON.stringify(delivery([])));
  const refused = await task(FIRST, 'delivered', '--from', 'said.json');
  expect(refused.exitCode).toBe(1);
  expect(refused.said).toContain('task-delivery-not-private');
});
