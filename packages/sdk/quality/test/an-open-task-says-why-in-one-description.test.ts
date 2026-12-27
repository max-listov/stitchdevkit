import { describe, expect, test } from 'bun:test';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { readTaskCard } from '../src/task-card.ts';
import { TASK_DESCRIPTION_LIMIT } from '../src/task-header-fields.ts';
import { backlogProject } from './fixtures/backlog-project.ts';

const WHY = 'A click on a source file opens the media player. Not started';

/** A header whole but for what the test says of the task. */
const task = (stage: string, statement: string[]) =>
  [
    '---',
    'title: Open source files where they are read',
    ...statement,
    `status: ${stage}`,
    'created: 2026-12-25 10:00 +04:00',
    'updated: 2026-12-25 10:00 +04:00',
    ...(stage === 'done' ? ['completed: 2026-12-25 10:00 +04:00'] : []),
    'participants:',
    '  - role: authored',
    '    harness: Harness',
    '    model: Model',
    '    at: 2026-12-25 10:00 +04:00',
    'category: bug',
    'priority: normal',
    ...(stage === 'icebox' ? ['defrost: 2027-06-01'] : []),
    '---',
    '',
    'The text of the task.',
    '',
  ].join('\n');

const fileIn = (stage: string) => `docs/backlog/${stage}/2026-12-25-open-files.md`;

async function findingsOf(file: string, text: string) {
  const project = await backlogProject();
  await Bun.write(`${project.root}/${file}`, text);
  /* A backlog without one task is a finding of its own. */
  await project.put(
    'docs/backlog/done/2026-12-25-another.md',
    task('done', []).replace('source files', 'others'),
  );
  const report = await inspectBacklogContract({ root: project.root });
  return report.findings;
}
const named = async (file: string, text: string) =>
  (await findingsOf(file, text)).map(({ reason, token }) => [reason, token]);
const describedAs = (description: string) =>
  named(
    fileIn('inbox'),
    task('inbox', [
      `description: ${/^\s/u.test(description) ? JSON.stringify(description) : description}`,
    ]),
  );

describe('an open task says why in one description', () => {
  for (const stage of ['inbox', 'planned', 'in-progress'])
    test(`a task in ${stage} passes with it, and without it is one finding`, async () => {
      expect(await named(fileIn(stage), task(stage, [`description: ${WHY}`]))).toEqual(
        [],
      );
      expect(
        await named(fileIn(stage), task(stage, ['now: One', 'future: Two'])),
      ).toEqual([['missing-task-statement', 'description']]);
    });

  test('a draft for another repository says it too', async () => {
    const file = 'docs/outbox/library/2026-12-25-open-files.md';
    expect(await named(file, task('inbox', [`description: ${WHY}`]))).toEqual([]);
    expect(await named(file, task('inbox', []))).toEqual([
      ['missing-task-statement', 'description'],
    ]);
  });

  test('a closed and a frozen task pass with whatever they were written with', async () => {
    for (const stage of ['done', 'icebox'])
      for (const statement of [
        [],
        ['now: One', 'future: Two'],
        ['description: One line', 'impact: More', 'because: It hurt'],
        [`description: ${'long '.repeat(80)}\`code\``],
      ])
        expect(await named(fileIn(stage), task(stage, statement))).toEqual([]);
  });

  test('a missing title, an empty value and a typo are named', async () => {
    const whole = task('inbox', [`description: ${WHY}`]);
    expect(await named(fileIn('inbox'), whole.replace(/title: .*\n/, ''))).toEqual([
      ['missing-task-statement', 'title'],
    ]);
    expect(await describedAs('  ')).toContainEqual([
      'missing-task-statement',
      'description',
    ]);
    expect(await named(fileIn('inbox'), task('inbox', [`descripton: ${WHY}`]))).toEqual([
      ['undeclared-field', 'descripton'],
      ['missing-task-statement', 'description'],
    ]);
  });

  test('every field that said a part of it is refused beside it', async () => {
    const fields = ['now', 'future', 'impact', 'because'];
    const findings = await findingsOf(
      fileIn('planned'),
      task('planned', [`description: ${WHY}`, ...fields.map((name) => `${name}: More`)]),
    );
    expect(findings.map(({ reason, token, line }) => [reason, token, line])).toEqual(
      fields.map((name, index) => ['replaced-task-field', name, index + 4]),
    );
    expect(findings[0]?.hint).toContain('why the task is there and what is left of it');
  });

  test('a repeated title is refused, whatever its case, spaces and last stop', async () => {
    expect(await describedAs('open source  files where they are read.')).toEqual([
      ['task-description-repeats-title', 'description'],
    ]);
  });

  test('the limit counts characters, names the length and where the rest goes', async () => {
    const at = 'я'.repeat(TASK_DESCRIPTION_LIMIT);
    expect(TASK_DESCRIPTION_LIMIT).toBe(250);
    expect(await describedAs(at)).toEqual([]);
    const [finding] = await findingsOf(
      fileIn('inbox'),
      task('inbox', [`description: ${at}я`]),
    );
    expect(finding).toMatchObject({
      reason: 'task-description-too-long',
      token: 'description',
      line: 3,
    });
    expect(finding?.hint).toContain('description has 251 characters, the limit is 250');
    expect(finding?.hint).toContain('The details go to the text of the task');
  });

  test('code and a path are refused, and a slash between words or a site is not', async () => {
    for (const value of [
      'The reader calls `openFile` twice',
      'The reader is in src/reader.ts, and it opens twice',
      'The list is empty («docs/backlog/list.md»)',
      'Settings are read from ~/settings and lost',
      'Nothing cleans /var/lib/example.',
    ])
      expect([value, await describedAs(value)]).toEqual([
        value,
        [['task-description-names-code', 'description']],
      ]);
    for (const value of [
      'Reads and/or writes stop at 24/7 load, half of 1/2',
      'The page https://example.com/docs/page.html is empty',
      'Node.js and Next.js start slowly',
    ])
      expect([value, await describedAs(value)]).toEqual([value, []]);
  });

  test('the report lists the tasks to rewrite and says how once', async () => {
    const project = await backlogProject();
    const files = ['a', 'b', 'c'].map(
      (name) => `docs/backlog/inbox/2026-12-25-${name}.md`,
    );
    for (const file of files)
      await Bun.write(`${project.root}/${file}`, task('inbox', ['now: One']));
    const { out, code } = await project.run();
    expect(code).toBe(1);
    for (const file of files) expect(out).toContain(`${file}:1 missing-task-statement`);
    expect(out.split('description says in plain words').length - 1).toBe(1);
  });

  test('the card carries it, and the fields it replaced stay in the header', () => {
    const card = (stage: string, statement: string[]) =>
      readTaskCard({
        file: fileIn(stage),
        text: task(stage, statement),
        vocabulary: null,
      });
    expect(card('inbox', [`description: ${WHY}`])).toMatchObject({
      description: WHY,
      errors: [],
    });
    expect(card('done', ['now: One', 'future: Two'])).toMatchObject({
      description: null,
      header: { now: 'One', future: 'Two' },
    });
  });
});
