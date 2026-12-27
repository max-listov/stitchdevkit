import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import {
  backlogProject,
  categoryTask,
  suiteRequirements,
} from './fixtures/backlog-project.ts';

const file = 'docs/backlog/planned/2026-08-01-result.md';
const since = '2026-11-04 00:00 +07:00';
const absent = (updated = since) =>
  categoryTask({ created: '2026-08-01 12:00 +07:00', updated, priority: null });

test.each([false, true])(
  'suite defaults require both fields without declarations (passport %s)',
  async (passport) => {
    const p = await backlogProject();
    if (!passport) await rm(path.join(p.root, '.passport.json'));
    await p.put(file, absent());
    const report = await inspectBacklogContract({ root: p.root });
    expect(report.tasks.size).toBe(1);
    expect(report.findings.map((finding) => [finding.reason, finding.token])).toEqual([
      ['missing-required-field', 'category'],
      ['missing-required-field', 'priority'],
    ]);
    expect(report.appliedRequirements).toEqual(suiteRequirements);
    expect(report.findings[0]?.hint).toContain(
      'bug, feature, improvement, research, ops',
    );
    expect(report.findings[1]?.hint).toContain('high, normal, low');
    const beforeWrite = await p.read(file);
    const result = await p.run(['--write', '--report', 'classification.json']);
    expect(result.code).toBe(1);
    expect(await p.read(file)).toBe(beforeWrite);
    expect(JSON.parse(await p.read('classification.json')).appliedRequirements).toEqual(
      report.appliedRequirements,
    );
  },
);

test.each(['2026-11-03 23:59 +07:00', '2026-11-03 16:59 +00:00'])(
  'an old edit at %s stays exempt until the next edit',
  async (updated) => {
    const p = await backlogProject();
    await p.put(file, absent(updated));
    expect((await p.run()).code).toBe(0);
    await p.put(file, absent('2026-11-03 17:00 +00:00'));
    const refusal = await p.run();
    expect(refusal.code).toBe(1);
    expect(refusal.out).toContain('missing-required-field');
    expect(refusal.out).toContain(`by updated from ${since}`);
  },
);

test.each(['2026-11-03 99:99 +07:00', '2026-02-30', ''])(
  'an unplaceable edit %s cannot evade the defaults',
  async (updated) => {
    const p = await backlogProject();
    await p.put(file, absent(updated));
    const { findings } = await inspectBacklogContract({ root: p.root });
    expect(findings.map(({ token }) => token)).toEqual(
      expect.arrayContaining(['category', 'priority']),
    );
  },
);

test('a requirement the suite already makes is refused in a passport, and --write removes it', async () => {
  const reason = 'the board shows who asked';
  const p = await backlogProject({
    requiredFields: [
      { field: 'category', since: '2027-01-01', stages: ['inbox'] },
      { field: 'owner', since: '2027-01-01', reason },
    ],
    headerFields: [
      { field: 'description', reason: 'a copy of the suite' },
      { field: 'impact', reason: 'a field the description replaced' },
      { field: 'feedback', reason: 'reports closed with the task' },
    ],
  });
  await p.put(file, absent('2026-11-03 23:59 +07:00'));
  const refused = await p.run();
  expect(refused.code).toBe(2);
  expect(refused.err).toContain('category is required of every task by the suite');
  expect(refused.err).toContain('description is already in the suite order');
  expect(refused.err).toContain('impact is a field of closed tasks only');

  const written = await p.run(['--write', '--report', 'report.json']);
  expect(written.code).toBe(0);
  expect(written.out).toContain('removed rules.requiredFields category');
  expect(JSON.parse(await p.read('.passport.json')).rules).toEqual({
    vocabulary: 'ru',
    requiredFields: [{ field: 'owner', since: '2027-01-01', reason }],
    headerFields: [{ field: 'feedback', reason: 'reports closed with the task' }],
  });
  expect(written.out).toContain(`by created (${reason})`);
  expect(JSON.parse(await p.read('report.json')).appliedRequirements).toEqual([
    { field: 'owner', since: '2027-01-01', basis: 'created', reason },
    ...suiteRequirements,
  ]);
});

test('a supplied requirement reason must explain something', async () => {
  const p = await backlogProject({
    requiredFields: [{ field: 'owner', since: '2027-01-01', reason: '   ' }],
  });
  const refusal = await p.run();
  expect(refusal.code).toBe(2);
  expect(refusal.err).toContain('reason');
});

test('all unclosed stages owe classification, done and ordinary documents do not', async () => {
  const p = await backlogProject();
  for (const stage of ['inbox', 'planned', 'in-progress', 'icebox', 'done'])
    await p.put(
      `docs/backlog/${stage}/2026-08-01-${stage}.md`,
      categoryTask({ stage, updated: since, priority: null }),
    );
  await p.put('docs/architecture/example.md', '---\ntitle: A document\n---\n');
  const report = await inspectBacklogContract({ root: p.root });
  expect(report.tasks.size).toBe(5);
  expect(report.findings).toHaveLength(8);
  expect(
    report.findings.every((finding) => finding.reason === 'missing-required-field'),
  ).toBe(true);
  expect(report.findings.some((finding) => finding.file.includes('/done/'))).toBe(false);
  expect(report.findings.some((finding) => finding.file.includes('/architecture/'))).toBe(
    false,
  );
});
