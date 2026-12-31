import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDocCli } from '../src/doc-cli.ts';
import {
  documentIdOf,
  giveDocumentIds,
  inspectDocumentIds,
  newDocumentId,
} from '../src/document-id.ts';
import { documentIdRefusedBy } from '../src/document-id-known.ts';
import { documentIdProblem, isDocumentId } from '../src/document-id-schema.ts';
import { CLI } from './fixtures/task-backlog.ts';

const tempRoot = temporaryRoots();

const task = (title: string, more = '') =>
  `---\n${more}title: ${title}\ndescription: What it is for\n---\n\n# ${title}\n\nText.\n`;

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('document-id-');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/app', project: 'app', policy: 'own-private' },
    })}\n`,
  );
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

const read = (root: string, file: string) => readFile(path.join(root, file), 'utf8');

const FILES = {
  'docs/backlog/inbox/2026-01-02-open.md': task('Open'),
  'docs/backlog/icebox/2026-01-02-frozen.md': task('Frozen'),
  'docs/backlog/done/2026-01-01-closed.md': task('Closed'),
  'docs/research/2026-01-02-look.md': task('Look'),
  'docs/notes.md': '# Without a header\n',
};

test('a number is eight signs YAML reads as text, and a made-up one is told', () => {
  const given = Array.from({ length: 2_000 }, () => newDocumentId());
  for (const id of given) {
    expect(documentIdProblem(id)).toBeNull();
    expect(Bun.YAML.parse(`id: ${id}`)).toEqual({ id });
  }
  expect(new Set(given).size).toBe(given.length);
  for (const wrong of ['12345678', 'K7m2x9qd', 'k7m2x9q', 'k7m2x9qdd', '', 7])
    expect(documentIdProblem(wrong)).toContain('eight small letters and digits');
  /* Of the thirty-six last signs one fits. */
  const start = (given[0] ?? '').slice(0, -1);
  const fitting = [...'0123456789abcdefghijklmnopqrstuvwxyz'].filter((sign) =>
    isDocumentId(start + sign),
  );
  expect(fitting).toHaveLength(1);
  const madeUp = start + (fitting[0] === 'a' ? 'b' : 'a');
  expect(documentIdProblem(madeUp)).toContain('was not given by DevKit');
});

test('every document and open task gets a number once, and only that line is written', async () => {
  const root = await repository(FILES);
  const shown = await giveDocumentIds({ root, write: false });
  expect(shown.given.map(({ file }) => file).sort()).toEqual([
    'docs/backlog/icebox/2026-01-02-frozen.md',
    'docs/backlog/inbox/2026-01-02-open.md',
    'docs/research/2026-01-02-look.md',
  ]);
  expect(shown).toMatchObject({
    written: false,
    closed: 1,
    passedOver: [{ file: 'docs/notes.md', reason: 'it has no header' }],
  });
  for (const [file, text] of Object.entries(FILES))
    expect(await read(root, file)).toBe(text);

  const { given } = await giveDocumentIds({ root, write: true });
  expect(given).toHaveLength(3);
  for (const { file, id } of given) {
    const text = await read(root, file);
    expect(documentIdOf(text)).toBe(id);
    expect(text.replace(`id: ${id}\n`, '')).toBe(
      new Map(Object.entries(FILES)).get(file) ?? '',
    );
    /* On the last line of the header, where nobody has to read past it. */
    expect(text).toContain(`\nid: ${id}\n---\n\n# `);
  }
  expect(await giveDocumentIds({ root, write: true })).toMatchObject({
    given: [],
    known: 3,
  });
  const closed = 'docs/backlog/done/2026-01-01-closed.md';
  expect(
    (await giveDocumentIds({ root, targets: [closed], write: true })).given,
  ).toHaveLength(1);
});

test('a repository that checks itself with a DevKit from before the numbers gets none until it is updated', async () => {
  const root = await repository(FILES);
  const own = (version: string) =>
    writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { stitchdevkit: version } }),
    );
  for (const version of ['0.337.0', '^0.334.1', 'file:./vendor/stitchdevkit.tgz']) {
    await own(version);
    const report = await giveDocumentIds({ root, write: true });
    expect(report).toMatchObject({ written: false, known: 0 });
    expect(report.refused).toContain(`DevKit ${version}`);
    expect(await inspectDocumentIds([{ root }])).toEqual([]);
    expect(await read(root, 'docs/research/2026-01-02-look.md')).toBe(
      FILES['docs/research/2026-01-02-look.md'],
    );
  }
  /* What is installed is what judges, whatever the manifest says. */
  const installed = path.join(root, 'node_modules/stitchdevkit');
  await mkdir(path.join(installed, 'quality/src'), { recursive: true });
  await writeFile(path.join(installed, 'package.json'), '{}');
  await own('0.338.0');
  expect((await giveDocumentIds({ root, write: true })).written).toBe(false);
  await writeFile(path.join(installed, 'quality/src/document-id-schema.js'), '');
  expect(await giveDocumentIds({ root, write: true })).toMatchObject({
    written: true,
    refused: null,
  });
});

