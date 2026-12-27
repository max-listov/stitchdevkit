import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { fencedOpenBoxes, parseTaskBody } from '../src/task-body.ts';
import { statedTask } from './fixtures/stated-task.ts';

const tempRoot = temporaryRoots();
const en = documentVocabulary('en');

const SINCE = '2026-09-23 12:00 +07:00';

function task(input: {
  status: string;
  created: string;
  at?: string;
  body: string;
}): string {
  return `---
title: Fixture
description: It is broken
status: ${input.status}
created: ${input.created}
updated: ${input.created}
${input.status === 'done' ? `completed: ${input.created}\n` : ''}participants:
  - role: authored
    harness: Harness
    model: Model
    address: peer:one
    at: ${input.at ?? input.created}
---

${input.body}`;
}

const WELL_FORMED = `## Result

Prose, no boxes.

## Plan

- [x] Parse the body.
  Done: \`src/task-body.ts:1\`.
- [x] Read nested fences.
  Otherwise: by CommonMark rather than by toggling.
  Done: \`src/task-body.ts:2\`.
  - [x] a step, closed
- Moved: the rollout → next.md.
- Rejected: a third list — it drifts from the first two.

## Acceptance

- [x] The fixture reddens.
  Verified: this test, one run.
  Rollout: next release — the report shows the new reasons.
`;

async function backlog(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-task-body-');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.join(root, 'docs/backlog', path.dirname(name)), { recursive: true });
    await writeFile(
      path.join(root, 'docs/backlog', name),
      statedTask(`docs/backlog/${name}`, text),
    );
  }
  return root;
}

function reasons(report: { findings: readonly { reason: string; file: string }[] }) {
  const own = new Set([
    'checkbox-outside-plan-and-acceptance',
    'ticked-without-evidence',
    'ticked-item-with-open-steps',
    'open-box-in-closed-record',
    'open-box-in-fence-of-closed-record',
  ]);
  return report.findings
    .filter((finding) => own.has(finding.reason))
    .map((finding) => `${path.basename(finding.file)}:${finding.reason}`)
    .sort();
}

