import { describe, expect, test } from 'bun:test';
import { parseEpochJournal } from '../../src/epoch-journal.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { documentVocabulary, type VocabularyWords } from '../src/document-vocabulary.ts';
import { inspectEpochJournals } from '../src/epoch-conformance.ts';
import { PassportCatalogSchema, PassportSchema } from '../src/passport-schema.ts';
import { backlogProject } from './fixtures/backlog-project.ts';
import { kk, tg, written, zh } from './fixtures/language-vocabularies.ts';

/*
 * The passport states the vocabulary its documents are written in. Without the statement a body
 * or a journal is not read, and the refusal says which declaration it owes.
 */

const RULES = {
  taskBodySince: '2026-11-01 00:00 +08:00',
  taskEvidenceSince: '2026-11-01 00:00 +08:00',
  implementedRoleSince: '2026-11-01 00:00 +08:00',
};

describe('a passport that declares no vocabulary', () => {
  const ticked = (labels: { plan: string; done: string }) =>
    `---\ntitle: Task\ndescription: d\nstatus: in-progress\ncreated: 2026-11-24 10:00 +08:00\nupdated: 2026-11-24 10:00 +08:00\ncategory: bug\npriority: normal\n---\n\n## ${labels.plan}\n\n- [x] Built.\n  ${labels.done}: \`src/a.ts\`.\n`;

  test('is refused with the exact declaration when one ready vocabulary owns every label, and --write adds it', async () => {
    const project = await backlogProject({ ...RULES, vocabulary: undefined });
    await project.put('src/a.ts', 'export const a = 1;\n');
    await project.put(
      'docs/backlog/in-progress/2026-11-24-task.md',
      ticked({ plan: 'План', done: 'Сделано' }),
    );
    const before = await project.run();
    expect(before.code).toBe(1);
    const report = await inspectBacklogContract({ root: project.root });
    expect(report.findings).toEqual([
      expect.objectContaining({
        file: '.passport.json',
        reason: 'vocabulary-undeclared',
        repairable: true,
        hint: expect.stringContaining('"rules": { "vocabulary": "ru" }'),
      }),
    ]);
    const written = await project.run(['--write']);
    expect(written.code, written.out).toBe(0);
    expect(JSON.parse(await project.read('.passport.json')).rules.vocabulary).toBe('ru');
    expect((await inspectBacklogContract({ root: project.root })).findings).toEqual([]);
  });

  test('is refused with the ready vocabularies when the labels belong to several or to none', async () => {
    const mixed = await backlogProject({ ...RULES, vocabulary: undefined });
    await mixed.put(
      'docs/backlog/in-progress/2026-11-24-a.md',
      ticked({ plan: 'Plan', done: 'Done' }),
    );
    await mixed.put(
      'docs/backlog/in-progress/2026-11-24-b.md',
      ticked({ plan: 'План', done: 'Сделано' }),
    );
    const [several] = (await inspectBacklogContract({ root: mixed.root })).findings;
    expect(several?.reason).toBe('vocabulary-undeclared');
    expect(several?.repairable).toBe(false);
    expect(several?.hint).toContain('belong to no single ready vocabulary');
    expect(several?.hint).toContain('"rules": { "vocabulary": "en" }');
    expect(several?.hint).toContain('"rules": { "vocabulary": "ru" }');

    const none = await backlogProject({ ...RULES, vocabulary: undefined });
    await none.put(
      'docs/backlog/in-progress/2026-11-24-a.md',
      ticked({ plan: '计划', done: '完成' }),
    );
    const [unlabelled] = (await inspectBacklogContract({ root: none.root })).findings;
    expect(unlabelled?.reason).toBe('vocabulary-undeclared');
    expect(unlabelled?.hint).toContain('no label of a ready vocabulary');
  });

  test('is not asked of a backlog whose rules read no body', async () => {
    const project = await backlogProject({ vocabulary: undefined });
    await project.put(
      'docs/backlog/in-progress/2026-11-24-task.md',
      ticked({ plan: 'План', done: 'Сделано' }),
    );
    expect((await inspectBacklogContract({ root: project.root })).findings).toEqual([]);
  });

  test('refuses stamp of a body it cannot read with the declaration', async () => {
    const project = await backlogProject({ ...RULES, vocabulary: undefined });
    const file = 'docs/backlog/in-progress/2026-11-24-task.md';
    await project.put(file, ticked({ plan: 'План', done: 'Сделано' }));
    const stamped = await project.invoke(['stamp', file]);
    expect(stamped.code).toBe(1);
    expect(stamped.err).toContain('vocabulary-undeclared');
    expect(stamped.err).toContain('"rules": { "vocabulary": "ru" }');
  });
});

