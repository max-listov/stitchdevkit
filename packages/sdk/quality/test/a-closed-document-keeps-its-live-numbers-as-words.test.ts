import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { stampDocument } from '../src/document-stamp.ts';
import { withLiveNumbersKept } from '../src/live-numbers.ts';
import { inspectLiveNumbers } from '../src/live-numbers-check.ts';
import { CLI, FIRST, owner, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * `[4/14](live:task/shop/web/totals)` is a number StitchMux reads again while it is shown. In a closed document
 * it would go on changing, and a name nobody knows shows an old number as if it were read.
 */

const tempRoot = temporaryRoots();
const NOW: Readonly<Record<string, string>> = { 'task/shop/web/totals': '14/14' };

/** A program that answers as StitchMux does, and leaves a line for each time it was started. */
async function programs(answers: 'all' | 'an older one' | 'nobody' = 'all') {
  const folder = await tempRoot('live-numbers-');
  const started = path.join(folder, 'started');
  await writeFile(started, '');
  const source = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [live, command, ...rest] = process.argv.slice(2);
appendFileSync(${JSON.stringify(started)}, command + '\\n');
if (${answers === 'an older one'}) {
  console.log('stitchmux 0.1.0\\n\\ncommands:');
  process.exit(1);
}
const files = rest.filter((word) => word !== '--json');
const now = ${JSON.stringify(NOW)};
const numbers = /(?<!\`)\\[([^\\]]*)\\]\\(live:([^)]*)\\)/g;
if (command === 'check') {
  const unknown = files.flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(numbers)]
      .filter(([, , name]) => !/^(task|delivery)\\//.test(name))
      .map(([, , name]) => ({ file, name })),
  );
  console.log(JSON.stringify({ unknown, forms: ['task/<owner>/<repository>/<task>'] }));
  process.exit(unknown.length === 0 ? 0 : 1);
}
const values = [];
for (const file of files)
  writeFileSync(file, readFileSync(file, 'utf8').replace(numbers, (_, words, name) => {
    const value = now[name] ?? null;
    values.push({ name, value, widest: value, about: null, at: 'now', why: value === null ? 'Nothing is known of it' : null });
    return value ?? words;
  }));
console.log(JSON.stringify({ files, values }));
`;
  if (answers !== 'nobody')
    await writeFileExactMode(path.join(folder, 'stitchmux'), source, { mode: 0o755 });
  return {
    environment: { ...owner, PATH: folder },
    runs: async () => (await readFile(started, 'utf8')).split('\n').filter(Boolean),
  };
}

const TEXT = [
  'Ticked [4/14](live:task/shop/web/totals), checks at [62%](live:delivery/shop/mac).',
  'It is written as `[4/14](live:task/shop/web/totals)`, beside [a page](https://example.com).',
].join('\n');

test('a closed document has the numbers of now, and the words it had where nobody could read', async () => {
  const { environment } = await programs();
  const { source, kept } = await withLiveNumbersKept(TEXT, environment);
  expect(source).toBe(
    [
      'Ticked 14/14, checks at 62%.',
      'It is written as `[4/14](live:task/shop/web/totals)`, beside [a page](https://example.com).',
    ].join('\n'),
  );
  expect(kept).toEqual({
    count: 2,
    notRead: 'delivery/shop/mac: Nothing is known of it',
  });
});

test.each([
  ['nobody', 'stitchmux is not installed here'],
  ['an older one', '`stitchmux live keep` gave no answer that can be read'],
] as const)(
  'with %s to ask, the words of the document stay without their links',
  async (who, why) => {
    const { environment } = await programs(who);
    const { source, kept } = await withLiveNumbersKept(
      TEXT.replaceAll('\n', '\r\n'),
      environment,
    );
    expect(source).toStartWith(
      'Ticked 4/14, checks at 62%.\r\nIt is written as `[4/14](live:',
    );
    expect(kept?.notRead).toStartWith(why);
  },
);

test('a task with a live number is closed with one command and says what it wrote', async () => {
  const { environment, runs } = await programs();
  const { root, task, create, read, places } = await taskBacklog(
    undefined,
    undefined,
    environment,
  );
  const body = path.join(root, 'body.md');
  await writeFile(
    body,
    `Ticked [4/14](live:task/shop/web/totals) so far.\n\n${await readFile(body, 'utf8')}`,
  );
  await create('live');
  await task(FIRST, 'take', 'live');
  const items = ['p1', 'read', 'p2', 'written', 'a1', 'both read 3 records'];
  expect(await task(FIRST, 'tick', 'live', ...items)).toMatchObject({ exitCode: 0 });
  expect(await read('in-progress')).toContain('[4/14](live:task/shop/web/totals)');
  expect(await runs()).toEqual([]);

  const closed = await task(FIRST, 'done', 'live');
  expect(closed.said).toContain('live numbers written as words: 1');
  expect(closed.exitCode).toBe(0);
  expect(await places()).toEqual({ done: ['live.md'] });
  expect(await read('done')).toContain('\nTicked 14/14 so far.\n');
  expect(await runs()).toEqual(['keep']);
});

test('a document dated as completed by hand keeps its numbers too, and one that is only edited does not', async () => {
  const { environment } = await programs();
  const file = path.join(await tempRoot('live-stamp-'), 'report.md');
  await writeFile(file, `---\ntitle: Report\n---\n\n${TEXT}\n`);
  expect((await stampDocument({ file, environment })).numbers).toBeNull();
  expect(await readFile(file, 'utf8')).toContain('[4/14](live:task/shop/web/totals),');
  const stamped = await stampDocument({
    file,
    environment,
    fields: ['updated', 'completed'],
  });
  expect(stamped.numbers?.count).toBe(2);
  expect(await readFile(file, 'utf8')).toContain('Ticked 14/14, checks at 62%.');
});

test('a name nobody knows is a finding with its file and line; without anybody to ask, that is said', async () => {
  const root = await tempRoot('live-check-');
  await mkdir(path.join(root, 'docs'));
  await writeFile(path.join(root, 'docs/good.md'), TEXT);
  await writeFile(
    path.join(root, 'docs/bad.md'),
    'One.\n\nTwo [7](live:nobody/knows).\n',
  );
  const report = async (who?: 'an older one' | 'nobody', targets?: string[]) => {
    const { environment, runs } = await programs(who);
    const said = await inspectLiveNumbers({
      root,
      environment,
      ...(targets && { targets }),
    });
    return { said, runs: await runs() };
  };
  const { said } = await report();
  expect(said).toMatchObject({ checkedFiles: 2, numbers: 3, notChecked: null });
  expect(said.findings).toEqual([
    {
      file: 'docs/bad.md',
      line: 3,
      name: 'nobody/knows',
      message: 'no live number has this name; known are task/<owner>/<repository>/<task>',
    },
  ]);
  expect((await report(undefined, ['docs/good.md'])).said.findings).toEqual([]);
  expect((await report('nobody')).said).toMatchObject({
    findings: [],
    notChecked: 'stitchmux is not installed here',
  });
  expect((await report('an older one')).said.notChecked).toContain('gave no answer');

  await writeFile(path.join(root, 'docs/plain.md'), 'No number.\n');
  const plain = await report(undefined, ['docs/plain.md']);
  expect(plain).toEqual({
    said: { checkedFiles: 1, numbers: 0, findings: [], notChecked: null },
    runs: [],
  });
});

test('`devkit doc check` is red for an unknown name and says when it could not ask', async () => {
  const root = await tempRoot('live-doc-check-');
  await mkdir(path.join(root, 'docs'));
  await writeFile(path.join(root, 'docs/bad.md'), 'Two [7](live:nobody/knows).\n');
  const check = async (who?: 'nobody') => {
    const { environment } = await programs(who);
    return runProcess([process.execPath, CLI, 'doc', 'check'], root, {
      environmentWith: environment,
    });
  };
  const red = await check();
  expect(red.stderr).toContain('docs/bad.md:1 live:nobody/knows — no live number');
  expect(red.exitCode).toBe(1);
  const unasked = await check('nobody');
  expect(unasked.stderr).toContain('the names of 1 were NOT checked');
  expect(unasked.exitCode).toBe(0);
});
