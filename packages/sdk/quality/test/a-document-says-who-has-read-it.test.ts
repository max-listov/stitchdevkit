import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DevkitCliOutputSchemas } from 'stitchdevkit/cli';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../../release/src/devkit-cli.ts';
import { frontmatterHeader } from '../../src/frontmatter.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { inspectDocumentReviews } from '../src/document-reviews.ts';
import { DocumentReviewSchema } from '../src/document-reviews-schema.ts';
import { stampDocument } from '../src/document-stamp.ts';

const tempRoot = temporaryRoots();

const READ = [
  'reviews:',
  '  - by: Reader',
  '    at: 2026-12-29 19:20 +04:00',
  '    device: iPhone',
  '    revision: "ad739564f035405a"',
  '    note: "Check it on the phone"',
  '  - by: Reader',
  '    at: 2026-12-29 19:25 +04:00',
  '    device: MacBook',
  '    revision: "ad739564f035405a"',
  '    undone: true',
];

const document = (...reviews: string[]) =>
  [
    '---',
    'title: A document',
    'type: research',
    'status: waiting',
    'created: 2026-12-29 12:00 +04:00',
    'requested-by: Reader',
    ...reviews,
    '---',
    '',
    '# A document',
    '',
  ].join('\n');

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('document-reviews-');
  await mkdir(path.join(root, '.git'));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

/** What is said of one research with these header lines; `reviews:` stands on line 7. */
const said = async (...reviews: string[]) =>
  (
    await inspectDocumentReviews({
      root: await repository({ 'docs/research/a.md': document(...reviews) }),
    })
  ).map(({ line, message }) => `${line} ${message}`);

/** The first row of the sample with one line in place of another, or without it. */
const row = (from: string, ...to: string[]) =>
  READ.slice(0, 6).flatMap((line) => (line.trim().startsWith(from) ? to : [line]));

describe('the field `reviews` of a document', () => {
  test('rows as they are written pass, indented or not, and so does a document without the field', async () => {
    expect(await said(...READ)).toEqual([]);
    expect(await said(...READ.map((line) => line.replace(/^ {2}/, '')))).toEqual([]);
    expect(await said()).toEqual([]);
  });

  test('a row without a field it has to have names the field on the line of the row', async () => {
    const lacks = async (field: string) =>
      said(
        ...READ.slice(0, 6),
        '  - note: again',
        ...READ.slice(1, 5)
          .map((line) => line.replace('  - ', '    '))
          .filter((line) => !line.startsWith(`    ${field}:`)),
      );
    expect(await lacks('by')).toEqual([
      '13 row 2 has no by: write who read the document',
    ]);
    expect(await lacks('at')).toEqual([
      '13 row 2 has no at: write a moment as YYYY-MM-DD HH:MM +HH:MM',
    ]);
    expect(await lacks('device')).toEqual([
      '13 row 2 has no device: write the device it was read on',
    ]);
    expect(await lacks('revision')).toEqual([
      '13 row 2 has no revision: write 16 characters of 0-9 and a-f in quotes',
    ]);
  });

  test('a moment in another form, or one no calendar has, is refused on its own line', async () => {
    for (const at of [
      '2026-12-29',
      '2026-12-29T19:20:00+04:00',
      '2026-12-29 19:20',
      '2026-12-29 19:20 +0400',
      '2026-13-29 19:20 +04:00',
      '2026-12-29 25:20 +04:00',
    ])
      expect(await said(...row('at:', `    at: ${at}`))).toEqual([
        '9 row 1 at has to be a moment as YYYY-MM-DD HH:MM +HH:MM',
      ]);
  });

  test('an unknown field is refused on its own line, with the fields a row has', async () => {
    expect(await said(...row('note:', '    notes: "Check it"'))).toEqual([
      '12 row 1 has an unknown field "notes": a row has by, at, device, revision, note, undone',
    ]);
  });

  test('a revision YAML reads as a number is refused, and so is `undone` that is not true', async () => {
    const wrong = '11 row 1 revision has to be 16 characters of 0-9 and a-f in quotes';
    expect(await said(...row('revision:', '    revision: 1234567890123456'))).toEqual([
      wrong,
    ]);
    expect(await said(...row('revision:', '    revision: "ad739564"'))).toEqual([wrong]);
    expect(await said(...row('note:', '    undone: false'))).toEqual([
      '12 row 1 undone has to be true, or is left out',
    ]);
  });

  test('a field that holds no list, or stands twice, is refused', async () => {
    const list = ['7 has to be a list of rows, or is left out'];
    expect(await said('reviews:')).toEqual(list);
    expect(await said('reviews: []')).toEqual(list);
    expect(await said('reviews: Reader')).toEqual(list);
    expect(await said('reviews: [Reader]')).toEqual([
      '7 row 1 is no row of by, at, device, revision, note, undone',
    ]);
    expect(await said(...READ, ...READ)).toEqual([
      '7 is written more than once, and only the last list would be read',
    ]);
  });

  test('a task has no such field, at any stage and with any rows', async () => {
    const root = await repository({
      'docs/backlog/inbox/a.md': document(...READ),
      'docs/backlog/done/b.md': document('reviews: []'),
      'docs/backlog/inbox/c.md': document(),
      'docs/decisions/d.md': document(...READ),
    });
    expect((await inspectDocumentReviews({ root })).sort(byFile)).toEqual(
      ['docs/backlog/done/b.md', 'docs/backlog/inbox/a.md'].map((file) => ({
        file,
        line: 7,
        message:
          'is refused in a task: it says who has read a document, and a task is not read but done',
      })),
    );
  });

  test('`devkit doc check` ends with 1 and names the file and the line, in words and in JSON', async () => {
    const root = await repository({
      'docs/research/a.md': document(...row('note:', '    notes: "Check it"')),
    });
    const run = async (...args: string[]) => {
      let out = '';
      const say = (chunk: string) => {
        out += chunk;
      };
      const code = await runDevkitCli({
        args: ['doc', 'check', ...args],
        cwd: root,
        stdout: say,
        stderr: say,
      });
      return { code, out };
    };
    const words = await run();
    expect(words.code).toBe(1);
    expect(words.out).toContain(
      'docs/research/a.md:12 reviews — row 1 has an unknown field "notes"',
    );
    const json = await run('--json');
    expect(json.code).toBe(1);
    expect(DevkitCliOutputSchemas.doc.parse(JSON.parse(json.out))).toMatchObject({
      findingsCount: 1,
      reviews: [{ file: 'docs/research/a.md', line: 12 }],
    });
  });
});

