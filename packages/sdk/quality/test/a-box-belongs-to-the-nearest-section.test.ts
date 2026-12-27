import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import {
  parseTaskBody,
  sharesPlanAndAcceptance,
  taskBodySectionOf,
} from '../src/task-body.ts';
import { inspectDocumentBody } from '../src/task-body-document.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';
import { statedTask } from './fixtures/stated-task.ts';

const environment = await ownerEnvironment();
const en = documentVocabulary('en');
const ru = documentVocabulary('ru');

const tempRoot = temporaryRoots();

const SINCE = '2026-09-23 12:00 +07:00';
const CREATED = '2026-09-23 13:00 +07:00';
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');

function task(status: string, body: string): string {
  return `---
title: Fixture
description: It is broken
status: ${status}
created: ${CREATED}
updated: ${CREATED}
participants:
  - role: authored
    harness: Harness
    model: Model
    address: peer:one
    at: ${CREATED}
---

${body}`;
}

/** A repository whose passport declares the body form, with the tasks written under its backlog. */
async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-nearest-section-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/test', project: 'test', policy: 'own-private' },
      rules: { taskBodySince: SINCE, vocabulary: 'en' },
    }),
  );
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.join(root, 'docs/backlog', path.dirname(name)), { recursive: true });
    await writeFile(
      path.join(root, 'docs/backlog', name),
      statedTask(`docs/backlog/${name}`, text),
    );
  }
  return root;
}

const SUBHEADINGS = `## Plan

### Analysis

- [x] Read the section from the nearest \`##\`.
  Done: \`task-body.ts:1\`.

#### Deeper

- [ ] Still the plan.

## Acceptance

### Behaviour

- [x] A box under a subheading of the acceptance.
  Verified: this test.
`;

describe('the section of a box is the nearest ## above it', () => {
  test('a ### under the plan is the plan, and under the acceptance the acceptance', () => {
    const items = parseTaskBody(task('inbox', SUBHEADINGS), en).items;
    expect(
      items.map((item) => [item.section, item.heading, item.sectionHeading]),
    ).toEqual([
      ['plan', 'Analysis', 'Plan'],
      ['plan', 'Deeper', 'Plan'],
      ['acceptance', 'Behaviour', 'Acceptance'],
    ]);
  });

  test('a ### under a result stays the result, and one before any ## belongs to no list', () => {
    const items = parseTaskBody(
      `### Notes

- [ ] Before any section.

## Result

### Summary

- [ ] A box under the result.

# Another document

- [ ] A level-one heading starts a section too.
`,
      en,
    ).items;
    expect(
      items.map((item) => [item.section, item.heading, item.sectionHeading]),
    ).toEqual([
      ['other', 'Notes', ''],
      ['result', 'Summary', 'Result'],
      ['other', 'Another document', 'Another document'],
    ]);
  });

  test('the vocabulary is one list, exact, and says which names are which', () => {
    expect(en.labels.plan).toEqual(['Plan']);
    expect(taskBodySectionOf('Plan', en)).toBe('plan');
    expect(taskBodySectionOf(' Acceptance ', en)).toBe('acceptance');
    expect(taskBodySectionOf('Result', en)).toBe('result');
    /* The Russian vocabulary reads every spelling it lists, the English ones of the earlier template among them. */
    expect(ru.labels.acceptance).toContain('Acceptance');
    for (const spelling of ru.labels.acceptance)
      expect(taskBodySectionOf(` ${spelling} `, ru)).toBe('acceptance');
    expect(taskBodySectionOf('Result', ru)).toBe('result');
    /* Synonyms are a consumer's navigation, not the gate's vocabulary. */
    for (const name of ['Steps', 'Criteria', 'Work plan', 'Check', '']) {
      expect(taskBodySectionOf(name, en)).toBe('other');
    }
  });

  test('a heading that names both lists is recognised, and one that names a single list is not', () => {
    for (const heading of [
      'Plan and acceptance',
      'Plan / Acceptance',
      'Plan, acceptance',
    ])
      expect(sharesPlanAndAcceptance(heading, en)).toBe(true);
    for (const heading of ['Plan', 'Acceptance', 'Work plan', 'Result', 'Planet'])
      expect(sharesPlanAndAcceptance(heading, en)).toBe(false);
  });
});

