import { expect, test } from 'bun:test';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { documentVocabulary, writtenLabel } from '../quality/src/document-vocabulary.ts';
import {
  canonicalSliceHeading,
  directoryProblems,
  epochDueAt,
  isActiveJournal,
  isSliceDue,
  lastSliceAt,
  parseEpochJournal,
} from '../src/epoch-journal.ts';
import { readEpochJournals } from '../src/epoch-journal-fs.ts';

const tempRoot = temporaryRoots();
const EN = documentVocabulary('en');

const FIXTURES = join(import.meta.dir, 'fixtures', 'epoch-journals');
const ACTIVE = '2026-09-24-production.md';
const SLICE_1 = '### Slice 1 — observation 1, `2026-09-29T06:10:00Z`';

async function fixture(name: string): Promise<string> {
  return readFile(join(FIXTURES, name), 'utf8');
}

function codes(text: string, file = ACTIVE): string[] {
  return parseEpochJournal(text, file, EN).problems.map((problem) => problem.code);
}

/** Replace a line that must exist, so a changed fixture fails here and not silently. */
function replaceOnce(text: string, from: string, to: string): string {
  expect(text).toContain(from);
  return text.replace(from, to);
}

test('every fixture journal parses without a problem', async () => {
  const names = (await readdir(FIXTURES)).filter((name) => name.endsWith('.md'));
  /* The denominator: the corpus has the active journal and the three legacy closed ones. */
  expect(names).toHaveLength(4);
  for (const name of names) {
    const journal = parseEpochJournal(await fixture(name), name, EN);
    expect(journal.problems).toEqual([]);
    expect(journal.header).not.toBeNull();
  }
});

test('an active journal yields its header, releases and slices', async () => {
  const journal = parseEpochJournal(await fixture(ACTIVE), ACTIVE, EN);
  expect(journal.header).toMatchObject({
    status: 'active',
    epochId: 'production/2026-09-24',
    subject: 'production',
    cadence: 'P5D',
    scope: 'project-logs',
    startedAt: '2026-09-24T04:28:36Z',
  });
  expect(journal.releases.map((release) => release.activatedAt)).toEqual([
    '2026-09-24T04:26:37Z',
    '2026-09-27T09:21:54Z',
    null,
    '2026-09-28T13:16:02Z',
  ]);
  expect(journal.slices.map(({ n, name, at }) => ({ n, name, at }))).toEqual([
    {
      n: 1,
      name: 'observation 1',
      at: '2026-09-29T06:10:00Z',
    },
  ]);
  expect(journal.finalRecord).toBe(false);
  expect(lastSliceAt(journal)?.toISOString()).toBe('2026-09-29T06:10:00.000Z');
});

test('closed journals keep their legacy headings and end in a final record', async () => {
  const august = parseEpochJournal(
    await fixture('2026-08-25-production.md'),
    '2026-08-25-production.md',
    EN,
  );
  expect(august.header?.status).toBe('closed');
  expect(august.finalRecord).toBe(true);
  /* An audit heading (`## Audit N — DATE`) is not a slice, and a closed journal is not asked for one. */
  expect(august.slices).toEqual([]);
  expect(august.releases.map((release) => release.activatedAt)).toContain(
    '2026-08-25T05:08Z',
  );

  const september = parseEpochJournal(
    await fixture('2026-09-01-production.md'),
    '2026-09-01-production.md',
    EN,
  );
  /* A slice heading with a word in brackets (`### Slice 5 (final) — …`) is a legacy form: it does not count as canonical. */
  expect(september.slices.map((slice) => slice.n)).toEqual([1, 2, 3, 4]);
  expect(september.finalRecord).toBe(true);
});

/*
 * The word-boundary trap: a regex word boundary never fires beside Cyrillic, so
 * a heading pattern built on it matches nothing and every journal looks like it
 * has no slices. Two guards, because they fail differently: the behavioural one
 * fails when a canonical heading stops parsing, the source one fails when the
 * construct comes back even before a heading exercises it.
 */
