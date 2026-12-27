import { expect, test } from 'bun:test';
import path from 'node:path';
import { inspectBacklogClassification } from '../src/backlog-classification.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { inspectDocumentBlocks } from '../src/document-blocks-files.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { stampDocument } from '../src/document-stamp.ts';
import { inspectDocumentBody } from '../src/task-body-document.ts';
import { backlogProject } from './fixtures/backlog-project.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const SINCE = '2026-09-23 12:00 +07:00';
const FILE = 'docs/backlog/inbox/2026-09-23-handed-over.md';
const TASK = `---
title: A task handed over by another project
description: It is broken
status: inbox
created: ${SINCE}
updated: ${SINCE}
participants:
  - role: authored
    harness: Fixture
    model: Fixture
    at: ${SINCE}
category: bug
priority: normal
---

## Acceptance

- [ ] It works.
`;
/** What a passport written before the suite took these rules over still says. */
const OLD_RULES = {
  taskBodySince: SINCE,
  requiredFields: [
    { field: 'category', since: SINCE },
    { field: 'priority', since: SINCE },
  ],
  fieldOrder: ['title', 'status'],
};

/*
 * The receiver of a task had to rewrite its passport before anybody on a newer DevKit could hand it one: the check
 * of the one document refused the whole declaration.
 */
test('a task is checked, signed and stamped in a repository whose passport repeats a rule of the suite', async () => {
  const project = await backlogProject(OLD_RULES);
  const { root } = project;
  expect(await inspectDocumentBody({ root, file: FILE, markdown: TASK })).toEqual([]);
  const misplaced = TASK.replace('## Acceptance', '## What is needed');
  expect(
    (await inspectDocumentBody({ root, file: FILE, markdown: misplaced })).map(
      ({ reason }) => reason,
    ),
  ).toEqual(['checkbox-outside-plan-and-acceptance']);

  await project.put(FILE, TASK);
  const file = path.join(root, FILE);
  expect(await inspectDocumentBody({ file })).toEqual([]);
  const environment = await ownerEnvironment();
  await appendParticipant({
    file,
    environment,
    policy: 'own-private',
    fields: {
      role: 'edited',
      harness: 'Fixture',
      model: 'Fixture',
      address: 'host:session',
      project: 'example',
    },
  });
  await stampDocument({ file, environment });
  expect(await project.read(FILE)).toContain('role: edited');
  expect((await inspectDocumentBlocks({ root })).findings).toEqual([]);
  expect((await inspectBacklogClassification([root])).projects).toMatchObject([
    { status: 'examined', counts: { tasks: 1 } },
  ]);
});

test('the repository itself is still told to remove the rule, and a broken passport is refused to everybody', async () => {
  const old = await backlogProject(OLD_RULES);
  await expect(inspectBacklogContract({ root: old.root })).rejects.toThrow(
    'category is required of every task by the suite; remove the entry',
  );
  const broken = await backlogProject({ ...OLD_RULES, taskBodySince: 'soon' });
  await expect(
    inspectDocumentBody({ root: broken.root, file: FILE, markdown: TASK }),
  ).rejects.toThrow('rules.taskBodySince');
});