describe('the contract judges a box by the section it sits in', () => {
  const reasonsOf = (report: Awaited<ReturnType<typeof inspectBacklogContract>>) =>
    report.findings.map(
      (finding) => `${path.basename(finding.file)}:${finding.line}:${finding.reason}`,
    );

  test('a ### inside the plan owes the plan its proof and one inside the acceptance owes the acceptance its', async () => {
    const root = await repository({
      'inbox/2026-09-23-kept.md': task('inbox', SUBHEADINGS),
      'inbox/2026-09-23-unproven.md': task(
        'inbox',
        `## Plan

### Analysis

- [x] Ticked under a subheading with nothing under it.

## Acceptance

### Behaviour

- [x] Accepted under a subheading with the plan's label.
  Done: the wrong label for an acceptance.
`,
      ),
    });
    expect(reasonsOf(await inspectBacklogContract({ root }))).toEqual([
      '2026-09-23-unproven.md:19:ticked-without-evidence',
      '2026-09-23-unproven.md:25:ticked-without-evidence',
    ]);
  });

  test('a box under a real ## outside the two lists is still a finding, and names where it sits', async () => {
    const root = await repository({
      'inbox/2026-09-23-result.md': task(
        'inbox',
        `## Result

### Summary

- [ ] A box where prose belongs.

## Addendum

- [x] Another one.
`,
      ),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasonsOf(report)).toEqual([
      '2026-09-23-result.md:19:checkbox-outside-plan-and-acceptance',
      '2026-09-23-result.md:23:checkbox-outside-plan-and-acceptance',
    ]);
    expect(report.findings[0]?.hint).toContain('«Summary» in «Result»');
    expect(report.findings[1]?.hint).toContain('under «Addendum»');
  });

  test('a joined heading gets its own advice, and an unrelated heading does not', async () => {
    const root = await repository({
      'inbox/2026-09-23-joined.md': task(
        'inbox',
        `## Plan and acceptance

- [ ] One list for two promises.

## Steps

- [ ] Not a list the template knows.
`,
      ),
    });
    const { findings } = await inspectBacklogContract({ root });
    expect(findings.map((finding) => finding.reason)).toEqual([
      'checkbox-outside-plan-and-acceptance',
      'checkbox-outside-plan-and-acceptance',
    ]);
    expect(findings[0]?.hint).toContain('Split it into `## Plan` and `## Acceptance`');
    expect(findings[1]?.hint).not.toContain('Split it into');
    expect(findings[1]?.hint).toContain('write the item as prose');
  });
});

describe('a document is judged where it is written', () => {
  test('answers for the body of one task the way the backlog check does', async () => {
    const root = await repository({
      'in-progress/2026-09-23-bad.md': task(
        'in-progress',
        `## Result

- [ ] A box in the wrong place.
`,
      ),
      'in-progress/2026-09-23-good.md': task('in-progress', SUBHEADINGS),
    });
    const bad = await inspectDocumentBody({
      file: path.join(root, 'docs/backlog/in-progress/2026-09-23-bad.md'),
    });
    expect(bad.map((finding) => [finding.line, finding.reason])).toEqual([
      [17, 'checkbox-outside-plan-and-acceptance'],
    ]);
    expect(
      await inspectDocumentBody({
        file: path.join(root, 'docs/backlog/in-progress/2026-09-23-good.md'),
      }),
    ).toEqual([]);
  });

  test('a document outside a declared backlog and a repository with no threshold owe nothing', async () => {
    const root = await repository({});
    const note = path.join(root, 'note.md');
    await writeFile(note, task('active', '## Result\n\n- [ ] Not a task.\n'));
    expect(await inspectDocumentBody({ file: note })).toEqual([]);

    const bare = await tempRoot('devkit-nearest-section-bare-');
    await writeFile(
      path.join(bare, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/test',
          project: 'test',
          policy: 'own-private',
        },
      }),
    );
    await mkdir(path.join(bare, 'docs/backlog/inbox'), { recursive: true });
    const file = path.join(bare, 'docs/backlog/inbox/2026-09-23-any.md');
    await writeFile(file, task('inbox', '## Result\n\n- [ ] Adopted no form.\n'));
    expect(await inspectDocumentBody({ file })).toEqual([]);
  });

  test('a task written before the threshold is not judged unless worked on after it', async () => {
    const root = await repository({});
    const file = path.join(root, 'docs/backlog/inbox/2026-09-01-old.md');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      task('inbox', '## Result\n\n- [ ] Written before.\n').replaceAll(
        CREATED,
        '2026-09-01 10:00 +07:00',
      ),
    );
    expect(await inspectDocumentBody({ file })).toEqual([]);
  });

  test('stamp names the line and the reason of a refused form and is silent on a clean one', async () => {
    const root = await repository({
      'in-progress/2026-09-23-bad.md': task(
        'in-progress',
        `## Plan

- [x] Ticked with no proof.
`,
      ),
      'in-progress/2026-09-23-good.md': task(
        'in-progress',
        `## Plan

- [x] Ticked with its proof.
  Done: here.
`,
      ),
    });
    const bad = path.join(root, 'docs/backlog/in-progress/2026-09-23-bad.md');
    const good = path.join(root, 'docs/backlog/in-progress/2026-09-23-good.md');

    const refused = await runProcess(['bun', cli, 'stamp', bad], process.cwd(), {
      environmentWith: environment,
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(`${bad}:17: ticked-without-evidence`);
    expect(refused.stdout).toContain('updated = ');
    /* The time is written whatever the body says. */
    expect(await readFile(bad, 'utf8')).not.toContain(`updated: ${CREATED}`);

    const clean = await runProcess(['bun', cli, 'stamp', good], process.cwd(), {
      environmentWith: environment,
    });
    expect(clean.exitCode).toBe(0);
    expect(clean.stderr).toBe('');
  });

  test('stamp --completed reads an open task as the closed record it is about to become', async () => {
    const root = await repository({
      'in-progress/2026-09-23-open.md': task(
        'in-progress',
        `## Plan

- [ ] Left open.
`,
      ),
    });
    const file = path.join(root, 'docs/backlog/in-progress/2026-09-23-open.md');
    const open = await runProcess(['bun', cli, 'stamp', file], process.cwd(), {
      environmentWith: environment,
    });
    expect(open.exitCode).toBe(0);
    const closing = await runProcess(
      ['bun', cli, 'stamp', '--completed', file],
      process.cwd(),
      { environmentWith: environment },
    );
    expect(closing.exitCode).toBe(1);
    /* The line is of the stamped file, whose header gained `completed`. */
    expect(closing.stderr).toContain(':18: open-box-in-closed-record');
  });
});
