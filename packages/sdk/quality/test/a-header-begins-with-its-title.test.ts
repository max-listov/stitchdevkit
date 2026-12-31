import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDocCli } from '../src/doc-cli.ts';
import { withOrderedHeader } from '../src/document-header-order.ts';
import { documentIdOf, newDocumentId } from '../src/document-id.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { stampDocument } from '../src/document-stamp.ts';
import { headerOrder } from '../src/repository-layout-schema.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';
import { FIRST, taskBacklog } from './fixtures/task-backlog.ts';

const tempRoot = temporaryRoots();
const environment = await ownerEnvironment();

const text = (...header: string[]) =>
  `---\n${header.join('\n')}\n---\n\n# A text\n\nid: words of the text\n`;
const fieldsOf = (source: string) =>
  [...source.slice(0, source.indexOf('\n---\n', 4)).matchAll(/^([A-Za-z][\w-]*):/gm)].map(
    ([, field]) => field,
  );

const id = newDocumentId();
const JOURNAL = [
  'participants:',
  '  - role: authored',
  '    name: Somebody',
  '    at: 2026-01-02 10:00 +00:00',
];

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('header-order-');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/app', project: 'app', policy: 'own-private' },
    })}\n`,
  );
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

const read = (root: string, file: string) => readFile(path.join(root, file), 'utf8');

async function doc(cwd: string, ...args: string[]) {
  const said: string[] = [];
  const say = (line: string) => said.push(line);
  const code = await runDocCli(args, { cwd, stdout: say, stderr: say });
  return { code, said: said.join('\n') };
}

test('title and description come first, the number stands last, and the rest stays where it was', () => {
  /* The fields a repository adds of its own stand before the number too. */
  const declared = headerOrder([{ field: 'sources' }]);
  expect(declared.slice(0, 2)).toEqual(['title', 'description']);
  expect(declared.slice(-2)).toEqual(['sources', 'id']);
  const ordered = withOrderedHeader(
    text(
      `id: ${id}`,
      'type: research',
      '# a word about the sources',
      'sources: [one, two]',
      'description: |',
      '  The first part.',
      '',
      '  The second part.',
      'status: active',
      'title: A text',
      ...JOURNAL,
    ),
  );
  if (ordered === null) throw new Error('it can be put in order');
  expect(fieldsOf(ordered)).toEqual([
    'title',
    'description',
    'type',
    'sources',
    'status',
    'participants',
    'id',
  ]);
  expect(ordered).toContain('# a word about the sources\nsources: [one, two]\n');
  expect(ordered).toContain('|\n  The first part.\n\n  The second part.\n');
  expect(ordered).toEndWith('\n---\n\n# A text\n\nid: words of the text\n');
  expect(withOrderedHeader(ordered)).toBe(ordered);
});

test('a header nobody can move safely is left as it is', () => {
  /* The anchor would stand after the alias that reads it. */
  expect(withOrderedHeader(text('type: &kind research', 'title: *kind'))).toBeNull();
  const unread = text('type: a: b', 'title: A text');
  expect(withOrderedHeader(unread)).toBeNull();
  for (const same of ['# No header\n', '---\ntitle: never closed\n', text('type: note')])
    expect(withOrderedHeader(same)).toBe(same);
});

test('one command puts every document in order, closed tasks too, and changes no word of any', async () => {
  const wrong = text(
    `id: ${id}`,
    'title: A text',
    'description: What it is for',
    'status: done',
    'created: 2026-01-02 10:00 +00:00',
    'updated: 2026-01-02 10:00 +00:00',
    ...JOURNAL,
  );
  const files = {
    'docs/backlog/done/2026-01-02-closed.md': wrong,
    'docs/research/2026-01-02-look.md': text('type: research', 'title: A look'),
    'docs/right.md': text('title: Right', 'description: As it should be'),
    'docs/by-hand.md': text('type: &kind research', 'title: *kind'),
    'docs/notes.md': '# Without a header\n',
  };
  const root = await repository(files);
  const git = async (...args: string[]) => {
    const done = await runProcess(['git', ...args], root);
    expect(done.exitCode).toBe(0);
    return done.stdout;
  };
  await git('init', '--quiet');
  await git('add', '.');
  const staged = await git('ls-files', '--stage');

  const checked = await doc(root, 'check');
  expect(checked.code).toBe(1);
  expect(checked.said).toContain(
    'docs/backlog/done/2026-01-02-closed.md:2 title stands first in a header',
  );
  expect(checked.said).not.toContain('docs/right.md');

  const shown = await doc(root, 'order', '--json');
  expect(shown.code).toBe(1);
  expect(JSON.parse(shown.said)).toEqual({
    schema: 'document-order/v1',
    written: false,
    moved: ['docs/backlog/done/2026-01-02-closed.md', 'docs/research/2026-01-02-look.md'],
    byHand: ['docs/by-hand.md'],
    kept: 2,
  });
  for (const [file, content] of Object.entries(files))
    expect(await read(root, file)).toBe(content);

  const put = await doc(root, 'order', '--write');
  expect(put.code).toBe(1);
  expect(put.said).toContain('docs/by-hand.md: moving its lines would change');
  for (const [file, content] of Object.entries(files)) {
    const now = await read(root, file);
    expect(now.split('\n').sort()).toEqual(content.split('\n').sort());
    if (!file.endsWith('by-hand.md')) expect(withOrderedHeader(now)).toBe(now);
  }
  expect(await git('ls-files', '--stage')).toBe(staged);

  await writeFile(path.join(root, 'docs/by-hand.md'), files['docs/right.md']);
  expect(await doc(root, 'order', '--write')).toEqual({
    code: 0,
    said: '0 header(s) put in order, 5 as they should be',
  });
  expect((await doc(root, 'check')).said).not.toContain('stands first in a header');
});

test('whoever writes a document next puts its header in order', async () => {
  const dated = 'docs/research/2026-01-02-look.md';
  const signed = 'docs/research/2026-01-02-signed.md';
  /* A field added by hand under the number, as a session does. */
  const written = text(
    'type: research',
    'title: A look',
    'description: |',
    '  The first part.',
    '',
    '  The second part.',
    `id: ${id}`,
    'sources: [one]',
  );
  const root = await repository({ [dated]: written, [signed]: written });
  await stampDocument({ file: path.join(root, dated), environment });
  await appendParticipant({
    file: path.join(root, signed),
    fields: { role: 'authored', name: 'Somebody' },
    environment,
  });
  for (const [file, added] of [
    [dated, ['type', 'updated', 'sources']],
    [signed, ['type', 'participants', 'sources']],
  ] as const) {
    const now = await read(root, file);
    expect(fieldsOf(now)).toContain(added[1]);
    expect(fieldsOf(now).slice(0, 2)).toEqual(['title', 'description']);
    expect(fieldsOf(now).at(-1)).toBe('id');
    /* A new field goes under the whole description, not between its paragraphs. */
    expect(now).toContain('|\n  The first part.\n\n  The second part.\n');
    expect(withOrderedHeader(now)).toBe(now);
  }
});

test('every command that writes a task leaves its number last, under what a hand wrote below it', async () => {
  const { root, tasks, task, create, checked } = await taskBacklog();
  expect(await create('one-format')).toMatchObject({ exitCode: 0 });
  const at = async (stage: string) => {
    const [name = ''] = await readdir(path.join(tasks, stage));
    return path.join('docs/backlog', stage, name);
  };
  const number = documentIdOf(await read(root, await at('inbox')));
  expect(number).not.toBeNull();
  for (const [stage, ...command] of [
    ['inbox'],
    ['in-progress', 'take', 'one-format'],
    ['in-progress', 'tick', 'one-format', 'p1', 'the reader reads both'],
    ['planned', 'hold', 'one-format', '--for', 'owner:the name'],
    ['icebox', 'freeze', 'one-format', '--reason', 'later', '--until', '2026-06-01'],
  ] as const) {
    if (command.length > 0)
      expect(await task(FIRST, ...command)).toMatchObject({ exitCode: 0 });
    const file = await at(stage);
    const now = await read(root, file);
    expect(fieldsOf(now).slice(0, 2)).toEqual(['title', 'description']);
    expect(now).toContain(`\nid: ${number}\n---\n`);
    const report = await checked();
    expect(`${report.stdout}${report.stderr}`).toContain('✅ backlog contract');
    /* A session adds a field above the closing line, so the number is no longer last. */
    const row = `voices:\n  - ${stage.slice(0, 4)}${command.length}\n`;
    const bare = now.replace(/voices:\n {2}- .*\n/, '');
    await writeFile(
      path.join(root, file),
      bare.replace(`id: ${number}\n`, `id: ${number}\n${row}`),
    );
    expect((await doc(root, 'check')).said).toContain(
      `${file}:${bare.split('\n').indexOf(`id: ${number}`) + 1} title stands first in a header`,
    );
  }
  expect(await doc(root, 'order', '--write')).toMatchObject({ code: 0 });
  expect(await read(root, await at('icebox'))).toContain(`\nid: ${number}\n---\n`);
});