describe('an epoch journal in its own language', () => {
  const journal = (words: VocabularyWords) =>
    [
      '---',
      'title: 纪元',
      'description: 生产观察',
      'status: active',
      'epochId: production/2026-11-20',
      'startedAt: 2026-11-20T04:00:00Z',
      'releaseSha: 8bf393685ee96d16ce8955982b0506b50276debc',
      'auditNotBefore: 2026-11-21T04:00:00Z',
      'cadence: P5D',
      'scope: project-logs',
      '---',
      '',
      `## ${written(words, 'epochReleases')}`,
      '',
      '| SHA | 激活 | 摘要 |',
      '|---|---|---|',
      '| `8bf3936` | `2026-11-20T04:00:00Z` | 发布 |',
      '',
      `### ${written(words, 'slice')} 1 — 首次, \`2026-11-22T04:00:00Z\``,
      '',
      '没有发现。',
      '',
    ].join('\n');

  test('reads slices and releases by the declared words, and refuses an unreadable slice by its own canonical form', () => {
    const vocabulary = documentVocabulary(zh);
    const read = parseEpochJournal(journal(zh), '2026-11-20-production.md', vocabulary);
    expect(read.problems).toEqual([]);
    expect(read.slices.map((slice) => [slice.n, slice.name])).toEqual([[1, '首次']]);
    expect(read.releases).toEqual([
      { sha: '8bf3936', activatedAt: '2026-11-20T04:00:00Z' },
    ]);
    const broken = parseEpochJournal(
      journal(zh).replace('### 切片 1 — 首次, `2026-11-22T04:00:00Z`', '### 切片 1 首次'),
      '2026-11-20-production.md',
      vocabulary,
    );
    expect(broken.problems.map((problem) => problem.message)).toEqual([
      expect.stringContaining('### 切片 N — <name>'),
    ]);
  });

  test('a repository whose passport declares no vocabulary is told the declaration its journals owe', async () => {
    const project = await backlogProject({ vocabulary: undefined });
    await project.put('docs/epochs/2026-11-20-production.md', journal(tg));
    const report = await inspectEpochJournals({ root: project.root });
    expect(report.findings.map((finding) => finding.rule)).toEqual([
      'vocabulary-undeclared',
    ]);
    expect(report.findings[0]?.message).toContain('epoch journals');
  });
});

describe('the declaration in the passport', () => {
  const passport = (vocabulary: unknown) => ({
    schemaVersion: 1,
    identity: { repositoryId: 'example/lang' },
    rules: { vocabulary },
  });

  test('takes a ready name or a complete object of labels, and refuses an unknown name or a label of two keys', () => {
    expect(PassportSchema.safeParse(passport('ru')).success).toBe(true);
    expect(PassportSchema.safeParse(passport(zh)).success).toBe(true);
    expect(PassportCatalogSchema.safeParse(passport(kk)).success).toBe(true);
    const unknown = PassportSchema.safeParse(passport('fr'));
    expect(unknown.success).toBe(false);
    expect(unknown.error?.issues[0]?.path.slice(0, 2)).toEqual(['rules', 'vocabulary']);
    const shared = PassportSchema.safeParse(passport({ ...tg, verified: tg.done }));
    expect(shared.success).toBe(false);
    expect(JSON.stringify(shared.error?.issues)).toContain('is the label of two keys');
    const { placeholders: _omitted, ...incomplete } = zh;
    expect(PassportSchema.safeParse(passport(incomplete)).success).toBe(false);
  });
});
