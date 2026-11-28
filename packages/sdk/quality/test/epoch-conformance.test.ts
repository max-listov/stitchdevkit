import { expect, test } from 'bun:test';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { documentVocabulary, writtenLabel } from '../src/document-vocabulary.ts';
import { inspectEpochJournals } from '../src/epoch-conformance.ts';
import { inspectEpochDue } from '../src/epoch-due.ts';

/* The journals are the anonymised corpus the parser's own tests read: one source. */
const FIXTURES = fileURLToPath(
  new URL('../../test/fixtures/epoch-journals', import.meta.url),
);
const CLI = fileURLToPath(new URL('../src/semantic-cli.ts', import.meta.url));
const ACTIVE = '2026-09-24-production.md';
const FIRST = '2026-09-29-first-finding.md';
const SECOND = '2026-09-29-second-finding.md';

const tempRoot = temporaryRoots();

/* The journals are written in the ready Russian vocabulary; its labels come from the vocabulary. */
const RU = documentVocabulary('ru');
const SLICE = writtenLabel(RU, 'slice');
const FIRST_SLICE = new RegExp(`^### ${SLICE} 1 [^\n]*$`, 'm');

/** A repository with the fixture journals and the two tasks the active one names. */
async function repository(options: { backlog?: boolean } = {}): Promise<string> {
  const root = await tempRoot('epoch-conformance-');
  await cp(FIXTURES, join(root, 'docs', 'epochs'), { recursive: true });
  /* The fixture journals are written in Russian, and the repository says so. */
  await writeFile(
    join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/epochs' },
      rules: { vocabulary: 'ru' },
    }),
  );
  if (options.backlog ?? true) {
    await mkdir(join(root, 'docs', 'backlog', 'inbox'), { recursive: true });
    await mkdir(join(root, 'docs', 'backlog', 'done'), { recursive: true });
    await writeFile(join(root, 'docs', 'backlog', 'inbox', FIRST), '---\n---\n');
    await writeFile(join(root, 'docs', 'backlog', 'done', SECOND), '---\n---\n');
  }
  return root;
}

async function editActive(root: string, edit: (text: string) => string): Promise<void> {
  const file = join(root, 'docs', 'epochs', ACTIVE);
  const before = await readFile(file, 'utf8');
  const after = edit(before);
  expect(after).not.toBe(before);
  await writeFile(file, after);
}

async function rules(root: string): Promise<string[]> {
  return (await inspectEpochJournals({ root })).findings.map((finding) => finding.rule);
}

async function cli(
  ...args: string[]
): Promise<{ code: number; out: string; err: string }> {
  const {
    stdout: out,
    stderr: err,
    exitCode: code,
  } = await runProcess(['bun', CLI, ...args], process.cwd());
  return { code, out, err };
}

test('the fixture journals conform and their foreign reference is counted, not assumed', async () => {
  const report = await inspectEpochJournals({ root: await repository() });
  expect(report.findings).toEqual([]);
  expect(report.journals).toBe(4);
  expect(report.active).toEqual([ACTIVE]);
  expect(report.foreignReferences).toBe(1);
  expect(report.backlogMissing).toBe(false);
});

test('a finding naming a task that is in no backlog stage is a finding', async () => {
  const root = await repository();
  await rm(join(root, 'docs', 'backlog', 'inbox', FIRST));
  const report = await inspectEpochJournals({ root });
  expect(report.findings.map((finding) => finding.rule)).toEqual([
    'finding-task-missing',
  ]);
  expect(report.findings[0]?.message).toContain(FIRST);
  expect(report.findings[0]?.line).not.toBeNull();
});

test('a finding that names a stage instead of a file is refused with the repair', async () => {
  const root = await repository();
  await editActive(root, (text) =>
    text.replace(`\`${FIRST}\``, `\`docs/backlog/inbox/${FIRST}\``),
  );
  const report = await inspectEpochJournals({ root });
  expect(report.findings.map((finding) => finding.rule)).toEqual([
    'finding-reference-refused',
  ]);
  expect(report.findings[0]?.message).toContain(`write ${FIRST}`);
});

test('a path outside the backlog and another journal are not task references', async () => {
  const root = await repository();
  await editActive(
    root,
    (text) =>
      `${text}\nSee \`docs/outbox/other/2026-09-12-draft.md\` and [the previous epoch](./2026-09-01-production.md), \`2026-09-01-production.md\`.\n`,
  );
  expect(await rules(root)).toEqual([]);
});

