import { expect, test } from 'bun:test';
import { inspectCategory } from '../src/backlog-category.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { inspectPriority } from '../src/backlog-priority.ts';
import {
  TASK_CATEGORIES,
  type TaskCategory,
  TaskCategorySchema,
} from '../src/task-category.ts';
import {
  backlogProject,
  categoryRequired,
  categoryTask,
} from './fixtures/backlog-project.ts';

const since = '2026-11-04 18:00 +07:00';
const file = 'docs/backlog/planned/2026-11-04-result.md';

test('the shared vocabulary describes five results and accepts each in a task', async () => {
  expect(TASK_CATEGORIES).toEqual(['bug', 'feature', 'improvement', 'research', 'ops']);
  const typed: TaskCategory = 'research';
  expect(TaskCategorySchema.parse(typed)).toBe('research');
  const p = await backlogProject(categoryRequired(since));
  for (const category of [
    'bug',
    'feature',
    'improvement',
    'research',
    'ops',
    '"bug" # chosen result',
  ]) {
    await p.put(file, categoryTask({ category }));
    expect((await inspectBacklogContract({ root: p.root })).findings).toEqual([]);
  }
});

test('the actual CLI repairs only fix, preserves the body, and is green on the next read', async () => {
  const p = await backlogProject(categoryRequired(since));
  const original = categoryTask({ category: 'fix' });
  await p.put(file, original);
  const before = await p.run();
  expect(before.code).toBe(1);
  expect(before.out).toContain('category-outside-vocabulary');
  expect(before.out).toContain('fix means bug');
  expect(await p.read(file)).toBe(original);
  expect((await p.run(['--write'])).code).toBe(0);
  expect(await p.read(file)).toBe(original.replace('category: fix', 'category: bug'));
  expect((await p.run()).code).toBe(0);
});

test.each([
  'urgent',
  'idea',
  'constructor',
  '__proto__',
  'toString',
  '7',
  'true',
  'null',
  '[bug]',
  '{ name: bug }',
])(
  'an unknown or non-string category %s is refused without guessing a repair',
  async (category) => {
    const p = await backlogProject(categoryRequired(since));
    const text = categoryTask({ category });
    await p.put(file, text);
    const report = await inspectBacklogContract({ root: p.root });
    expect(report.findings).toMatchObject([
      { reason: 'category-outside-vocabulary', repairable: false },
    ]);
    expect((await p.run(['--write'])).code).toBe(1);
    expect(await p.read(file)).toBe(text);
  },
);

test('old unedited tasks pass the suite default, and present values always use the vocabulary', async () => {
  const p = await backlogProject();
  await p.put(file, categoryTask({ updated: '2026-11-03 23:59 +07:00' }));
  expect((await p.run()).code).toBe(0);
  await p.put(file, categoryTask({ category: 'idea', created: '2026-10-01' }));
  expect((await p.run()).code).toBe(1);
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      rules: categoryRequired(since),
    }),
  );
  await p.put(file, categoryTask({ created: '2026-11-04 17:59 +07:00' }));
  expect((await p.run()).code).toBe(0);
  await p.put(file, categoryTask({ created: '2026-11-03' }));
  expect((await p.run()).code).toBe(0);
});

test.each([
  since,
  '2026-11-04 18:01 +07:00',
  '2026-11-04',
  '2026-11-04 11:00 +00:00',
  '2026-11-04 99:99 +07:00',
  '2026-11-03 99:99 +07:00',
  '2026-02-30',
  null,
])('a task created at %s cannot evade the cutoff with no category', async (created) => {
  const p = await backlogProject(categoryRequired(since));
  await p.put(file, categoryTask({ created }));
  const report = await inspectBacklogContract({ root: p.root });
  expect(report.findings).toMatchObject([
    { reason: 'missing-required-field', repairable: false },
  ]);
});