test('what the public or a client reads gets no number, and one that stands there is refused', async () => {
  const id = newDocumentId();
  const passport = (policy?: string) =>
    `${JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'example/open', project: 'open', policy } })}\n`;
  const root = await repository({
    ...FILES,
    '.passport.json': passport('public-source'),
  });
  const refuses = async (said: string) => {
    expect(await documentIdRefusedBy(root)).toContain(said);
    expect(await giveDocumentIds({ root, write: true })).toMatchObject({
      written: false,
      isForbidden: true,
      given: [],
      closed: 0,
      findings: [],
    });
  };
  await refuses('this one says public-source');
  /* The source a client reads names no policy: its private workspace says whose it is. */
  await writeFile(path.join(root, '.passport.json'), passport());
  await refuses('this one says none');
  for (const [file, text] of Object.entries(FILES))
    expect(await read(root, file)).toBe(text);
  await writeFile(path.join(root, 'docs/numbered.md'), task('Numbered', `id: ${id}\n`));
  const asked = async (...args: string[]) => {
    const said: string[] = [];
    const say = (line: string) => said.push(line);
    const code = await runDocCli(args, { cwd: root, stdout: say, stderr: say });
    return { code, said: said.join('\n') };
  };
  const checked = await asked('check');
  expect(checked.code).toBe(1);
  expect(checked.said).toContain('docs/numbered.md:2 only a private working repository');
  expect(await asked('id', '--write')).toMatchObject({ code: 1 });
  expect((await asked('id')).said).toContain(
    'No number is given: only a private working repository',
  );

  /* A folder that declares nothing gets none, and the one a program wrote there stays. */
  await rm(path.join(root, '.passport.json'));
  expect(await documentIdRefusedBy(root)).toContain('has no passport');
  expect(await inspectDocumentIds([{ root }])).toEqual([]);

  /* The same repository as a private one: nothing is wrong with the number. */
  await writeFile(path.join(root, '.passport.json'), passport('own-private'));
  expect(await inspectDocumentIds([{ root }])).toEqual([]);
  expect((await giveDocumentIds({ root, write: true })).given).toHaveLength(3);
});

test('an edit nobody committed and what is staged stay as they are', async () => {
  const root = await repository(FILES);
  const git = async (...args: string[]) => {
    const done = await runProcess(['git', ...args], root);
    expect(done.exitCode).toBe(0);
    return done.stdout;
  };
  await git('init', '--quiet');
  await git('add', '.');
  const staged = await git('ls-files', '--stage');
  const file = 'docs/research/2026-01-02-look.md';
  const edited = `${FILES[file]}An edit.\n`;
  await writeFile(path.join(root, file), edited);
  await giveDocumentIds({ root, write: true });
  expect(await git('ls-files', '--stage')).toBe(staged);
  expect((await read(root, file)).replace(/^id: .*\n/m, '')).toBe(edited);
});

test('one number in two files is named in both, also between repositories', async () => {
  const id = newDocumentId();
  const one = await repository({ 'docs/a.md': task('A', `id: ${id}\n`) });
  const other = await repository({
    'docs/b.md': task('B', `id: ${id}\n`),
    'docs/c.md': task('C', 'id: my-task-1\n'),
  });
  expect(await inspectDocumentIds([{ root: one }])).toEqual([]);
  const found = await inspectDocumentIds([
    { root: one, name: 'one' },
    { root: other, name: 'other' },
  ]);
  expect(found.map(({ file }) => file)).toEqual([
    'one:docs/a.md',
    'other:docs/b.md',
    'other:docs/c.md',
  ]);
  expect(found[0]?.message).toContain('other:docs/b.md');
  const node = await tempRoot('document-id-machine-');
  await mkdir(path.join(node, 'etc/stitch'), { recursive: true });
  await writeFile(path.join(node, 'etc/stitch/projects'), `${path.join(node, 'all')}\n`);
  for (const name of ['first', 'second']) {
    await mkdir(path.join(node, 'all', name, 'docs'), { recursive: true });
    await mkdir(path.join(node, 'all', name, '.git'));
    await writeFile(
      path.join(node, 'all', name, '.passport.json'),
      `{"schemaVersion":1,"identity":{"repositoryId":"example/${name}","project":"${name}","policy":"own-private"}}\n`,
    );
    await writeFile(
      path.join(node, 'all', name, 'docs/copy.md'),
      task('Copy', `id: ${id}\n`),
    );
  }
  const machine = await runProcess(
    [process.execPath, CLI, 'doc', 'id', '--machine'],
    path.join(node, 'all/first'),
    { environmentWith: { DEVKIT_NODE_ROOT: node } },
  );
  expect(machine.exitCode).toBe(1);
  expect(machine.stdout).toContain('example/second: 0 without a number, 1 with one');
  expect(machine.stdout).toContain(
    `example/first:docs/copy.md:2 id ${id} stands in example/second:docs/copy.md too`,
  );
  const said: string[] = [];
  const code = await runDocCli(['check'], {
    cwd: other,
    stdout: (line) => said.push(line),
    stderr: (line) => said.push(line),
  });
  expect(code).toBe(1);
  expect(said.join('\n')).toContain('docs/c.md:2 id "my-task-1"');
});