describe('the body of a task', () => {
  test('is read as two lists, with the evidence under each tick', () => {
    const body = parseTaskBody(
      task({ status: 'inbox', created: '2026-09-23 13:00 +07:00', body: WELL_FORMED }),
      en,
    );
    expect(
      body.items.map((item) => [item.section, item.state, item.fields.map((f) => f.key)]),
    ).toEqual([
      ['plan', 'done', ['done']],
      ['plan', 'done', ['otherwise', 'done']],
      ['plan', 'moved', []],
      ['plan', 'rejected', []],
      ['acceptance', 'done', ['verified', 'rollout']],
    ]);
    const nested = body.items[1];
    expect(nested?.steps).toEqual([
      { done: true, text: 'a step, closed', line: 26, fields: [] },
    ]);
    /* Line numbers count the header, so a finding lands on the line a reader opens. */
    expect(body.items[0]?.line).toBe(21);
    expect(body.items[0]?.fields[0]?.value).toBe('`src/task-body.ts:1`.');
  });

  test('a label is a label only at the start of its line', () => {
    const body = parseTaskBody(
      `## Plan

- [x] Something.
  Not done: the rest, which is not evidence.
  Summary — Done: half, said inside a sentence.
`,
      en,
    );
    expect(body.items[0]?.fields).toEqual([]);
  });

  test('a fence quoting a fence is one block, and its boxes are code', () => {
    const body = parseTaskBody(
      `## Plan

- [x] Real.
  Done: here.

\`\`\`\`markdown
\`\`\`
- [ ] quoted, not a task
\`\`\`
- [ ] still quoted
\`\`\`\`

~~~
- [ ] a tilde block
~~~

- [ ] Real and open.
`,
      en,
    );
    expect(body.items.map((item) => item.text)).toEqual(['Real.', 'Real and open.']);
  });

  test('the contract reddens on each broken promise and is silent on a kept one', async () => {
    const created = '2026-09-23 13:00 +07:00';
    const root = await backlog({
      'inbox/2026-09-23-kept.md': task({ status: 'inbox', created, body: WELL_FORMED }),
      'done/2026-09-23-kept-closed.md': task({
        status: 'done',
        created,
        body: WELL_FORMED,
      }),
      'inbox/2026-09-23-unproven.md': task({
        status: 'inbox',
        created,
        body: `## Plan

- [x] Claimed with nothing under it.

## Acceptance

- [x] Accepted on a promise.
  Done: the wrong label for an acceptance.
`,
      }),
      'inbox/2026-09-23-third-list.md': task({
        status: 'inbox',
        created,
        body: `## Result

- [x] A box where prose belongs.
`,
      }),
      'inbox/2026-09-23-open-step.md': task({
        status: 'inbox',
        created,
        body: `## Plan

- [x] Done over a step that is not.
  Done: somewhere.
  - [ ] the step
`,
      }),
      'done/2026-09-23-closed-open.md': task({
        status: 'done',
        created,
        body: `## Plan

- [ ] Left open in the archive.
`,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskBodySince: SINCE,
      vocabulary: 'en',
    });
    expect(reasons(report)).toEqual([
      '2026-09-23-closed-open.md:open-box-in-closed-record',
      '2026-09-23-open-step.md:ticked-item-with-open-steps',
      '2026-09-23-third-list.md:checkbox-outside-plan-and-acceptance',
      '2026-09-23-unproven.md:ticked-without-evidence',
      '2026-09-23-unproven.md:ticked-without-evidence',
    ]);
  });

  test('an open box quoted in a fenced block is found by line, and a prose box is not', () => {
    const boxes = fencedOpenBoxes(`## Plan

- [ ] prose, not quoted

\`\`\`markdown
- [ ] sender criterion one
- [x] ticked inside, not open
\`\`\`

~~~
  - [ ] indented in a tilde block
~~~
`);
    expect(boxes).toEqual([
      { line: 6, text: 'sender criterion one' },
      { line: 11, text: 'indented in a tilde block' },
    ]);
  });

  test('a closed record that quotes an open box in a fence reddens; an open one and one before the threshold do not', async () => {
    const quoted = `## Plan

- [x] Done.
  Done: here.

\`\`\`markdown
- [ ] criterion of the sender
\`\`\`
`;
    const root = await backlog({
      'done/2026-09-23-quoted.md': task({
        status: 'done',
        created: '2026-09-23 13:00 +07:00',
        body: quoted,
      }),
      'inbox/2026-09-23-quoted-open.md': task({
        status: 'inbox',
        created: '2026-09-23 13:00 +07:00',
        body: quoted,
      }),
      'done/2026-09-20-quoted-history.md': task({
        status: 'done',
        created: '2026-09-20 10:00 +07:00',
        body: quoted,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskBodySince: SINCE,
      vocabulary: 'en',
    });
    expect(reasons(report)).toEqual([
      '2026-09-23-quoted.md:open-box-in-fence-of-closed-record',
    ]);
    const finding = report.findings.find(
      (item) => item.reason === 'open-box-in-fence-of-closed-record',
    );
    /* The header takes 15 lines, the quoted box is the 7th line of the body. */
    expect(finding?.line).toBe(22);
  });

  /*
   * Two inputs that passed: a label with no text after it, and a child's evidence standing in for its
   * parent's. Each is a tick nobody can verify, so each is the finding a tick without evidence is.
   */
  test('an empty evidence field and evidence under a child step do not prove the item', async () => {
    const created = '2026-09-23 13:00 +07:00';
    const root = await backlog({
      'inbox/2026-09-23-empty-field.md': task({
        status: 'inbox',
        created,
        body: `## Plan

- [x] an item.
  Done:
`,
      }),
      'inbox/2026-09-23-nested-proof.md': task({
        status: 'inbox',
        created,
        body: `## Acceptance

- [x] parent.
  - [x] child.
    Verified: x
`,
      }),
      'inbox/2026-09-23-parent-after-steps.md': task({
        status: 'inbox',
        created,
        body: `## Acceptance

- [x] parent.
  - [x] child.
    Verified: x
  Verified: the parent is verified by a run.
`,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskBodySince: SINCE,
      vocabulary: 'en',
    });
    expect(reasons(report)).toEqual([
      '2026-09-23-empty-field.md:ticked-without-evidence',
      '2026-09-23-nested-proof.md:ticked-without-evidence',
    ]);
    const lines = report.findings.map((item) => item.line);
    /* Each finding names the ticked item's own line, the 3rd line of the body, not its field or its step. */
    expect(lines).toEqual([17, 17]);
  });

  test('a task written wholly before the threshold owes nothing, one taken on after it does', async () => {
    const broken = `## Plan

- [x] No evidence.

## Progress

- [ ] A third list.
`;
    const root = await backlog({
      'done/2026-09-20-history.md': task({
        status: 'done',
        created: '2026-09-20 10:00 +07:00',
        body: broken,
      }),
      'inbox/2026-09-20-taken-later.md': task({
        status: 'inbox',
        created: '2026-09-20 10:00 +07:00',
        at: '2026-09-23 12:30 +07:00',
        body: broken,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskBodySince: SINCE,
      vocabulary: 'en',
    });
    expect(reasons(report)).toEqual([
      '2026-09-20-taken-later.md:checkbox-outside-plan-and-acceptance',
      '2026-09-20-taken-later.md:ticked-without-evidence',
    ]);
    expect(
      report.unsettleable.filter((finding) => finding.file.includes('history')),
    ).toEqual([]);
  });

  test('a repository that declared no threshold has adopted no form', async () => {
    const root = await backlog({
      'done/2026-09-23-closed-open.md': task({
        status: 'done',
        created: '2026-09-23 13:00 +07:00',
        body: '## Plan\n\n- [ ] open\n',
      }),
    });
    expect(reasons(await inspectBacklogContract({ root }))).toEqual([]);
  });

  test("a project's own claim is read from the same items rather than from a line pattern", () => {
    /* One project attests regressions as `file::test` items; the package reads the list, the project reads its claim. */
    const claims = parseTaskBody(
      `## Acceptance

- [x] Regression: tests/a.test.ts::names the case
  Verified: the named case runs.
- [x] Something else.
  Verified: yes.
`,
      en,
    )
      .items.filter((item) => item.text.startsWith('Regression:'))
      .map((item) => item.text.slice('Regression:'.length).trim());
    expect(claims).toEqual(['tests/a.test.ts::names the case']);
  });
});
