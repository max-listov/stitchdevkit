import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FIELD_PROBLEM_CODES } from 'stitchkit/fields';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDocCli } from '../src/doc-cli.ts';
import { DevkitDocCheckOutputSchema } from '../src/doc-cli-schema.ts';
import { isWorkFile, readWorkFile } from '../src/work-file.ts';
import { workProblemText } from '../src/work-file-text.ts';

const tempRoot = temporaryRoots();

const work = (header: string) => `---\ntitle: A shelf\n${header}\n---\n\n# A shelf\n`;
const said = (header: string) =>
  readWorkFile(work(header)).problems.map(
    ({ level, line, code }) => `${line} ${level} ${code}`,
  );

const SHELF = `fields:
  - name: Материал
    type: text
  - name: Допуск
    type: number
    unit: мм
  - name: Модель
    type: file
  - name: Цена
    type: money
view:
  card: [Модель, Материал, Цена]
  sum: Цена
  group: Материал`;

test('a work is told by its header and read with the names somebody gave its fields', () => {
  const read = readWorkFile(work(SHELF));
  expect(read).toMatchObject({ id: null, title: 'A shelf', problems: [] });
  expect(read.fields.map(({ name, type }) => [name, type])).toEqual([
    ['Материал', 'text'],
    ['Допуск', 'number'],
    ['Модель', 'file'],
    ['Цена', 'money'],
  ]);
  expect(isWorkFile(work(SHELF))).toBe(true);
  expect(isWorkFile(work('type: work'))).toBe(true);
  expect(isWorkFile(work('type: research'))).toBe(false);
  expect(isWorkFile('# No header\n\nfields: none\n')).toBe(false);
});

test('every word stays as it is written, and the words of a choice keep their order', () => {
  const { fields, problems } = readWorkFile(
    work(
      'fields:\n  - name: 012\n    type: choice\n    options: {10: ready, 2: out, true: works}',
    ),
  );
  expect(problems).toEqual([]);
  expect(fields[0]?.name).toBe('012');
  expect(JSON.stringify(fields[0])).toMatch(/"10".*"2".*"true"/);
});

test('everything wrong is named at once, each with its line', () => {
  expect(
    said(`fields:
  - {type: money}
  - {name: Date, type: mony}
  - {name: Style, type: choice}
  - {name: Who, type: text}
  - {name: Photo, type: file, colour: red}
view:
  card: [Who, Phot]
  sum: Who
  wall: Who`),
  ).toEqual([
    '4 error name-missing',
    '5 warning type-unknown',
    '6 error options-missing',
    '8 warning key-unknown',
    '10 error field-unknown',
    '11 error type-unfit',
    '12 warning place-unknown',
  ]);
  expect(
    said(`fields:
  - {name: Untyped}
  - {name: Style, type: choice, options: yes}
  - {name: Rate, type: money, unit: minute}
  - {name: Cost, type: money}
  - {name: Other, type: money, key: cost}
  - {name: Film, type: file}
  - {name: Tone, type: choice, options: {yes: blue}}
view:
  sum: Rate
  group: Film
  order: Rate
  steps: [Tone, Rate]`),
  ).toEqual([
    '4 error type-missing',
    '5 error options-not-list',
    '7 error word-taken',
    '10 warning tone-unknown',
    '12 error sum-per-unit',
    '13 error type-unfit',
    '14 error type-unfit',
    '15 error type-unfit',
  ]);
  const [problem] = readWorkFile(
    work('fields:\n  - {name: Photo, type: file}\nview:\n  card: Phot'),
  ).problems;
  expect(problem?.text).toContain('Did you mean Photo?');
  const texts = readWorkFile(
    work(
      'fields:\n  - {name: Who, type: text, from: maybe}\nview:\n  sum: Who\n  order: [Who, Who]',
    ),
  ).problems.map(({ text }) => text);
  expect(texts).toEqual([
    'field "Who": from takes `true` or `false`',
    'view.sum: "Who" is text, and this place takes number, money',
    'view.order takes one field',
    'view.order: "Who" is text, and this place takes date, number',
  ]);
  /* A field written as a pair is one mistake, and the text shows its own words the right way. */
  expect(
    readWorkFile(work('fields:\n  - Weight: number')).problems.map(({ text }) => text),
  ).toEqual(['a field has no name. Write - {name: Weight, type: number}']);
  expect(readWorkFile(work('fields: none')).problems).toMatchObject([
    { line: 3, text: 'fields takes a list', args: { key: 'fields' } },
  ]);
});

test('a sign that YAML takes for its own is named where it stands', () => {
  expect(said('fields:\n  - name: Price #1\n    type: money # in dollars')).toEqual([
    '4 warning word-cut',
  ]);
  expect(said('fields:\n  - {name: Price #1, type: money}\nview: {}')).toEqual([
    '4 error header-unreadable',
  ]);
  const [unit] = readWorkFile(
    work('fields:\n  - name: Wet\n    type: number\n    unit: %'),
  ).problems;
  expect(unit).toMatchObject({ line: 6, code: 'header-unreadable' });
  expect(unit?.text).toContain('unit: "%"');
});

test('every code has a text without a hole in it', () => {
  for (const code of FIELD_PROBLEM_CODES)
    expect(
      workProblemText(code, {
        name: 'A',
        word: 'b',
        place: 'sum',
        expected: 'list',
        rest: '1',
        known: ['c'],
        near: 'c',
        other: 'D',
      }),
    ).not.toContain('undefined');
});

test('the check of documents fails on an error, prints a warning, and lets no work into what others read', async () => {
  const root = await tempRoot('work-file-');
  const passport = (policy?: string) =>
    writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/shelf', project: 'shelf', policy },
      }),
    );
  const file = path.join(root, 'docs/works/shelf.md');
  await mkdir(path.dirname(file), { recursive: true });
  const check = async (...args: string[]) => {
    const lines: string[] = [];
    const say = (line: string) => lines.push(line);
    const code = await runDocCli(['check', ...args], {
      cwd: root,
      stdout: say,
      stderr: say,
    });
    return { code, text: lines.join('\n') };
  };
  await passport('own-private');
  await writeFile(file, work('fields:\n  - {name: Date, type: mony}'));
  const warned = await check();
  expect(warned.code).toBe(0);
  expect(warned.text).toContain('docs/works/shelf.md:4 warning: field "Date"');
  const answer = DevkitDocCheckOutputSchema.parse(
    JSON.parse((await check('--json')).text),
  );
  expect(answer).toMatchObject({ findingsCount: 0, works: [{ level: 'warning' }] });

  await writeFile(file, work('fields:\n  - {name: Date}'));
  expect(await check()).toMatchObject({ code: 1 });
  /* One defect is one finding, though the header of any document is read as well. */
  await writeFile(file, work('fields:\n  - name: Wet\n    unit: %'));
  expect((await check()).text).toContain('1 finding(s)');

  await writeFile(file, work(SHELF));
  expect((await check()).code).toBe(0);
  for (const policy of ['public-source', undefined]) {
    await passport(policy);
    const refused = await check();
    expect(refused.code).toBe(1);
    expect(refused.text).toContain('a work lies in a private working repository');
  }
  await rm(path.join(root, '.passport.json'));
  await mkdir(path.join(root, '.git'));
  expect((await check()).code).toBe(0);
});