const byFile = (left: { file: string }, right: { file: string }) =>
  left.file.localeCompare(right.file);

describe('a command that writes the header', () => {
  const NOW = new Date('2027-01-10T08:00:00Z');
  const reviewsOf = (text: string) => {
    const header = Bun.YAML.parse(frontmatterHeader(text) ?? '');
    return DocumentReviewSchema.array().parse(
      typeof header === 'object' && header !== null && 'reviews' in header
        ? header.reviews
        : null,
    );
  };
  const keysOf = (text: string) =>
    (frontmatterHeader(text) ?? '')
      .split('\n')
      .flatMap((line) => /^([a-z][\w-]*):/.exec(line)?.[1] ?? []);

  test.each([
    ['indented', READ],
    ['at the left edge', READ.map((line) => line.replace(/^ {2}/, ''))],
  ])('keeps every row, and `reviews` after `requested-by`: %s', async (_, rows) => {
    const root = await repository({ 'docs/research/a.md': document(...rows) });
    const file = path.join(root, 'docs/research/a.md');
    const before = reviewsOf(await readFile(file, 'utf8'));
    expect(before).toHaveLength(2);
    await appendParticipant({
      file,
      fields: { role: 'edited', harness: 'Claude Code', model: 'Opus 5.6' },
      policy: 'public-source',
      now: NOW,
      environment: null,
    });
    await stampDocument({
      file,
      fields: ['updated', 'completed'],
      now: NOW,
      environment: null,
    });
    const after = await readFile(file, 'utf8');
    expect(reviewsOf(after)).toEqual(before);
    expect(after).toContain(`requested-by: Reader\n${rows.join('\n')}\nparticipants:\n`);
    expect(keysOf(after)).toEqual([
      'title',
      'type',
      'status',
      'created',
      'updated',
      'completed',
      'requested-by',
      'reviews',
      'participants',
    ]);
  });

  test('a new participant stands below the earlier ones, as far in as they are', async () => {
    for (const indent of ['', '  ', '    ']) {
      const root = await repository({
        'docs/research/a.md': document(
          'participants:',
          ...['- role: authored', '  harness: Claude Code', '  model: Opus 5.6']
            .concat('  at: 2026-12-29 12:00 +04:00')
            .map((line) => indent + line),
          'origin: elsewhere',
        ),
      });
      const file = path.join(root, 'docs/research/a.md');
      await appendParticipant({
        file,
        fields: { role: 'edited', harness: 'Claude Code', model: 'Opus 5.6' },
        policy: 'public-source',
        now: NOW,
        environment: null,
      });
      expect(
        Bun.YAML.parse(frontmatterHeader(await readFile(file, 'utf8')) ?? ''),
      ).toMatchObject({
        participants: [{ role: 'authored' }, { role: 'edited' }],
        origin: 'elsewhere',
      });
    }
  });
});
