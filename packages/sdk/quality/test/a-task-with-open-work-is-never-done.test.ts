import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DevkitTaskOutputSchema } from '../src/task-answer.ts';
import { FIRST, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * The refusal of `done` was that of the backlog check, and a repository chooses from when its tasks are
 * checked. Where it had chosen nothing, a task with one item ticked and two open went to `done`.
 */

/** A task written by hand long before any rule, with its header in an order of its own. */
const OLD = `---
status: in-progress
title: Keep one format
description: Two readers disagree about a file.
created: 2020-01-01 10:00 +00:00
updated: 2020-01-01 10:00 +00:00
priority: normal
category: improvement
---

# Keep one format

## What we do

- [ ] Ask the reader.

## Acceptance

- [x] The first is read.
  Verified: read 1 record
- [ ] The second is read.
- [ ] The third is read.
  - [ ] with an empty file
`;

async function withOldTask(rules: Readonly<Record<string, string>>) {
  const backlog = await taskBacklog('own-private', rules);
  const work = path.join(backlog.tasks, 'in-progress');
  await mkdir(work);
  await writeFile(path.join(work, '2020-01-01-old.md'), OLD);
  return backlog;
}

const RULES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'no rule about its tasks': { vocabulary: 'en' },
  'a rule younger than the task': {
    vocabulary: 'en',
    taskEvidenceSince: '2026-01-01 00:00 +00:00',
  },
};
for (const [asked, rules] of Object.entries(RULES))
  test(`a task with open items is not done in a repository with ${asked}`, async () => {
    const { task, places, read, checked } = await withOldTask(rules);
    const early = await task(FIRST, 'done', 'old');
    expect(early.exitCode).toBe(1);
    expect(early.said).toContain('task-not-finished: 2020-01-01-old.md');
    const named = [...early.said.matchAll(/^ {2}\S+ «(.+?)»/gm)].map(([, name]) => name);
    expect(named).toEqual([
      'o1 Ask the reader.',
      'a2 The second is read.',
      'a3 The third is read.',
      'a3, step: with an empty file',
    ]);
    expect(await places()).toEqual({ 'in-progress': ['old.md'] });
    expect(await read('in-progress')).toBe(OLD);

    const open = ['tick', 'old', 'o1', 'Done: asked', 'a2', 'Verified: 2 records'];
    expect(await task(FIRST, ...open)).toMatchObject({ exitCode: 0 });
    const ticked = await read('in-progress');
    expect(ticked).toContain('- [x] Ask the reader.\n  Done: asked\n');
    expect(ticked).toContain('- [x] The second is read.\n  Verified: 2 records\n');
    expect((await task(FIRST, 'done', 'old')).said).not.toContain('a2 ');

    /* A move leaves the header in the order the repository declares, which its check asks for. */
    expect(await task(FIRST, 'hold', 'old', '--for', 'owner:a name')).toMatchObject({
      exitCode: 0,
    });
    const [header = ''] = (await read('planned')).slice(4).split('\n---\n');
    expect(header.split('\n').slice(0, 3)).toEqual([
      'title: Keep one format',
      'description: Two readers disagree about a file.',
      'status: planned',
    ]);
    expect(header.split('\n').at(-1)).toMatch(/^id: [a-z][a-z0-9]{7}$/);
    expect((await checked()).stdout).not.toContain('field-order');
  });

test('a task names its items outside the two lists', async () => {
  const { task } = await withOldTask({ vocabulary: 'en' });
  const { said } = await task(FIRST, 'show', 'old');
  expect(said).toContain('o1 [ ] Ask the reader.  (under «What we do», in neither list)');
  expect(said).toContain('a1 [x] The first is read.\n');
});

test('without the words of its lists, a task says why nothing is read and is not done', async () => {
  const { task, places } = await withOldTask({});
  expect((await task(FIRST, 'show', 'old')).said).toContain('vocabulary-undeclared');
  const json = await task(FIRST, 'show', 'old', '--json');
  const [shown] = DevkitTaskOutputSchema.parse(JSON.parse(json.said)).tasks;
  expect(shown?.items).toBeUndefined();
  expect(shown?.itemsError).toContain('vocabulary-undeclared');
  const early = await task(FIRST, 'done', 'old');
  expect(early).toMatchObject({ exitCode: 1 });
  expect(early.said).toContain('vocabulary-undeclared');
  expect(await places()).toEqual({ 'in-progress': ['old.md'] });
});
