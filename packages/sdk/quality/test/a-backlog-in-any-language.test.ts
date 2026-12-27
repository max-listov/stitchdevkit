import { describe, expect, test } from 'bun:test';
import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { documentVocabulary, type VocabularyWords } from '../src/document-vocabulary.ts';
import { ru } from '../src/locales/ru.ts';
import { parseTaskBody } from '../src/task-body.ts';
import { backlogProject } from './fixtures/backlog-project.ts';
import { LANGUAGES, type Language, written } from './fixtures/language-vocabularies.ts';

/*
 * A project writes its tasks wholly in the words its passport declares, ready or its own, and
 * DevKit reads them all alike: the passport declares the words, `stamp` dates and signs the task, the
 * backlog gate judges its body, and a false tick is refused by the label of that language.
 */

const SINCE = '2026-11-01 00:00 +08:00';

function taskIn(language: Language, stage: string): string {
  const { words, colon } = language;
  const label = (key: keyof VocabularyWords) => `${written(words, key)}${colon}`;
  return [
    '---',
    `title: ${language.title}`,
    'description: It is broken',
    `status: ${stage}`,
    'category: bug',
    'priority: normal',
    '---',
    '',
    `## ${written(words, 'why')}`,
    '',
    language.prose,
    '',
    `## ${written(words, 'result')}`,
    '',
    language.prose,
    '',
    `## ${written(words, 'plan')}`.normalize('NFD'),
    '',
    `- [x] ${language.title}.`,
    `  ${label('done')} \`src/login.ts:12\`.`,
    `  ${label('rollout').normalize('NFD')} ${language.prose}`,
    `- ${label('moved').normalize('NFD')} ${language.prose} → \`2026-11-24-next.md\`.`,
    '',
    `## ${written(words, 'acceptance')}`,
    '',
    `- [x] ${language.prose}`,
    `  ${label('verified')} \`bun test test/login.test.ts\` — 12 pass, 0 fail.`,
    '',
  ].join('\n');
}

function nextTask(language: Language): string {
  return [
    '---',
    `title: ${language.title}`,
    'description: It is broken',
    'status: planned',
    'created: 2026-11-24 10:00 +08:00',
    'updated: 2026-11-24 10:00 +08:00',
    'participants:',
    '  - role: authored',
    '    harness: Harness',
    '    model: Model',
    '    at: 2026-11-24 10:00 +08:00',
    `related: ${language.file}`,
    'category: bug',
    'priority: normal',
    '---',
    '',
    `## ${written(language.words, 'plan')}`,
    '',
    `- [ ] ${language.prose}`,
    '',
  ].join('\n');
}

const RULES = {
  taskBodySince: SINCE,
  taskEvidenceSince: SINCE,
  implementedRoleSince: SINCE,
};

const SIGNATURE = 'harness=Codex Desktop,model=gpt-6.1-sol';

describe('a backlog written wholly in its own language', () => {
  for (const language of LANGUAGES) {
    test(`${language.name}: stamp --created, --participant and --completed and the backlog gate read the task`, async () => {
      const text = taskIn(language, 'in-progress');
      const project = await backlogProject({
        ...RULES,
        vocabulary: language.declaration,
      });
      const open = `docs/backlog/in-progress/${language.file}`;
      await project.put(open, text);
      await project.put('docs/backlog/planned/2026-11-24-next.md', nextTask(language));
      await project.put('src/login.ts', 'export const login = true;\n');
      await project.put('test/login.test.ts', 'export const covered = true;\n');

      const created = await project.invoke(['stamp', '--created', open]);
      expect(created.code, created.err).toBe(0);
      const authored = await project.invoke([
        'stamp',
        '--participant',
        `role=authored,${SIGNATURE}`,
        '--participant-policy',
        'public-source',
        open,
      ]);
      expect(authored.code, authored.err).toBe(0);
      expect(await project.read(open)).toContain('role: authored');

      const parsed = parseTaskBody(
        await project.read(open),
        documentVocabulary(language.declaration),
      ).items;
      expect(parsed.map((item) => [item.section, item.state])).toEqual([
        ['plan', 'done'],
        ['plan', 'moved'],
        ['acceptance', 'done'],
      ]);
      expect(parsed[0]?.fields.map((field) => field.key)).toEqual(['done', 'rollout']);

      const closed = `docs/backlog/done/${language.file}`;
      await mkdir(path.join(project.root, 'docs/backlog/done'), { recursive: true });
      await project.put(
        open,
        (await project.read(open)).replace('status: in-progress', 'status: done'),
      );
      await rename(path.join(project.root, open), path.join(project.root, closed));
      const completed = await project.invoke(['stamp', '--completed', closed]);
      expect(completed.code, completed.err).toBe(0);
      const implemented = await project.invoke([
        'stamp',
        '--participant',
        `role=implemented,${SIGNATURE}`,
        '--participant-policy',
        'public-source',
        closed,
      ]);
      expect(implemented.code, implemented.err).toBe(0);
      expect(await project.read(closed)).toContain('completed: ');

      const report = await inspectBacklogContract({ root: project.root });
      expect(report.findings).toEqual([]);
      expect(report.tasks.has(language.file)).toBe(true);
    });

    test(`${language.name}: a false tick is refused by the label of the language`, async () => {
      const { words, colon, declaration } = language;
      const done = written(words, 'done');
      const verified = written(words, 'verified');
      const placeholder = words.placeholders[0] ?? '';
      const project = await backlogProject({ ...RULES, vocabulary: declaration });
      const file = `docs/backlog/in-progress/${language.file}`;
      await project.put(
        file,
        [
          '---',
          `title: ${language.title}`,
          'description: It is broken',
          'status: in-progress',
          'created: 2026-11-24 10:00 +08:00',
          'updated: 2026-11-24 10:00 +08:00',
          'category: bug',
          'priority: normal',
          '---',
          '',
          `## ${written(words, 'plan')}`,
          '',
          `- [x] ${language.prose}`,
          `  ${done}${colon}`,
          `- [x] ${language.title}`,
          `  ${done}${colon} ${placeholder}`,
          '',
          `## ${written(words, 'acceptance')}`,
          '',
          `- [x] ${language.prose}`,
          `  ${done}${colon} \`src/login.ts\``,
          '',
        ].join('\n'),
      );
      const report = await inspectBacklogContract({ root: project.root });
      const refused = report.findings
        .filter((finding) =>
          ['false-checkbox-evidence', 'ticked-without-evidence'].includes(finding.reason),
        )
        .sort((left, right) => left.line - right.line);
      expect(refused.map((finding) => [finding.line, finding.reason])).toEqual([
        [14, 'false-checkbox-evidence'],
        [16, 'false-checkbox-evidence'],
        [20, 'ticked-without-evidence'],
      ]);
      /* The refusal quotes the labels of the task's own vocabulary, in an English frame. */
      expect(refused.slice(0, 2).map((finding) => finding.token)).toEqual([
        `${done}:`,
        `${done}:`,
      ]);
      expect(refused[2]?.hint).toContain(`\`${verified}:\``);
      const others = LANGUAGES.filter((other) => other.name !== language.name);
      for (const finding of refused)
        for (const other of others)
          expect(finding.hint).not.toContain(`${written(other.words, 'done')}:`);

      const stamped = await project.invoke(['stamp', file]);
      expect(stamped.code).toBe(1);
      expect(stamped.err).toContain(`${verified}:`);
    });
  }
});

