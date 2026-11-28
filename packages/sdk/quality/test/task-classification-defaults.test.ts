import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { backlogProject, categoryTask } from './fixtures/backlog-project.ts';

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
    expect(report.appliedRequirements).toEqual([
      { field: 'category', since, basis: 'updated' },
      { field: 'priority', since, basis: 'updated' },
    ]);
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
    expect((await inspectBacklogContract({ root: p.root })).findings).toMatchObject([
      { reason: 'missing-required-field', token: 'category' },
      { reason: 'missing-required-field', token: 'priority' },
    ]);
  },
);

test('each project field replaces only its own default, retaining its basis and stages', async () => {
  const p = await backlogProject({
    requiredFields: [{ field: 'category', since: '2027-01-01', stages: ['inbox'] }],
  });
  await p.put(file, absent());
  const report = await inspectBacklogContract({ root: p.root });
  expect(report.findings.map((finding) => finding.token)).toEqual(['priority']);
  expect(report.appliedRequirements).toEqual([
    { field: 'category', since: '2027-01-01', basis: 'created' },
    { field: 'priority', since, basis: 'updated' },
  ]);
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      rules: {
        requiredFields: [
          { field: 'category', since: '2027-01-01' },
          { field: 'priority', since: '2027-01-01' },
        ],
      },
    }),
  );
  expect((await p.run()).code).toBe(0);
});

test('a project explains its override in both the text and JSON reports', async () => {
  const reason = 'triage applies classification after an idea is accepted';
  const p = await backlogProject({
    requiredFields: [
      { field: 'category', since: '2027-01-01', reason },
      { field: 'priority', since: '2027-01-01', reason },
    ],
  });
  await p.put(file, absent());
  const result = await p.run(['--report', 'report.json']);
  expect(result.code).toBe(0);
  expect(result.out).toContain(`by created (${reason})`);
  expect(JSON.parse(await p.read('report.json')).appliedRequirements).toEqual([
    { field: 'category', since: '2027-01-01', basis: 'created', reason },
    { field: 'priority', since: '2027-01-01', basis: 'created', reason },
  ]);
});

test('a supplied override reason must explain something', async () => {
  const p = await backlogProject({
    requiredFields: [{ field: 'category', since: '2027-01-01', reason: '   ' }],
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