test('a canonical slice heading is read in both timestamp precisions and both levels', () => {
  const journal = (heading: string) =>
    parseEpochJournal(
      [
        '---',
        'status: active',
        'epochId: production/2026-09-24',
        'startedAt: 2026-09-24T04:28:36Z',
        'releaseSha: 1d641075846ae5e7ad7390a91f3e189d9815e296',
        'auditNotBefore: 2026-09-26T04:28:36Z',
        'cadence: P5D',
        'scope: logical-boundary',
        '---',
        '',
        heading,
        '',
      ].join('\n'),
      ACTIVE,
      EN,
    );
  expect(journal(SLICE_1).slices).toHaveLength(1);
  expect(journal('## Slice 1 — name, `2026-09-29T06:10Z`').slices[0]?.at).toBe(
    '2026-09-29T06:10Z',
  );
  expect(journal(SLICE_1).problems).toEqual([]);
});

test('no pattern in the journal parser uses a word boundary beside Cyrillic', async () => {
  const source = join(import.meta.dir, '..', 'src');
  const cyrillic = '\\p{Script=Cyrillic}';
  const boundaryBeside = new RegExp(`${cyrillic}\\\\b|\\\\b${cyrillic}`, 'u');
  const files = (await readdir(source)).filter((name) =>
    name.startsWith('epoch-journal'),
  );
  /* The denominator, and the control: the guard must be able to fire. */
  expect(files).toHaveLength(4);
  expect(
    boundaryBeside.test(`/${writtenLabel(documentVocabulary('ru'), 'slice')}\\b/`),
  ).toBe(true);
  for (const name of files) {
    expect(boundaryBeside.test(await readFile(join(source, name), 'utf8'))).toBe(false);
  }
});

test('the old audit heading in an active journal is an error naming the canonical form', async () => {
  const text = replaceOnce(
    await fixture(ACTIVE),
    SLICE_1,
    '## Audit 1 — 2026-09-29 06:10 UTC',
  );
  const journal = parseEpochJournal(text, ACTIVE, EN);
  expect(journal.problems.map((problem) => problem.code)).toEqual([
    'slice-heading-unreadable',
  ]);
  expect(journal.problems[0]?.message).toContain(canonicalSliceHeading(EN));
  expect(journal.problems[0]?.line).not.toBeNull();
});

test('a slice without a readable timestamp is an error, never the epoch start', async () => {
  const noTimestamp = replaceOnce(
    await fixture(ACTIVE),
    SLICE_1,
    '### Slice 1 — observation 1',
  );
  const proseTimestamp = replaceOnce(
    await fixture(ACTIVE),
    SLICE_1,
    '### Slice 1 — observation 1, `2026-09-29 06:10 UTC`',
  );
  const impossibleDate = replaceOnce(
    await fixture(ACTIVE),
    SLICE_1,
    '### Slice 1 — observation 1, `2026-13-45T06:10:00Z`',
  );
  for (const text of [noTimestamp, proseTimestamp, impossibleDate]) {
    expect(codes(text)).toEqual(['slice-heading-unreadable']);
    const journal = parseEpochJournal(text, ACTIVE, EN);
    expect(journal.slices).toEqual([]);
  }
});

test('slices are numbered from one and ascend in time, after the start', async () => {
  const base = await fixture(ACTIVE);
  const second = (heading: string) => `${base}\n${heading}\n\ntext\n`;
  expect(codes(second('### Slice 2 — next, `2026-10-04T06:10:00Z`'))).toEqual([]);
  expect(codes(second('### Slice 3 — gap, `2026-10-04T06:10:00Z`'))).toEqual([
    'slice-number',
  ]);
  expect(codes(second('### Slice 2 — back, `2026-09-28T06:10:00Z`'))).toEqual([
    'slice-time-order',
  ]);
  expect(
    codes(replaceOnce(base, SLICE_1, '### Slice 1 — early, `2026-09-20T06:10:00Z`')),
  ).toEqual(['slice-before-start']);
});

test('an active header must carry every field in its written form', async () => {
  const base = await fixture(ACTIVE);
  const breakages: [string, string][] = [
    ['cadence: P5D\n', ''],
    ['scope: project-logs\n', 'scope: production-project-logs\n'],
    ['startedAt: 2026-09-24T04:28:36Z', 'startedAt: 2026-09-24 04:28 UTC'],
    ['status: active', 'status: running'],
  ];
  for (const [line, replacement] of breakages) {
    const journal = parseEpochJournal(replaceOnce(base, line, replacement), ACTIVE, EN);
    expect(journal.header).toBeNull();
    expect(journal.problems.map((problem) => problem.code)).toEqual(['header-field']);
  }
  const duplicated = replaceOnce(base, 'cadence: P5D', 'cadence: P5D\ncadence: P7D');
  expect(codes(duplicated)).toEqual(['duplicate-header-field']);
  expect(codes('no frontmatter here')).toEqual(['no-frontmatter']);
});