describe('the ready vocabularies', () => {
  const english = `## Plan

- [x] Built the parser.
  Done: \`src/parser.ts:1\`.
- [x] Faked it.
  Done: TODO
- Moved: the second parser → \`2026-11-24-next.md\`.

## Acceptance

- [x] The parser reads the task.
  Verified: \`bun test\` — 4 pass, 0 fail.
- [x] Checked by the wrong label.
  Done: \`src/parser.ts\`.
`;
  const russian = english
    .replaceAll('## Plan', `## ${written(ru, 'plan')}`)
    .replaceAll('## Acceptance', `## ${written(ru, 'acceptance')}`)
    .replaceAll('Done:', `${written(ru, 'done')}:`)
    .replaceAll('Verified:', `${written(ru, 'verified')}:`)
    .replaceAll('Moved:', `${written(ru, 'moved')}:`);

  async function verdict(vocabulary: 'en' | 'ru', body: string) {
    const project = await backlogProject({ ...RULES, vocabulary });
    await project.put('src/parser.ts', 'export const parser = true;\n');
    await project.put(
      'docs/backlog/planned/2026-11-24-next.md',
      '---\ntitle: Next\ndescription: It is broken\nstatus: planned\ncreated: 2026-11-24 10:00 +08:00\nupdated: 2026-11-24 10:00 +08:00\nparticipants:\n  - role: authored\n    harness: Harness\n    model: Model\n    at: 2026-11-24 10:00 +08:00\nrelated: 2026-11-24-task.md\ncategory: bug\npriority: normal\n---\n\nThe second parser.\n',
    );
    await project.put(
      'docs/backlog/in-progress/2026-11-24-task.md',
      `---\ntitle: Task\ndescription: It is broken\nstatus: in-progress\ncreated: 2026-11-24 10:00 +08:00\nupdated: 2026-11-24 10:00 +08:00\nparticipants:\n  - role: authored\n    harness: Harness\n    model: Model\n    at: 2026-11-24 10:00 +08:00\ncategory: bug\npriority: normal\n---\n\n${body}`,
    );
    const report = await inspectBacklogContract({ root: project.root });
    return report.findings
      .map((finding): [number, string] => [finding.line, finding.reason])
      .sort((left, right) => left[0] - right[0]);
  }

  test('an English backlog with `en` and a Russian one with `ru` reach the same verdict', async () => {
    const en = await verdict('en', english);
    expect(en).toEqual([
      [21, 'false-checkbox-evidence'],
      [28, 'ticked-without-evidence'],
    ]);
    expect(await verdict('ru', russian)).toEqual(en);
  });

  test('a body read in the other ready vocabulary has no evidence under its ticks', async () => {
    expect((await verdict('ru', english)).map(([, reason]) => reason)).toContain(
      'ticked-without-evidence',
    );
    expect(await verdict('en', russian)).not.toEqual(await verdict('ru', russian));
  });
});