test('the parser rules reach the lane: an old slice heading, a second active journal', async () => {
  const root = await repository();
  await editActive(root, (text) =>
    text.replace(FIRST_SLICE, `## ${writtenLabel(RU, 'audit')} 1 — 2026-09-29 06:10 UTC`),
  );
  expect(await rules(root)).toEqual(['slice-heading-unreadable']);

  const second = await repository();
  const journal = (await readFile(join(FIXTURES, ACTIVE), 'utf8'))
    .replace('production/2026-09-24', 'production/2026-10-01')
    .replace('startedAt: 2026-09-24T04:28:36Z', 'startedAt: 2026-10-01T04:28:36Z')
    .replace(FIRST_SLICE, '### Analysis');
  await writeFile(join(second, 'docs', 'epochs', '2026-10-01-production.md'), journal);
  expect(await rules(second)).toEqual(['several-active', 'several-active']);
});

test('without a backlog nothing is resolved and the lane says so', async () => {
  const report = await inspectEpochJournals({
    root: await repository({ backlog: false }),
  });
  expect(report.findings).toEqual([]);
  expect(report.backlogMissing).toBe(true);
});

test('a repository without journals has nothing to check', async () => {
  const root = await tempRoot('epoch-conformance-');
  const report = await inspectEpochJournals({ root });
  expect(report).toMatchObject({ journals: 0, findings: [] });
});

test('the due answer follows the journal and names what it counted from', async () => {
  const root = await repository();
  const at = (now: string) => inspectEpochDue({ root, now: new Date(now) });
  const early = await at('2026-10-04T06:09:59Z');
  expect(early).toMatchObject({ ok: true, due: false });
  const late = await at('2026-10-04T06:10:00Z');
  expect(late).toMatchObject({
    ok: true,
    due: true,
    epochs: [
      {
        epochId: 'production/2026-09-24',
        basis: 'last-slice',
        lastSliceAt: '2026-09-29T06:10:00.000Z',
        dueAt: '2026-10-04T06:10:00.000Z',
        slices: 1,
      },
    ],
  });
});

test('an unreadable slice heading makes the due check fail instead of guessing from the start', async () => {
  const root = await repository();
  await editActive(root, (text) =>
    text.replace('`2026-09-29T06:10:00Z`', '`2026-09-29 06:10 UTC`'),
  );
  const status = await inspectEpochDue({ root, now: new Date('2026-10-04T06:10:00Z') });
  expect(status.ok).toBe(false);
  expect(status.ok ? [] : status.errors.join('\n')).toContain(`### ${SLICE} N — <name>`);
});

test('no active journal is a format error, never "not due"', async () => {
  const root = await repository();
  await rm(join(root, 'docs', 'epochs', ACTIVE));
  const status = await inspectEpochDue({ root, now: new Date('2026-10-04T06:10:00Z') });
  expect(status).toMatchObject({ ok: false });
});

test('the command line carries the three due outcomes and the rule check exit codes', async () => {
  const root = await repository();
  const notDue = await cli('epochs', root, '--due', '--now', '2026-10-04T06:09:59Z');
  expect(notDue.code).toBe(0);
  expect(JSON.parse(notDue.out)).toMatchObject({ schema: 'epoch-due/v1', due: false });

  const due = await cli('epochs', root, '--due', '--now', '2026-10-05T00:00:00Z');
  expect(due.code).toBe(10);
  expect(JSON.parse(due.out)).toMatchObject({ ok: true, due: true });

  const clean = await cli('epochs', root);
  expect(clean.code).toBe(0);
  expect(clean.out).toContain('no findings');

  await rm(join(root, 'docs', 'backlog', 'inbox', FIRST));
  const broken = await cli('epochs', root);
  expect(broken.code).toBe(1);
  expect(broken.out).toContain('finding-task-missing');

  await editActive(root, (text) => text.replace('cadence: P5D\n', ''));
  const unreadable = await cli('epochs', root, '--due');
  expect(unreadable.code).toBe(2);
  expect(JSON.parse(unreadable.out)).toMatchObject({ ok: false });

  const absent = await cli('epochs', join(root, 'nowhere'), '--due');
  expect(absent.code).toBe(2);
});

test('a dated name that is a document under docs is no missing task, one that exists nowhere still is', async () => {
  const root = await repository();
  await mkdir(join(root, 'docs', 'research'), { recursive: true });
  await writeFile(join(root, 'docs', 'research', '2026-10-05-notes.md'), '---\n---\n');
  await editActive(root, (text) => `${text}\nSee \`2026-10-05-notes.md\`.\n`);
  expect(await rules(root)).toEqual([]);
  await editActive(root, (text) =>
    text.replace('`2026-10-05-notes.md`', '`2026-10-06-nowhere.md`'),
  );
  expect(await rules(root)).toEqual(['finding-task-missing']);
});

test('a journal whose cadence cannot be a date is a format error for due, not a crash', async () => {
  const root = await repository();
  await editActive(root, (text) =>
    text.replace('cadence: P5D', 'cadence: P99999999999D'),
  );
  const status = await inspectEpochDue({ root, now: new Date('2026-10-05T00:00:00Z') });
  expect(status.ok).toBe(false);
  expect(status.ok ? [] : status.errors.join('\n')).toContain('cadence');
});