test('a journal is named for its epoch, and an active one carries no final record', async () => {
  const base = await fixture(ACTIVE);
  expect(codes(base, '2026-09-25-production.md')).toEqual(['file-name']);
  expect(codes(`${base}\n## Epoch summary\n\ntext\n`)).toEqual([
    'final-record-in-active',
  ]);
  const closed = replaceOnce(base, 'status: active', 'status: closed');
  expect(codes(closed)).toEqual(['final-record-missing']);
});

test('a release row needs a readable activation or a dash', async () => {
  const journal = await fixture(ACTIVE);
  const dashCell = /\|[ \t]+—[ \t]+\|/g;
  expect([...journal.matchAll(dashCell)]).toHaveLength(1);
  const text = journal.replace(dashCell, '| 2026-09-28 13:16 |');
  expect(codes(text)).toEqual(['release-row']);
});

test('headings inside a code fence are samples, not structure', async () => {
  const text = `${await fixture(ACTIVE)}\n\`\`\`markdown\n### Slice 9 — sample, unreadable\n\`\`\`\n`;
  expect(codes(text)).toEqual([]);
});

test('the next slice is due one cadence after the last, never before the floor', async () => {
  const journal = parseEpochJournal(await fixture(ACTIVE), ACTIVE, EN);
  if (!isActiveJournal(journal)) throw new Error('the active fixture is not active');
  expect(epochDueAt(journal).toISOString()).toBe('2026-10-04T06:10:00.000Z');
  expect(isSliceDue(journal, new Date('2026-10-04T06:09:59Z'))).toBe(false);
  expect(isSliceDue(journal, new Date('2026-10-04T06:10:00Z'))).toBe(true);

  /* No slice yet: counted from the start, and the floor holds a short cadence back. */
  const fresh = parseEpochJournal(
    (await fixture(ACTIVE)).replace(/^### Slice[^\n]*$/m, '### Review'),
    ACTIVE,
    EN,
  );
  if (!isActiveJournal(fresh)) throw new Error('the active fixture is not active');
  expect(fresh.slices).toEqual([]);
  expect(epochDueAt(fresh).toISOString()).toBe('2026-09-29T04:28:36.000Z');
  const daily = parseEpochJournal(
    (await fixture(ACTIVE))
      .replace('cadence: P5D', 'cadence: P1D')
      .replace(/^### Slice[^\n]*$/m, '### Review'),
    ACTIVE,
    EN,
  );
  if (!isActiveJournal(daily)) throw new Error('the active fixture is not active');
  expect(epochDueAt(daily).toISOString()).toBe('2026-09-26T04:28:36.000Z');
});

test('a directory has one active journal per subject', async () => {
  const dir = await tempRoot('epoch-journals-');
  await cp(FIXTURES, dir, { recursive: true });
  await writeFile(join(dir, 'README.md'), '# not a journal\n');
  await writeFile(join(dir, '_template.md'), '# not a journal\n');
  const journals = await readEpochJournals(dir, EN);
  expect(journals.map((journal) => journal.file)).toEqual([
    '2026-08-25-production.md',
    '2026-08-27-production.md',
    '2026-09-01-production.md',
    ACTIVE,
  ]);
  expect(directoryProblems(journals)).toEqual([]);

  const second = (await fixture(ACTIVE))
    .replace('production/2026-09-24', 'production/2026-10-01')
    .replace('startedAt: 2026-09-24T04:28:36Z', 'startedAt: 2026-10-01T04:28:36Z')
    .replace(
      'auditNotBefore: 2026-09-26T04:28:36Z',
      'auditNotBefore: 2026-10-03T04:28:36Z',
    )
    .replace(/^### Slice[^\n]*$/m, '### Review');
  await writeFile(join(dir, '2026-10-01-production.md'), second);
  const both = await readEpochJournals(dir, EN);
  expect(both.flatMap((journal) => journal.problems)).toEqual([]);
  const problems = directoryProblems(both);
  expect(problems.map((problem) => problem.code)).toEqual([
    'several-active',
    'several-active',
  ]);
  expect(problems[0]?.message).toContain('exactly one may be active');

  /* A second active journal of another subject is not a conflict. */
  await rm(join(dir, '2026-10-01-production.md'));
  await writeFile(
    join(dir, '2026-10-01-staging.md'),
    second.replace('production/2026-10-01', 'staging/2026-10-01'),
  );
  expect(directoryProblems(await readEpochJournals(dir, EN))).toEqual([]);
});

test('an unreadable directory fails with its cause attached', async () => {
  const error = await readEpochJournals(join(FIXTURES, 'absent'), EN).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof Error ? error.cause : null).toBeInstanceOf(Error);
});

test('a heading that only starts with the word audit is no slice claim, a numbered one still is', async () => {
  const withHeading = async (heading: string) =>
    codes(replaceOnce(await fixture(ACTIVE), SLICE_1, `${SLICE_1}\n\n${heading}`));
  expect(await withHeading('## Audit protocol')).toEqual([]);
  expect(await withHeading('## Slices and their format')).toEqual([]);
  expect(await withHeading('## Audit 2 — 2026-09-30 06:10 UTC')).toEqual([
    'slice-heading-unreadable',
  ]);
});

test('a cadence too long to be a date is a header problem, and due is never computed from it', async () => {
  const text = replaceOnce(
    await fixture(ACTIVE),
    'cadence: P5D',
    'cadence: P99999999999D',
  );
  const journal = parseEpochJournal(text, ACTIVE, EN);
  expect(journal.header).toBeNull();
  expect(journal.problems.map((problem) => problem.code)).toEqual(['header-field']);
  expect(journal.problems[0]?.message).toContain('cadence');
});

const EN_RELEASES = writtenLabel(EN, 'epochReleases');
const EN_SUMMARY = writtenLabel(EN, 'epochSummary');

function englishActiveJournal(options: {
  epochId?: string;
  startedAt?: string;
  auditNotBefore?: string;
  body?: string;
}): string {
  return [
    '---',
    'status: active',
    `epochId: ${options.epochId ?? 'production/2026-09-24'}`,
    `startedAt: ${options.startedAt ?? '2026-09-24T04:28:36Z'}`,
    'releaseSha: 1d641075846ae5e7ad7390a91f3e189d9815e296',
    `auditNotBefore: ${options.auditNotBefore ?? '2026-09-26T04:28:36Z'}`,
    'cadence: P5D',
    'scope: logical-boundary',
    '---',
    '',
    options.body ?? '',
  ].join('\n');
}

test('impossible calendar dates are rejected in epochId, header instants, slices and release rows', () => {
  const badEpochId = parseEpochJournal(
    englishActiveJournal({ epochId: 'production/2026-02-31' }),
    '2026-02-31-production.md',
    EN,
  );
  expect(badEpochId.header).toBeNull();
  expect(badEpochId.problems.map((problem) => problem.code)).toEqual(['header-field']);
  expect(badEpochId.problems[0]?.message).toContain('epochId');

  const nonLeapEpochId = parseEpochJournal(
    englishActiveJournal({ epochId: 'production/2026-02-29' }),
    '2026-02-29-production.md',
    EN,
  );
  expect(nonLeapEpochId.header).toBeNull();
  expect(nonLeapEpochId.problems.map((problem) => problem.code)).toEqual([
    'header-field',
  ]);
  expect(nonLeapEpochId.problems[0]?.message).toContain('epochId');

  const badStart = parseEpochJournal(
    englishActiveJournal({ startedAt: '2026-02-31T04:28:36Z' }),
    ACTIVE,
    EN,
  );
  expect(badStart.header).toBeNull();
  expect(badStart.problems.map((problem) => problem.code)).toEqual(['header-field']);
  expect(badStart.problems[0]?.message).toContain('startedAt');

  const badAuditFloor = parseEpochJournal(
    englishActiveJournal({ auditNotBefore: '2026-02-29T04:28:36Z' }),
    ACTIVE,
    EN,
  );
  expect(badAuditFloor.header).toBeNull();
  expect(badAuditFloor.problems.map((problem) => problem.code)).toEqual(['header-field']);
  expect(badAuditFloor.problems[0]?.message).toContain('auditNotBefore');

  const badSlice = parseEpochJournal(
    englishActiveJournal({
      body: '### Slice 1 — rollover check, `2026-02-31T06:10:00Z`\n',
    }),
    ACTIVE,
    EN,
  );
  expect(badSlice.slices).toEqual([]);
  expect(badSlice.problems.map((problem) => problem.code)).toEqual([
    'slice-heading-unreadable',
  ]);

  const badRelease = parseEpochJournal(
    englishActiveJournal({
      body: [
        `## ${EN_RELEASES}`,
        '',
        '| SHA | Activated |',
        '|---|---|',
        '| `1d641075846ae5e7ad7390a91f3e189d9815e296` | `2026-02-31T04:28:36Z` |',
        '',
      ].join('\n'),
    }),
    ACTIVE,
    EN,
  );
  expect(badRelease.releases).toEqual([]);
  expect(badRelease.problems.map((problem) => problem.code)).toEqual(['release-row']);
});

test('leap day 2024-02-29 and valid UTC precisions pass in header, slice and release row', () => {
  const journal = parseEpochJournal(
    englishActiveJournal({
      epochId: 'production/2024-02-29',
      startedAt: '2024-02-29T04:28Z',
      auditNotBefore: '2024-03-02T04:28:36.500Z',
      body: [
        `## ${EN_RELEASES}`,
        '',
        '| SHA | Activated |',
        '|---|---|',
        '| `1d641075846ae5e7ad7390a91f3e189d9815e296` | `2024-02-29T04:26:37.123456Z` |',
        '',
        '### Slice 1 — leap day check, `2024-02-29T06:10Z`',
        '',
      ].join('\n'),
    }),
    '2024-02-29-production.md',
    EN,
  );
  expect(journal.problems).toEqual([]);
  expect(journal.header?.epochId).toBe('production/2024-02-29');
  expect(journal.releases).toEqual([
    {
      sha: '1d641075846ae5e7ad7390a91f3e189d9815e296',
      activatedAt: '2024-02-29T04:26:37.123456Z',
    },
  ]);
  expect(journal.slices.map(({ n, at }) => ({ n, at }))).toEqual([
    { n: 1, at: '2024-02-29T06:10Z' },
  ]);
});

test('four-backtick and tilde fences hide sample slices and releases without hiding the real slice after them', () => {
  const bodyLines = [
    `## ${EN_RELEASES}`,
    '',
    '| SHA | Activated |',
    '|---|---|',
    '| `1d641075846ae5e7ad7390a91f3e189d9815e296` | `2026-09-24T04:26:37Z` |',
    '',
    '### Slice 1 — first check, `2026-09-29T06:10:00Z`',
    '',
    '````markdown',
    '```',
    '### Slice 9 — fake inside three-backtick sample, `2026-10-01T00:00:00Z`',
    '```',
    '| `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` | `2026-09-25T00:00:00Z` |',
    `## ${EN_SUMMARY}`,
    '````',
    '~~~markdown',
    '### Slice 8 — fake inside tilde fence, `2026-10-02T00:00:00Z`',
    '~~~',
    '### Slice 2 — real second check, `2026-10-04T06:10:00Z`',
  ];
  const text = englishActiveJournal({ body: bodyLines.join('\n') });
  const journal = parseEpochJournal(text, ACTIVE, EN);
  expect(journal.problems).toEqual([]);
  expect(journal.finalRecord).toBe(false);
  expect(journal.releases).toHaveLength(1);
  expect(journal.slices.map(({ n, at, line }) => ({ n, at, line }))).toEqual([
    { n: 1, at: '2026-09-29T06:10:00Z', line: 17 },
    { n: 2, at: '2026-10-04T06:10:00Z', line: 29 },
  ]);
  if (!isActiveJournal(journal)) throw new Error('expected active journal');
  expect(epochDueAt(journal).toISOString()).toBe('2026-10-09T06:10:00.000Z');

  /* CRLF files parse identically. */
  const crlfJournal = parseEpochJournal(text.replaceAll('\n', '\r\n'), ACTIVE, EN);
  expect(crlfJournal.problems).toEqual([]);
  expect(crlfJournal.slices.map(({ n, at, line }) => ({ n, at, line }))).toEqual([
    { n: 1, at: '2026-09-29T06:10:00Z', line: 17 },
    { n: 2, at: '2026-10-04T06:10:00Z', line: 29 },
  ]);
});