test('all four unclosed stages owe category, completed tasks and documents do not', async () => {
  const p = await backlogProject(categoryRequired(since));
  for (const stage of ['inbox', 'planned', 'in-progress', 'icebox', 'done']) {
    await p.put(`docs/backlog/${stage}/2026-11-04-${stage}.md`, categoryTask({ stage }));
  }
  await p.put(
    'docs/architecture/example.md',
    '---\ntitle: A document\nstatus: active\n---\n',
  );
  const r = await inspectBacklogContract({ root: p.root });
  expect(
    r.findings
      .filter((f) => f.reason === 'missing-required-field')
      .map((f) => f.file)
      .sort(),
  ).toEqual(
    ['inbox', 'planned', 'in-progress', 'icebox']
      .map((stage) => `docs/backlog/${stage}/2026-11-04-${stage}.md`)
      .sort(),
  );
  const done = 'docs/backlog/done/2026-11-04-done.md';
  const text = categoryTask({ stage: 'done', category: 'idea' });
  await p.put(done, text);
  await p.run(['--write']);
  expect(await p.read(done)).toBe(text);
});

test('the threshold and its basis reach the text and JSON reports; an invalid since is a configuration refusal', async () => {
  const p = await backlogProject(categoryRequired(since));
  await p.put(file, categoryTask({ category: 'feature' }));
  const result = await p.run(['--report', 'report.json']);
  expect(result.code).toBe(0);
  expect(result.out).toContain(`category since ${since} by created`);
  expect(result.out).toContain('done excluded');
  expect(JSON.parse(await p.read('report.json')).appliedRequirements).toEqual([
    { field: 'category', since, basis: 'created' },
    { field: 'priority', since: '2026-11-04 00:00 +07:00', basis: 'updated' },
  ]);
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      rules: categoryRequired('2026-11-04 99:99 +07:00'),
    }),
  );
  const invalid = await p.run();
  expect(invalid.code).toBe(2);
  expect(invalid.err).toContain('requiredFields');
  expect(invalid.err).toContain('real calendar date or timestamp');
});

test('YAML blocks and referenced anchors are never corrupted by a scalar repair', async () => {
  const p = await backlogProject(categoryRequired(since));
  const text = categoryTask({ category: '>-\n  fix' });
  await p.put(file, text);
  const r = await inspectBacklogContract({ root: p.root });
  expect(r.findings).toMatchObject([
    { reason: 'category-outside-vocabulary', repairable: false },
  ]);
  expect((await p.run(['--write'])).code).toBe(1);
  expect(await p.read(file)).toBe(text);
  const anchor = categoryTask({ category: '&choice fix', extra: 'tags: [*choice]' });
  await p.put(file, anchor);
  expect((await p.run(['--write'])).code).toBe(1);
  expect(await p.read(file)).toBe(anchor);
});

test('header ordering neither breaks alias syntax nor changes a resolved alias value', async () => {
  const p = await backlogProject(categoryRequired(since));
  for (const earlierAnchor of [false, true]) {
    const text = categoryTask({ extra: 'tags: &choice bug\ncategory: *choice' }).replace(
      'title: A task result',
      earlierAnchor ? 'title: &choice A task result' : 'title: A task result',
    );
    const parsed = Bun.YAML.parse(text.split('---')[1] ?? '');
    expect(parsed).toMatchObject({ category: 'bug' });
    await p.put(file, text);
    const report = await inspectBacklogContract({ root: p.root });
    expect(report.findings).toMatchObject([{ reason: 'field-order', repairable: false }]);
    expect(report.repairs.size).toBe(0);
    expect((await p.run(['--write'])).code).toBe(1);
    expect(await p.read(file)).toBe(text);
  }
});

test('withheld stages and malformed or duplicate headers cannot obtain a category repair', async () => {
  const p = await backlogProject({ ...categoryRequired(since), writeStages: ['inbox'] });
  const original = categoryTask({ category: 'fix' });
  await p.put(file, original);
  expect((await p.run(['--write'])).code).toBe(1);
  expect(await p.read(file)).toBe(original);
  for (const text of [
    categoryTask({ category: '[fix' }),
    categoryTask({ category: 'fix\ncategory: feature' }),
  ]) {
    await p.put(file, text);
    const report = await inspectBacklogContract({ root: p.root });
    expect(
      report.findings.some((f) =>
        ['frontmatter-unparseable', 'duplicate-frontmatter-key'].includes(f.reason),
      ),
    ).toBe(true);
    expect(report.findings.some((f) => f.reason === 'category-outside-vocabulary')).toBe(
      false,
    );
  }
});

