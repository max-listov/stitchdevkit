import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectDocumentStatuses } from '../src/document-status.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { ResearchPlanSchema, readResearchPlan } from '../src/research-plan.ts';
import { parseTaskBody } from '../src/task-body.ts';

const tempRoot = temporaryRoots();

const HEADER = (updated: string) => `---
title: Faster checks
type: research
status: waiting
updated: ${updated}
---

# Faster checks

`;
const NEW = '2027-01-12 09:00 +04:00';

/** Seven items: two nobody took, two in tasks, one ticked without the number after, one measured, one rejected. */
const plan = (after = '') => `## Plan

- [ ] Remove the empty waits
- [ ] Read one table for all
- [ ] Keep the program of the checks
  Task: \`owner/shop:2026-01-12-keep-the-program.md\`
  Before: 24 GB copied in a day, 2026-01-12 09:00 +04:00
- [ ] Ask the queue once
  Task: \`2026-01-12-ask-once.md\`, \`2026-01-13-ask-again.md\`
- [x] Build beside the tests
  Task: \`2026-01-12-build-beside.md\`
  Before: 60 s,
    five builds
${after}- [x] Build on all cores
  Task: \`owner/shop:2026-01-12-build-on-all-cores.md\`
  Before: 96 s, 5 builds, 2026-01-12 09:00 +04:00
  After: 41 s, 5 builds, 2026-01-13 11:20 +04:00
- Rejected: buy a second machine — the line was empty once measured
`;

const en = documentVocabulary('en');

async function findings(text: string, updated = NEW, vocabulary: string | null = 'en') {
  const root = await tempRoot('research-plan-');
  await mkdir(path.join(root, '.git'));
  await mkdir(path.join(root, 'docs/research'), { recursive: true });
  const passport = {
    schemaVersion: 1,
    identity: { repositoryId: 'owner/shop' },
    ...(vocabulary === null ? {} : { rules: { vocabulary } }),
  };
  await writeFile(path.join(root, '.passport.json'), JSON.stringify(passport));
  await writeFile(
    path.join(root, 'docs/research/2026-01-12-checks.md'),
    HEADER(updated) + text,
  );
  const report = await inspectDocumentStatuses({ root });
  return report.findings.map(({ line, field, message }) => `${line} ${field} ${message}`);
}

test('what was measured before and after, and what was rejected, is what was taken', () => {
  const read = ResearchPlanSchema.parse(readResearchPlan(HEADER(NEW) + plan(), en));
  expect(read.counts).toEqual({ open: 2, task: 3, measured: 1, rejected: 1 });
  expect(read.percent).toBe(28);
  expect(read.items[3]?.tasks).toEqual([
    '2026-01-12-ask-once.md',
    '2026-01-13-ask-again.md',
  ]);
  expect(read.items[4]).toEqual({
    line: 19,
    text: 'Build beside the tests',
    state: 'task',
    tasks: ['2026-01-12-build-beside.md'],
    before: '60 s, five builds',
    after: null,
  });
  const proved = readResearchPlan(plan('  After: 38 s\n'), en);
  expect(proved.counts).toEqual({ open: 2, task: 2, measured: 2, rejected: 1 });
  expect(proved.percent).toBe(42);
});

test('a hundred percent is said only when nothing else is left, and nothing of no plan', () => {
  const measured = '- [x] Done\n  Before: 2 s\n  After: 1 s\n';
  const of = (text: string) => readResearchPlan(`## Plan\n\n${text}`, en).percent;
  expect(of(measured.repeat(199))).toBe(100);
  expect(of(`${measured.repeat(199)}- [ ] One more\n`)).toBe(99);
  expect(of('- Moved: the rest → `2026-01-12-rest.md`\n')).toBe(0);
  expect(readResearchPlan('## Plan\n\nNothing yet.\n', en)).toEqual({
    items: [],
    counts: { open: 0, task: 0, measured: 0, rejected: 0 },
    percent: null,
  });
  /* Boxes elsewhere are no items, and neither is what a fence quotes. */
  expect(of(`\`\`\`\n- [ ] quoted\n\`\`\`\n\n## Notes\n\n${measured}`)).toBeNull();
});

test('the labels are read in the words of the vocabulary', () => {
  const read = readResearchPlan(
    '## План\n\n- [x] Собирать быстрее\n  Задача: `2026-01-12-a.md`\n  Было: 96 с\n  Стало: 41 с\n',
    documentVocabulary('ru'),
  );
  expect(read.items[0]).toMatchObject({
    state: 'measured',
    before: '96 с',
    after: '41 с',
  });
});

test('a task is read as before: a line of a research under its item is no field', () => {
  const [item] = parseTaskBody(
    '## Plan\n\n- [x] Build\n  Done: `src/a.ts`\n  Before: 5 s\n  After: 2 s\n',
    en,
  ).items;
  expect(item?.fields).toEqual([
    { key: 'done', value: '`src/a.ts`\nBefore: 5 s\nAfter: 2 s', line: 4 },
  ]);
});

test('the check refuses a tick without both numbers and names its line', async () => {
  expect(await findings(plan())).toEqual([
    '19 plan ticked without "After:": write the number under it, or leave the item open',
  ]);
  expect(await findings(plan('  After: 38 s\n'))).toEqual([]);
  /* The moment of a measurement is not its number. */
  expect(await findings(plan('  After: faster, 2026-01-13 11:20 +04:00\n'))).toEqual([
    '19 plan "After:" has no number: write what was measured, with its unit and time',
  ]);
  expect(await findings('No plan here.\n')).toEqual([]);
});

test('the check refuses a rejection without a reason and a task nobody can find', async () => {
  const text = `## Plan

- Rejected: buy a second machine
- [ ] Ask once
  Task: \`shop:2026-01-12-a.md\`
- [ ] Ask twice
  Task: later
`;
  expect(await findings(text)).toEqual([
    '12 plan rejected without a reason: write "- Rejected: <what> — <reason>"',
    '13 plan "shop:2026-01-12-a.md" is no task: write the file name of one of this repository, or owner/repository:file.md',
    '15 plan "later" is no task: write the file name of one of this repository, or owner/repository:file.md',
  ]);
});

test('a research from before the rule is left alone, and so is one whose words nobody declared', async () => {
  expect(await findings(plan(), '2026-12-30 04:00 +04:00')).toEqual([]);
  expect(await findings(plan(), NEW, null)).toEqual([]);
});