test('a nested YAML category does not supply the required top-level field', async () => {
  const p = await backlogProject(categoryRequired(since));
  await p.put(file, categoryTask({ extra: 'tags:\n  category: bug' }));
  expect((await inspectBacklogContract({ root: p.root })).findings).toMatchObject([
    { reason: 'missing-required-field', repairable: false },
  ]);
});

test('priority and category share one header reader: the header line, its comment and its ending', () => {
  const text = [
    '---',
    'title: A task result',
    'status: planned',
    'category: fix # chosen while triaging\r',
    'priority: P1\r',
    '---',
    '',
    'category: urgent',
  ].join('\n');
  const category = inspectCategory({ file, text, closedRecord: false });
  expect(category.finding?.line).toBe(4);
  expect(category.repair).toEqual({
    index: 3,
    line: 'category: bug # chosen while triaging\r',
  });
  const priority = inspectPriority({ file, text, closedRecord: false });
  expect(priority.finding?.line).toBe(5);
  expect(priority.repair).toEqual({ index: 4, line: 'priority: high\r' });
  const bodyOnly = text.replace('category: fix # chosen while triaging\r\n', '');
  expect(
    inspectCategory({ file, text: bodyOnly, closedRecord: false }).finding,
  ).toBeNull();
});

/**
 * A field required by `updated` reaches the old backlog one edit at a time: a task created before
 * the threshold owes it once it is edited after, and a closed record, never edited again, does not.
 */
test('a task edited after the threshold owes the field by updated; one edited before does not', async () => {
  const p = await backlogProject({
    requiredFields: [
      { field: 'category', since, basis: 'updated' },
      { field: 'priority', since, basis: 'updated' },
    ],
  });
  await p.put(
    file,
    categoryTask({
      created: '2026-08-01 10:00 +07:00',
      updated: '2026-11-04 18:05 +07:00',
      priority: null,
    }),
  );
  const edited = await inspectBacklogContract({ root: p.root });
  expect(edited.findings.map((f) => [f.reason, f.token])).toEqual([
    ['missing-required-field', 'category'],
    ['missing-required-field', 'priority'],
  ]);
  expect(edited.findings[0]?.hint).toContain(
    `required of tasks by updated from ${since}; this task updated 2026-11-04 18:05 +07:00`,
  );
  expect(edited.findings[0]?.hint).toContain(
    'Choose one of bug, feature, improvement, research, ops',
  );
  expect(edited.findings[1]?.hint).toContain('Choose one of high, normal, low');
  expect((await p.run(['--write'])).code).toBe(1);

  await p.put(
    file,
    categoryTask({
      created: '2026-08-01 10:00 +07:00',
      updated: '2026-11-04 17:59 +07:00',
    }),
  );
  expect((await inspectBacklogContract({ root: p.root })).findings).toEqual([]);
});

test('a closed task edited after the threshold is not asked for a field required by updated', async () => {
  const p = await backlogProject({
    requiredFields: [{ field: 'category', since, basis: 'updated' }],
  });
  await p.put(
    'docs/backlog/done/2026-08-01-closed.md',
    categoryTask({
      stage: 'done',
      created: '2026-08-01 10:00 +07:00',
      updated: '2026-11-05 09:00 +07:00',
    }),
  );
  expect((await inspectBacklogContract({ root: p.root })).findings).toEqual([]);
});

test('the report prints the threshold and the basis of every rule', async () => {
  const p = await backlogProject({
    requiredFields: [
      { field: 'category', since, basis: 'updated' },
      { field: 'participants', since: '2026-09-01' },
    ],
  });
  await p.put(
    file,
    categoryTask({
      category: 'bug',
      extra:
        'participants:\n  - role: authored\n    name: Example\n    at: 2026-11-04 18:00 +07:00',
    }),
  );
  const result = await p.run();
  expect(result.out).toContain(
    `required from: category since ${since} by updated, participants since 2026-09-01 by created`,
  );
});
